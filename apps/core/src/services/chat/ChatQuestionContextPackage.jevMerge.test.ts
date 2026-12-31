/*
 * Offline characterization of the Jev relevance merge in the chat question package.
 *
 * Product path under test (branch lane/dev-block-20261220, base origin/dev 031783c410):
 *   canonical/context -> buildChatQuestionContextPackage({deferRelevance:true})
 *     -> deferredQuestionPackage (first prompt, judged: [])
 *     -> selectQuestionPackage (Jev batches, judged.push)
 *     -> deferredQuestionRelevanceCard (merge of later batches into the next tool round)
 *
 * Only the KnowledgeAtomicReadGateway, AIModelGateway and logging/env boundaries are
 * mocked. Every candidate and every Jev answer is synthetic. No provider, DB or worker
 * is started.
 */
import { buildChatQuestionContextPackage } from './ChatQuestionContextPackage'

const h = vi.hoisted(() => ({
  read: vi.fn(),
  readUnitVersions: vi.fn(),
  evaluateNativeIntent: vi.fn(),
  markChatTurn: vi.fn(),
}))

vi.mock('../../observability/logolytics', async importOriginal => ({
  ...await importOriginal<typeof import('../../observability/logolytics')>(),
  markChatTurn: h.markChatTurn,
}))
vi.mock('../read-adapters/KnowledgeAtomicReadGateway', () => ({
  KnowledgeAtomicReadGateway: class { readQuestionPage = h.read; readUnitVersions = h.readUnitVersions },
}))
vi.mock('../../ai-runtime/gateway/AIModelGateway', () => ({
  AIModelGateway: class { evaluateNativeIntent = h.evaluateNativeIntent },
}))
vi.mock('../../ai-runtime/workloads', () => ({
  getAIWorkloadDefinition: () => ({ runtime_key: 'synthetic-runtime', key: 'chat.tool_intent_normalizer' }),
}))
vi.mock('../../config/env', () => ({
  env: { CHAT_CONTEXT_RELEVANCE_THRESHOLD: 0.3 },
}))
vi.mock('../../ai-employees/canonical/runtime/serverEnvelopeNeutralization', () => ({
  neutralizeServerEnvelopes: (text: string) => ({ text }),
}))

const TOTAL = 4450
const request = {
  tenantId: 'synthetic-tenant', userId: 'synthetic-user', agentId: 'synthetic-agent',
  threadId: 'synthetic-thread', sessionId: 'synthetic-session', turnId: 'synthetic-turn',
  receiver: 'owner' as const, question: 'Synthetische Frage zum Thema',
}

function record(index: number, label = 'person.fact', extra: Record<string, unknown> = {}) {
  return {
    ref: 'atomic_unit:u' + String(index).padStart(4, '0'),
    label_key: label,
    unit_type: 'fact',
    value: 'Synthetischer Eintrag ' + index,
    observed_at: '2026-12-18',
    authority_class: 'user_explicit',
    question_version: [1],
    ...extra,
  }
}

function rankedPage(offset: number, firstPageRecords?: unknown[]) {
  const records = offset === 0 && firstPageRecords
    ? firstPageRecords
    : Array.from({ length: Math.min(50, TOTAL - offset) }, (_, i) => record(offset + i))
  return {
    revision: 'synthetic-rev-1',
    omittedCount: 0,
    searched: 4928,
    withoutVector: 563,
    records,
    requiredRecords: [],
    validateQuestionOrder: async () => {},
    rankedWindow: { offset, total: TOTAL, searched: 4928, withoutVector: 563 },
    nextRankedPage: async () => rankedPage(offset + 50),
  }
}

function answerBatch(state: { entries: Record<string, string> }, helpful: number, needed = 0) {
  const keys = Object.keys(state.entries)
  return {
    status: 'completed' as const,
    answers: Object.fromEntries(keys.map((key, index) => [key, {
      type: 'choice' as const,
      probabilities: index < helpful
        ? { needed: index < needed ? 0.7 : 0, helpful: index < needed ? 0 : 1, unrelated: 0 }
        : index < helpful + needed
          ? { needed: 1, helpful: 0, unrelated: 0 }
          : { needed: 0, helpful: 0, unrelated: 1 },
    }])),
  }
}

function gate() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

beforeEach(() => {
  h.read.mockReset()
  h.readUnitVersions.mockReset()
  h.evaluateNativeIntent.mockReset()
  h.markChatTurn.mockReset()
})

it('(a) a batch finished before the main request is merged into the first prompt', async () => {
  const secondBatch = gate()
  const firstBatchDone = gate()
  let batch = 0
  h.evaluateNativeIntent.mockImplementation(async ({ state }) => {
    const current = batch++
    if (current === 0) {
      firstBatchDone.release()
      return answerBatch(state, 8)
    }
    if (current === 1) {
      await secondBatch.promise
      return answerBatch(state, 3)
    }
    return answerBatch(state, 0)
  })
  h.read.mockResolvedValueOnce(rankedPage(0))

  let built: Awaited<ReturnType<typeof buildChatQuestionContextPackage>> | undefined
  try {
    built = await buildChatQuestionContextPackage({} as never, request, { deferRelevance: true })
    expect('deferred' in built).toBe(true)
    // The first batch completed before the main request is assembled.
    await firstBatchDone.promise
    const firstPrompt = (built as { dynamic: { markdown: string }; judged: number }).dynamic
    // What the task requires: the completed first batch is in the FIRST prompt,
    // with its scores/counts visible.
    expect(firstPrompt.markdown).toContain('Jev scored 50')
    expect((built as { judged: number }).judged).toBe(50)
    expect(firstPrompt.markdown).not.toContain('highest relevance n/a')
    expect(firstPrompt.markdown).toMatch(/needed|helpful/u)
    expect(firstPrompt.markdown).toContain('Eintrag 0')
  } finally {
    secondBatch.release()
    await (built as { deferred?: { done: Promise<void> } } | undefined)?.deferred?.done
  }
})

