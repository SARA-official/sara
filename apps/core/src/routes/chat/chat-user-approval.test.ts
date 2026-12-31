import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { ChatUserApprovalService } from '../../services/chat/ChatUserApprovalService'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { OperationError } from '../../utils/errors'
import { messageRoutes } from './messages'

const mocks = vi.hoisted(() => ({
  auth: vi.fn(), database: vi.fn(), listMessagesPage: vi.fn(), getThreadById: vi.fn(),
  execute: vi.fn(), provenance: vi.fn(),
}))
vi.mock('../../middleware/auth', async importOriginal => ({
  ...await importOriginal<typeof import('../../middleware/auth')>(),
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => mocks.auth(request, reply),
}))
vi.mock('../../config/database', async importOriginal => ({
  ...await importOriginal<typeof import('../../config/database')>(),
  getDatabase: (): Kysely<Database> => mocks.database() ?? ({} as Kysely<Database>),
}))
vi.mock('../../services/ChatService', async importOriginal => ({
  ...await importOriginal<typeof import('../../services/ChatService')>(),
  chatService: { listMessagesPage: mocks.listMessagesPage, getThreadById: mocks.getThreadById },
}))
vi.mock('../../services/ProactivePolicy', async importOriginal => ({
  ...await importOriginal<typeof import('../../services/ProactivePolicy')>(),
  readProactiveBinding: async () => null,
}))
vi.mock('../../services/ProactivePrivacy', async importOriginal => ({
  ...await importOriginal<typeof import('../../services/ProactivePrivacy')>(),
  assertProactiveThreadWritable: async () => undefined,
}))
vi.mock('../runTestProvenance', async importOriginal => ({
  ...await importOriginal<typeof import('../runTestProvenance')>(),
  withRequestRunTestProvenance: (request: FastifyRequest, work: () => unknown) => mocks.provenance(request, work),
}))
vi.mock('../../coreengine', () => ({ coreEngine: { execute: mocks.execute } }))
vi.mock('../../services/chat/ChatAdmissionService', async importOriginal => ({
  ...await importOriginal<typeof import('../../services/chat/ChatAdmissionService')>(),
  chatAdmissionService: { preflight: async () => null },
}))
vi.mock('./chatEnginePresets', async importOriginal => ({
  ...await importOriginal<typeof import('./chatEnginePresets')>(),
  readChatEnginePresetSelection: async () => null,
}))

const tenantId = '00000000-0000-4000-8000-000000000001'
const ownerId = '11111111-1111-4111-8111-111111111111'
const otherUser = '22222222-2222-4222-8222-222222222222'
const threadId = '33333333-3333-4333-8333-333333333333'
const approvalId = '44444444-4444-4444-8444-444444444444'
const userMessageId = '55555555-5555-4555-8555-555555555555'
const finalMessageId = '66666666-6666-4666-8666-666666666666'
const effects = [{
  routine_id: '77777777-7777-4777-8777-777777777777', request_id: '88888888-8888-4888-8888-888888888888',
  name: 'Test routine', reason: 'Test deletion request', cadence: { kind: 'daily', time: '09:00' } as const,
}]
const messagesUrl = `/api/chat/threads/${threadId}/messages`
const decisionUrl = `/api/chat/threads/${threadId}/approvals/${approvalId}/decision`
const session = { authorization: 'Bearer fixture-owner-session' }
const pendingRow = { id: approvalId, effect_kind: 'routine_delete', effects, state: 'pending', result: null,
  decided_by: null, decided_at: null }
const pending = {
  id: approvalId, kind: 'routine_delete', effects: effects.map(effect => ({
    ...effect, state: 'pending' as const, decided_by: null, decided_at: null,
  })),
  state: 'pending', result: null, decided_by: null, decided_at: null,
  restoration: { reversible: true, restore_window_days: null },
} as const
const accept = { decision: 'accept', routine_ids: [effects[0]!.routine_id] } as const
const accepted = {
  ...pending, state: 'accepted' as const,
  decided_by: ownerId, decided_at: '2026-12-03T20:01:00Z',
  effects: effects.map(effect => ({
    ...effect, state: 'accepted' as const, decided_by: ownerId, decided_at: '2026-12-03T20:01:00Z',
  })),
  result: { count: 1, outcome: 'trashed' as const, decision: 'accept' as const,
    entries: effects.map(({ routine_id, request_id }) => ({ routine_id, request_id, state: 'accepted' as const })) },
}
const userMessage = { id: userMessageId, thread_id: threadId, role: 'user', content: 'I accept.', created_at: '2026-12-03T20:00:00Z' }
let app: FastifyInstance

beforeEach(async () => {
  vi.resetAllMocks()
  mocks.auth.mockImplementation(async (request: FastifyRequest, reply: FastifyReply) => {
    const authorization = request.headers.authorization
    if (authorization !== session.authorization && authorization !== 'Bearer fixture-other-session') {
      return reply.status(401).send({ error: 'Unauthorized' })
    }
    request.tenantId = tenantId
    request.user = { id: authorization === session.authorization ? ownerId : otherUser } as FastifyRequest['user']
  })
  mocks.provenance.mockImplementation((_request, work) => work())
  mocks.getThreadById.mockResolvedValue({ id: threadId, tenant_id: tenantId, owner_user_id: ownerId })
  mocks.listMessagesPage.mockResolvedValue({
    messages: [userMessage, { id: finalMessageId, thread_id: threadId, role: 'assistant', content: 'Choose in the approval block.' }],
    page: { limit: 50, total_count: 2, returned_count: 2, older_count: 0, has_older: false },
  })
  app = Fastify()
  await app.register(messageRoutes, { prefix: '/api/chat' })
})
afterEach(async () => {
  await app.close()
  vi.restoreAllMocks()
})

