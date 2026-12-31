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
      if (typeof tenant !== 'string' || tenant === '') {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const actor = request.headers['x-test-actor']
      request.user = {
        id: typeof actor === 'string' ? actor : '33333333-3333-4333-8333-333333333333',
        email: 'member@example.invalid',
        tenant_id: tenant,
        role: 'member',
      }
      request.tenantId = tenant
    },
  }
})

import {
  activePointer,
  FakePublications,
  GATEWAY_ORIGIN,
  INSTALLATION,
  issueToken,
  MANIFEST_ASSET_FIELDS,
  NOW,
  OTHER_KEY,
  OTHER_RELEASE,
  KEY,
  TENANT_A,
  TENANT_B,
} from '../plugins/gateway/__tests__/fixtures'
import type { PublicationPointer } from '../plugins/gateway/publication-authority'
import { UiSessionTokenCodec } from '../plugins/gateway/ui-session-token'
import { PluginSurfaceInvokeGate } from '../plugins/gateway/ui-surface-invoke'
import {
  InstallationInvocationRefusedError,
  type InstallationInvocationService,
} from '../plugins/runner-host/installation-invocation'
import { pluginUiSurfaceInvokeRoutes } from './plugins-ui-surface-invoke'

const MANIFEST = {
  ...MANIFEST_ASSET_FIELDS,
  ui: {
    surfaces: [
      {
        key: 'sessions',
        route: '/dev-control/sessions',
        entrypoint: 'ui/sessions.mjs',
        required_scope: 'devcontrol.sessions.read',
        handlers: ['projector.status'],
      },
      {
        key: 'other',
        route: '/dev-control/other',
        entrypoint: 'ui/other.mjs',
        required_scope: 'devcontrol.sessions.read',
      },
    ],
    translations: {},
  },
}

const STATUS_RESULT = { plugin: 'dev-control', hosts_enrolled: 0, sessions: [] }

/** A token Core issued for the sessions surface of INSTALLATION, to the default actor of TENANT_A. */
const sessionToken = (overrides: Parameters<typeof issueToken>[0] = {}, key = KEY) =>
  issueToken(
    {
      surface_key: 'sessions',
      surface_route: '/dev-control/sessions',
      asset_url: `${GATEWAY_ORIGIN}/sha256/${'a'.repeat(64)}/ui/sessions.mjs`,
      ...overrides,
    },
    { key }
  )

type Invoke = InstallationInvocationService['invoke']

const succeeded = (result: unknown) =>
  ({
    outcome: {
      status: 'completed',
      completion: { attemptState: 'succeeded', error: null, result },
    },
  }) as unknown as Awaited<ReturnType<Invoke>>

async function buildApp(
  options: {
    pointer?: Partial<PublicationPointer>
    scopes?: readonly string[]
    invoke?: Invoke
    runnerAvailable?: boolean
  } = {}
) {
  const invoke = vi.fn<Parameters<Invoke>, ReturnType<Invoke>>(
    options.invoke ?? (async () => succeeded(STATUS_RESULT))
  )
  const gate = new PluginSurfaceInvokeGate({
    tokens: new UiSessionTokenCodec(KEY),
    gatewayOrigin: GATEWAY_ORIGIN,
    publications: new FakePublications({
      kind: 'found',
      pointer: activePointer({ manifestJson: MANIFEST, ...options.pointer }),
    }),
    grants: {
      read: async ({ tenantId }) =>
        tenantId === TENANT_A
          ? { permissionEpoch: 1, effectiveScopes: options.scopes ?? ['devcontrol.sessions.read'] }
          : null,
    },
    invocations: { invoke },
    runnerAvailable: () => options.runnerAvailable ?? true,
    now: () => NOW,
  })
  const app = Fastify()
  await app.register(pluginUiSurfaceInvokeRoutes, { gate })
  return { app, invoke }
}

const post = (
  app: Awaited<ReturnType<typeof buildApp>>['app'],
  options: {
    tenant?: string
    actor?: string
    surface?: string
    installation?: string
    token?: string | null
    handler?: string
  } = {}
) =>
  app.inject({
    method: 'POST',
    url: `/api/plugins/installations/${options.installation ?? INSTALLATION}/surfaces/${options.surface ?? 'sessions'}/invoke`,
    headers: {
      'x-test-tenant': options.tenant ?? TENANT_A,
      ...(options.actor === undefined ? {} : { 'x-test-actor': options.actor }),
    },
    payload: {
      ...(options.token === null ? {} : { sessionToken: options.token ?? sessionToken() }),
      handler: options.handler ?? 'projector.status',
      input: {},
    },
  })

