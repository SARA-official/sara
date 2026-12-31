import { beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'

const tenantServiceMocks = vi.hoisted(() => ({ list: vi.fn() }))

vi.mock('../services/TenantService', () => ({
  tenantService: { list: tenantServiceMocks.list },
}))

vi.mock('../middleware/auth', async () => {
  // Only the transport half is faked. isPlatformAdmin and assertPlatformAdmin stay real, so this
  // route test exercises the same privilege decision production makes -- the previous mock
  // asserted `role === 'platform_admin'`, which is not the rule the product uses.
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
        role: 'admin',
        is_platform_admin: request.headers['x-test-platform-admin'] === '1',
      }
    },
  }
})

import { adminTenantSelectorRoutes } from './admin-tenant-selector'

async function buildApp() {
  const app = Fastify()
  await app.register(adminTenantSelectorRoutes)
  return app
}

describe('admin tenant selector routes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    tenantServiceMocks.list.mockResolvedValue([
      {
        id: '11111111-1111-4111-8111-111111111111',
        name: 'Acme Workspace',
        settings: { private_policy: true },
        created_at: new Date('2026-07-19T00:00:00.000Z'),
        updated_at: new Date('2026-07-19T00:00:00.000Z'),
      },
    ])
  })

  it('rejects unauthenticated requests before reading tenants', async () => {
    const app = await buildApp()
    const response = await app.inject({ method: 'GET', url: '/api/admin/tenants/selector' })

    expect(response.statusCode).toBe(401)
    expect(tenantServiceMocks.list).not.toHaveBeenCalled()
    await app.close()
  })

  it('rejects tenant admins before reading tenants', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/tenants/selector',
      headers: { 'x-test-user': '1' },
    })

    expect(response.statusCode).toBe(403)
    expect(tenantServiceMocks.list).not.toHaveBeenCalled()
    await app.close()
  })

  it('returns only id and name to platform administrators', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/tenants/selector',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual([
      { id: '11111111-1111-4111-8111-111111111111', name: 'Acme Workspace' },
    ])
    expect(JSON.stringify(response.json())).not.toContain('private_policy')
    await app.close()
  })
})
