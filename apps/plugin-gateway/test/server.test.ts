import { afterEach, describe, expect, it } from 'vitest'

import {
  assetPath,
  assetResolution,
  BUNDLE_SHA,
  ENTRY_BYTES,
  ENTRY_SHA,
  expectSecurityHeaders,
  OTHER_ORIGIN,
  OTHER_SHA,
  PRODUCT_ORIGIN,
  PUBLIC_ORIGIN,
  send,
  sendRaw,
  sessionResolution,
  SESSION_TOKEN,
  startGateway,
  type Harness,
} from './helpers'

let harness: Harness | null = null
const start = async (options: Parameters<typeof startGateway>[0] = {}): Promise<Harness> => {
  harness = await startGateway(options)
  return harness
}
afterEach(async () => {
  await harness?.close()
  harness = null
})

const bootstrap = (
  port: number,
  overrides: { headers?: Record<string, string>; body?: string; method?: string } = {}
) =>
  send(port, {
    method: overrides.method ?? 'POST',
    path: '/v1/ui-sessions/bootstrap',
    headers: {
      origin: PRODUCT_ORIGIN,
      authorization: `Bearer ${SESSION_TOKEN}`,
      'content-type': 'application/json',
      ...overrides.headers,
    },
    body: overrides.body ?? JSON.stringify({ bundle_sha256: BUNDLE_SHA }),
  })

