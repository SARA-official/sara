import http from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'

import { afterEach, describe, expect, it } from 'vitest'

import { EgressPolicy, isPublicNetworkAddress } from '../src/egress-policy'
import { startEgressProxy, type EgressProxyHandle } from '../src/egress-proxy'

/**
 * Verdicts of `isPublicNetworkAddress` in apps/plugin-runner/src/brokers/network-policy.ts on this
 * corpus, recorded from that implementation (it may not be imported here: plugin-runner internals
 * are closed by the Plugin Platform boundary). The runner's copy must agree address for address.
 */
const PLUGIN_RUNNER_VERDICTS: Record<string, boolean> = {
  '8.8.8.8': true,
  '1.1.1.1': true,
  '127.0.0.1': false,
  '127.1.2.3': false,
  '10.0.0.1': false,
  '172.16.0.1': false,
  '172.31.255.255': false,
  '172.32.0.1': true,
  '192.168.1.1': false,
  '169.254.169.254': false,
  '100.64.0.1': false,
  '0.0.0.0': false,
  '224.0.0.1': false,
  '::1': false,
  '::': false,
  'fe80::1': false,
  'fc00::1': false,
  '::ffff:127.0.0.1': false,
  '2001:db8::1': false,
  '2606:4700:4700::1111': true,
  '2a00:1450:4001:80b::200e': true,
}

const table = (entries: Record<string, string[]>) => {
  const calls: string[] = []
  const lookup = async (hostname: string) => {
    calls.push(hostname)
    const answers = entries[hostname]
    if (!answers) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
    return answers.map((address) => ({ address, family: net.isIP(address) }))
  }
  return { lookup, calls }
}

describe('egress address classification', () => {
  it('matches the plugin-runner network policy verdict on the shared corpus', () => {
    for (const [address, expected] of Object.entries(PLUGIN_RUNNER_VERDICTS)) {
      expect([address, isPublicNetworkAddress(address)]).toEqual([address, expected])
    }
  })

  it('denies loopback, RFC1918, link-local metadata and IPv6 local ranges', () => {
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '172.20.0.5',
      '192.168.0.10',
      '169.254.169.254',
      '::1',
      'fe80::1',
      'fd00::5',
    ]) {
      expect(isPublicNetworkAddress(address)).toBe(false)
    }
    expect(isPublicNetworkAddress('93.184.215.14')).toBe(true)
  })
})

describe('EgressPolicy.decide', () => {
  const policy = (entries: Record<string, string[]>, local: string[] = []) => {
    const dns = table(entries)
    return {
      dns,
      policy: new EgressPolicy({ lookup: dns.lookup, localAddresses: () => new Set(local) }),
    }
  }

  it('denies private literal IPs and the metadata address', async () => {
    const { policy: p } = policy({})
    for (const host of ['127.0.0.1', '10.0.0.8', '169.254.169.254', '[::1]', '192.168.178.1']) {
      const decision = await p.decide(host)
      expect(decision.ok, host).toBe(false)
    }
  })

  it('denies localhost-style hostnames without resolving them', async () => {
    const { policy: p, dns } = policy({ localhost: ['8.8.8.8'] })
    expect((await p.decide('localhost')).ok).toBe(false)
    expect((await p.decide('db.internal')).ok).toBe(false)
    expect((await p.decide('printer.local')).ok).toBe(false)
    expect(dns.calls).toEqual([])
  })

  it('denies a hostname whose answer contains ANY private address (DNS rebinding setup)', async () => {
    const { policy: p } = policy({ 'rebind.example': ['93.184.215.14', '127.0.0.1'] })
    const decision = await p.decide('rebind.example')
    expect(decision).toMatchObject({ ok: false, reason: 'non_public_address' })
  })

  it('denies IPv4-mapped IPv6 loopback answers', async () => {
    const { policy: p } = policy({ 'mapped.example': ['::ffff:127.0.0.1'] })
    expect((await p.decide('mapped.example')).ok).toBe(false)
  })

  it("denies this host's own public interface addresses (Core/Supabase ports via public IP)", async () => {
    const { policy: p } = policy({ 'self.example': ['203.0.114.10'] }, ['203.0.114.10'])
    expect(await p.decide('self.example')).toMatchObject({
      ok: false,
      reason: 'local_host_address',
    })
  })

  it('pins the validated address for a public hostname', async () => {
    const { policy: p } = policy({ 'example.org': ['93.184.215.14'] })
    expect(await p.decide('example.org')).toMatchObject({
      ok: true,
      address: '93.184.215.14',
      family: 4,
    })
  })

  it('honours the optional hostname blocklist setting and is off by default', async () => {
    const dns = table({ 'ads.example.org': ['93.184.215.14'] })
    const off = new EgressPolicy({ lookup: dns.lookup, localAddresses: () => new Set() })
    expect((await off.decide('ads.example.org')).ok).toBe(true)
    const on = new EgressPolicy({
      lookup: dns.lookup,
      localAddresses: () => new Set(),
      blockedHostnames: ['example.org'],
    })
    expect(await on.decide('ads.example.org')).toMatchObject({ reason: 'blocked_by_setting' })
  })
})

