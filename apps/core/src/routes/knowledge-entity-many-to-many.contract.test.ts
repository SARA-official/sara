import type { FastifyReply, FastifyRequest } from 'fastify'
import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'

/**
 * Contract for `GET /api/knowledge/entity/:entityType/:entityId`.
 *
 * `ai_knowledge_link` is a deliberate many-to-many: one knowledge record links to every entity it
 * touches, so a rollup fans links out to the other tenant-visible entities named in it.
 * `docs/knowledge-process-developer-guide-current.md` states that
 * this is "the intended direction of the relationship model". The route therefore RETURNS records
 * whose own `primary_entity_id` is a different entity, and that is correct, not a defect.
 *
 * This file exists because that looks like a bug on first reading and has twice been diagnosed as
 * one. Filtering here would be the wrong repair: the consumers that must show a single canonical
 * summary discriminate on the record's own `primary_entity_*`, and they can only do that because
 * the route hands them the whole linked set together with the discriminator. So both poles are
 * asserted below — the route must keep returning foreign records, and it must keep carrying
 * `links[].relation_type`, `links[].is_primary` and the record's own `primary_entity_*`, because a
 * response that dropped either would silently disable the consumer-side filter instead of failing.
 */

const tenantId = '00000000-0000-4000-8000-000000000001'
const initiativeId = '33333333-3333-4333-8333-000000000001'
const companyId = '44444444-4444-4444-8444-000000000002'
const foreignRecordId = '55555555-5555-4555-8555-000000000003'
const ownRecordId = '66666666-6666-4666-8666-000000000004'

vi.mock('../middleware/auth', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireAuth: async (request: FastifyRequest, _reply: FastifyReply) => {
    const header = request.headers['x-test-tenant-id']
    if (typeof header !== 'string' || !header.trim()) return
    request.tenantId = header
    request.user = {
      id: '10000000-0000-4000-8000-000000000002',
      email: 'test@example.invalid',
      tenant_id: header,
    }
  },
}))

vi.mock('../services/KnowledgeRecordService', () => {
  const record = (id: string, primaryType: string, primaryId: string, importance: number) => ({
    id,
    tenant_id: tenantId,
    record_type: primaryType === 'company' ? 'company_rollup' : 'initiative_rollup',
    generation_mode: 'auto',
    primary_entity_type: primaryType,
    primary_entity_id: primaryId,
    title: `Record ${id}`,
    summary_short: 'short',
    summary_long: 'long',
    status_text: null,
    facts_json: JSON.stringify([]),
    decisions_json: JSON.stringify([]),
    action_items_json: JSON.stringify([]),
    risks_json: JSON.stringify([]),
    opportunities_json: JSON.stringify([]),
    entity_refs_json: JSON.stringify([]),
    metadata_json: null,
    language: 'en',
    importance_score: importance,
    is_current: true,
  })

  return {
    KnowledgeRecordService: class {
      // Ranked the way `getCurrentByEntity` ranks: importance first. The foreign record wins.
      async getCurrentByEntity() {
        return [
          record(foreignRecordId, 'company', companyId, 0.9),
          record(ownRecordId, 'initiative', initiativeId, 0.1),
        ]
      }
      async getLinks(_tenant: string, knowledgeRecordId: string) {
        return knowledgeRecordId === foreignRecordId
          ? [
              {
                id: 'link-foreign-primary',
                knowledge_record_id: foreignRecordId,
                entity_type: 'company',
                entity_id: companyId,
                relation_type: 'primary_scope',
                is_primary: true,
              },
              {
                id: 'link-foreign-fanout',
                knowledge_record_id: foreignRecordId,
                entity_type: 'initiative',
                entity_id: initiativeId,
                relation_type: 'supporting_scope',
                is_primary: false,
              },
            ]
          : [
              {
                id: 'link-own-primary',
                knowledge_record_id: ownRecordId,
                entity_type: 'initiative',
                entity_id: initiativeId,
                relation_type: 'primary_scope',
                is_primary: true,
              },
            ]
      }
      async getEvidence() {
        return []
      }
    },
  }
})

import { knowledgeRoutes } from './knowledge'

type ResponseRecord = {
  record: { id: string; primary_entity_type: string | null; primary_entity_id: string | null }
  links: Array<{ entity_type: string; relation_type: string; is_primary: boolean }>
}

async function fetchEntityKnowledge(): Promise<ResponseRecord[]> {
  const app = Fastify()
  await app.register(knowledgeRoutes, { atomicUnitShadowObserver: null })
  const result = await app.inject({
    method: 'GET',
    url: `/api/knowledge/entity/initiative/${initiativeId}`,
    headers: { 'x-test-tenant-id': tenantId },
  })
  await app.close()
  expect(result.statusCode).toBe(200)
  return JSON.parse(result.body).records as ResponseRecord[]
}

describe('GET /api/knowledge/entity/:entityType/:entityId many-to-many contract', () => {
  it('returns records linked to the entity whose own primary entity is a different one', async () => {
    const records = await fetchEntityKnowledge()

    const foreign = records.find((entry) => entry.record.id === foreignRecordId)
    expect(foreign).toBeDefined()
    expect(foreign?.record.primary_entity_type).toBe('company')
    expect(foreign?.record.primary_entity_id).toBe(companyId)
    expect(foreign?.record.primary_entity_id).not.toBe(initiativeId)
  })

  it('returns the entity own record alongside the foreign one, ranked as the store ranked them', async () => {
    const records = await fetchEntityKnowledge()

    expect(records.map((entry) => entry.record.id)).toEqual([foreignRecordId, ownRecordId])
  })

  it('carries the discriminator every consumer filters on: primary_entity_type and primary_entity_id', async () => {
    const records = await fetchEntityKnowledge()

    for (const entry of records) {
      expect(entry.record).toHaveProperty('primary_entity_type')
      expect(entry.record).toHaveProperty('primary_entity_id')
      expect(typeof entry.record.primary_entity_type).toBe('string')
      expect(typeof entry.record.primary_entity_id).toBe('string')
    }
  })

  it('carries each record links with relation_type and is_primary', async () => {
    const records = await fetchEntityKnowledge()

    const foreign = records.find((entry) => entry.record.id === foreignRecordId)
    expect(foreign?.links).toHaveLength(2)
    const fanout = foreign?.links.find((link) => link.entity_type === 'initiative')
    expect(fanout?.relation_type).toBe('supporting_scope')
    expect(fanout?.is_primary).toBe(false)

    const own = records.find((entry) => entry.record.id === ownRecordId)
    expect(own?.links).toHaveLength(1)
    expect(own?.links[0].relation_type).toBe('primary_scope')
    expect(own?.links[0].is_primary).toBe(true)
  })
})
