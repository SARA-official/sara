import { randomBytes } from 'node:crypto'
import { Writable } from 'node:stream'

import Fastify from 'fastify'
import { describe, expect, it } from 'vitest'

import { HASH, OTHER_KEY, buildService, issueToken } from '../plugins/gateway/__tests__/fixtures'
import {
  PLUGIN_GATEWAY_CORE_TOKEN_ENV,
  describeMissing,
  readPluginGatewayCoreConfig,
  sha256OfServiceToken,
} from '../plugins/gateway/config'
import {
  admitsInternalGatewayRequest,
  checkServiceCredential,
  isForwardingHeaderName,
} from '../plugins/gateway/internal-guard'
import type { PluginGatewayResolutionService } from '../plugins/gateway'
import {
  ASSET_RESOLUTION_ROUTE,
  SESSION_RESOLUTION_ROUTE,
  pluginGatewayInternalRoutes,
} from './plugins-gateway-internal'

const FORWARDING_HEADERS = [
  ['forwarded', 'for=203.0.113.9'],
  ['x-forwarded-for', '203.0.113.9'],
  ['x-forwarded-host', 'dev.hosted-sara.example'],
  ['x-forwarded-proto', 'https'],
  ['x-forwarded-port', '443'],
  ['x-forwarded-prefix', '/x'],
  ['x-real-ip', '203.0.113.9'],
  ['via', '1.1 caddy'],
] as const

// In-memory only: a fresh random credential per test run, never a provisioned value.
const SERVICE_TOKEN = randomBytes(32).toString('base64url')
const WRONG_TOKEN = randomBytes(32).toString('base64url')
const AUTH = { authorization: `Bearer ${SERVICE_TOKEN}` } as const

async function buildApp(
  service: PluginGatewayResolutionService = buildService().service,
  serviceTokenSha256: Buffer | null = sha256OfServiceToken(SERVICE_TOKEN)
) {
  const lines: string[] = []
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      lines.push(String(chunk))
      callback()
    },
  })
  const app = Fastify({ logger: { level: 'trace', stream } })
  await app.register(pluginGatewayInternalRoutes, { service, serviceTokenSha256 })
  // A sibling route outside the prefix, to prove the guard is scoped to the plugin.
  app.get('/api/other', async () => ({ ok: true }))
  await app.ready()
  return { app, lines }
}

const sessionBody = (token = issueToken()) => ({ session_token: token, bundle_sha256: HASH })

describe('internal gateway guard', () => {
  it('admits only exact loopback peers without forwarding headers', () => {
    for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      expect(admitsInternalGatewayRequest({ remoteAddress: address, headers: {} })).toBe(true)
    }
    for (const address of ['10.0.0.1', '127.0.0.2', '::ffff:10.0.0.1', '0.0.0.0', '', undefined]) {
      expect(admitsInternalGatewayRequest({ remoteAddress: address, headers: {} })).toBe(false)
    }
  })

  it('recognizes every forwarding header, in any case, also from rawHeaders', () => {
    for (const [name] of FORWARDING_HEADERS) {
      expect(isForwardingHeaderName(name)).toBe(true)
      expect(isForwardingHeaderName(name.toUpperCase())).toBe(true)
      expect(
        admitsInternalGatewayRequest({
          remoteAddress: '127.0.0.1',
          headers: {},
          rawHeaders: [name.toUpperCase(), 'x'],
        })
      ).toBe(false)
    }
    expect(isForwardingHeaderName('x-request-id')).toBe(false)
  })
})

