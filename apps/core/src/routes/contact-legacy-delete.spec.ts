import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mock = vi.hoisted(() => ({ delete: vi.fn() }))
vi.mock('../services/ContactService', () => ({
  contactService: { delete: mock.delete },
  contactsIdentityService: {},
  getContactDetails: vi.fn(),
}))
vi.mock('../middleware/auth', () => ({
  // A writing role: these tests are about lifecycle, not roles (see contact-write-roles.spec).
  requireAuth: async (request: {
    tenantId?: string
    tenantRole?: string
    user?: { id: string }
  }) => {
    request.tenantId = '00000000-0000-4000-8000-000000000001'
    request.tenantRole = 'user'
    request.user = { id: '00000000-0000-4000-8000-000000000002' }
  },
}))
vi.mock('../middleware/request-context', () => ({
  getRequestActorContext: () => ({
    traceId: 'trace',
    actorType: 'user',
    actorId: '00000000-0000-4000-8000-000000000002',
    source: 'api',
  }),
}))
vi.mock('../services/AssetService', () => ({ assetService: {} }))
vi.mock('../services/TenantApiKeyService', () => ({ tenantApiKeyService: {} }))
vi.mock('../services/AvatarStorageService', () => ({ avatarStorageService: {} }))

import { contactRoutes } from './contacts'

const id = '00000000-0000-4000-8000-000000000003'

describe('W06-A1 legacy contact DELETE delegation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('keeps the old 204 endpoint and delegates with authenticated tenant/actor', async () => {
    const server = Fastify()
    await server.register(contactRoutes, { prefix: '/api/contacts' })
    try {
      const response = await server.inject({ method: 'DELETE', url: `/api/contacts/${id}` })
      expect(response.statusCode).toBe(204)
      expect(mock.delete).toHaveBeenCalledWith(
        id,
        '00000000-0000-4000-8000-000000000001',
        expect.objectContaining({ actorId: '00000000-0000-4000-8000-000000000002' }),
        undefined
      )
    } finally {
      await server.close()
    }
  })

  it('requires and forwards expected_version for v2 callers', async () => {
    const server = Fastify()
    await server.register(contactRoutes, { prefix: '/api/contacts' })
    try {
      const headers = { 'x-contacts-contract': 'sara.contacts.v2' }
      const missing = await server.inject({ method: 'DELETE', url: `/api/contacts/${id}`, headers })
      expect(missing.statusCode).toBe(400)
      expect(mock.delete).not.toHaveBeenCalled()
      const accepted = await server.inject({
        method: 'DELETE',
        url: `/api/contacts/${id}`,
        headers,
        payload: { expected_version: 4 },
      })
      expect(accepted.statusCode).toBe(204)
      expect(mock.delete).toHaveBeenCalledWith(
        id,
        '00000000-0000-4000-8000-000000000001',
        expect.any(Object),
        4
      )
    } finally {
      await server.close()
    }
  })
})
