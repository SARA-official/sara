import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'
import { settingsChatBehaviorRoutes } from './settings-chat-behavior'
import { TenantSettingMutationError } from '../services/TenantSettingsService'
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.headers['x-actor']) return reply.status(401).send({ error: 'Unauthorized' })
    request.user = { id: 'verified-actor' }
    request.tenantId = 'verified-tenant'
    request.tenantRole = request.headers['x-admin'] === 'yes' ? 'admin' : 'user'
  },
  setProtectedResponseNoStore: () => undefined,
  requirePlatformAdmin: () => undefined,
}))
describe('Chat behavior existing settings boundary', () => {
  it('guards actor/tenant/admin, strict payload, set/reset and stale CAS without trusting client authority', async () => {
    const app = Fastify()
    const update = vi.fn(async () => ({ revision: 1 }))
    await app.register(settingsChatBehaviorRoutes, { update: update as any })
    const payload = {
      expected_revision: 0,
      operation: 'set',
      instruction: 'Custom',
      sources: {},
      writes: {},
    }
    expect(
      (await app.inject({ method: 'PUT', url: '/api/settings/chat-behavior', payload })).statusCode
    ).toBe(401)
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/settings/chat-behavior',
          headers: { 'x-actor': 'yes' },
          payload,
        })
      ).statusCode
    ).toBe(403)
    const headers = { 'x-actor': 'yes', 'x-admin': 'yes' }
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/settings/chat-behavior',
          headers,
          payload: { ...payload, tenantId: 'other' },
        })
      ).statusCode
    ).toBe(400)
    expect(update).not.toHaveBeenCalled()
    expect(
      (await app.inject({ method: 'PUT', url: '/api/settings/chat-behavior', headers, payload }))
        .statusCode
    ).toBe(200)
    expect(update).toHaveBeenCalledWith({
      tenantId: 'verified-tenant',
      userId: 'verified-actor',
      expectedRevision: 0,
      operation: 'set',
      instruction: 'Custom',
    })
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/settings/chat-behavior',
          headers,
          payload: { expected_revision: 1, operation: 'reset' },
        })
      ).statusCode
    ).toBe(200)
    update.mockRejectedValueOnce(new TenantSettingMutationError('stale', 'STALE_SETTING_REVISION'))
    expect(
      (await app.inject({ method: 'PUT', url: '/api/settings/chat-behavior', headers, payload }))
        .statusCode
    ).toBe(409)
    await app.close()
  })
})