it('(b) a still-running batch says explicitly unjudged, not "Jev scored 0"', async () => {
  const firstBatch = gate()
  h.evaluateNativeIntent.mockImplementation(async ({ state }) => {
    await firstBatch.promise
    return answerBatch(state, 0)
  })
  h.read.mockResolvedValueOnce(rankedPage(0))

  let built: Awaited<ReturnType<typeof buildChatQuestionContextPackage>> | undefined
  try {
    built = await buildChatQuestionContextPackage({} as never, request, { deferRelevance: true })
    const firstPrompt = (built as { dynamic: { markdown: string; unjudged: number }; judged: number }).dynamic
    expect((built as { judged: number }).judged).toBe(0)
    expect(firstPrompt.unjudged).toBe(TOTAL)
    expect(firstPrompt.markdown).toContain('candidates not judged')
    expect(firstPrompt.markdown).toContain('while the relevance pass continues')
    // Current product text says "Jev scored 0, highest relevance n/a"; that is a
    // zero-score/relevance claim, not an explicit unjudged statement.
    expect(firstPrompt.markdown).not.toContain('Jev scored 0')
    expect(firstPrompt.markdown).not.toMatch(/Jev scored\s+[1-9]/u)
  } finally {
    firstBatch.release()
    await (built as { deferred?: { done: Promise<void> } } | undefined)?.deferred?.done
  }
})

it('(c) 47 ranked candidates without a Jev score are not presented as evaluated', async () => {
  const firstBatch = gate()
  h.evaluateNativeIntent.mockImplementation(async ({ state }) => {
    await firstBatch.promise
    return answerBatch(state, 0)
  })
  // 50 selected, 3 previous requests counted only -> the observed 47 shown.
  const firstPage = [
    ...Array.from({ length: 47 }, (_, i) => record(i)),
    ...Array.from({ length: 3 }, (_, i) => record(100 + i, 'chat.user_asked', { valid_until: '2099-01-01T00:00:00.000Z' })),
  ]
  h.read.mockResolvedValueOnce(rankedPage(0, firstPage))

  let built: Awaited<ReturnType<typeof buildChatQuestionContextPackage>> | undefined
  try {
    built = await buildChatQuestionContextPackage({} as never, request, { deferRelevance: true })
    const firstPrompt = (built as { dynamic: {
      markdown: string; shown: string[]; unjudged: number
      evaluatedBindings: Record<string, string>; habits: number
    }; judged: number }).dynamic
    expect(firstPrompt.shown).toHaveLength(47)
    expect(firstPrompt.habits).toBe(3)
    expect((built as { judged: number }).judged).toBe(0)
    expect(firstPrompt.unjudged).toBe(TOTAL)
    expect(Object.keys(firstPrompt.evaluatedBindings)).toHaveLength(0)
    expect(firstPrompt.markdown).toContain('47 shown of 4450 candidates')
    expect(firstPrompt.markdown).toContain('while the relevance pass continues')
    // No per-entry score is invented for the unjudged ranking.
    expect(firstPrompt.markdown).not.toMatch(/(?:needed|helpful)\s*[:=]\s*\d/u)
  } finally {
    firstBatch.release()
    await (built as { deferred?: { done: Promise<void> } } | undefined)?.deferred?.done
  }
})

it('(d) later batches are merged in order and update rows, bindings and unjudged count', async () => {
  let batch = 0
  h.evaluateNativeIntent.mockImplementation(async ({ state }) => {
    const current = batch++
    if (current === 0) return answerBatch(state, 8)
    if (current === 1) return answerBatch(state, 3)
    return answerBatch(state, 0)
  })
  h.read.mockResolvedValueOnce(rankedPage(0))

  const built = await buildChatQuestionContextPackage({} as never, request, { deferRelevance: true })
  const deferred = (built as { deferred?: { card: () => Promise<any>; done: Promise<void> } }).deferred
  expect(deferred).toBeDefined()
  const settled = await deferred!.card()
  expect(settled.card.status).toBe('completed')
  expect(settled.card.incomplete).toBeNull()
  expect(settled.card.rows).toHaveLength(11)
  expect.soft(settled.card.unjudged).toBe(TOTAL - 150)
  expect.soft(settled.delivery?.unjudged).toBe(TOTAL - 150)
  expect.soft(Object.keys(settled.delivery?.evaluatedBindings ?? {})).toHaveLength(150)
  expect(batch).toBe(3)
  for (const row of settled.card.rows as Array<Record<string, unknown>>) {
    expect(String(row.record_ref)).toMatch(/^atomic_unit:u\d+$/u)
    expect(typeof row.needed).toBe('number')
    expect(typeof row.helpful).toBe('number')
    expect(row.needed).toBe(0)
    expect(row.helpful).toBe(1)
  }
  // First and second batches are both represented; the empty third batch only
  // advances the unjudged count (8 + 3 helpful, 0 needed, as observed live).
  expect(new Set((settled.card.rows as Array<{ record_ref: string }>).map(row => row.record_ref)).size).toBe(11)
  await deferred!.done
})
