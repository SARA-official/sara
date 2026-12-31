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

import { PluginConfigurationRefusedError } from '../plugins/installation/configuration'
import { pluginAdminRoutes, type PluginConfigurationServicePort } from './plugins-admin'

const TENANT = '33333333-3333-4333-8333-333333333333'
const INSTALLATION = '44444444-4444-4444-8444-444444444444'
const BASE = `/api/admin/plugins/tenants/${TENANT}/installations/${INSTALLATION}`
const ADMIN = { 'x-test-user': '1', 'x-test-platform-admin': '1' }
const ACTOR = { type: 'platform_admin', id: '22222222-2222-4222-8222-222222222222' }
const SECRET_VALUE = 'plg-l02-route-canary-5f1c9e'

const service = {
  getSettings: vi.fn(),
  putSettings: vi.fn(),
  listSecrets: vi.fn(),
  putSecret: vi.fn(),
  deleteSecret: vi.fn(),
}

async function buildApp() {
  const app = Fastify()
  await app.register(pluginAdminRoutes, {
    configurationService: service as unknown as PluginConfigurationServicePort,
  })
  return app
}

const ROUTES: ReadonlyArray<{
  method: 'GET' | 'PUT' | 'DELETE'
  url: string
  payload?: object
  call: keyof typeof service
}> = [
  { method: 'GET', url: `${BASE}/settings`, call: 'getSettings' },
  {
    method: 'PUT',
    url: `${BASE}/settings`,
    payload: { values: { greeting: 'hi' }, expectedRevision: 0 },
    call: 'putSettings',
  },
  { method: 'GET', url: `${BASE}/secrets`, call: 'listSecrets' },
  {
    method: 'PUT',
    url: `${BASE}/secrets/PROBE_TOKEN`,
    payload: { value: SECRET_VALUE },
    call: 'putSecret',
  },
  { method: 'DELETE', url: `${BASE}/secrets/PROBE_TOKEN`, call: 'deleteSecret' },
]

beforeEach(() => {
  for (const fn of Object.values(service)) fn.mockReset()
})

describe('plugin installation configuration routes', () => {
  it.each(ROUTES)(
    '$method $url answers 401 unauthenticated and 403 for a non-platform-admin',
    async (route) => {
      const app = await buildApp()
      const anonymous = await app.inject({ ...route, payload: route.payload })
      expect(anonymous.statusCode).toBe(401)
      const tenantAdmin = await app.inject({
        method: route.method,
        url: route.url,
        headers: { 'x-test-user': '1' },
        payload: route.payload,
      })
      expect(tenantAdmin.statusCode).toBe(403)
      expect(service[route.call]).not.toHaveBeenCalled()
      await app.close()
    }
  )

  it('stores a secret with the path key and actor and never echoes the value', async () => {
    service.putSecret.mockResolvedValue({
      installationId: INSTALLATION,
      key: 'PROBE_TOKEN',
      configured: true,
      updatedAt: '2026-09-29T12:00:00.000Z',
    })
    const app = await buildApp()
    const response = await app.inject({
      method: 'PUT',
      url: `${BASE}/secrets/PROBE_TOKEN`,
      headers: ADMIN,
      payload: { value: SECRET_VALUE },
    })
    expect(response.statusCode).toBe(200)
    expect(response.body).not.toContain(SECRET_VALUE)
    expect(service.putSecret).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT,
        installationId: INSTALLATION,
        key: 'PROBE_TOKEN',
        value: SECRET_VALUE,
        actor: ACTOR,
      })
    )
    await app.close()
  })

  it('refuses an undeclared key with 400 and a bounded body that carries no value', async () => {
    service.putSecret.mockRejectedValue(
      new PluginConfigurationRefusedError('secret_not_declared', 'no secret OTHER')
    )
    const app = await buildApp()
    const response = await app.inject({
      method: 'PUT',
      url: `${BASE}/secrets/OTHER`,
      headers: ADMIN,
      payload: { value: SECRET_VALUE },
    })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({
      error: 'Plugin configuration refused.',
      code: 'secret_not_declared',
    })
    expect(response.body).not.toContain(SECRET_VALUE)
    await app.close()
  })

  it('refuses a malformed key before the service is reached', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'PUT',
      url: `${BASE}/secrets/lower_case`,
      headers: ADMIN,
      payload: { value: SECRET_VALUE },
    })
    expect(response.statusCode).toBe(400)
    expect(response.body).not.toContain(SECRET_VALUE)
    expect(service.putSecret).not.toHaveBeenCalled()
    await app.close()
  })

  it('a service failure answers a bounded 500 whose body and log carry no value', async () => {
    const logged: string[] = []
    service.putSecret.mockRejectedValue(new Error(`boom ${SECRET_VALUE}`))
    const app = Fastify({
      logger: {
        level: 'info',
        stream: { write: (line: string) => void logged.push(line) },
      },
    })
    await app.register(pluginAdminRoutes, {
      configurationService: service as unknown as PluginConfigurationServicePort,
    })
    const response = await app.inject({
      method: 'PUT',
      url: `${BASE}/secrets/PROBE_TOKEN`,
      headers: ADMIN,
      payload: { value: SECRET_VALUE },
    })
    expect(response.statusCode).toBe(500)
    expect(response.json().code).toBe('PLUGIN_CONFIGURATION_FAILED')
    expect(response.body).not.toContain(SECRET_VALUE)
    expect(logged.join('\n')).not.toContain(SECRET_VALUE)
    expect(logged.length).toBeGreaterThan(0)
    await app.close()
  })

  it.each([
    ['installation_not_found', 404],
    ['secret_not_found', 404],
    ['settings_revision_conflict', 409],
    ['installation_state_refused', 409],
  ] as const)('maps %s to %i', async (code, status) => {
    service.deleteSecret.mockRejectedValue(new PluginConfigurationRefusedError(code, code))
    const app = await buildApp()
    const response = await app.inject({
      method: 'DELETE',
      url: `${BASE}/secrets/PROBE_TOKEN`,
      headers: ADMIN,
    })
    expect(response.statusCode).toBe(status)
    expect(response.json().code).toBe(code)
    await app.close()
  })

  it('passes the settings admission code through as a bounded detail', async () => {
    service.putSettings.mockRejectedValue(
      new PluginConfigurationRefusedError(
        'settings_rejected',
        'not admitted',
        'PLUGIN_SETTINGS_SECRET_KEY'
      )
    )
    const app = await buildApp()
    const response = await app.inject({
      method: 'PUT',
      url: `${BASE}/settings`,
      headers: ADMIN,
      payload: { values: { PROBE_TOKEN: SECRET_VALUE }, expectedRevision: 0 },
    })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({
      error: 'Plugin configuration refused.',
      code: 'settings_rejected',
      detail: 'PLUGIN_SETTINGS_SECRET_KEY',
    })
    expect(response.body).not.toContain(SECRET_VALUE)
    await app.close()
  })
})
