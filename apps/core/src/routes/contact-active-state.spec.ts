import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { OperationError } from '../utils/errors'

const mock = vi.hoisted(() => ({
  contact: vi.fn(),
  company: vi.fn(),
  tenantId: '00000000-0000-4000-8000-000000000001',
  role: 'user',
  authenticated: true,
}))
vi.mock('../services/ContactService', () => ({ contactService: { setActive: mock.contact } }))
vi.mock('../services/CompanyService', () => ({ companyService: { setActive: mock.company } }))
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!mock.authenticated) return reply.code(401).send({ error: 'unauthorized' })
    request.tenantId = mock.tenantId
    request.tenantRole = mock.role
    request.user = { id: '00000000-0000-4000-8000-000000000002' }
  },
}))
vi.mock('../middleware/request-context', () => ({
  getRequestActorContext: () => ({
    actorType: 'user',
    actorId: '00000000-0000-4000-8000-000000000002',
    source: 'api',
  }),
}))

import { contactActiveStateRoutes } from './contact-active-state'

const id = '00000000-0000-4000-8000-000000000003'
const ownerTenant = '00000000-0000-4000-8000-000000000001'

beforeEach(() => {
  vi.resetAllMocks()
  mock.tenantId = ownerTenant
  mock.role = 'user'
  mock.authenticated = true
})

for (const [resource, write] of [['contacts', mock.contact], ['companies', mock.company]] as const) {
  describe(`${resource} activity route`, () => {
    it('toggles inactive → active → inactive using the authenticated tenant and actor', async () => {
      const server = Fastify()
      await server.register(contactActiveStateRoutes)
      let active = false
      write.mockImplementation(async (recordId, tenantId, next) => {
        expect(recordId).toBe(id)
        expect(tenantId).toBe(ownerTenant)
        active = next
        return { id, is_active: active }
      })
      try {
        for (const next of [true, false]) {
          const response = await server.inject({
            method: 'PUT', url: `/api/${resource}/${id}/active`, payload: { is_active: next },
          })
          expect(response.statusCode).toBe(200)
          expect(response.json()).toEqual({ id, is_active: next })
          expect(active).toBe(next)
          expect(write).toHaveBeenLastCalledWith(id, ownerTenant, next, {
            actorType: 'user', actorId: '00000000-0000-4000-8000-000000000002', source: 'api',
          })
        }
      } finally { await server.close() }
    })

    it('preserves the service 404 for an ID outside the authenticated tenant', async () => {
      const server = Fastify()
      await server.register(contactActiveStateRoutes)
      mock.tenantId = '00000000-0000-4000-8000-000000000099'
      write.mockRejectedValue(new OperationError('Record not found', 'NOT_FOUND', 404))
      try {
        const response = await server.inject({
          method: 'PUT', url: `/api/${resource}/${id}/active`, payload: { is_active: true },
        })
        expect(response.statusCode).toBe(404)
        expect(response.json().error.code).toBe('NOT_FOUND')
        expect(write.mock.calls[0]?.[1]).toBe(mock.tenantId)
      } finally { await server.close() }
    })

    it('refuses read-only roles, missing authentication and invalid or expanded bodies before writing', async () => {
      const server = Fastify()
      await server.register(contactActiveStateRoutes)
      const request = (payload: unknown) => server.inject({
        method: 'PUT', url: `/api/${resource}/${id}/active`, payload: payload as object,
      })
      try {
        mock.role = 'viewer'
        expect((await request({ is_active: true })).statusCode).toBe(403)
        mock.role = 'user'
        mock.authenticated = false
        expect((await request({ is_active: true })).statusCode).toBe(401)
        mock.authenticated = true
        for (const body of [{}, { is_active: 'false' }, { is_active: true, tenant_id: ownerTenant }, { is_active: true, name: 'TEST' }]) {
          expect((await request(body)).statusCode).toBe(400)
        }
        expect(write).not.toHaveBeenCalled()
      } finally { await server.close() }
    })
  })
}
