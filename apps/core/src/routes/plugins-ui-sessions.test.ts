import { createHash } from 'node:crypto'

import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../middleware/auth', async () => {
  const actual = await vi.importActual<typeof import('../middleware/auth')>('../middleware/auth')
  return {
    ...actual,
    // Only the transport half is faked: the tenant comes from the "session", like requireAuth.
    requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
      const tenant = request.headers['x-test-tenant']
      if (typeof tenant !== 'string') return reply.status(401).send({ error: 'Unauthorized' })
      request.user = {
        id: '33333333-3333-4333-8333-333333333333',
        email: 'member@example.invalid',
        tenant_id: tenant,
        role: 'member',
      }
      request.tenantId = tenant
    },
  }
})

import {
  ACTOR,
  activePointer,
  FakePublications,
  GATEWAY_ORIGIN,
  GENERATION,
  HASH,
  INSTALLATION,
  KEY,
  MANIFEST_ASSET_FIELDS,
  NOW,
  PRODUCT_ORIGIN,
  PUBLICATION_ID,
  RELEASE,
  TENANT_A,
  TENANT_B,
} from '../plugins/gateway/__tests__/fixtures'
import type { PublicationPointer } from '../plugins/gateway/publication-authority'
import { buildService } from '../plugins/gateway/__tests__/fixtures'
import { PluginUiSessionIssuer } from '../plugins/gateway/ui-session-issuer'
import { UiSessionTokenCodec } from '../plugins/gateway/ui-session-token'
import { pluginUiSessionRoutes } from './plugins-ui-sessions'

const MANIFEST = {
  ...MANIFEST_ASSET_FIELDS,
  ui: {
    surfaces: [
      {
        key: 'sessions',
        route: '/dev-control/sessions',
        entrypoint: 'ui/sessions.mjs',
        required_scope: 'devcontrol.sessions.read',
      },
    ],
    translations: {},
  },
}

const url = (surface = 'sessions', installation = INSTALLATION) =>
  `/api/plugins/installations/${installation}/surfaces/${surface}/session`

async function buildApp(
  options: {
    pointer?: Partial<PublicationPointer>
    scopes?: readonly string[]
  } = {}
) {
  const issuer = new PluginUiSessionIssuer({
    tokens: new UiSessionTokenCodec(KEY),
    gatewayOrigin: GATEWAY_ORIGIN,
    publications: new FakePublications({
      kind: 'found',
      pointer: activePointer({ manifestJson: MANIFEST, ...options.pointer }),
    }),
    grants: {
      read: async ({ tenantId }) =>
        tenantId === TENANT_A
          ? { permissionEpoch: 4, effectiveScopes: options.scopes ?? ['devcontrol.sessions.read'] }
          : null,
    },
    now: () => NOW,
  })
  const app = Fastify()
  await app.register(pluginUiSessionRoutes, { issuer })
  return app
}

const post = async (
  app: Awaited<ReturnType<typeof buildApp>>,
  options: { tenant?: string; origin?: string | null; path?: string } = {}
) =>
  app.inject({
    method: 'POST',
    url: options.path ?? url(),
    headers: {
      ...(options.tenant === undefined ? { 'x-test-tenant': TENANT_A } : {}),
      ...(options.tenant ? { 'x-test-tenant': options.tenant } : {}),
      ...(options.origin === null ? {} : { origin: options.origin ?? PRODUCT_ORIGIN }),
    },
  })

