import { beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('tsdav', () => ({}))

const calls = vi.hoisted(() => ({ authority: vi.fn(), sender: vi.fn(), program: vi.fn(), current: vi.fn() }))
vi.mock('../chat/memory-pass/ChatMemoryPassAuthority', () => ({ requireChatMemoryPassAuthority: vi.fn() }))
vi.mock('../../ai-employees/canonical/runtime/chatMemoryPassWire', () => ({
  chatProgramMemorySourcesCurrent: calls.current, readChatProgramMemorySteps: calls.program,
  chatProgramResultContains: (result: string, quote: string) => result.includes(quote),
}))
vi.mock('./KnowledgeRunAuthority', async original => ({
  ...await original<object>(),
  requireKnowledgeRunAuthority: calls.authority,
}))
vi.mock('../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService', () => ({
  createChatRegistry: vi.fn(), ensureStatementUserSubject: vi.fn(), materializationOutcome: vi.fn(),
  materializeGovernedChatCandidate: vi.fn(), normalizedStatement: vi.fn(), readChatSourceSenderClass: calls.sender,
  readSourceContext: vi.fn(), resolveChatAuthority: vi.fn(), resolveObjectRefId: vi.fn(),
}))
vi.mock('../../settings/semantic-memory/SemanticMemoryLearningPolicy', () => ({
  semanticMemoryLearningAllowed: vi.fn().mockResolvedValue(false),
}))

import { writeSaraConclusion } from './SaraConclusionWriter'

const scope = {
  tenantId: 'tenant', userId: 'user', sessionId: 'session', runId: 'run', stepId: 'step',
  leaseOwner: 'worker', leaseGeneration: 1, threadId: 'thread', sourceMessageId: 'message',
}

describe('SARA conclusion preloaded authority', () => {
  beforeEach(() => {
    calls.authority.mockReset()
    calls.sender.mockReset()
  })

  it('does not use a self-referential save or correction as evidence after a program issue', async () => {
    const authority = { origin: 'chat' as const, agentId: 'agent', userMessage: 'message', programReadIssue: true as const }
    for (const correctsUnitId of [undefined, 'target']) {
      const result = await writeSaraConclusion({ isTransaction: true } as never, {
        scope, statement: 'The result cannot be read.', authority, sender: 'owner', correctsUnitId,
      })
      expect(result).toEqual({ status: 'abstained', reason: 'RUN_STATEMENT_POLICY:PROGRAM_SOURCE_REQUIRED' })
    }
  })

  it('reopens the program and rejects a literal guest quote as proof of a host issue', async () => {
    const statement = 'I cannot use this tool.'
    const step = { id: 'step', replyId: 'reply', quote: statement }
    const input = { statement, memoryPass: { authority: { source: scope } as never,
      steps: [step], explicitlyRequested: true } }
    const check = () => writeSaraConclusion({ isTransaction: true } as never, input)
    const page = (shape: string) => [{ ...step, evidence: { result: statement, sources: { sourceRefs: ['source'] }, reads: [{ host: { status: 'served', shape } }] } }]
    calls.program.mockResolvedValue(page('invalid_result_shape'))
    calls.current.mockResolvedValueOnce(false).mockResolvedValue(true)
    expect(await check()).toEqual({ status: 'rejected', reason: 'SOURCE_NOT_FOUND_OR_NOT_READABLE' })
    expect(await check()).toEqual({ status: 'abstained', reason: 'RUN_STATEMENT_POLICY:PROGRAM_SOURCE_REQUIRED' })
    calls.program.mockResolvedValue([{ ...page('original')[0], failedProgramInReply: true }])
    const replyOnly = { ...input, memoryPass: { ...input.memoryPass, steps: [{ id: 'step', replyId: 'reply' }] } }
    expect(await writeSaraConclusion({ isTransaction: true } as never, replyOnly))
      .toEqual({ status: 'abstained', reason: 'RUN_STATEMENT_POLICY:PROGRAM_SOURCE_REQUIRED' })
    // An independent exact quote from a healthy step still proceeds to policy checks.
    expect(await check()).toMatchObject({ status: 'rejected', reason: 'RESEARCH_LEARNING_DISABLED_OR_INSTRUCTION_REQUIRED' })
  })

  it('uses the already-read authority and sender without reading them again before the fence', async () => {
    const authority = { origin: 'chat' as const, agentId: 'agent', userMessage: 'message', plannerQuestion: false }
    const result = await writeSaraConclusion({ isTransaction: true } as never, {
      scope, statement: 'Check Moco for open invoices.', authority, sender: 'owner',
    } as never)
    expect(result).toMatchObject({ status: 'rejected', reason: 'RESEARCH_LEARNING_DISABLED_OR_INSTRUCTION_REQUIRED' })
    expect(calls.authority).not.toHaveBeenCalled()
    expect(calls.sender).not.toHaveBeenCalled()
  })
})
