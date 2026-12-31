import { beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('./AutoContactCreator', () => ({ autoContactCreator: { create: vi.fn() } }))
import { autoContactCreator } from './AutoContactCreator'
import { createQuestionContactsForGroundedBundle } from './ChatQuestionContactCreation'

const runtime = { input: {
  tenantId: '00000000-0000-4000-8000-000000000001',
  userId: '84485db2-0c69-411a-bb35-39eeb31349f1',
  agentId: '00000000-0000-4000-8000-000000000002',
  turnId: '00000000-0000-4000-8000-000000000003',
  threadId: '00000000-0000-4000-8000-000000000004',
}, runId: '00000000-0000-4000-8000-000000000005' }
beforeEach(() => vi.clearAllMocks())

describe('question person creation from the already committed typed Jev receipt', () => {
  it('preserves separate literal titles, name and turn origin without another model call', async () => {
    await createQuestionContactsForGroundedBundle({ purpose: 'person', targets: [{
      kind: 'person', name: 'TEST Familie', honorific_prefix: ['DI', 'Dr.'], post_nominals: ['MBA'],
    }] }, 'Was steht zu DI Dr. TEST Familie, MBA?', runtime)
    expect(autoContactCreator.create).toHaveBeenCalledOnce()
    expect(autoContactCreator.create).toHaveBeenCalledWith(expect.objectContaining({
      firstName: 'TEST', lastName: 'Familie', titleBefore: 'DI Dr.', titleAfter: 'MBA',
      source: expect.objectContaining({ kind: 'chat_question', id: runtime.input.turnId,
        turnId: runtime.input.turnId, threadId: runtime.input.threadId, runId: runtime.runId }),
    }))
  })

  it('does not create an invented name, title, topic, or an unbound question', async () => {
    const person = { kind: 'person' as const, name: 'TEST Familie' }
    await createQuestionContactsForGroundedBundle({ purpose: 'person', targets: [person] }, 'Hallo', runtime)
    await createQuestionContactsForGroundedBundle({ purpose: 'person', targets: [
      { ...person, honorific_prefix: ['Professor'] },
    ] }, 'TEST Familie', runtime)
    await createQuestionContactsForGroundedBundle({ purpose: 'person', targets: [
      { ...person, honorific_prefix: ['Dr'] },
    ] }, 'Adresse TEST Familie', runtime)
    await createQuestionContactsForGroundedBundle({ purpose: 'document', targets: [
      { kind: 'topic', name: 'TEST Familie' },
    ] }, 'TEST Familie', runtime)
    await createQuestionContactsForGroundedBundle({ purpose: 'person', targets: [person] }, 'TEST Familie',
      { ...runtime, input: { ...runtime.input, turnId: null } })
    expect(autoContactCreator.create).not.toHaveBeenCalled()
  })

  it('passes the same title-free person through the canonical creator in three fresh chats', async () => {
    for (const [index, question] of ['Who is TEST 1.78 1605 Fiktivperson?',
      'What do we know about TEST 1.78 1605 Fiktivperson?',
      'Find documents for TEST 1.78 1605 Fiktivperson.'].entries()) {
      await createQuestionContactsForGroundedBundle({ purpose: 'person', targets: [{
        kind: 'person', name: 'TEST 1.78 1605 Fiktivperson',
      }] }, question, { ...runtime, input: { ...runtime.input,
        turnId: `00000000-0000-4000-8000-00000000001${index}`,
        threadId: `00000000-0000-4000-8000-00000000002${index}`,
      } })
    }
    expect(autoContactCreator.create).toHaveBeenCalledTimes(3)
    for (const [call] of vi.mocked(autoContactCreator.create).mock.calls) {
      expect(call).toMatchObject({ firstName: 'TEST', lastName: '1.78 1605 Fiktivperson',
        source: { kind: 'chat_question' } })
      expect(call.active).not.toBe(true)
    }
    expect(new Set(vi.mocked(autoContactCreator.create).mock.calls.map(([call]) => call.source.threadId)).size).toBe(3)
  })
})
