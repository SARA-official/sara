import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  EgressHostNotAllowedError,
  createDnsResolutionPort,
  createPinnedHttpsExecutor,
  hostAllowedBySites,
  sitesFromSettings,
  withSiteAllowlist,
  type NetworkBrokerPorts,
} from './network-ports'

/**
 * PLG-L04: the Core DNS port, pinned-HTTPS executor and `sites` allowlist against a LOCAL TLS
 * server on 127.0.0.1 with a throwaway self-signed certificate. `*.example.test` never resolves;
 * nothing here reaches the internet.
 */

const HOST = 'api.example.test'

const selfSigned = (dir: string, name: string, san: string) => {
  const key = join(dir, `${name}.key`)
  const cert = join(dir, `${name}.crt`)
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      `/CN=${san}`,
      '-addext',
      `subjectAltName=DNS:${san}`,
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'ignore' }
  )
  return { key: readFileSync(key), cert: readFileSync(cert) }
}

interface Seen {
  host: string | undefined
  servername: string | undefined
  cookie: string | undefined
  proxyAuthorization: string | undefined
  path: string | undefined
}

const listen = async (
  tls: { key: Buffer; cert: Buffer },
  handler: Parameters<typeof createServer>[1]
): Promise<{ server: Server; port: number; connections: () => number }> => {
  const server = createServer(tls, handler)
  let connections = 0
  server.on('secureConnection', () => {
    connections += 1
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return {
    server,
    port: (server.address() as AddressInfo).port,
    connections: () => connections,
  }
}

const baseRequest = (overrides: Record<string, unknown> = {}) => ({
  subject: {} as never,
  url: `https://${HOST}/resource?x=1`,
  address: '127.0.0.1',
  method: 'GET' as const,
  headers: {},
  body: null,
  timeoutMs: 5_000,
  maximumResponseBytes: 1024,
  idempotencyKey: 'k',
  signal: new AbortController().signal,
  ...overrides,
})

describe('pinned HTTPS executor (local TLS, no internet)', () => {
  let dir: string
  let good: { key: Buffer; cert: Buffer }
  let other: { key: Buffer; cert: Buffer }
  let seen: Seen
  let main: Awaited<ReturnType<typeof listen>>
  let mismatch: Awaited<ReturnType<typeof listen>>
  let hang: Awaited<ReturnType<typeof listen>>

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'plg-l04-'))
    good = selfSigned(dir, 'good', HOST)
    other = selfSigned(dir, 'other', 'other.example.test')
    main = await listen(good, (req, res) => {
      seen = {
        host: req.headers.host,
        servername: (req.socket as unknown as { servername?: string }).servername,
        cookie: req.headers.cookie,
        proxyAuthorization: req.headers['proxy-authorization'],
        path: req.url,
      }
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'https://elsewhere.example.test/next' })
        res.end()
        return
      }
      if (req.url === '/large') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(Buffer.alloc(10_000, 7))
        return
      }
      res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': 'session=leak' })
      res.end('pinned-ok')
    })
    mismatch = await listen(other, (_req, res) => res.end('should not be reached'))
    hang = await listen(good, () => undefined)
  })

  afterAll(async () => {
    for (const { server } of [main, mismatch, hang]) {
      server.closeAllConnections()
      await new Promise((done) => server.close(done))
    }
    rmSync(dir, { recursive: true, force: true })
  })

  it('dials the pinned address, verifies the cert for the URL host, strips cookies', async () => {
    const executor = createPinnedHttpsExecutor({ port: main.port, ca: good.cert })
    const result = await executor.execute(
      baseRequest({ headers: { cookie: 'ambient=1', 'x-plugin': 'yes' } })
    )
    expect(result).toMatchObject({ kind: 'response', status: 200, connectedAddress: '127.0.0.1' })
    if (result.kind !== 'response') return
    expect(Buffer.from(result.body).toString()).toBe('pinned-ok')
    expect(result.truncated).toBe(false)
    expect(result.headers['set-cookie']).toBeUndefined()
    expect(seen).toMatchObject({
      host: HOST,
      servername: HOST,
      cookie: undefined,
      path: '/resource?x=1',
    })
  })

  it('never dials anything but the given address (the hostname is never resolved)', async () => {
    const executor = createPinnedHttpsExecutor({ port: main.port, ca: good.cert })
    const before = main.connections()
    // The server listens on 127.0.0.1 only; 127.0.0.2 is a different address on the same host.
    await expect(executor.execute(baseRequest({ address: '127.0.0.2' }))).rejects.toThrow()
    expect(main.connections()).toBe(before)
  })

  it('refuses a certificate for another host, and an untrusted certificate', async () => {
    const wrongName = createPinnedHttpsExecutor({ port: mismatch.port, ca: other.cert })
    await expect(wrongName.execute(baseRequest())).rejects.toMatchObject({
      code: 'ERR_TLS_CERT_ALTNAME_INVALID',
    })
    const untrusted = createPinnedHttpsExecutor({ port: main.port })
    await expect(untrusted.execute(baseRequest())).rejects.toThrow()
  })

  it('returns a redirect instead of following it', async () => {
    const executor = createPinnedHttpsExecutor({ port: main.port, ca: good.cert })
    const before = main.connections()
    const result = await executor.execute(baseRequest({ url: `https://${HOST}/redirect` }))
    expect(result).toEqual({
      kind: 'redirect',
      connectedAddress: '127.0.0.1',
      status: 302,
      location: 'https://elsewhere.example.test/next',
    })
    expect(main.connections()).toBe(before + 1)
  })

  it('cuts the body at maximumResponseBytes and times out a silent server', async () => {
    const executor = createPinnedHttpsExecutor({ port: main.port, ca: good.cert })
    const capped = await executor.execute(
      baseRequest({ url: `https://${HOST}/large`, maximumResponseBytes: 100 })
    )
    expect(capped).toMatchObject({ kind: 'response', truncated: true })
    if (capped.kind === 'response') expect(capped.body.byteLength).toBe(100)

    const silent = createPinnedHttpsExecutor({ port: hang.port, ca: good.cert })
    const started = Date.now()
    await expect(silent.execute(baseRequest({ timeoutMs: 200 }))).rejects.toThrow(/timed out/u)
    expect(Date.now() - started).toBeLessThan(3_000)
  })
})

