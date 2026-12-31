import type { FastifyReply, FastifyRequest } from 'fastify'
import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Issue 1294: `GET /api/knowledge/entity/:entityType/:entityId` is a tenant-wide read, and mail is
 * owned by its mailbox's user. A mail message or thread therefore has no tenant knowledge: the route
 * answers 404 by entity TYPE, before any lookup, so the answer is identical for an existing and a
 * non-existent message and cannot serve as an existence oracle. Other entity types keep their
 * behaviour (their records are filtered in `KnowledgeRecordService` itself).
 */

const tenantId = '00000000-0000-4000-8000-000000000001'

const { getCurrentByEntity } = vi.hoisted(() => ({ getCurrentByEntity: vi.fn() }))

vi.mock('../middleware/auth', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireAuth: async (request: FastifyRequest, _reply: FastifyReply) => {
    request.tenantId = tenantId
    request.user = {
      id: '10000000-0000-4000-8000-000000000002',
      email: 'test@example.invalid',
      tenant_id: tenantId,
    }
  },
}))

vi.mock('../services/KnowledgeRecordService', () => ({
  KnowledgeRecordService: class {
    getCurrentByEntity = getCurrentByEntity
    async getLinks() {
      return []
    }
    async getEvidence() {
      return []
    }
  },
}))

import { knowledgeRoutes } from './knowledge'

async function getEntityKnowledge(entityType: string, entityId: string) {
  const app = Fastify()
  await app.register(knowledgeRoutes, { atomicUnitShadowObserver: null })
  const result = await app.inject({
    method: 'GET',
    url: `/api/knowledge/entity/${entityType}/${entityId}`,
  })
  await app.close()
  return result
}

beforeEach(() => {
  getCurrentByEntity.mockReset()
  getCurrentByEntity.mockResolvedValue([])
})

describe('GET /api/knowledge/entity for mail entities', () => {
  it.each(['email_message', 'email_thread', 'communication_cohort', 'communication_workstream'])(
    'answers %s with 404 without looking anything up',
    async (entityType) => {
      const result = await getEntityKnowledge(entityType, 'mail-object-1')

      expect(result.statusCode).toBe(404)
      expect(JSON.parse(result.body)).toEqual({ error: 'Knowledge not found' })
      expect(getCurrentByEntity).not.toHaveBeenCalled()
    }
  )

  it('keeps the tenant read for a non-mail entity', async () => {
    const result = await getEntityKnowledge('contact', 'contact-1')

    expect(result.statusCode).toBe(200)
    expect(getCurrentByEntity).toHaveBeenCalledWith(tenantId, 'contact', 'contact-1')
  })
})
