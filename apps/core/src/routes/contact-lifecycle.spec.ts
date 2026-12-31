import Fastify from 'fastify'
import { ContactsV2TrashResponseSchema } from '@sara/contracts'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { OperationError } from '../utils/errors'

const mock = vi.hoisted(() => ({ trash: vi.fn(), restore: vi.fn() }))
vi.mock('../services/contacts/lifecycle/service', () => ({
  ContactLifecycleService: vi.fn().mockImplementation(() => ({
    trash: mock.trash,
    restore: mock.restore,
  })),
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

import { contactLifecycleRoutes } from './contact-lifecycle'

const id = '00000000-0000-4000-8000-000000000003'
const deletedAt = '2026-09-01T00:00:00.000Z'
const purgeAt = '2026-10-01T00:00:00.000Z'

async function app() {
  const server = Fastify()
  await server.register(async (instance) => contactLifecycleRoutes(instance, mock as never), {
    prefix: '/api/contacts',
  })
  return server
}

async function productionApp() {
  const server = Fastify()
  await server.register(async (instance) => contactLifecycleRoutes(instance), {
    prefix: '/api/contacts',
  })
  return server
}

describe('W06-A1 contact lifecycle routes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('serializes the tenant-scoped trash collection and deadline capability', async () => {
    mock.trash.mockResolvedValue({
      items: [
        {
          id,
          display_name: 'Ada Lovelace',
          record_version: 2,
          lifecycle: {
            state: 'trash',
            deleted_at: deletedAt,
            deleted_by: '00000000-0000-4000-8000-000000000002',
            purge_at: purgeAt,
          },
          can_restore: true,
        },
      ],
      total: 1,
      revision: 'r1',
      serverNow: new Date('2026-09-30T23:59:59.999Z'),
    })
    const server = await app()
    try {
      const response = await server.inject({
        method: 'GET',
        url: '/api/contacts/trash?page=1&tenant_id=00000000-0000-4000-8000-000000000099',
      })
      expect(response.statusCode).toBe(400)
      expect(response.json()).toEqual({ error: 'invalid_query' })
      const valid = await server.inject({ method: 'GET', url: '/api/contacts/trash?page=1' })
      expect(valid.statusCode).toBe(200)
      const body = ContactsV2TrashResponseSchema.parse(valid.json())
      expect(body.data?.items[0]?.can_restore).toBe(true)
      expect(mock.trash).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001', 1, 25)
    } finally {
      await server.close()
    }
  })

  it('uses the production registration adapter for the trash route', async () => {
    mock.trash.mockResolvedValue({
      items: [],
      total: 0,
      revision: 'empty',
      serverNow: new Date('2026-09-30T23:59:59.999Z'),
    })
    const server = await productionApp()
    try {
      const response = await server.inject({ method: 'GET', url: '/api/contacts/trash' })
      expect(response.statusCode).toBe(200)
      expect(response.json()).toMatchObject({
        schema_version: 'sara.contacts.v2',
        data: { items: [], count: { value: 0, relation: 'exact' } },
      })
      expect(mock.trash).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001', 1, 25)
    } finally {
      await server.close()
    }
  })

  it('returns 410 after the deadline without claiming restore succeeded', async () => {
    mock.restore.mockRejectedValue(new OperationError('expired', 'RESTORE_EXPIRED', 410))
    const server = await app()
    try {
      const response = await server.inject({
        method: 'POST',
        url: `/api/contacts/${id}/restore`,
        payload: { expected_version: 2 },
      })
      expect(response.statusCode).toBe(410)
      expect(response.json()).toEqual({ error: 'RESTORE_EXPIRED' })
      expect(mock.restore).toHaveBeenCalledWith(
        '00000000-0000-4000-8000-000000000001',
        id,
        expect.objectContaining({ actorId: '00000000-0000-4000-8000-000000000002' }),
        2
      )
    } finally {
      await server.close()
    }
  })
})
