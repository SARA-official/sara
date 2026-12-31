import { beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'

vi.mock('../middleware/auth', async () => {
  // Only the transport half is faked. isPlatformAdmin and assertPlatformAdmin stay real, so this
  // route test exercises the same privilege decision production makes -- the previous mock
  // asserted `role === 'platform_admin'`, which is not the rule the product uses.
  const actual = await vi.importActual<typeof import('../middleware/auth')>('../middleware/auth')
  return {
    ...actual,
    requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
      const userHeader = request.headers['x-test-user']
      if (userHeader !== '1') {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const tenantId = '11111111-1111-4111-8111-111111111111'
      request.tenantId = tenantId
      request.user = {
        id: '22222222-2222-4222-8222-222222222222',
        email: 'operator@example.invalid',
        tenant_id: tenantId,
        is_platform_admin: request.headers['x-test-platform-admin'] === '1',
      }
    },
  }
})
import { adminOperationsRoutes } from './admin-operations'

async function buildApp() {
  const app = Fastify()
  await app.register(adminOperationsRoutes)
  return app
}

describe('admin operations routes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('rejects unauthenticated registry requests', async () => {
    const app = await buildApp()

    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/operations/registry',
    })

    expect(response.statusCode).toBe(401)
    await app.close()
  })

  it('rejects non-platform admins', async () => {
    const app = await buildApp()

    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/operations/registry',
      headers: { 'x-test-user': '1' },
    })

    expect(response.statusCode).toBe(403)
    await app.close()
  })

  it('returns a stable registry response for platform admins', async () => {
    const app = await buildApp()

    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/operations/registry',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
    })
    const body = response.json()

    expect(response.statusCode).toBe(200)
    expect(body).toMatchObject({
      version: 1,
      summary: {
        total: expect.any(Number),
        future_actionable: expect.any(Number),
      },
    })
    expect(body.generated_at).toEqual(expect.any(String))
    expect(body.entries.length).toBe(body.summary.total)
    expect(body.entries[0]).toMatchObject({
      id: expect.any(String),
      label: expect.any(String),
      scope: expect.any(String),
      category: expect.any(String),
      visibility: expect.any(String),
      futureActions: expect.any(Array),
    })
    expect(JSON.stringify(body).toLowerCase()).not.toContain('refresh_token')
    expect(JSON.stringify(body).toLowerCase()).not.toContain('password')
    await app.close()
  })
})
