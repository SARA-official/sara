import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ native: vi.fn(), generate: vi.fn(), resolve: vi.fn(), conversation: vi.fn() }))
vi.mock('../../ai-runtime/profiles', () => ({ runtimeProfileResolver: { resolve: state.resolve } }))
vi.mock('../../ai-runtime/gateway/AIModelGateway', () => ({
  AIModelGateway: class { evaluateNativeIntent = state.native; generate = state.generate },
}))
vi.mock('../chat/ChatPredecider', () => ({ readAuthorizedConversation: state.conversation }))

import { createRecordingKysely } from '../../tests/recording-kysely'
import { KnowledgeRetractionService } from './KnowledgeRetractionService'

const input = { tenantId: 'tenant', userId: 'user', unitId: 'unit', threadId: 'thread', turnId: 'turn', runId: 'run',
  sessionId: 'session', sourceMessageId: 'request', sourceCreatedAt: new Date(0), request: 'Forget that.' }
function withdraw() {
  const { db } = createRecordingKysely(() => [{ id: 'original', thread_id: 'thread' }])
  const service = new KnowledgeRetractionService(db)
  vi.spyOn(service as never, 'target').mockResolvedValue({} as never)
  vi.spyOn(service, 'readReceiptUnit').mockResolvedValue({ value: 'A saved statement', unit_type: 'observation',
    lineage: { sources: [{ object_type: 'chat_message', object_id: 'original' }], evidence_refs: [] } } as never)
  return service.authorizeChatWithdrawal(input as never)
}
const failing = (code: string) => Object.assign(new Error(code), { code })
const answer = (target: string, other: object = {}) => ({ provider: 'deepseek', model: 'set-model', stop_reason: 'final',
  final_text: JSON.stringify({ target }), ...other })

beforeEach(() => {
  vi.resetAllMocks()
  state.resolve.mockResolvedValue({ profile: { model: 'set-model' }, capability: { provider: 'deepseek' } })
  state.conversation.mockResolvedValue({ messages: [{ role: 'user', content: 'A saved statement' }], ids: ['original'] })
})

describe('withdrawing in a workspace where Jev cannot answer', () => {
  it.each([
    ['no assignment', () => state.native.mockResolvedValue({ status: 'unavailable', reason: 'disabled' })],
    ['a text model as judge', () => state.native.mockResolvedValue({ status: 'unavailable', reason: 'unsupported' })],
    ['no access for Jev', () => state.native.mockRejectedValue(failing('AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING'))],
  ] as const)('asks the model of the workspace the same question: %s', async (_case, arrange) => {
    arrange()
    state.generate.mockResolvedValueOnce(answer('current_conversation_statement'))
    await expect(withdraw()).resolves.toMatchObject({ status: 'resolved', unit_id: 'unit' })
    expect(state.generate).toHaveBeenCalledWith(expect.objectContaining({ workload: 'chat.utility', resolved_profile: await state.resolve() }))
    state.generate.mockResolvedValueOnce(answer('ambiguous'))
    await expect(withdraw()).resolves.toMatchObject({ code: 'KNOWLEDGE_WITHDRAWAL_TARGET_AMBIGUOUS' })
  })

  it('takes no unknown answer, no cut answer and no answer of a fallback model for a decision', async () => {
    state.native.mockResolvedValue({ status: 'unavailable', reason: 'disabled' })
    for (const given of [answer('something else'), answer('current_conversation_statement', { stop_reason: 'length' }),
      answer('current_conversation_statement', { model: 'fallback-model' }), answer('current_conversation_statement', { provider: 'qwen' })]) {
      state.generate.mockResolvedValueOnce(given)
      await expect(withdraw()).resolves.toMatchObject({ code: 'KNOWLEDGE_WITHDRAWAL_TARGET_CHECK_UNAVAILABLE_RETRYABLE' })
    }
  })

  it('says that a model is missing when nobody can answer', async () => {
    state.native.mockResolvedValue({ status: 'unavailable', reason: 'disabled' })
    state.resolve.mockRejectedValue(failing('AI_RUNTIME_MODEL_NOT_CONFIGURED'))
    await expect(withdraw()).resolves.toMatchObject({ status: 'rejected', code: 'KNOWLEDGE_WITHDRAWAL_MODEL_MISSING' })
  })

  it('does not change the judge during an outage of a configured Jev', async () => {
    state.native.mockRejectedValue(new Error('provider unavailable'))
    await expect(withdraw()).resolves.toMatchObject({ code: 'KNOWLEDGE_WITHDRAWAL_TARGET_CHECK_UNAVAILABLE_RETRYABLE' })
    expect(state.generate).not.toHaveBeenCalled()
  })
})
