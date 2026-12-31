/** The legacy merge entry point must never bypass reviewed, versioned confirmation. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { memoryDatabase as memory } from './helpers/memory-database'

vi.mock('../../config/database', () => ({
  getDatabase: () => memory.db,
  createDatabase: () => memory.db,
  closeDatabase: async () => {},
  isDatabaseQueryLogSuppressed: () => true,
  suppressDatabaseQueryLog: async (run: () => unknown) => run(),
}))

vi.mock('../../middleware/auth', () => ({
  requireAuth: async (request: {
    tenantId?: string
    tenantRole?: string
    user?: { id: string }
  }) => {
    request.tenantId = '00000000-0000-0000-0000-0000000000aa'
    request.tenantRole = 'user'
    request.user = { id: '33333333-3333-4333-8333-333333333333' }
  },
}))

const { learnerQueueAdd } = vi.hoisted(() => ({
  learnerQueueAdd: vi.fn(async (_name: string, _data: Record<string, unknown>) => undefined),
}))
vi.mock('../../queues', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../queues')>()),
  getLearnerQueue: () => ({ add: learnerQueueAdd }) as never,
}))

import { contactService } from '../PersonService'
import { getKnowledgeJobService } from '../KnowledgeJobService'
import { ContactMergeService } from '../contacts/merge/service'
import { contactRoutes } from '../../routes/contacts'
import Fastify from 'fastify'

const TENANT = '00000000-0000-0000-0000-0000000000aa'
const OTHER_TENANT = '00000000-0000-0000-0000-0000000000bb'
const SOURCE_ID = '11111111-1111-4111-8111-111111111111'
const TARGET_ID = '22222222-2222-4222-8222-222222222222'
const EARLIER = new Date('2026-01-01T00:00:00.000Z')

function contactRow(id: string, tenantId: string) {
  return {
    id,
    tenant_id: tenantId,
    first_name: 'Fixture',
    last_name: 'Contact',
    title_before: null,
    title_after: null,
    nickname: null,
    avatar_url: null,
    linkedin_url: null,
    formality: 'unknown',
    preferred_language: 'unknown',
    gender: 'unknown',
    contacts: {},
    tags: {},
    notes: null,
    metadata: {},
    created_at: EARLIER,
    updated_at: EARLIER,
  }
}
function knowledgeRow(id: string, tenantId: string, primaryEntityId: string) {
  return {
    id,
    tenant_id: tenantId,
    record_type: 'entity_profile',
    primary_entity_type: 'contact',
    primary_entity_id: primaryEntityId,
    is_current: true,
    invalidated_at: null,
    updated_at: EARLIER,
  }
}

async function expectReviewRequired() {
  await expect(
    contactService.mergeContacts({
      tenantId: TENANT,
      sourceContactId: SOURCE_ID,
      targetContactId: TARGET_ID,
    })
  ).rejects.toMatchObject({ code: 'MERGE_REVIEW_REQUIRED', statusCode: 409 })
}

beforeEach(() => {
  memory.reset()
  learnerQueueAdd.mockClear()
  memory.seed('contact', [contactRow(SOURCE_ID, TENANT), contactRow(TARGET_ID, TENANT)])
  memory.seed('ai_knowledge_record', [
    knowledgeRow('source', TENANT, SOURCE_ID),
    knowledgeRow('target', TENANT, TARGET_ID),
    knowledgeRow('other-tenant', OTHER_TENANT, SOURCE_ID),
  ])
})

describe('PersonService.mergeContacts retired compatibility surface', () => {
  it('requires canonical preview and confirm without deleting either contact', async () => {
    const before = memory.rows('contact')
    await expectReviewRequired()
    expect(memory.rows('contact')).toEqual(before)
    expect(memory.rows('ai_knowledge_job')).toEqual([])
    expect(learnerQueueAdd).not.toHaveBeenCalled()
  })

  it('leaves source, target, and another tenant knowledge unchanged', async () => {
    const before = memory.rows('ai_knowledge_record')
    await expectReviewRequired()
    expect(memory.rows('ai_knowledge_record')).toEqual(before)
  })

  it('leaves already invalidated knowledge at its original timestamp', async () => {
    memory.seed('ai_knowledge_record', [
      {
        ...knowledgeRow('old-source', TENANT, SOURCE_ID),
        is_current: false,
        invalidated_at: EARLIER,
      },
    ])
    const before = memory.rows('ai_knowledge_record')
    await expectReviewRequired()
    expect(memory.rows('ai_knowledge_record')).toEqual(before)
  })

  it('requires review even if neither contact has knowledge', async () => {
    memory.seed('ai_knowledge_record', [])
    const contacts = memory.rows('contact')
    await expectReviewRequired()
    expect(memory.rows('contact')).toEqual(contacts)
    expect(memory.rows('ai_knowledge_job')).toEqual([])
  })

  it('requires a preview even with an explicit actor', async () => {
    const contacts = memory.rows('contact')
    await expect(
      contactService.mergeContacts(
        {
          tenantId: TENANT,
          sourceContactId: SOURCE_ID,
          targetContactId: TARGET_ID,
        },
        {
          traceId: 'merge-review-test',
          actorType: 'user',
          actorId: TARGET_ID,
          source: 'test',
          tenantId: TENANT,
        }
      )
    ).rejects.toMatchObject({ code: 'MERGE_REVIEW_REQUIRED', statusCode: 409 })
    expect(memory.rows('contact')).toEqual(contacts)
  })

  it('does not call either knowledge side effect before review', async () => {
    const invalidate = vi.spyOn(getKnowledgeJobService(), 'invalidatePrimaryEntity')
    const refresh = vi.spyOn(getKnowledgeJobService(), 'enqueueEntityRefresh')
    await expectReviewRequired()
    expect(invalidate).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    invalidate.mockRestore()
    refresh.mockRestore()
  })

  it('rejects a self-merge without mutation', async () => {
    const before = memory.rows('contact')
    await expect(
      contactService.mergeContacts({
        tenantId: TENANT,
        sourceContactId: SOURCE_ID,
        targetContactId: SOURCE_ID,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 })
    expect(memory.rows('contact')).toEqual(before)
  })
})

describe('legacy merge route handoff', () => {
  it('passes an authenticated actor to the reviewed merge facade', async () => {
    const mergeLegacy = vi
      .spyOn(ContactMergeService.prototype, 'mergeLegacy')
      .mockResolvedValue(contactRow(TARGET_ID, TENANT) as never)
    const app = Fastify()
    try {
      await app.register(contactRoutes)
      const response = await app.inject({
        method: 'POST',
        url: `/${SOURCE_ID}/merge`,
        payload: { target_contact_id: TARGET_ID },
      })
      expect(response.statusCode).toBe(200)
      expect(response.json()).toMatchObject({
        success: true,
        merged_into_contact_id: TARGET_ID,
      })
      expect(mergeLegacy).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: TENANT,
          tenantRole: 'user',
          user: { id: '33333333-3333-4333-8333-333333333333' },
        }),
        SOURCE_ID,
        TARGET_ID
      )
    } finally {
      await app.close()
      mergeLegacy.mockRestore()
    }
  })
})
