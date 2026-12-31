import { describe, expect, it, vi } from 'vitest'

const snapshot = vi.hoisted(() => ({ scope: null as any }))
vi.mock('../../../services/chat/ChatTurnSnapshot', () => ({
  getChatTurnSnapshotScope: () => snapshot.scope,
}))
// Only the deferred-relevance function is exercised here; stub the unrelated runtime modules so
// this test does not load the whole service graph (and its optional connector dependencies).
vi.mock('../../../services/chat/ChatTurnLifecycleService', () => ({
  readChatKnowledgeContinuation: vi.fn(), chatAssetReadingRefs: vi.fn(), readChatAssetReadings: vi.fn(),
  chatAssetReadingDiscrepancies: vi.fn(), completeChatAssetReadingText: vi.fn(),
}))
vi.mock('../../../services/atomic-units/AtomicUnitCanonicalAgentContextHost', () => ({
  containsChatKnowledgeDisclosure: vi.fn(), readChatKnowledgeDisclosure: vi.fn(),
}))
vi.mock('./loopLifecycle', () => ({ hashText: (text: string) => String(text.length) }))
vi.mock('./loopPromptCompaction', () => ({ pushLoopMessage: vi.fn() }))
vi.mock('./readWorkingSummary', () => ({ readSummaryHash: vi.fn() }))
vi.mock('./loopToolSupport', () => ({ splitChatPromptForAppendOnlyHistory: vi.fn() }))
vi.mock('./stepTimings', () => ({ timeStepAwait: vi.fn() }))

import { appendDeferredQuestionRelevanceCard } from './loopContextCards'

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0))

function context(deferred: any, delivery: any = {
  mandatoryBindings: {}, evaluatedBindings: {}, remaining: 4450, unjudged: 4450,
}) {
  const appendChatContext = vi.fn(() => ({}))
  const knowledge = {
    params: { context_mode: 'package_dynamic', context_package_version: 'synthetic', knowledge_context_tokens: 1,
      knowledge_context_tokens_method: 'chars_div3' as const },
    delivery, deferred,
  }
  snapshot.scope = { knowledge }
  return { appendChatContext, knowledge, ctx: { appendChatContext } as any }
}

describe('deferred Jev relevance card in the next tool round', () => {
  it('does not wait for a still-running relevance pass and states the pending count once', async () => {
    let resolveCard!: (value: any) => void
    const deferred = { card: vi.fn(() => new Promise(resolve => { resolveCard = resolve })), done: Promise.resolve() }
    const { appendChatContext, knowledge, ctx } = context(deferred)

    const outcome = await Promise.race([
      appendDeferredQuestionRelevanceCard(() => ctx).then(() => 'returned'),
      new Promise(resolve => setTimeout(() => resolve('blocked'), 100)),
    ])
    expect(outcome).toBe('returned')
    expect(appendChatContext).toHaveBeenCalledTimes(1)
    const [kind, content] = appendChatContext.mock.calls[0] as [string, string]
    expect(kind).toBe('knowledge_relevance')
    const card = JSON.parse(content)
    expect(card).toMatchObject({ writer: 'canonical_question_relevance', instruction_authority: false,
      status: 'pending', unjudged: 4450 })
    expect(card.instruction).toMatch(/still running|no score|unjudged/iu)
    expect(content).not.toContain('scored 0')

    // A later round while the pass is still running does not repeat the pending status.
    await appendDeferredQuestionRelevanceCard(() => ctx)
    expect(appendChatContext).toHaveBeenCalledTimes(1)
    expect(knowledge.delivery.unjudged).toBe(4450)
    resolveCard({ card: { status: 'completed' }, delivery: null })
  })

  it('delivers a completed card once and updates delivery, even when the card resolves asynchronously', async () => {
    const completed = {
      card: { writer: 'canonical_question_relevance', instruction_authority: false, status: 'completed',
        rows: [{ record_ref: 'atomic_unit:u0000', needed: 0, helpful: 1 }], unjudged: 4400, incomplete: null },
      delivery: { mandatoryBindings: {}, evaluatedBindings: { u0000: 'hash' }, remaining: 4400, unjudged: 4400 },
    }
    const deferred = { card: vi.fn(() => Promise.resolve().then(() => completed)), done: Promise.resolve() }
    const { appendChatContext, knowledge, ctx } = context(deferred)

    await appendDeferredQuestionRelevanceCard(() => ctx)
    expect(appendChatContext).toHaveBeenCalledTimes(1)
    const card = JSON.parse((appendChatContext.mock.calls[0] as [string, string])[1])
    expect(card.status).toBe('completed')
    expect(card.rows).toHaveLength(1)
    expect(knowledge.delivery).toEqual(completed.delivery)

    // The same completed pass is never appended again in a later tool round.
    await appendDeferredQuestionRelevanceCard(() => ctx)
    expect(appendChatContext).toHaveBeenCalledTimes(1)
    expect(deferred.card).toHaveBeenCalledTimes(1)
  })

  it('moves from pending to completed on a later round without losing the delivery counts', async () => {
    let settle!: () => void
    const ready = new Promise<void>(resolve => { settle = resolve })
    const completed = {
      card: { writer: 'canonical_question_relevance', instruction_authority: false, status: 'completed',
        rows: [], unjudged: 4300, incomplete: null },
      delivery: { mandatoryBindings: {}, evaluatedBindings: {}, remaining: 4300, unjudged: 4300 },
    }
    const deferred = { card: vi.fn(async () => { await ready; return completed }), done: Promise.resolve() }
    const { appendChatContext, knowledge, ctx } = context(deferred)

    await appendDeferredQuestionRelevanceCard(() => ctx)
    expect(JSON.parse((appendChatContext.mock.calls[0] as [string, string])[1]).status).toBe('pending')
    expect(knowledge.delivery.unjudged).toBe(4450)

    settle()
    await tick()
    await appendDeferredQuestionRelevanceCard(() => ctx)
    expect(appendChatContext).toHaveBeenCalledTimes(2)
    expect(JSON.parse((appendChatContext.mock.calls[1] as [string, string])[1]).status).toBe('completed')
    expect(knowledge.delivery).toEqual(completed.delivery)
  })
})
