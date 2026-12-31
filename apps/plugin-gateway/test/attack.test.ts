import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { connect, type AddressInfo, type Socket } from 'node:net'

import { afterEach, describe, expect, it } from 'vitest'

import { HttpCoreAuthorityClient } from '../src/authority'
import { createPluginGateway, rateLimitAddressKey } from '../src/server'
import {
  assetPath,
  assetResolution,
  BUNDLE_SHA,
  CORE_TOKEN,
  ENTRY_BYTES,
  expectSecurityHeaders,
  MemoryAssets,
  MemoryLogger,
  PRODUCT_ORIGIN,
  PUBLIC_HOST,
  send,
  sendRaw,
  SESSION_TOKEN,
  sha256,
  startGateway,
  testConfig,
  type Harness,
} from './helpers'

/**
 * Adversarial review findings (2026-09-25). Each case failed, or was unbounded, before its fix.
 */
let harness: Harness | null = null
const sockets: Socket[] = []
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy()
  await harness?.close()
  harness = null
})

const connections = (h: Harness): Promise<number> =>
  new Promise((resolve, reject) =>
    h.gateway.server.getConnections((error, count) => (error ? reject(error) : resolve(count)))
  )

const waitFor = async (condition: () => Promise<boolean>, timeoutMs: number): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await condition()) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return condition()
}

class GatedAssets extends MemoryAssets {
  release: () => void = () => undefined
  readonly gate = new Promise<void>((resolve) => {
    this.release = resolve
  })
  gated = true

  override async read(contentSha256: string, maxBytes: number): Promise<Uint8Array | null> {
    if (this.gated) {
      this.gated = false
      await this.gate
    }
    return super.read(contentSha256, maxBytes)
  }
}

describe('slow-read memory exhaustion', () => {
  it('destroys a connection whose client never reads a large asset response', async () => {
    const big = randomBytes(32 * 1024 * 1024)
    const bigSha = sha256(big)
    harness = await startGateway({
      env: { PLUGIN_GATEWAY_MAX_ASSET_BYTES: String(64 * 1024 * 1024) },
      limits: { responseDeadlineMs: 300 },
    })
    harness.assets.blobs.set(bigSha, big)
    harness.authority.assetResult = {
      outcome: 'allow',
      value: assetResolution({ asset: { sha256: bigSha, byte_length: big.length } }),
    }
    const socket = connect({ host: '127.0.0.1', port: harness.port })
    sockets.push(socket)
    socket.on('error', () => undefined)
    socket.pause()
    socket.write(`GET ${assetPath()} HTTP/1.1\r\nHost: ${PUBLIC_HOST}\r\n\r\n`)
    const h = harness
    expect(await waitFor(async () => (await connections(h)) === 1, 2_000)).toBe(true)
    // Without a deadline the 32 MiB buffer stays pinned for as long as the client likes.
    expect(await waitFor(async () => (await connections(h)) === 0, 5_000)).toBe(true)
    expect(h.gateway.metrics.render()).toContain(
      'plugin_gateway_response_deadline_exceeded_total 1'
    )
  })

  it('refuses with 503 once unfinished asset responses would exceed the in-flight byte budget', async () => {
    const assets = new GatedAssets()
    harness = await startGateway({
      assets,
      limits: { maxInflightAssetBytes: ENTRY_BYTES.length + 10 },
    })
    const first = send(harness.port, { path: assetPath() })
    await waitFor(async () => !assets.gated, 2_000)
    const second = await send(harness.port, { path: assetPath() })
    expect(second.status).toBe(503)
    expect(second.headers['retry-after']).toBe('1')
    expectSecurityHeaders(second)
    assets.release()
    expect((await first).status).toBe(200)
    // The reservation is returned when the response closes.
    expect((await send(harness.port, { path: assetPath() })).status).toBe(200)
  })
})

