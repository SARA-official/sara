import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../middleware/auth', async () => {
  // Only the transport half is faked; requirePlatformAdmin stays real so the privilege decision is
  // the one the product makes.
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

import { InstallationAdminRefusedError } from '../plugins/installation/installation-admin'
import { pluginAdminRoutes, type PluginInstallationAdminServicePort } from './plugins-admin'

const TENANT = '33333333-3333-4333-8333-333333333333'
const INSTALLATION = '44444444-4444-4444-8444-444444444444'
const RELEASE = '55555555-5555-4555-8555-555555555555'
const PLUGIN = '77777777-7777-4777-8777-777777777777'
const COLLECTION = `/api/admin/plugins/tenants/${TENANT}/installations`
const BASE = `${COLLECTION}/${INSTALLATION}`
const ADMIN = { 'x-test-user': '1', 'x-test-platform-admin': '1' }
const ACTOR = { type: 'platform_admin', id: '22222222-2222-4222-8222-222222222222' }

const service = {
  create: vi.fn(),
  list: vi.fn(),
  get: vi.fn(),
  disable: vi.fn(),
  enable: vi.fn(),
  approvePermissions: vi.fn(),
}

async function buildApp() {
  const app = Fastify()
  await app.register(pluginAdminRoutes, {
    installationService: service as unknown as PluginInstallationAdminServicePort,
  })
  return app
}

const ROUTES: ReadonlyArray<{
  method: 'GET' | 'POST'
  url: string
  payload?: object
  call: keyof typeof service
}> = [
  { method: 'POST', url: COLLECTION, payload: { pluginId: PLUGIN }, call: 'create' },
  { method: 'GET', url: COLLECTION, call: 'list' },
  { method: 'GET', url: BASE, call: 'get' },
  { method: 'POST', url: `${BASE}/disable`, payload: {}, call: 'disable' },
  { method: 'POST', url: `${BASE}/enable`, call: 'enable' },
  {
    method: 'POST',
    url: `${BASE}/permission-approvals`,
    payload: { releaseId: RELEASE, scopes: ['storage.query'] },
    call: 'approvePermissions',
  },
]

beforeEach(() => {
  for (const fn of Object.values(service)) fn.mockReset()
})