describe('pluginGatewayInternalRoutes', () => {
  it('answers a loopback session resolution with exactly the contract keys and no-store', async () => {
    const { app } = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: SESSION_RESOLUTION_ROUTE,
      remoteAddress: '127.0.0.1',
      headers: AUTH,
      payload: sessionBody(),
    })
    expect(response.statusCode).toBe(200)
    expect(response.headers['content-type']).toMatch(/^application\/json(?:; charset=utf-8)?$/u)
    expect(response.headers['cache-control']).toBe('no-store')
    expect(Object.keys(response.json()).sort()).toEqual(['publication', 'session'])
    await app.close()
  })

  it.each(['::1', '::ffff:127.0.0.1'])('admits the IPv6 loopback peer %s', async (address) => {
    const { app } = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: SESSION_RESOLUTION_ROUTE,
      remoteAddress: address,
      headers: AUTH,
      payload: sessionBody(),
    })
    expect(response.statusCode).toBe(200)
    await app.close()
  })

  it.each(['10.0.0.5', '203.0.113.9', '::ffff:10.0.0.5', '127.0.0.2'])(
    'answers 404 like an unknown route for the non-loopback peer %s',
    async (address) => {
      const { app } = await buildApp()
      for (const url of [SESSION_RESOLUTION_ROUTE, ASSET_RESOLUTION_ROUTE]) {
        const response = await app.inject({
          method: 'POST',
          url,
          remoteAddress: address,
          headers: AUTH,
          payload: sessionBody(),
        })
        const unknown = await app.inject({
          method: 'POST',
          url: '/internal/nope',
          remoteAddress: address,
          headers: AUTH,
        })
        expect(response.statusCode).toBe(404)
        expect(response.json()).toEqual({ ...unknown.json(), message: expect.any(String) })
        expect(response.body).not.toContain('publication')
      }
      await app.close()
    }
  )

  it.each(FORWARDING_HEADERS)('answers 404 on loopback when %s is present', async (name, value) => {
    const { app } = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: SESSION_RESOLUTION_ROUTE,
      remoteAddress: '127.0.0.1',
      headers: { ...AUTH, [name]: value },
      payload: sessionBody(),
    })
    expect(response.statusCode).toBe(404)
    await app.close()
  })

  it('does not apply the guard outside its own routes', async () => {
    const { app } = await buildApp()
    const response = await app.inject({
      method: 'GET',
      url: '/api/other',
      remoteAddress: '203.0.113.9',
      headers: { 'x-forwarded-for': '203.0.113.9' },
    })
    expect(response.statusCode).toBe(200)
    await app.close()
  })

  it('maps denials to their status with a reasonless body', async () => {
    const { app } = await buildApp()
    const forged = await app.inject({
      method: 'POST',
      url: SESSION_RESOLUTION_ROUTE,
      remoteAddress: '127.0.0.1',
      headers: AUTH,
      payload: sessionBody(issueToken({}, { key: OTHER_KEY })),
    })
    expect(forged.statusCode).toBe(401)
    expect(forged.json()).toEqual({ error: 'denied' })

    const notBootstrapped = await app.inject({
      method: 'POST',
      url: ASSET_RESOLUTION_ROUTE,
      remoteAddress: '127.0.0.1',
      headers: AUTH,
      payload: { bundle_sha256: 'e'.repeat(64), asset_path: 'ui/index.html' },
    })
    expect(notBootstrapped.statusCode).toBe(404)
    expect(notBootstrapped.json()).toEqual({ error: 'denied' })
    await app.close()
  })

  it('resolves an asset after a session bootstrapped its hash', async () => {
    const { app } = await buildApp()
    await app.inject({
      method: 'POST',
      url: SESSION_RESOLUTION_ROUTE,
      remoteAddress: '127.0.0.1',
      headers: AUTH,
      payload: sessionBody(),
    })
    const response = await app.inject({
      method: 'POST',
      url: ASSET_RESOLUTION_ROUTE,
      remoteAddress: '127.0.0.1',
      headers: AUTH,
      payload: { bundle_sha256: HASH, asset_path: 'ui/index.html' },
    })
    expect(response.statusCode).toBe(200)
    expect(Object.keys(response.json()).sort()).toEqual(['asset', 'publication'])
    await app.close()
  })

  it('is unavailable (503) without a signing key, and never 200', async () => {
    const { app } = await buildApp(buildService({ tokens: null }).service)
    const response = await app.inject({
      method: 'POST',
      url: SESSION_RESOLUTION_ROUTE,
      remoteAddress: '127.0.0.1',
      headers: AUTH,
      payload: sessionBody(),
    })
    expect(response.statusCode).toBe(503)
    expect(response.json()).toEqual({ error: 'unavailable' })
    await app.close()
  })

  it('refuses GET and other methods like an unknown route', async () => {
    const { app } = await buildApp()
    const response = await app.inject({
      method: 'GET',
      url: SESSION_RESOLUTION_ROUTE,
      remoteAddress: '127.0.0.1',
      headers: AUTH,
    })
    expect(response.statusCode).toBe(404)
    await app.close()
  })

  it('never writes the session token to the log, even at trace level', async () => {
    const { app, lines } = await buildApp()
    const token = issueToken()
    const forged = issueToken({}, { key: OTHER_KEY })
    for (const candidate of [token, forged]) {
      await app.inject({
        method: 'POST',
        url: SESSION_RESOLUTION_ROUTE,
        remoteAddress: '127.0.0.1',
        headers: AUTH,
        payload: sessionBody(candidate),
      })
    }
    const log = lines.join('')
    expect(log.length).toBeGreaterThan(0)
    expect(log).not.toContain('sara-ui-session')
    expect(log).not.toContain(token.slice(-43))
    expect(log).not.toContain(forged.slice(-43))
    await app.close()
  })
})