describe('Chat approval decision route', () => {
  it('decision_requires_verified_owner_session', async () => {
    const decide = vi.spyOn(ChatUserApprovalService.prototype, 'decide')
      .mockImplementation(async scope => {
        if (scope.userId !== ownerId) throw new OperationError('Chat approval not found.', 'CHAT_APPROVAL_NOT_FOUND', 404)
        return accepted
      })
    const post = (headers?: typeof session) => app.inject({
      method: 'POST', url: decisionUrl, headers, payload: accept,
    })
    expect((await post()).statusCode).toBe(401)
    expect(decide).not.toHaveBeenCalled()
    expect((await post({ authorization: 'Bearer fixture-other-session' })).statusCode).toBe(404)
    const result = await post(session)
    expect(result.statusCode).toBe(200)
    expect(result.json()).toEqual(accepted)
    expect(decide).toHaveBeenLastCalledWith({ tenantId, userId: ownerId, threadId }, approvalId, accept)
    expect(mocks.provenance).toHaveBeenCalledTimes(2)
  })

  it('rejects_service_and_agent_callers', async () => {
    const decide = vi.spyOn(ChatUserApprovalService.prototype, 'decide')
    for (const headers of [{ 'x-service-role-key': 'fixture-service-key' }, { 'x-actor-type': 'agent' },
      { 'x-source': 'canonical-agent' }, { 'x-source': 'tool_broker' }, { 'x-source': 'tool-broker' }]) {
      const result = await app.inject({
        method: 'POST', url: decisionUrl, headers: { ...session, ...headers }, payload: accept,
      })
      expect(result.statusCode).toBe(403)
      expect(result.json().error.code).toBe('CHAT_APPROVAL_OWNER_CLICK_REQUIRED')
    }
    expect(decide).not.toHaveBeenCalled()
  })

  it('rejects_client_supplied_effects', async () => {
    const decide = vi.spyOn(ChatUserApprovalService.prototype, 'decide')
    const result = await app.inject({
      method: 'POST', url: decisionUrl, headers: session,
      payload: { ...accept, effects, user_id: ownerId, tenant_id: tenantId },
    })
    expect(result.statusCode).toBe(400)
    expect(decide).not.toHaveBeenCalled()
  })

  it('requires_an_explicit_selection_for_acceptance', async () => {
    const decide = vi.spyOn(ChatUserApprovalService.prototype, 'decide')
    const result = await app.inject({
      method: 'POST', url: decisionUrl, headers: session, payload: { decision: 'accept' },
    })
    expect(result.statusCode).toBe(400)
    expect(decide).not.toHaveBeenCalled()
  })

  it('typed_acceptance_leaves_proposal_pending', async () => {
    const decide = vi.spyOn(ChatUserApprovalService.prototype, 'decide')
    mocks.execute.mockResolvedValue({ anchors: [], data: [{ type: 'chat.message.create.result', message: userMessage }] })
    const { db } = createRecordingKysely(() => [{
      ...pendingRow, final_message_id: finalMessageId,
    }])
    mocks.database.mockReturnValue(db)
    const result = await app.inject({
      method: 'POST', url: messagesUrl, remoteAddress: '192.0.2.10', headers: session,
      payload: { content: userMessage.content, engine_preset: 'auto' },
    })
    expect(result.statusCode).toBe(201)
    expect(result.json()).toMatchObject({ role: 'user', content: userMessage.content })
    expect(decide).not.toHaveBeenCalled()
    const page = await app.inject({ method: 'GET', url: messagesUrl, headers: session })
    expect(page.json()[1].chat_user_approvals).toEqual([pending])
  })

  it('projects_only_to_request_owner', async () => {
    const { db, queries } = createRecordingKysely(index => index === 0 ? [{
      ...pendingRow, final_message_id: finalMessageId,
    }] : [])
    mocks.database.mockReturnValue(db)
    const ownerPage = await app.inject({ method: 'GET', url: messagesUrl, headers: session })
    expect(ownerPage.statusCode).toBe(200)
    expect(ownerPage.json()[0].chat_user_approvals).toBeUndefined()
    expect(ownerPage.json()[1].chat_user_approvals).toEqual([pending])
    expect(queries[0]?.parameters).toEqual([tenantId, ownerId, threadId, [finalMessageId]])
    expect(queries[0]?.sql).toContain('"turn"."requested_by_user_id" = "approval"."user_id"')

    const otherPage = await app.inject({
      method: 'GET', url: messagesUrl, headers: { authorization: 'Bearer fixture-other-session' },
    })
    expect(otherPage.statusCode).toBe(200)
    expect(otherPage.json()[1].chat_user_approvals).toBeUndefined()
    expect(queries[1]?.parameters).toEqual([tenantId, otherUser, threadId, [finalMessageId]])
  })
})