describe('plugin installation administration routes', () => {
  it.each(ROUTES)(
    '$method $url answers 401 unauthenticated and 403 for a non-platform-admin tenant admin',
    async (route) => {
      const app = await buildApp()
      const anonymous = await app.inject({
        method: route.method,
        url: route.url,
        payload: route.payload,
      })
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

  it.each(ROUTES)('$method $url reaches the service for a platform admin', async (route) => {
    service[route.call].mockResolvedValue(route.call === 'list' ? [] : { ok: true })
    const app = await buildApp()
    const response = await app.inject({
      method: route.method,
      url: route.url,
      headers: ADMIN,
      payload: route.payload,
    })
    expect([200, 201]).toContain(response.statusCode)
    expect(service[route.call]).toHaveBeenCalledTimes(1)
    await app.close()
  })

  it('creates with the path tenant, the body plugin and the platform-admin actor', async () => {
    service.create.mockResolvedValue({
      installationId: INSTALLATION,
      state: 'draft',
      storageSchema: 'plugin_i_0123456789abcdef0123',
      storageRole: 'plugin_r_0123456789abcdef0123',
    })
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: COLLECTION,
      headers: ADMIN,
      payload: { pluginId: PLUGIN },
    })
    expect(response.statusCode).toBe(201)
    expect(response.json()).toMatchObject({ installationId: INSTALLATION, state: 'draft' })
    expect(service.create).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT, pluginId: PLUGIN, actor: ACTOR })
    )
    await app.close()
  })

  it('lists under { installations } and reads one installation by path', async () => {
    service.list.mockResolvedValue([{ installationId: INSTALLATION }])
    service.get.mockResolvedValue({ installationId: INSTALLATION, state: 'active' })
    const app = await buildApp()
    const list = await app.inject({ method: 'GET', url: COLLECTION, headers: ADMIN })
    expect(list.json()).toEqual({ installations: [{ installationId: INSTALLATION }] })
    expect(service.list).toHaveBeenCalledWith({ tenantId: TENANT })
    const one = await app.inject({ method: 'GET', url: BASE, headers: ADMIN })
    expect(one.json()).toEqual({ installationId: INSTALLATION, state: 'active' })
    expect(service.get).toHaveBeenCalledWith({ tenantId: TENANT, installationId: INSTALLATION })
    await app.close()
  })

  it('reads one installation with the active version surfaces, declared and effective scopes', async () => {
    service.get.mockResolvedValue({
      installationId: INSTALLATION,
      state: 'active',
      permissionEpoch: 3,
      activeVersion: {
        version: '1.0.1',
        surfaces: [
          {
            id: 'sessions',
            title: 'plugins.devControl.surfaces.sessions',
            entry: '/dev-control/sessions',
            kind: 'page',
          },
        ],
        declaredScopes: ['devcontrol.sessions.read'],
      },
      effectiveScopes: ['devcontrol.sessions.read'],
    })
    const app = await buildApp()
    const response = await app.inject({ method: 'GET', url: BASE, headers: ADMIN })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      installationId: INSTALLATION,
      permissionEpoch: 3,
      activeVersion: {
        version: '1.0.1',
        surfaces: [
          {
            id: 'sessions',
            title: 'plugins.devControl.surfaces.sessions',
            entry: '/dev-control/sessions',
            kind: 'page',
          },
        ],
        declaredScopes: ['devcontrol.sessions.read'],
      },
      effectiveScopes: ['devcontrol.sessions.read'],
    })
    await app.close()
  })

  it('answers 404 for an installation another tenant owns (bounded, no detail leaked)', async () => {
    service.get.mockRejectedValue(
      new InstallationAdminRefusedError('installation_not_found', 'row belongs to another tenant')
    )
    const app = await buildApp()
    const response = await app.inject({ method: 'GET', url: BASE, headers: ADMIN })
    expect(response.statusCode).toBe(404)
    expect(response.json()).toEqual({
      error: 'Plugin installation administration refused.',
      code: 'installation_not_found',
    })
    expect(response.body).not.toContain('another tenant')
    await app.close()
  })

  it('passes disable reason, enable and approval inputs through unchanged', async () => {
    service.disable.mockResolvedValue({ state: 'disabled' })
    service.enable.mockResolvedValue({ state: 'active' })
    service.approvePermissions.mockResolvedValue({ approvalId: 'a' })
    const app = await buildApp()
    await app.inject({
      method: 'POST',
      url: `${BASE}/disable`,
      headers: ADMIN,
      payload: { reason: 'owner pause' },
    })
    expect(service.disable).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT,
        installationId: INSTALLATION,
        actor: ACTOR,
        reason: 'owner pause',
      })
    )
    await app.inject({ method: 'POST', url: `${BASE}/enable`, headers: ADMIN })
    expect(service.enable).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT, installationId: INSTALLATION, actor: ACTOR })
    )
    const approved = await app.inject({
      method: 'POST',
      url: `${BASE}/permission-approvals`,
      headers: ADMIN,
      payload: { releaseId: RELEASE, scopes: ['storage.query', 'storage.transaction'] },
    })
    expect(approved.statusCode).toBe(201)
    expect(service.approvePermissions).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT,
        installationId: INSTALLATION,
        releaseId: RELEASE,
        scopes: ['storage.query', 'storage.transaction'],
      })
    )
    await app.close()
  })

  it('rejects a non-UUID tenant, plugin or release and a missing scopes list before the service', async () => {
    const app = await buildApp()
    for (const request of [
      { method: 'GET' as const, url: '/api/admin/plugins/tenants/not-a-uuid/installations' },
      { method: 'POST' as const, url: COLLECTION, payload: { pluginId: 'nope' } },
      { method: 'POST' as const, url: COLLECTION, payload: {} },
      {
        method: 'POST' as const,
        url: `${BASE}/permission-approvals`,
        payload: { releaseId: 'nope', scopes: [] },
      },
      {
        method: 'POST' as const,
        url: `${BASE}/permission-approvals`,
        payload: { releaseId: RELEASE },
      },
    ]) {
      const response = await app.inject({ ...request, headers: ADMIN })
      expect(response.statusCode, request.url).toBe(400)
    }
    for (const fn of Object.values(service)) expect(fn).not.toHaveBeenCalled()
    await app.close()
  })

  it.each([
    ['plugin_not_found', 404],
    ['tenant_not_found', 404],
    ['installation_not_found', 404],
    ['installation_exists', 409],
    ['installation_state_refused', 409],
    ['approval_scopes_mismatch', 409],
    ['approval_exists', 409],
    ['release_status_refused', 409],
    ['invalid_input', 400],
    ['installation_busy', 503],
    ['permission_store_unavailable', 503],
  ] as const)('maps refusal %s to %i with the bounded code only', async (code, status) => {
    service.create.mockRejectedValue(
      new InstallationAdminRefusedError(code, 'internal detail that must not leak')
    )
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: COLLECTION,
      headers: ADMIN,
      payload: { pluginId: PLUGIN },
    })
    expect(response.statusCode).toBe(status)
    expect(response.json()).toEqual({ error: 'Plugin installation administration refused.', code })
    expect(response.body).not.toContain('internal detail')
    await app.close()
  })

  it('answers 500 with a fixed code for an unexpected error', async () => {
    service.list.mockRejectedValue(new Error('connection reset: secret-host'))
    const app = await buildApp()
    const response = await app.inject({ method: 'GET', url: COLLECTION, headers: ADMIN })
    expect(response.statusCode).toBe(500)
    expect(response.json()).toEqual({
      error: 'Plugin installation administration failed.',
      code: 'PLUGIN_INSTALLATION_ADMIN_FAILED',
    })
    expect(response.body).not.toContain('secret-host')
    await app.close()
  })
})