describe('gateway->Core service credential', () => {
  const routes = [SESSION_RESOLUTION_ROUTE, ASSET_RESOLUTION_ROUTE] as const

  const unknownRoute = async (app: Awaited<ReturnType<typeof buildApp>>['app']) =>
    (await app.inject({ method: 'POST', url: '/internal/nope', remoteAddress: '127.0.0.1' })).json()

  it.each([
    ['absent', {}],
    ['wrong', { authorization: `Bearer ${WRONG_TOKEN}` }],
    ['right value, wrong scheme', { authorization: `Basic ${SERVICE_TOKEN}` }],
    ['right value, no scheme', { authorization: SERVICE_TOKEN }],
    ['right value with trailing space', { authorization: `Bearer ${SERVICE_TOKEN} ` }],
    ['truncated', { authorization: `Bearer ${SERVICE_TOKEN.slice(0, -1)}` }],
    ['malformed', { authorization: 'Bearer !!!' }],
  ])('answers the %s credential like an unknown route (404)', async (_label, headers) => {
    const { app } = await buildApp()
    for (const url of routes) {
      const response = await app.inject({
        method: 'POST',
        url,
        remoteAddress: '127.0.0.1',
        headers,
        payload: sessionBody(),
      })
      expect(response.statusCode).toBe(404)
      expect(response.json()).toEqual({ ...(await unknownRoute(app)), message: expect.any(String) })
      expect(response.body).not.toContain('publication')
    }
    await app.close()
  })

  it('refuses duplicate Authorization headers even when one is right', () => {
    const configuredSha256 = sha256OfServiceToken(SERVICE_TOKEN)
    const headers = { authorization: `Bearer ${SERVICE_TOKEN}` }
    expect(checkServiceCredential({ configuredSha256, headers, rawHeaders: [] })).toBe('admit')
    expect(
      checkServiceCredential({
        configuredSha256,
        headers,
        rawHeaders: [
          'Authorization',
          `Bearer ${SERVICE_TOKEN}`,
          'authorization',
          `Bearer ${WRONG_TOKEN}`,
        ],
      })
    ).toBe('refuse')
  })

  it('answers 404 to the right credential from a non-loopback peer', async () => {
    const { app } = await buildApp()
    for (const url of routes) {
      const response = await app.inject({
        method: 'POST',
        url,
        remoteAddress: '203.0.113.9',
        headers: AUTH,
        payload: sessionBody(),
      })
      expect(response.statusCode).toBe(404)
    }
    await app.close()
  })

  it('answers 404 to the right credential behind a forwarding proxy', async () => {
    const { app } = await buildApp()
    for (const url of routes) {
      const response = await app.inject({
        method: 'POST',
        url,
        remoteAddress: '127.0.0.1',
        headers: { ...AUTH, 'x-forwarded-for': '203.0.113.9' },
        payload: sessionBody(),
      })
      expect(response.statusCode).toBe(404)
    }
    await app.close()
  })

  it('fails closed with 503 when the credential is not configured, even for a presented one', async () => {
    const { app } = await buildApp(buildService().service, null)
    for (const url of routes) {
      const response = await app.inject({
        method: 'POST',
        url,
        remoteAddress: '127.0.0.1',
        headers: AUTH,
        payload: sessionBody(),
      })
      expect(response.statusCode).toBe(503)
      expect(response.json()).toEqual({ error: 'unavailable' })
      expect(response.headers['cache-control']).toBe('no-store')
    }
    // An unconfigured Core still never answers a non-loopback peer with anything but 404.
    const remote = await app.inject({
      method: 'POST',
      url: SESSION_RESOLUTION_ROUTE,
      remoteAddress: '203.0.113.9',
      headers: AUTH,
      payload: sessionBody(),
    })
    expect(remote.statusCode).toBe(404)
    await app.close()
  })

  it('never writes the service credential to the log, even at trace level', async () => {
    const { app, lines } = await buildApp()
    for (const authorization of [`Bearer ${SERVICE_TOKEN}`, `Bearer ${WRONG_TOKEN}`]) {
      for (const url of routes) {
        await app.inject({
          method: 'POST',
          url,
          remoteAddress: '127.0.0.1',
          headers: { authorization },
          payload: sessionBody(),
        })
      }
    }
    const unconfigured = await buildApp(buildService().service, null)
    await unconfigured.app.inject({
      method: 'POST',
      url: SESSION_RESOLUTION_ROUTE,
      remoteAddress: '127.0.0.1',
      headers: AUTH,
      payload: sessionBody(),
    })
    const log = lines.join('') + unconfigured.lines.join('')
    expect(log.length).toBeGreaterThan(0)
    expect(log).toContain('service_token_unconfigured')
    expect(log).not.toContain(SERVICE_TOKEN)
    expect(log).not.toContain(WRONG_TOKEN)
    expect(log.toLowerCase()).not.toContain('bearer')
    await app.close()
    await unconfigured.app.close()
  })

  it('reads only a canonical base64url credential of at least 32 bytes, and names it when missing', () => {
    const read = (value: string | undefined) =>
      readPluginGatewayCoreConfig({ [PLUGIN_GATEWAY_CORE_TOKEN_ENV]: value }).serviceTokenSha256
    expect(read(undefined)).toBeNull()
    expect(read('')).toBeNull()
    expect(read(randomBytes(31).toString('base64url'))).toBeNull()
    expect(read(randomBytes(32).toString('base64'))).toBeNull()
    expect(read(` ${SERVICE_TOKEN}`)).toBeNull()
    // 43 characters whose last one carries non-zero padding bits: decodes, but not canonically.
    const nonCanonical = `${SERVICE_TOKEN.slice(0, 42)}${SERVICE_TOKEN.endsWith('A') ? 'B' : 'A'}`
    const decodesTo = Buffer.from(nonCanonical, 'base64url').toString('base64url')
    if (decodesTo !== nonCanonical) expect(read(nonCanonical)).toBeNull()
    expect(read(SERVICE_TOKEN)).toEqual(sha256OfServiceToken(SERVICE_TOKEN))
    expect(describeMissing(readPluginGatewayCoreConfig({}))).toContain(
      PLUGIN_GATEWAY_CORE_TOKEN_ENV
    )
    expect(PLUGIN_GATEWAY_CORE_TOKEN_ENV).toBe('SARA_PLUGIN_GATEWAY_CORE_TOKEN')
  })
})

