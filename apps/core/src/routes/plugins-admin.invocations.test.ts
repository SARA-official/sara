import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../middleware/auth', async () => {
  // Only the transport half is faked; requirePlatformAdmin stays real.
  const actual = await vi.importActual<typeof import('../middleware/auth')>('../middleware/auth')
  return {
    ...actual,
    requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
      if (request.headers['x-test-user'] !== '1') {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      request.user = {
        id: '22222222-2222-4222-8222-222222222222',
        email: 'operator@example.invalid',
        tenant_id: '11111111-1111-4111-8111-111111111111',
        role: 'admin',
        is_platform_admin: request.headers['x-test-platform-admin'] === '1',
      }
    },
  }
})

import { InstallationInvocationRefusedError } from '../plugins/runner-host/installation-invocation'
import { pluginAdminRoutes } from './plugins-admin'

const TENANT = '33333333-3333-4333-8333-333333333333'
const INSTALLATION = '44444444-4444-4444-8444-444444444444'
const URL = `/api/admin/plugins/tenants/${TENANT}/installations/${INSTALLATION}/invocations`
const ADMIN = { 'x-test-user': '1', 'x-test-platform-admin': '1' }
const PAYLOAD = { handler: 'probe.run', input: { acceptance: 'x' } }
const DEMO_ENV = { NODE_ENV: 'production', SARA_RUNTIME_ENVIRONMENT: 'demo' }

const service = { invoke: vi.fn() }

async function buildApp(env: NodeJS.ProcessEnv = DEMO_ENV) {
  const app = Fastify()
  await app.register(pluginAdminRoutes, { invocationService: service, env })
  return app
}

beforeEach(() => {
  service.invoke.mockReset()
})

describe('POST …/installations/:installationId/invocations (D2)', () => {
  it('answers 401 unauthenticated and 403 for a non-platform-admin tenant admin', async () => {
    const app = await buildApp()
    expect((await app.inject({ method: 'POST', url: URL, payload: PAYLOAD })).statusCode).toBe(401)
    const tenantAdmin = await app.inject({
      method: 'POST',
      url: URL,
      headers: { 'x-test-user': '1' },
      payload: PAYLOAD,
    })
    expect(tenantAdmin.statusCode).toBe(403)
    expect(service.invoke).not.toHaveBeenCalled()
    await app.close()
  })

  it('invokes for a platform admin with the path ids, handler, input and actor', async () => {
    service.invoke.mockResolvedValue({ installationId: INSTALLATION, outcome: { status: 'idle' } })
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: URL,
      headers: ADMIN,
      payload: PAYLOAD,
    })
    await app.close()
    expect(response.statusCode).toBe(200)
    expect(service.invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT,
        installationId: INSTALLATION,
        handler: 'probe.run',
        input: { acceptance: 'x' },
        actor: { type: 'platform_admin', id: '22222222-2222-4222-8222-222222222222' },
      })
    )
  })

  it('refuses in production (no SARA_RUNTIME_ENVIRONMENT) before reaching the service', async () => {
    const app = await buildApp({ NODE_ENV: 'production' })
    const response = await app.inject({
      method: 'POST',
      url: URL,
      headers: ADMIN,
      payload: PAYLOAD,
    })
    await app.close()
    expect(response.statusCode).toBe(503)
    expect(response.json().code).toBe('PLUGIN_RUNNER_HOST_NOT_AVAILABLE')
    expect(service.invoke).not.toHaveBeenCalled()
  })

  it('rejects a body without a handler with 400', async () => {
    const app = await buildApp()
    const response = await app.inject({ method: 'POST', url: URL, headers: ADMIN, payload: {} })
    await app.close()
    expect(response.statusCode).toBe(400)
    expect(service.invoke).not.toHaveBeenCalled()
  })

  it.each([
    ['installation_not_found', 404],
    ['installation_not_active', 409],
    ['unknown_handler', 400],
    ['bundle_store_unavailable', 503],
    ['bundle_unavailable', 503],
    ['bundle_integrity_failed', 409],
  ] as const)('maps %s to %i with a bounded body and no host path', async (code, status) => {
    service.invoke.mockRejectedValue(
      new InstallationInvocationRefusedError(code, '/srv/sara/.sara-plugin-bundles/demo/sha256/x')
    )
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: URL,
      headers: ADMIN,
      payload: PAYLOAD,
    })
    await app.close()
    expect(response.statusCode).toBe(status)
    expect(response.json()).toEqual({ error: 'Plugin invocation refused.', code })
    expect(response.body).not.toContain('/')
  })

  it('never echoes an unexpected error message', async () => {
    service.invoke.mockRejectedValue(new Error('ENOENT: /srv/sara/secret-internal-path'))
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: URL,
      headers: ADMIN,
      payload: PAYLOAD,
    })
    await app.close()
    expect(response.statusCode).toBe(500)
    expect(response.json().code).toBe('PLUGIN_INVOCATION_FAILED')
    expect(response.body).not.toContain('secret-internal-path')
  })
})