describe('rate-limit keys', () => {
  it('keys IPv6 clients per /64, mapped IPv4 as IPv4, and refuses non-literals', () => {
    expect(rateLimitAddressKey('203.0.113.7')).toBe('ip:203.0.113.7')
    expect(rateLimitAddressKey('2001:db8:1:2::1')).toBe('ip6:2001:db8:1:2::/64')
    expect(rateLimitAddressKey('2001:DB8:1:2:ffff:ffff:ffff:ffff')).toBe('ip6:2001:db8:1:2::/64')
    expect(rateLimitAddressKey('2001:0db8:0001:0002:0:0:0:9')).toBe('ip6:2001:db8:1:2::/64')
    expect(rateLimitAddressKey('2001:db8:1:3::1')).toBe('ip6:2001:db8:1:3::/64')
    expect(rateLimitAddressKey('::')).toBe('ip6:0:0:0:0::/64')
    expect(rateLimitAddressKey('::ffff:203.0.113.7')).toBe('ip:203.0.113.7')
    expect(rateLimitAddressKey('::ffff:cb00:7107')).toBe('ip:203.0.113.7')
    expect(rateLimitAddressKey('64:ff9b::203.0.113.7')).toBe('ip6:64:ff9b:0:0::/64')
    expect(rateLimitAddressKey('fe80::1%eth0')).toBeNull()
    expect(rateLimitAddressKey('not-an-ip')).toBeNull()
    expect(rateLimitAddressKey('')).toBeNull()
  })

  it('does not hand a fresh bucket to every address of one IPv6 /64', async () => {
    harness = await startGateway({
      env: { PLUGIN_GATEWAY_RATE_LIMIT_BURST: '1', PLUGIN_GATEWAY_RATE_LIMIT_PER_SECOND: '1' },
    })
    const via = (address: string) =>
      send(harness!.port, { path: assetPath(), headers: { 'x-forwarded-for': address } })
    expect((await via('2001:db8:1:2::1')).status).toBe(200)
    expect((await via('2001:db8:1:2::2')).status).toBe(429)
    expect((await via('2001:db8:1:2:dead:beef:0:1')).status).toBe(429)
    expect((await via('2001:db8:1:3::1')).status).toBe(200)
    expect((await via('fe80::1%eth0')).status).toBe(400)
  })
})

describe('responses Node would otherwise write itself', () => {
  it('answers an unsupported Expect with 417 and the locked security headers', async () => {
    harness = await startGateway()
    const response = await sendRaw(
      harness.port,
      `GET ${assetPath()} HTTP/1.1\r\nHost: ${PUBLIC_HOST}\r\nExpect: foo\r\n\r\n`
    )
    expect(response.status).toBe(417)
    expectSecurityHeaders(response)
    expect(response.headers['cache-control']).toBe('no-store')
    expect(harness.authority.assetCalls).toEqual([])
  })
})

describe('per-client in-flight budget', () => {
  it('lets one client exhaust only its own share of the in-flight byte budget', async () => {
    const assets = new GatedAssets()
    harness = await startGateway({
      assets,
      limits: { maxInflightAssetBytesPerClient: ENTRY_BYTES.length + 10 },
    })
    const via = (address: string) =>
      send(harness!.port, { path: assetPath(), headers: { 'x-forwarded-for': address } })
    const first = via('198.51.100.1')
    await waitFor(async () => !assets.gated, 2_000)
    expect((await via('198.51.100.1')).status).toBe(503)
    expect((await via('198.51.100.2')).status).toBe(200)
    assets.release()
    expect((await first).status).toBe(200)
    expect((await via('198.51.100.1')).status).toBe(200)
  })
})

describe('gateway→Core credential secrecy', () => {
  it('sends the Core token only to Core and never logs or returns it', async () => {
    const seen: Array<string | undefined> = []
    const core = createServer((req, res) => {
      seen.push(req.headers.authorization)
      req.resume()
      req.on('end', () => {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(`{"echo":"${String(req.headers.authorization)}"}`)
      })
    })
    await new Promise<void>((resolve) => core.listen(0, '127.0.0.1', resolve))
    const corePort = (core.address() as AddressInfo).port
    const config = testConfig({ PLUGIN_GATEWAY_CORE_BASE_URL: `http://127.0.0.1:${corePort}` })
    const logger = new MemoryLogger()
    const gateway = createPluginGateway(config, {
      authority: new HttpCoreAuthorityClient(config.coreBaseUrl, 1_000, config.coreToken),
      assets: new MemoryAssets(),
      logger,
    })
    const { port } = await gateway.listen()
    try {
      const asset = await send(port, { path: assetPath() })
      const session = await send(port, {
        method: 'POST',
        path: '/v1/ui-sessions/bootstrap',
        headers: {
          origin: PRODUCT_ORIGIN,
          authorization: `Bearer ${SESSION_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ bundle_sha256: BUNDLE_SHA }),
      })
      expect([asset.status, session.status]).toEqual([503, 503])
      expect(seen).toEqual([`Bearer ${CORE_TOKEN}`, `Bearer ${CORE_TOKEN}`])
      const exposed = [
        ...logger.lines,
        gateway.metrics.render(),
        JSON.stringify(asset.headers),
        asset.body.toString('latin1'),
        JSON.stringify(session.headers),
        session.body.toString('latin1'),
      ].join('\n')
      expect(logger.lines.length).toBeGreaterThan(0)
      expect(exposed).not.toContain(CORE_TOKEN)
      expect(exposed).not.toContain(SESSION_TOKEN)
    } finally {
      gateway.server.closeAllConnections()
      await new Promise<void>((resolve) => gateway.server.close(() => resolve()))
      core.closeAllConnections()
      await new Promise<void>((resolve) => core.close(() => resolve()))
    }
  })
})