describe('egress proxy', () => {
  let proxy: EgressProxyHandle | null = null
  let fixture: http.Server | null = null
  let tcpFixture: net.Server | null = null

  afterEach(async () => {
    await proxy?.close()
    proxy = null
    await new Promise<void>((resolve) => (fixture ? fixture.close(() => resolve()) : resolve()))
    fixture = null
    await new Promise<void>((resolve) =>
      tcpFixture ? tcpFixture.close(() => resolve()) : resolve()
    )
    tcpFixture = null
  })

  /**
   * Test policy: 127.0.0.1 plays the role of "a public address" so a local fixture can stand in
   * for a public site; every other private address keeps its real verdict.
   */
  const testPolicy = (entries: Record<string, string[]>) => {
    const dns = table(entries)
    return {
      dns,
      policy: new EgressPolicy({
        lookup: dns.lookup,
        localAddresses: () => new Set(),
        isAllowedAddress: (address) => address === '127.0.0.1' || isPublicNetworkAddress(address),
      }),
    }
  }

  const startFixture = async (handler: http.RequestListener): Promise<number> => {
    fixture = http.createServer(handler)
    await new Promise<void>((resolve) => fixture!.listen(0, '127.0.0.1', () => resolve()))
    return (fixture.address() as AddressInfo).port
  }

  const auth = (handle: EgressProxyHandle) =>
    `Basic ${Buffer.from(`${handle.username}:${handle.password}`).toString('base64')}`

  const proxyGet = (
    handle: EgressProxyHandle,
    target: string,
    withAuth = true
  ): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> =>
    new Promise((resolve, reject) => {
      const proxyUrl = new URL(handle.server)
      const req = http.request(
        {
          host: proxyUrl.hostname,
          port: Number(proxyUrl.port),
          method: 'GET',
          path: target,
          headers: {
            host: new URL(target).host,
            ...(withAuth ? { 'proxy-authorization': auth(handle) } : {}),
          },
        },
        (res) => {
          let body = ''
          res.on('data', (chunk) => (body += chunk))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
        }
      )
      req.on('error', reject)
      req.end()
    })

  const rawProxyExchange = (handle: EgressProxyHandle, request: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const proxyUrl = new URL(handle.server)
      const socket = net.connect(Number(proxyUrl.port), proxyUrl.hostname, () => {
        socket.write(request)
      })
      let data = ''
      socket.on('data', (chunk) => {
        data += chunk.toString('utf8')
        if (data.includes('\r\n\r\n')) {
          socket.destroy()
          resolve(data)
        }
      })
      socket.on('error', reject)
      socket.on('close', () => resolve(data))
    })

  it('rejects requests without the per-session proxy credentials', async () => {
    const { policy } = testPolicy({})
    proxy = await startEgressProxy(policy)
    const response = await proxyGet(proxy, 'http://site.example/', false)
    expect(response.status).toBe(407)
  })

  it('forwards an allowed request to the pinned address and resolves DNS exactly once', async () => {
    const port = await startFixture((_req, res) => res.end('hello from fixture'))
    const { policy, dns } = testPolicy({ 'site.example': ['127.0.0.1'] })
    proxy = await startEgressProxy(policy)
    const response = await proxyGet(proxy, `http://site.example:${port}/`)
    expect(response.status).toBe(200)
    expect(response.body).toBe('hello from fixture')
    expect(dns.calls).toEqual(['site.example'])
  })

  it('blocks a private destination over plain HTTP', async () => {
    const { policy } = testPolicy({ 'intranet.example': ['10.0.0.7'] })
    proxy = await startEgressProxy(policy)
    const response = await proxyGet(proxy, 'http://intranet.example/')
    expect(response.status).toBe(403)
    expect(proxy.events).toContainEqual(
      expect.objectContaining({ allowed: false, reason: 'non_public_address' })
    )
  })

  it('re-checks every redirect hop: a redirect to a private address is refused', async () => {
    const port = await startFixture((_req, res) => {
      res.writeHead(302, { location: 'http://metadata-ish.example/latest/meta-data' })
      res.end()
    })
    const { policy } = testPolicy({
      'public.example': ['127.0.0.1'],
      'metadata-ish.example': ['169.254.169.254'],
    })
    proxy = await startEgressProxy(policy)
    const first = await proxyGet(proxy, `http://public.example:${port}/`)
    expect(first.status).toBe(302)
    const second = await proxyGet(proxy, first.headers.location as string)
    expect(second.status).toBe(403)
  })

  it('blocks CONNECT (HTTPS / WebSocket tunnels) to private addresses', async () => {
    const { policy } = testPolicy({ 'ws-internal.example': ['192.168.1.20'] })
    proxy = await startEgressProxy(policy)
    const reply = await rawProxyExchange(
      proxy,
      `CONNECT ws-internal.example:443 HTTP/1.1\r\nhost: ws-internal.example:443\r\nproxy-authorization: ${auth(proxy)}\r\n\r\n`
    )
    expect(reply).toMatch(/^HTTP\/1\.1 403/)
  })

  it('blocks a plain ws:// upgrade to a private address', async () => {
    const { policy } = testPolicy({ 'ws-internal.example': ['172.16.4.4'] })
    proxy = await startEgressProxy(policy)
    const reply = await rawProxyExchange(
      proxy,
      `GET ws://ws-internal.example/socket HTTP/1.1\r\nhost: ws-internal.example\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\nproxy-authorization: ${auth(proxy)}\r\n\r\n`
    )
    expect(reply).toMatch(/^HTTP\/1\.1 403/)
    expect(proxy.events).toContainEqual(
      expect.objectContaining({ kind: 'upgrade', allowed: false })
    )
  })

  it('tunnels an allowed CONNECT to the pinned address', async () => {
    tcpFixture = net.createServer((socket) => socket.end('tunnel-ok'))
    await new Promise<void>((resolve) => tcpFixture!.listen(0, '127.0.0.1', () => resolve()))
    const port = (tcpFixture.address() as AddressInfo).port
    const { policy } = testPolicy({ 'secure.example': ['127.0.0.1'] })
    proxy = await startEgressProxy(policy)
    const reply = await rawProxyExchange(
      proxy,
      `CONNECT secure.example:${port} HTTP/1.1\r\nhost: secure.example:${port}\r\nproxy-authorization: ${auth(proxy)}\r\n\r\n`
    )
    expect(reply).toMatch(/^HTTP\/1\.1 200/)
  })
})
