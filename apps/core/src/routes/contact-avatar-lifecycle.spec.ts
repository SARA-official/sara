import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mock = vi.hoisted(() => ({
  getByIdForTenant: vi.fn(),
  update: vi.fn(),
  storeAvatar: vi.fn(),
  setContactAvatarReference: vi.fn(),
  clearContactAvatarReference: vi.fn(),
}))
vi.mock('../services/ContactService', () => ({
  contactService: { getByIdForTenant: mock.getByIdForTenant, update: mock.update },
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
vi.mock('../services/AvatarStorageService', () => ({
  avatarStorageService: {
    storeAvatar: mock.storeAvatar,
    setContactAvatarReference: mock.setContactAvatarReference,
    clearContactAvatarReference: mock.clearContactAvatarReference,
  },
}))

import { contactRoutes } from './contacts'

const id = '00000000-0000-4000-8000-000000000003'

describe('A-1 avatar writes respect the contact lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mock.getByIdForTenant.mockResolvedValue({
      id,
      tenant_id: '00000000-0000-4000-8000-000000000001',
      first_name: 'Ada',
      last_name: 'Lovelace',
      metadata: {},
      deleted_at: new Date('2026-09-18T00:00:00.000Z'),
    })
  })

  it('stores no avatar for a contact in the trash', async () => {
    const server = Fastify()
    await server.register(contactRoutes, { prefix: '/api/contacts' })
    try {
      const response = await server.inject({
        method: 'POST',
        url: `/api/contacts/${id}/avatar`,
        payload: { image_url: 'https://images.example.test/ada.png' },
      })
      expect(response.statusCode).toBe(409)
      expect(response.json()).toMatchObject({ error: { code: 'CONTACT_IN_TRASH' } })
      expect(mock.storeAvatar).not.toHaveBeenCalled()
      expect(mock.update).not.toHaveBeenCalled()
      expect(mock.setContactAvatarReference).not.toHaveBeenCalled()
    } finally {
      await server.close()
    }
  })

  it('does not remove the avatar of a contact in the trash', async () => {
    const server = Fastify()
    await server.register(contactRoutes, { prefix: '/api/contacts' })
    try {
      const response = await server.inject({ method: 'DELETE', url: `/api/contacts/${id}/avatar` })
      expect(response.statusCode).toBe(409)
      expect(mock.update).not.toHaveBeenCalled()
      expect(mock.clearContactAvatarReference).not.toHaveBeenCalled()
    } finally {
      await server.close()
    }
  })
})