describe('verified asset delivery', () => {
  it('serves a verified asset with the content hash, immutable caching and the asset CSP', async () => {
    const { port, authority } = await start()
    const response = await send(port, { path: assetPath() })
    expect(response.status).toBe(200)
    expect(response.body.equals(ENTRY_BYTES)).toBe(true)
    expect(response.headers['content-type']).toBe('text/html; charset=utf-8')
    expect(response.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    expect(response.headers.etag).toBe(`"sha256-${ENTRY_SHA}"`)
    expect(response.headers['repr-digest']).toBe(
      `sha-256=:${Buffer.from(ENTRY_SHA, 'hex').toString('base64')}:`
    )
    const csp = String(response.headers['content-security-policy'])
    expect(csp).toContain(`frame-ancestors ${PRODUCT_ORIGIN}`)
    expect(csp).toContain(`script-src ${PUBLIC_ORIGIN}`)
    expect(csp).toContain('sandbox allow-scripts')
    expect(csp).not.toContain('unsafe-inline')
    expect(csp).not.toContain('unsafe-eval')
    expect(response.headers['cross-origin-resource-policy']).toBe('cross-origin')
    expectSecurityHeaders(response)
    expect(authority.assetCalls).toEqual([{ bundleSha256: BUNDLE_SHA, assetPath: 'index.html' }])
  })

  it('answers HEAD with headers and no body', async () => {
    const { port } = await start()
    const response = await send(port, { method: 'HEAD', path: assetPath() })
    expect(response.status).toBe(200)
    expect(response.body.length).toBe(0)
    expect(response.headers['content-length']).toBe(String(ENTRY_BYTES.length))
  })

  it('ignores conditional and range requests rather than emitting 304 or 206', async () => {
    const { port } = await start()
    const response = await send(port, {
      path: assetPath(),
      headers: { 'if-none-match': `"sha256-${ENTRY_SHA}"`, range: 'bytes=0-3' },
    })
    expect(response.status).toBe(200)
    expect(response.body.equals(ENTRY_BYTES)).toBe(true)
  })

  it('never sets a cookie and ignores an inbound one', async () => {
    const { port } = await start()
    const response = await send(port, { path: assetPath(), headers: { cookie: 'sara_session=x' } })
    expect(response.status).toBe(200)
    expect(response.headers['set-cookie']).toBeUndefined()
  })
})

describe('ADR-016 hash chain fails closed on every pairwise inequality', () => {
  it('refuses when the publication hash differs from the URL hash', async () => {
    const h = await start()
    h.authority.assetResult = {
      outcome: 'allow',
      value: assetResolution({ publication: { bundle_sha256: OTHER_SHA } }),
    }
    const response = await send(h.port, { path: assetPath() })
    expect(response.status).toBe(502)
    expect(response.body.includes(ENTRY_BYTES)).toBe(false)
    expect(response.headers['cache-control']).toBe('no-store')
    expectSecurityHeaders(response)
  })

  it('refuses when the registered release hash differs from the publication and URL hash', async () => {
    const h = await start()
    h.authority.assetResult = {
      outcome: 'allow',
      value: assetResolution({ publication: { release_bundle_sha256: OTHER_SHA } }),
    }
    expect((await send(h.port, { path: assetPath() })).status).toBe(502)
  })

  it('refuses when publication and release agree with each other but not with the URL', async () => {
    const h = await start()
    h.authority.assetResult = {
      outcome: 'allow',
      value: assetResolution({
        publication: { bundle_sha256: OTHER_SHA, release_bundle_sha256: OTHER_SHA },
      }),
    }
    expect((await send(h.port, { path: assetPath() })).status).toBe(502)
  })

  it('refuses when the authority describes a different asset path', async () => {
    const h = await start()
    h.authority.assetResult = {
      outcome: 'allow',
      value: assetResolution({ asset: { path: 'other.html' } }),
    }
    expect((await send(h.port, { path: assetPath() })).status).toBe(502)
  })

  it('refuses when the stored bytes do not hash to the manifest hash', async () => {
    const h = await start()
    h.assets.blobs.set(ENTRY_SHA, Buffer.from('<script>tampered()</script>'))
    const response = await send(h.port, { path: assetPath() })
    expect(response.status).toBe(502)
    expect(response.body.toString()).not.toContain('tampered')
    expect(h.gateway.metrics.render()).toContain(
      'plugin_gateway_hash_invariant_violations_total{stage="content"} 1'
    )
  })

  it('refuses when the byte length differs from the manifest even if the hash is claimed', async () => {
    const h = await start()
    h.authority.assetResult = {
      outcome: 'allow',
      value: assetResolution({ asset: { byte_length: ENTRY_BYTES.length + 1 } }),
    }
    expect((await send(h.port, { path: assetPath() })).status).toBe(502)
  })

  it('refuses when the store has no blob for the manifest hash', async () => {
    const h = await start()
    h.assets.blobs.clear()
    expect((await send(h.port, { path: assetPath() })).status).toBe(404)
  })

  it('refuses a client-selected hash the authority does not publish', async () => {
    const h = await start()
    h.authority.assetResult = { outcome: 'deny' }
    const response = await send(h.port, { path: assetPath(OTHER_SHA) })
    expect(response.status).toBe(404)
    expect(JSON.parse(response.body.toString())).toEqual({ error: 'not_found' })
  })

  it('fails closed with 503 when the authority is unavailable', async () => {
    const h = await start()
    h.authority.assetResult = { outcome: 'unavailable' }
    const response = await send(h.port, { path: assetPath() })
    expect(response.status).toBe(503)
    expectSecurityHeaders(response)
  })

  it('refuses an oversize asset before reading it', async () => {
    const h = await start({ env: { PLUGIN_GATEWAY_MAX_ASSET_BYTES: '10' } })
    expect((await send(h.port, { path: assetPath() })).status).toBe(502)
  })
})

describe('CORS under the opaque sandbox origin', () => {
  it('grants Origin: null for a content-addressed asset GET, never with credentials', async () => {
    const { port } = await start()
    const response = await send(port, { path: assetPath(), headers: { origin: 'null' } })
    expect(response.status).toBe(200)
    expect(response.headers['access-control-allow-origin']).toBe('null')
    expect(response.headers['access-control-allow-credentials']).toBeUndefined()
    expect(response.headers.vary).toBe('Origin')
  })

  it('grants no CORS to any real origin on assets', async () => {
    const { port } = await start()
    for (const origin of [PRODUCT_ORIGIN, OTHER_ORIGIN, PUBLIC_ORIGIN]) {
      const response = await send(port, { path: assetPath(), headers: { origin } })
      expect(response.headers['access-control-allow-origin']).toBeUndefined()
    }
  })

  it('refuses an asset request that carries an Authorization credential', async () => {
    const { port, authority } = await start()
    const response = await send(port, {
      path: assetPath(),
      headers: { origin: 'null', authorization: `Bearer ${SESSION_TOKEN}` },
    })
    expect(response.status).toBe(400)
    expect(authority.assetCalls).toHaveLength(0)
  })

  it('never grants Origin: null on the session endpoint', async () => {
    const { port, authority } = await start()
    const response = await bootstrap(port, { headers: { origin: 'null' } })
    expect(response.status).toBe(403)
    expect(response.headers['access-control-allow-origin']).toBeUndefined()
    expect(authority.sessionCalls).toHaveLength(0)
    const preflight = await send(port, {
      method: 'OPTIONS',
      path: '/v1/ui-sessions/bootstrap',
      headers: { origin: 'null', 'access-control-request-method': 'POST' },
    })
    expect(preflight.status).toBe(403)
    expect(preflight.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('answers a product-origin preflight exactly, without credentials', async () => {
    const { port } = await start()
    const response = await send(port, {
      method: 'OPTIONS',
      path: '/v1/ui-sessions/bootstrap',
      headers: {
        origin: PRODUCT_ORIGIN,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, content-type',
      },
    })
    expect(response.status).toBe(204)
    expect(response.headers['access-control-allow-origin']).toBe(PRODUCT_ORIGIN)
    expect(response.headers['access-control-allow-methods']).toBe('POST')
    expect(response.headers['access-control-allow-credentials']).toBeUndefined()
    expectSecurityHeaders(response)
  })

  it('refuses a preflight asking for other methods or headers', async () => {
    const { port } = await start()
    const variants: Array<Record<string, string>> = [
      { 'access-control-request-method': 'PUT' },
      { 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-custom' },
      { 'access-control-request-method': 'POST', 'access-control-request-headers': 'cookie' },
    ]
    for (const headers of variants) {
      const response = await send(port, {
        method: 'OPTIONS',
        path: '/v1/ui-sessions/bootstrap',
        headers: { origin: PRODUCT_ORIGIN, ...headers },
      })
      expect(response.status).toBe(403)
    }
  })
})

describe('UI session bootstrap', () => {
  it('confirms an active session bound to the requested publication hash', async () => {
    const { port, authority, logger } = await start()
    const response = await bootstrap(port)
    expect(response.status).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.headers['access-control-allow-origin']).toBe(PRODUCT_ORIGIN)
    expect(JSON.parse(response.body.toString())).toEqual({
      session_id: '44444444-4444-4444-8444-444444444444',
      installation_id: '22222222-2222-4222-8222-222222222222',
      publication_id: '11111111-1111-4111-8111-111111111111',
      immutable_release_id: '33333333-3333-4333-8333-333333333333',
      release_epoch: 4,
      bundle_sha256: BUNDLE_SHA,
      asset_url: `${PUBLIC_ORIGIN}/sha256/${BUNDLE_SHA}/index.html`,
      expires_at: '2026-09-25T09:03:00.000Z',
    })
    expect(authority.sessionCalls).toEqual([
      { sessionToken: SESSION_TOKEN, bundleSha256: BUNDLE_SHA },
    ])
    expect(logger.lines.join('\n')).not.toContain(SESSION_TOKEN)
    expectSecurityHeaders(response)
  })

  it.each([
    ['missing', undefined],
    ['not bearer', `Basic ${SESSION_TOKEN}`],
    ['too short', 'Bearer abc'],
    ['with spaces', `Bearer ${SESSION_TOKEN} extra`],
  ])('answers 401 for a %s credential without consulting Core', async (_label, value) => {
    const { port, authority } = await start()
    const headers: Record<string, string> = value === undefined ? {} : { authorization: value }
    const response = await send(port, {
      method: 'POST',
      path: '/v1/ui-sessions/bootstrap',
      headers: { origin: PRODUCT_ORIGIN, 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ bundle_sha256: BUNDLE_SHA }),
    })
    expect(response.status).toBe(401)
    expect(response.headers['www-authenticate']).toBe('Bearer')
    expect(authority.sessionCalls).toHaveLength(0)
  })

  const refusals: Array<[string, Parameters<typeof sessionResolution>[0]]> = [
    ['revoked', { session: { revoked_at: '2026-09-25T08:59:00.000Z', revocation_reason: 'x' } }],
    [
      'expired',
      {
        session: { issued_at: '2026-09-25T08:50:00.000Z', expires_at: '2026-09-25T08:55:00.000Z' },
      },
    ],
    [
      'not yet issued',
      {
        session: { issued_at: '2026-09-25T09:01:00.000Z', expires_at: '2026-09-25T09:05:00.000Z' },
      },
    ],
    [
      'for another gateway',
      {
        session: {
          gateway_origin: 'https://other-gateway.test',
          asset_url: `https://other-gateway.test/sha256/${BUNDLE_SHA}/index.html`,
        },
      },
    ],
    ['for another product origin', { session: { product_origin: 'https://other-app.test' } }],
    [
      'bound to another hash',
      { session: { asset_url: `${PUBLIC_ORIGIN}/sha256/${OTHER_SHA}/index.html` } },
    ],
    ['on a stale publication', { publication: { bundle_sha256: OTHER_SHA } }],
    ['on an unregistered release hash', { publication: { release_bundle_sha256: OTHER_SHA } }],
    [
      'for another installation',
      { publication: { installation_id: '99999999-9999-4999-8999-999999999999' } },
    ],
    [
      'for another release',
      { publication: { immutable_release_id: '99999999-9999-4999-8999-999999999999' } },
    ],
    ['from an older release epoch', { publication: { release_epoch: 5 } }],
  ]

  it.each(refusals)(
    'answers 403 for a session %s, with no reason detail',
    async (_label, overrides) => {
      const h = await start()
      h.authority.sessionResult = { outcome: 'allow', value: sessionResolution(overrides) }
      const response = await bootstrap(h.port)
      expect(response.status).toBe(403)
      expect(JSON.parse(response.body.toString())).toEqual({ error: 'forbidden' })
      expectSecurityHeaders(response)
    }
  )

  it('answers 403 when Core denies (unknown, expired or revoked token), identically', async () => {
    const h = await start()
    h.authority.sessionResult = { outcome: 'deny' }
    const response = await bootstrap(h.port)
    expect(response.status).toBe(403)
    expect(JSON.parse(response.body.toString())).toEqual({ error: 'forbidden' })
  })

  it('answers 503 when Core is unavailable', async () => {
    const h = await start()
    h.authority.sessionResult = { outcome: 'unavailable' }
    expect((await bootstrap(h.port)).status).toBe(503)
  })

  it('refuses a request from an origin outside the product allowlist', async () => {
    const { port, authority } = await start()
    const response = await bootstrap(port, { headers: { origin: OTHER_ORIGIN } })
    expect(response.status).toBe(403)
    expect(response.headers['access-control-allow-origin']).toBeUndefined()
    expect(authority.sessionCalls).toHaveLength(0)
  })

  it.each([
    ['not json', 'bundle_sha256=abc'],
    ['an array', '[]'],
    ['an extra key', JSON.stringify({ bundle_sha256: BUNDLE_SHA, version: 2 })],
    ['a bad hash', JSON.stringify({ bundle_sha256: 'ABC' })],
  ])('answers 400 for a body that is %s', async (_label, body) => {
    const { port } = await start()
    expect((await bootstrap(port, { body })).status).toBe(400)
  })

  it('answers 415 for a non-JSON content type', async () => {
    const { port } = await start()
    expect((await bootstrap(port, { headers: { 'content-type': 'text/plain' } })).status).toBe(415)
  })
})

describe('method allowlist and routing', () => {
  it.each(['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'TRACE'])(
    'refuses %s on assets with 405',
    async (method) => {
      const { port, authority } = await start()
      const response = await send(port, { method, path: assetPath() })
      expect(response.status).toBe(405)
      expect(response.headers.allow).toBe('GET, HEAD')
      expectSecurityHeaders(response)
      expect(authority.assetCalls).toHaveLength(0)
    }
  )

  it.each(['GET', 'PUT', 'DELETE'])(
    'refuses %s on the session endpoint with 405',
    async (method) => {
      const { port } = await start()
      const response = await send(port, { method, path: '/v1/ui-sessions/bootstrap' })
      expect(response.status).toBe(405)
      expect(response.headers.allow).toBe('POST, OPTIONS')
    }
  )

  it.each([
    '/',
    '/index.html',
    '/admin',
    '/v1/ui-sessions',
    '/sha256/abc/index.html',
    '/api/plugins',
  ])('answers %s with 404 and never redirects', async (path) => {
    const { port } = await start()
    const response = await send(port, { path })
    expect(response.status).toBe(404)
    expect(response.headers.location).toBeUndefined()
    expectSecurityHeaders(response)
  })

  it('does not redirect a directory-shaped asset URL', async () => {
    const { port } = await start()
    const response = await send(port, { path: `/sha256/${BUNDLE_SHA}` })
    expect(response.status).toBe(404)
    expect(response.headers.location).toBeUndefined()
  })

  it('refuses unlisted asset types without consulting Core', async () => {
    const { port, authority } = await start()
    expect((await send(port, { path: assetPath(BUNDLE_SHA, 'backend/index.ts') })).status).toBe(404)
    expect(authority.assetCalls).toHaveLength(0)
  })

  it('refuses requests addressed to another host (DNS rebinding) with 421', async () => {
    const { port, authority } = await start()
    for (const host of ['evil.example.test', `127.0.0.1:${port}`, 'plugins.sara.test.evil.test']) {
      const response = await send(port, { path: assetPath(), headers: { host } })
      expect(response.status).toBe(421)
      expectSecurityHeaders(response)
    }
    expect(authority.assetCalls).toHaveLength(0)
  })

  it('closes CONNECT tunnels and protocol upgrades', async () => {
    const { port } = await start()
    const connect = await sendRaw(
      port,
      'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n'
    )
    expect(connect.status).toBe(0)
    const upgrade = await sendRaw(
      port,
      `GET ${assetPath()} HTTP/1.1\r\nHost: plugins.sara.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`
    )
    expect(upgrade.status).toBe(0)
  })
})

describe('path traversal and encoding over the wire', () => {
  const prefix = `/sha256/${BUNDLE_SHA}/`
  it.each([
    `${prefix}../index.html`,
    `${prefix}%2e%2e/index.html`,
    `${prefix}%2e%2e%2findex.html`,
    `${prefix}assets%2Fapp.js`,
    `${prefix}assets%5Capp.js`,
    `${prefix}assets\\app.js`,
    `${prefix}index.html%00`,
    `${prefix}%252e%252e%252findex.html`,
    `${prefix}index.html?x=1`,
    `${prefix}.env`,
    `/sha256/${BUNDLE_SHA}/..%2f..%2fetc/passwd`,
  ])('refuses %j with 400 before any authority call', async (target) => {
    const { port, authority } = await start()
    const response = await sendRaw(
      port,
      `GET ${target} HTTP/1.1\r\nHost: plugins.sara.test\r\n\r\n`
    )
    expect(response.status).toBe(400)
    expect(String(response.headers['content-security-policy'])).toContain("default-src 'none'")
    expect(authority.assetCalls).toHaveLength(0)
  })

  it('refuses an absolute-form request target', async () => {
    const { port, authority } = await start()
    const response = await sendRaw(
      port,
      `GET http://plugins.sara.test${assetPath()} HTTP/1.1\r\nHost: plugins.sara.test\r\n\r\n`
    )
    expect(response.status).toBe(400)
    expect(authority.assetCalls).toHaveLength(0)
  })

  it('refuses an overlong target with 414', async () => {
    const { port } = await start()
    const response = await send(port, { path: `/sha256/${BUNDLE_SHA}/${'a'.repeat(1100)}.js` })
    expect(response.status).toBe(414)
    expectSecurityHeaders(response)
  })
})

describe('header, body and rate limits', () => {
  it('refuses too many headers with 431', async () => {
    const { port } = await start({ env: { PLUGIN_GATEWAY_MAX_HEADER_COUNT: '10' } })
    const headers: Record<string, string> = {}
    for (let index = 0; index < 12; index += 1) headers[`x-extra-${index}`] = 'v'
    const response = await send(port, { path: assetPath(), headers })
    expect(response.status).toBe(431)
    expectSecurityHeaders(response)
  })

  it('refuses oversize headers with 431 and still sends the security headers', async () => {
    const { port } = await start({ env: { PLUGIN_GATEWAY_MAX_HEADER_BYTES: '1024' } })
    const response = await sendRaw(
      port,
      `GET ${assetPath()} HTTP/1.1\r\nHost: plugins.sara.test\r\nX-Big: ${'a'.repeat(4000)}\r\n\r\n`
    )
    expect(response.status).toBe(431)
    expect(String(response.headers['content-security-policy'])).toContain("frame-ancestors 'none'")
    expect(response.headers['x-content-type-options']).toBe('nosniff')
  })

  it('refuses duplicated singleton headers', async () => {
    const { port } = await start()
    const response = await sendRaw(
      port,
      `GET ${assetPath()} HTTP/1.1\r\nHost: plugins.sara.test\r\nHost: evil.example.test\r\n\r\n`
    )
    expect(response.status).toBe(400)
  })

  it('refuses a request body on an asset GET', async () => {
    const { port, authority } = await start()
    const response = await send(port, {
      path: assetPath(),
      headers: { 'content-length': '1' },
      body: 'x',
    })
    expect(response.status).toBe(400)
    const chunked = await sendRaw(
      port,
      `GET ${assetPath()} HTTP/1.1\r\nHost: plugins.sara.test\r\nTransfer-Encoding: chunked\r\n\r\n1\r\nx\r\n0\r\n\r\n`
    )
    expect(chunked.status).toBe(400)
    expect(authority.assetCalls).toHaveLength(0)
  })

  it('refuses an oversize session body with 413 before consulting Core', async () => {
    const { port, authority } = await start({ env: { PLUGIN_GATEWAY_MAX_BODY_BYTES: '128' } })
    const response = await bootstrap(port, {
      body: JSON.stringify({ bundle_sha256: BUNDLE_SHA, pad: 'x'.repeat(500) }),
    })
    expect(response.status).toBe(413)
    expectSecurityHeaders(response)
    expect(authority.sessionCalls).toHaveLength(0)
  })

  it('rate-limits per client key with 429 and Retry-After', async () => {
    const { port } = await start({
      env: { PLUGIN_GATEWAY_RATE_LIMIT_BURST: '3', PLUGIN_GATEWAY_RATE_LIMIT_PER_SECOND: '1' },
    })
    const statuses: number[] = []
    for (let index = 0; index < 4; index += 1) {
      statuses.push((await send(port, { path: assetPath() })).status)
    }
    expect(statuses).toEqual([200, 200, 200, 429])
    const limited = await send(port, { path: assetPath() })
    expect(limited.headers['retry-after']).toBe('1')
    expectSecurityHeaders(limited)
    // A different forwarded client (behind the loopback proxy) has its own bucket.
    const other = await send(port, {
      path: assetPath(),
      headers: { 'x-forwarded-for': '203.0.113.9' },
    })
    expect(other.status).toBe(200)
  })

  it('keys a proxied client by the rightmost forwarded address and refuses a malformed one', async () => {
    const { port } = await start({
      env: { PLUGIN_GATEWAY_RATE_LIMIT_BURST: '1', PLUGIN_GATEWAY_RATE_LIMIT_PER_SECOND: '1' },
    })
    const first = await send(port, {
      path: assetPath(),
      headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.7' },
    })
    expect(first.status).toBe(200)
    // Spoofing the leftmost entry does not buy a fresh bucket.
    const spoofed = await send(port, {
      path: assetPath(),
      headers: { 'x-forwarded-for': '198.51.100.2, 203.0.113.7' },
    })
    expect(spoofed.status).toBe(429)
    const malformed = await send(port, {
      path: assetPath(),
      headers: { 'x-forwarded-for': 'not-an-ip' },
    })
    expect(malformed.status).toBe(400)
  })
})

describe('loopback-only operations endpoints', () => {
  it('answers health, readiness and metrics for a direct loopback peer', async () => {
    const { port } = await start()
    const health = await send(port, { path: '/healthz', headers: { host: `127.0.0.1:${port}` } })
    expect(health.status).toBe(200)
    expectSecurityHeaders(health)
    expect((await send(port, { path: '/readyz' })).status).toBe(200)
    const metrics = await send(port, { path: '/metrics' })
    expect(metrics.status).toBe(200)
    expect(metrics.body.toString()).toContain('plugin_gateway_draining 0')
  })

  it.each(['/healthz', '/readyz', '/metrics'])(
    'refuses %s with 404 when the request was forwarded by a proxy',
    async (path) => {
      const { port } = await start()
      for (const header of ['x-forwarded-for', 'forwarded', 'x-real-ip', 'via']) {
        const value =
          header === 'forwarded'
            ? 'for=203.0.113.1'
            : header === 'via'
              ? '1.1 caddy'
              : '203.0.113.1'
        const response = await send(port, { path, headers: { [header]: value } })
        expect(response.status).toBe(404)
        expectSecurityHeaders(response)
      }
    }
  )

  it.each(['/healthz', '/readyz', '/metrics'])(
    'refuses %s with 404 for a non-loopback peer',
    async (path) => {
      const { port } = await start({ peerAddress: () => '203.0.113.50' })
      const response = await send(port, { path })
      expect(response.status).toBe(404)
    }
  )

  it('reports not ready when the asset store is unusable', async () => {
    const h = await start()
    h.assets.isReady = false
    expect((await send(h.port, { path: '/readyz' })).status).toBe(503)
  })
})

describe('frame shell', () => {
  it('serves the shell and its script with the asset CSP, without consulting Core', async () => {
    const { port, authority } = await start()
    const html = await send(port, { path: '/v1/ui-frame' })
    expect(html.status).toBe(200)
    expect(html.headers['content-type']).toBe('text/html; charset=utf-8')
    expect(html.headers['content-security-policy']).toContain(`frame-ancestors ${PRODUCT_ORIGIN}`)
    expect(html.headers['content-security-policy']).toContain('sandbox allow-scripts')
    expect(html.headers['content-security-policy']).toContain("connect-src 'none'")
    expect(html.body.toString('utf8')).toContain('src="/v1/ui-frame.mjs"')

    const script = await send(port, { path: '/v1/ui-frame.mjs', headers: { origin: 'null' } })
    expect(script.status).toBe(200)
    expect(script.headers['content-type']).toBe('text/javascript; charset=utf-8')
    expect(script.headers['access-control-allow-origin']).toBe('null')
    expect(script.body.toString('utf8')).toContain('SARA_PLUGIN_UI_READY')
    expect(authority.assetCalls).toHaveLength(0)
    expect(authority.sessionCalls).toHaveLength(0)
  })

  it('grants no CORS to a real origin and refuses other methods and credentials', async () => {
    const { port } = await start()
    const fromProduct = await send(port, {
      path: '/v1/ui-frame.mjs',
      headers: { origin: PRODUCT_ORIGIN },
    })
    expect(fromProduct.headers['access-control-allow-origin']).toBeUndefined()
    expect((await send(port, { method: 'POST', path: '/v1/ui-frame' })).status).toBe(405)
    expect(
      (
        await send(port, {
          path: '/v1/ui-frame',
          headers: { authorization: `Bearer ${SESSION_TOKEN}` },
        })
      ).status
    ).toBe(400)
  })
})
