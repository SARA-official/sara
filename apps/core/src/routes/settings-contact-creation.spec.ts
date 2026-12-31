import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'
import { settingsContactCreationRoutes } from './settings-contact-creation'

const tenantId = '00000000-0000-4000-8000-000000000001'
const owner = '11111111-1111-4111-8111-111111111111'
const key = '22222222-2222-4222-8222-222222222222'
async function fixture(role = 'admin') {
  const response = { enabled: true, revision: null, editable: true, source: 'product_default' as const }
  const service = { read: vi.fn(async () => response), update: vi.fn(async () => response) }
  const server = Fastify()
  server.addHook('onRequest', async request => {
    request.user = { id: owner, tenant_role: role } as any
    request.tenantId = tenantId
    request.tenantRole = role
  })
  await server.register(settingsContactCreationRoutes, { service })
  return { server, service }
}

describe('tenant-scoped contact creation settings route', () => {
  it('reads only the authenticated active tenant and marks the response private', async () => {
    const { server, service } = await fixture()
    try {
      const result = await server.inject({ method: 'GET', url: '/api/settings/contact-creation?tenantId=other' })
      expect(result.statusCode).toBe(200)
      expect(result.headers['cache-control']).toBe('private, no-store')
      expect(service.read).toHaveBeenCalledWith(tenantId, true)
    } finally { await server.close() }
  })

  it.each(['viewer', 'user'])('denies a non-admin %s before settings are read or written', async role => {
    const { server, service } = await fixture(role)
    try {
      const result = await server.inject({ method: 'PUT', url: '/api/settings/contact-creation',
        headers: { 'idempotency-key': key }, payload: { enabled: false, expectedRevision: null } })
      expect(result.statusCode).toBe(403)
      expect(service.update).not.toHaveBeenCalled()
      expect(service.read).not.toHaveBeenCalled()
    } finally { await server.close() }
  })

  it('binds the actor/tenant server-side and requires strict mutation shape plus UUID idempotency', async () => {
    const { server, service } = await fixture()
    try {
      expect((await server.inject({ method: 'PUT', url: '/api/settings/contact-creation',
        payload: { enabled: false, expectedRevision: null } })).statusCode).toBe(400)
      expect((await server.inject({ method: 'PUT', url: '/api/settings/contact-creation', headers: { 'idempotency-key': key },
        payload: { enabled: false, expectedRevision: null, tenantId: 'other' } })).statusCode).toBe(400)
      expect(service.update).not.toHaveBeenCalled()
      const result = await server.inject({ method: 'PUT', url: '/api/settings/contact-creation', headers: { 'idempotency-key': key },
        payload: { enabled: false, expectedRevision: null } })
      expect(result.statusCode).toBe(200)
      expect(service.update).toHaveBeenCalledWith(expect.objectContaining({ tenantId, actorId: owner, idempotencyKey: key,
        mutation: { enabled: false, expectedRevision: null } }))
      service.update.mockRejectedValueOnce(Object.assign(new Error('stale'), { code: 'STALE_SETTING_REVISION' }))
      expect((await server.inject({ method: 'PUT', url: '/api/settings/contact-creation', headers: { 'idempotency-key': key },
        payload: { enabled: true, expectedRevision: 1 } })).statusCode).toBe(409)
    } finally { await server.close() }
  })
})
