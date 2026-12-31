import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'

const service = vi.hoisted(() => ({ getSettings: vi.fn(), updateSettings: vi.fn() }))
vi.mock('../services/ModuleSettingsService', () => ({
  moduleSettingsService: service,
  isModuleKey: (key: string) => ['work', 'tasks'].includes(key),
}))
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.headers.authorization) return reply.status(401).send({ error: 'Unauthorized' })
    request.tenantId = 'verified-tenant'
    request.user = {
      id: 'actor',
      tenant_id: 'verified-tenant',
      tenant_role: request.headers.authorization === 'admin' ? 'admin' : 'member',
    } as FastifyRequest['user']
  },
  setProtectedResponseNoStore: (reply: FastifyReply) =>
    reply.header('Cache-Control', 'private, no-store'),
  requirePlatformAdmin: vi.fn(),
}))
import { modulesSettingsRoutes } from './settings-modules'

const apps: ReturnType<typeof Fastify>[] = []
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()))
  vi.clearAllMocks()
})

async function app() {
  const instance = Fastify()
  apps.push(instance)
  await instance.register(modulesSettingsRoutes)
  service.updateSettings.mockResolvedValue({
    version: 'v1',
    modules: { work: { active: true, show: true, placement: 'more' } },
  })
  return instance
}

describe('module settings route placement', () => {
  it('passes valid placement to persistence under verified tenant scope and rejects invalid values', async () => {
    const server = await app()
    const response = await server.inject({
      method: 'PATCH',
      url: '/api/settings/modules',
      headers: { authorization: 'admin' },
      payload: {
        tenant_id: 'untrusted-tenant',
        modules: { work: { show: true, placement: 'more' } },
      },
    })
    expect(response.statusCode).toBe(200)
    expect(service.updateSettings).toHaveBeenCalledWith('verified-tenant', {
      modules: { work: { show: true, placement: 'more' } },
      order: undefined,
    })
    const invalid = await server.inject({
      method: 'PATCH',
      url: '/api/settings/modules',
      headers: { authorization: 'admin' },
      payload: { modules: { work: { placement: 'hidden' } } },
    })
    expect(invalid.statusCode).toBe(400)
    expect(service.updateSettings).toHaveBeenCalledTimes(1)
  })

  it('denies unauthenticated reads and member placement writes before persistence', async () => {
    const server = await app()
    expect((await server.inject({ method: 'GET', url: '/api/settings/modules' })).statusCode).toBe(
      401
    )
    const member = await server.inject({
      method: 'PATCH',
      url: '/api/settings/modules',
      headers: { authorization: 'member' },
      payload: { modules: { work: { placement: 'top' } } },
    })
    expect(member.statusCode).toBe(403)
    expect(service.updateSettings).not.toHaveBeenCalled()
  })
})