describe('POST /api/plugins/installations/:installationId/surfaces/:surfaceId/session', () => {
  it('refuses an unauthenticated request with 401', async () => {
    const app = await buildApp()
    expect((await post(app, { tenant: '' })).statusCode).toBe(401)
  })

  it('answers 404 for an installation of another tenant', async () => {
    const app = await buildApp()
    const response = await post(app, { tenant: TENANT_B })
    expect(response.statusCode).toBe(404)
    expect(response.json()).toMatchObject({ code: 'installation_not_found' })
  })

  it('answers 409 with the state for an installation that is not active', async () => {
    const app = await buildApp({ pointer: { installationState: 'disabled' } })
    const response = await post(app)
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ code: 'installation_not_active', state: 'disabled' })
  })

  it('answers 404 for a surface the active release does not declare', async () => {
    const app = await buildApp()
    const response = await post(app, { path: url('other-surface') })
    expect(response.statusCode).toBe(404)
    expect(response.json()).toMatchObject({ code: 'surface_not_declared' })
  })

  it('answers 403 when the installation does not hold the surface scope', async () => {
    const app = await buildApp({ scopes: [] })
    const response = await post(app)
    expect(response.statusCode).toBe(403)
    expect(response.json()).toMatchObject({ code: 'surface_scope_not_granted' })
  })

  it('answers 400 without an exact https product origin', async () => {
    const app = await buildApp()
    expect((await post(app, { origin: null })).statusCode).toBe(400)
    expect((await post(app, { origin: 'http://dev.example.test' })).statusCode).toBe(400)
    expect((await post(app, { origin: GATEWAY_ORIGIN })).statusCode).toBe(400)
  })

  it('issues a token bound to tenant, actor, installation, release, epoch, surface and origins', async () => {
    const app = await buildApp()
    const response = await post(app)
    expect(response.statusCode).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    const body = response.json()
    expect(Object.keys(body).sort()).toEqual(
      [
        'bootstrapUrl',
        'bundleSha256',
        'expiresAt',
        'frameUrl',
        'nonce',
        'sessionId',
        'token',
      ].sort()
    )
    expect(body.bootstrapUrl).toBe(`${GATEWAY_ORIGIN}/v1/ui-sessions/bootstrap`)
    expect(body.frameUrl).toBe(`${GATEWAY_ORIGIN}/v1/ui-frame`)
    expect(body.bundleSha256).toBe(HASH)

    const verified = new UiSessionTokenCodec(KEY).verify(body.token, NOW)
    expect(verified.ok).toBe(true)
    if (!verified.ok) return
    expect(verified.claims.publication_id).toBe(PUBLICATION_ID)
    expect(verified.bundleSha256).toBe(HASH)
    expect(verified.session).toMatchObject({
      session_id: body.sessionId,
      actor_id: ACTOR,
      tenant_id: TENANT_A,
      installation_id: INSTALLATION,
      surface_key: 'sessions',
      surface_route: '/dev-control/sessions',
      gateway_origin: GATEWAY_ORIGIN,
      product_origin: PRODUCT_ORIGIN,
      asset_url: `${GATEWAY_ORIGIN}/sha256/${HASH}/ui/sessions.mjs`,
      immutable_release_id: RELEASE,
      release_epoch: GENERATION,
      permission_epoch: 4,
      granted_scopes: ['devcontrol.sessions.read'],
      expires_at: body.expiresAt,
      bootstrap_nonce_sha256: createHash('sha256').update(body.nonce, 'utf8').digest('hex'),
    })
    // Short-lived: expired five minutes after issue.
    expect(new UiSessionTokenCodec(KEY).verify(body.token, NOW + 5 * 60_000)).toEqual({
      ok: false,
      reason: 'expired',
    })
  })
})

describe('an issued token at the gateway session resolution', () => {
  const issued = async () => {
    const app = await buildApp()
    return (await post(app)).json() as { token: string; bundleSha256: string }
  }
  const resolutionFor = (pointer = activePointer({ manifestJson: MANIFEST }), now = NOW) =>
    buildService({
      publications: new FakePublications({ kind: 'found', pointer }),
      now: () => now,
    }).service

  it('is accepted for the bound bundle and records the hash for asset delivery', async () => {
    const { token, bundleSha256 } = await issued()
    const { service, deps } = buildService({
      publications: new FakePublications({
        kind: 'found',
        pointer: activePointer({ manifestJson: MANIFEST }),
      }),
      now: () => NOW,
    })
    const outcome = await service.resolveSession({
      session_token: token,
      bundle_sha256: bundleSha256,
    })
    expect(outcome.status).toBe(200)
    expect(deps.bootstrapped.candidates(HASH, NOW)).toHaveLength(1)
  })

  it('is refused once expired, when tampered, or for another gateway origin', async () => {
    const { token, bundleSha256 } = await issued()
    const expired = await resolutionFor(undefined, NOW + 5 * 60_000).resolveSession({
      session_token: token,
      bundle_sha256: bundleSha256,
    })
    expect(expired).toMatchObject({ status: 401, reason: 'token_expired' })

    const [prefix, claims, mac] = [
      token.slice(0, token.lastIndexOf('.', token.lastIndexOf('.') - 1) + 1),
      token.slice(token.lastIndexOf('.', token.lastIndexOf('.') - 1) + 1, token.lastIndexOf('.')),
      token.slice(token.lastIndexOf('.') + 1),
    ]
    const decoded = JSON.parse(Buffer.from(claims, 'base64url').toString('utf8'))
    decoded.session.tenant_id = TENANT_B
    const tampered = `${prefix}${Buffer.from(JSON.stringify(decoded)).toString('base64url')}.${mac}`
    expect(
      await resolutionFor().resolveSession({ session_token: tampered, bundle_sha256: bundleSha256 })
    ).toMatchObject({ status: 401, reason: 'token_signature' })

    const elsewhere = buildService({
      gatewayOrigin: 'https://plugins.other.example.test',
      publications: new FakePublications({
        kind: 'found',
        pointer: activePointer({ manifestJson: MANIFEST }),
      }),
      now: () => NOW,
    }).service
    expect(
      await elsewhere.resolveSession({ session_token: token, bundle_sha256: bundleSha256 })
    ).toMatchObject({ status: 401, reason: 'token_gateway_origin_mismatch' })

    // Disabled after issue: the resolution, not the token, is where revocation lives.
    expect(
      await resolutionFor(
        activePointer({ manifestJson: MANIFEST, installationState: 'disabled' })
      ).resolveSession({ session_token: token, bundle_sha256: bundleSha256 })
    ).toMatchObject({ status: 410, reason: 'installation_not_active' })
  })
})