describe('POST /api/plugins/installations/:installationId/surfaces/:surfaceId/invoke', () => {
  it('refuses an unauthenticated request with 401 and runs nothing', async () => {
    const { app, invoke } = await buildApp()
    expect((await post(app, { tenant: '' })).statusCode).toBe(401)
    expect(invoke).not.toHaveBeenCalled()
  })

  it('answers 404 for an installation of another tenant', async () => {
    const { app, invoke } = await buildApp()
    const response = await post(app, { tenant: TENANT_B })
    expect(response.statusCode).toBe(404)
    expect(response.json()).toMatchObject({ code: 'installation_not_found' })
    expect(invoke).not.toHaveBeenCalled()
  })

  it('answers 401 without a UI session, with a forged one, and with an expired one', async () => {
    const { app, invoke } = await buildApp()
    const missing = await post(app, { token: null })
    expect(missing.statusCode).toBe(401)
    expect(missing.json()).toMatchObject({ code: 'ui_session_required' })

    const forged = await post(app, { token: sessionToken({}, OTHER_KEY) })
    expect(forged.statusCode).toBe(401)
    expect(forged.json()).toMatchObject({ code: 'ui_session_invalid' })

    const expired = await post(app, {
      token: sessionToken({
        issued_at: '2026-09-25T09:50:00.000Z',
        expires_at: '2026-09-25T09:55:00.000Z',
        max_expires_at: '2026-09-25T09:55:00.000Z',
      }),
    })
    expect(expired.statusCode).toBe(401)
    expect(expired.json()).toMatchObject({ code: 'ui_session_expired' })
    expect(invoke).not.toHaveBeenCalled()
  })

  it('answers 403 for a UI session issued to another actor, tenant or surface', async () => {
    const { app, invoke } = await buildApp()
    const otherActor = await post(app, { actor: '99999999-9999-4999-8999-999999999990' })
    expect(otherActor.statusCode).toBe(403)
    expect(otherActor.json()).toMatchObject({ code: 'ui_session_binding_mismatch' })

    const otherTenant = await post(app, { token: sessionToken({ tenant_id: TENANT_B }) })
    expect(otherTenant.statusCode).toBe(403)

    // A valid session for `sessions` does not open `other`, even though both exist.
    const otherSurface = await post(app, { surface: 'other' })
    expect(otherSurface.statusCode).toBe(403)
    expect(otherSurface.json()).toMatchObject({ code: 'ui_session_binding_mismatch' })
    expect(invoke).not.toHaveBeenCalled()
  })

  it('answers 403 for a handler the surface does not list, and for a surface that lists none', async () => {
    const { app, invoke } = await buildApp()
    const unlisted = await post(app, { handler: 'workitems.list' })
    expect(unlisted.statusCode).toBe(403)
    expect(unlisted.json()).toMatchObject({ code: 'handler_not_allowed_for_surface' })

    const noHandlers = await post(app, {
      surface: 'other',
      token: sessionToken({ surface_key: 'other', surface_route: '/dev-control/other' }),
    })
    expect(noHandlers.statusCode).toBe(403)
    expect(noHandlers.json()).toMatchObject({ code: 'handler_not_allowed_for_surface' })
    expect(invoke).not.toHaveBeenCalled()
  })

  it('refuses a disabled installation, a moved release and a withdrawn scope', async () => {
    const disabled = await buildApp({ pointer: { installationState: 'disabled' } })
    const disabledResponse = await post(disabled.app)
    expect(disabledResponse.statusCode).toBe(409)
    expect(disabledResponse.json()).toMatchObject({
      code: 'installation_not_active',
      state: 'disabled',
    })

    const moved = await buildApp({ pointer: { activeReleaseId: OTHER_RELEASE } })
    expect((await post(moved.app)).json()).toMatchObject({ code: 'ui_session_stale' })

    const withdrawn = await buildApp({ scopes: [] })
    const withdrawnResponse = await post(withdrawn.app)
    expect(withdrawnResponse.statusCode).toBe(403)
    expect(withdrawnResponse.json()).toMatchObject({ code: 'surface_scope_not_granted' })
    for (const { invoke } of [disabled, moved, withdrawn]) expect(invoke).not.toHaveBeenCalled()
  })

  it('answers 503 where this process may not run plugins, after every authorization check', async () => {
    const { app, invoke } = await buildApp({ runnerAvailable: false })
    expect((await post(app, { handler: 'workitems.list' })).statusCode).toBe(403)
    const response = await post(app)
    expect(response.statusCode).toBe(503)
    expect(response.json()).toMatchObject({ code: 'plugin_runner_host_not_available' })
    expect(invoke).not.toHaveBeenCalled()
  })

  it('runs the listed handler as a ui_request by the session user and returns its result', async () => {
    const { app, invoke } = await buildApp()
    const response = await post(app)
    expect(response.statusCode).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.json()).toEqual({ result: STATUS_RESULT })
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(invoke.mock.calls[0]![0]).toMatchObject({
      tenantId: TENANT_A,
      installationId: INSTALLATION,
      handler: 'projector.status',
      input: {},
      actor: { type: 'user', id: '33333333-3333-4333-8333-333333333333' },
      invocationType: 'ui_request',
    })
  })

  it('answers bounded codes when the run is refused or does not succeed', async () => {
    const refused = await buildApp({
      invoke: async () => {
        throw new InstallationInvocationRefusedError(
          'invocation_type_not_declared',
          'internal detail that must not leave Core'
        )
      },
    })
    const refusedResponse = await post(refused.app)
    expect(refusedResponse.statusCode).toBe(409)
    expect(refusedResponse.json()).toEqual({
      error: 'Plugin surface invocation refused.',
      code: 'invocation_type_not_declared',
    })

    const failed = await buildApp({
      invoke: async () =>
        ({
          outcome: {
            status: 'completed',
            completion: {
              attemptState: 'failed',
              error: { code: 'PLUGIN_CAPABILITY_DENIED', message: 'secret detail' },
              result: null,
            },
          },
        }) as unknown as Awaited<ReturnType<Invoke>>,
    })
    const failedResponse = await post(failed.app)
    expect(failedResponse.statusCode).toBe(502)
    expect(failedResponse.json()).toEqual({
      error: 'Plugin surface invocation refused.',
      code: 'PLUGIN_CAPABILITY_DENIED',
    })

    const crashed = await buildApp({
      invoke: async () => {
        throw new Error('database said something private')
      },
    })
    const crashedResponse = await post(crashed.app)
    expect(crashedResponse.statusCode).toBe(503)
    expect(crashedResponse.body).not.toContain('private')
  })
})
