import Fastify, { type FastifyReply } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const COMPANY_ID = '22222222-2222-4222-8222-222222222222'

const state = vi.hoisted(() => ({
  listCalls: [] as Array<Record<string, unknown>>,
  pageCalls: [] as Array<Record<string, unknown>>,
}))

vi.mock('../../middleware/auth', () => ({
  requireAuth: async (
    request: { tenantId?: string; user?: { id: string } },
    _reply: FastifyReply
  ) => {
    request.tenantId = TENANT_ID
    request.user = { id: '33333333-3333-4333-8333-333333333333' }
  },
}))

vi.mock('../../middleware/request-context', () => ({
  getRequestActorContext: vi.fn(() => ({
    actorType: 'user',
    actorId: '33333333-3333-4333-8333-333333333333',
    tenantId: TENANT_ID,
    source: 'api',
  })),
}))

vi.mock('../../services/NoteService', () => ({
  noteService: {
    list: vi.fn(async (input: Record<string, unknown>) => {
      state.listCalls.push(input)
      return [{ id: 'legacy-note' }]
    }),
    listPage: vi.fn(async (input: Record<string, unknown>) => {
      state.pageCalls.push(input)
      return {
        items: [{ id: 'paged-note' }],
        page_info: {
          page: 2,
          page_size: 25,
          total: 26,
          total_pages: 2,
          has_next_page: false,
          has_previous_page: true,
        },
      }
    }),
  },
}))

vi.mock('../../services/AIService', () => ({ createAIService: vi.fn() }))
vi.mock('../../services/KnowledgeJobService', () => ({ getKnowledgeJobService: vi.fn() }))
vi.mock('../../ai-runtime/workloads', () => ({ persistentAIWorkloadResolver: {} }))

import { noteRoutes } from '../notes'

describe('notes list pagination contract', () => {
  beforeEach(() => {
    state.listCalls = []
    state.pageCalls = []
  })

  it('keeps the legacy unpaged response as the existing bare array', async () => {
    const server = Fastify()
    await server.register(noteRoutes)
    const response = await server.inject({
      method: 'GET',
      url: `/api/notes?linked_entity_type=company&linked_entity_id=${COMPANY_ID}`,
    })
    await server.close()

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual([{ id: 'legacy-note' }])
    expect(state.listCalls).toEqual([
      expect.objectContaining({
        tenantId: TENANT_ID,
        linkedEntityType: 'company',
        linkedEntityId: COMPANY_ID,
      }),
    ])
    expect(state.pageCalls).toHaveLength(0)
  })

  it('uses the complete paged owner when paging is explicitly requested', async () => {
    const server = Fastify()
    await server.register(noteRoutes)
    const response = await server.inject({
      method: 'GET',
      url: `/api/notes?linked_entity_type=company&linked_entity_id=${COMPANY_ID}&page=2&page_size=25`,
    })
    await server.close()

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      items: [{ id: 'paged-note' }],
      page_info: { page: 2, page_size: 25, total: 26, total_pages: 2 },
    })
    expect(state.pageCalls).toEqual([
      expect.objectContaining({
        tenantId: TENANT_ID,
        linkedEntityType: 'company',
        linkedEntityId: COMPANY_ID,
        page: 2,
        pageSize: 25,
      }),
    ])
    expect(state.listCalls).toHaveLength(0)
  })
})