describe('readPluginGatewayCoreConfig', () => {
  it('fails closed on absent or malformed values and never keeps a short key', () => {
    expect(readPluginGatewayCoreConfig({})).toEqual({
      sessionSigningKey: null,
      gatewayOrigin: null,
      contentRoot: null,
      serviceTokenSha256: null,
    })
    const config = readPluginGatewayCoreConfig({
      SARA_PLUGIN_UI_SESSION_SIGNING_KEY: Buffer.alloc(31, 1).toString('base64url'),
      SARA_PLUGIN_GATEWAY_ORIGIN: 'http://plugins-dev.example.test',
      SARA_PLUGIN_UI_CONTENT_ROOT: 'relative/path',
    })
    expect(config).toEqual({
      sessionSigningKey: null,
      gatewayOrigin: null,
      contentRoot: null,
      serviceTokenSha256: null,
    })
    const valid = readPluginGatewayCoreConfig({
      SARA_PLUGIN_UI_SESSION_SIGNING_KEY: Buffer.alloc(32, 1).toString('base64url'),
      SARA_PLUGIN_GATEWAY_ORIGIN: 'https://plugins-dev.example.test',
      SARA_PLUGIN_UI_CONTENT_ROOT: '/srv/plugin-ui',
    })
    expect(valid.sessionSigningKey?.length).toBe(32)
    expect(valid.gatewayOrigin).toBe('https://plugins-dev.example.test')
    expect(valid.contentRoot).toBe('/srv/plugin-ui')
    expect(
      readPluginGatewayCoreConfig({
        SARA_PLUGIN_GATEWAY_ORIGIN: 'https://plugins-dev.example.test/',
      }).gatewayOrigin
    ).toBeNull()
  })
})