describe('DNS port and sites allowlist', () => {
  it('returns every address the resolver answers', async () => {
    const dns = createDnsResolutionPort(async () => [
      { address: '93.184.216.34' },
      { address: '2606:4700:4700::1111' },
    ])
    await expect(
      dns.resolve({ hostname: HOST, signal: new AbortController().signal })
    ).resolves.toEqual(['93.184.216.34', '2606:4700:4700::1111'])
  })

  it('matches listed hosts and their subdomains only', () => {
    const sites = sitesFromSettings({
      sites: ['Example.test.', 'api.other.test', 42, 'https://x.test/', 'localhost', ''],
    })
    expect(sites).toEqual(['example.test', 'api.other.test'])
    expect(hostAllowedBySites('example.test', sites)).toBe(true)
    expect(hostAllowedBySites('cdn.example.test', sites)).toBe(true)
    expect(hostAllowedBySites('evilexample.test', sites)).toBe(false)
    expect(hostAllowedBySites('other.test', sites)).toBe(false)
    expect(sitesFromSettings({})).toEqual([])
    expect(sitesFromSettings({ sites: 'example.test' })).toEqual([])
  })

  it('refuses an unlisted host at DNS and at execution, before the inner ports run', async () => {
    const calls: string[] = []
    const inner: NetworkBrokerPorts = {
      dns: {
        resolve: async ({ hostname }) => {
          calls.push(`dns:${hostname}`)
          return ['93.184.216.34']
        },
      },
      network: {
        execute: async (request) => {
          calls.push(`net:${request.url}`)
          return {
            kind: 'response',
            connectedAddress: request.address,
            status: 200,
            headers: {},
            body: new Uint8Array(),
            truncated: false,
          }
        },
      },
    }
    const ports = withSiteAllowlist(inner, ['example.test'])
    const signal = new AbortController().signal
    await expect(ports.dns.resolve({ hostname: 'evil.test', signal })).rejects.toBeInstanceOf(
      EgressHostNotAllowedError
    )
    await expect(
      ports.network.execute(baseRequest({ url: 'https://evil.test/x', address: '93.184.216.34' }))
    ).rejects.toMatchObject({ code: 'egress_host_not_allowed' })
    expect(calls).toEqual([])

    await ports.dns.resolve({ hostname: 'api.example.test', signal })
    expect(calls).toEqual(['dns:api.example.test'])

    const none = withSiteAllowlist(inner, [])
    await expect(none.dns.resolve({ hostname: 'example.test', signal })).rejects.toBeInstanceOf(
      EgressHostNotAllowedError
    )
  })
})
