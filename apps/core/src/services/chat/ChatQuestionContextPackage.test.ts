import { describe, expect, it, vi } from 'vitest'
import { runWithChatTurnSnapshot } from './ChatTurnSnapshot'
import { prepareNoFocusSearch, reconcileQuestionPackage, revalidateQuestionUnits, buildChatQuestionContextPackage, rankQuestionUnits, renderQuestionPackages, type QuestionUnit } from './ChatQuestionContextPackage'

const mark = vi.hoisted(() => vi.fn())
vi.mock('../../observability/logolytics', async importOriginal => ({
  ...await importOriginal<typeof import('../../observability/logolytics')>(), markChatTurn: mark,
}))
const read = vi.fn()
const readUnitVersions = vi.fn()
const readDevelopment = vi.fn()
const evaluateNativeIntent = vi.fn()
vi.mock('../read-adapters/KnowledgeAtomicReadGateway', () => ({ KnowledgeAtomicReadGateway: class { readQuestionPage = read; readUnitVersions = readUnitVersions } }))
vi.mock('../read-adapters/DevelopmentKnowledgeBeforeAction', () => ({
  DevelopmentKnowledgeAccessDeniedError: class DevelopmentKnowledgeAccessDeniedError extends Error {},
  readDevelopmentKnowledgeBeforeAction: readDevelopment,
}))
vi.mock('../../db/repositories/atomicUnitKnowledge', () => ({ knowledgeEntityNameUnits: vi.fn().mockResolvedValue([]) }))
vi.mock('../../ai-runtime/gateway/AIModelGateway', () => ({ AIModelGateway: class { evaluateNativeIntent = evaluateNativeIntent } }))
vi.mock('../../ai-runtime/workloads', () => ({ getAIWorkloadDefinition: () => ({ runtime_key: 'test', key: 'test' }) }))
vi.mock('../../config/env', () => ({ env: { CHAT_CONTEXT_RELEVANCE_THRESHOLD: 0.3 } }))
vi.mock('../../ai-employees/canonical/runtime/serverEnvelopeNeutralization', () => ({
  neutralizeServerEnvelopes: (text: string) => ({ text }),
}))

const unit: QuestionUnit = { id: 'a', text: 'Wintergarten', label: 'person.fact', kind: 'fact',
  authority: 'user_explicit', observed: '2026-12-14' }
const relevance = { needed: 0.2, helpful: 0.4, unrelated: 0.4 }

describe('question context package', () => {
  it('only sends admitted knowledge units to Jev, even for an unembedded typo match', async () => {
    read.mockResolvedValueOnce({ ranking: { semanticAvailable: true }, vectorRanks: new Map(), omittedCount: 2,
      records: ['email_message', 'chat_message', 'atomic_unit'].map(type => ({ ref: type + ':a',
        label_key: 'person.fact', unit_type: 'fact', value: type + ' Wintergarten' })) })
    evaluateNativeIntent.mockResolvedValueOnce({ status: 'completed', answers: { E01: { type: 'choice', probabilities: relevance } } })
    const result = await buildChatQuestionContextPackage({} as never, {
      tenantId: 'tenant', userId: 'user', agentId: 'agent', threadId: 'thread', sessionId: 'session',
      turnId: 'turn', receiver: 'owner', question: 'Witnergarten',
    })
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant', userId: 'user', memoryReceiver: 'owner', memoryThreadId: 'thread', rankQuestion: true }))
    expect(Object.keys(evaluateNativeIntent.mock.calls[0]![0].state.entries)).toEqual(['E01'])
    expect(result.dynamic.markdown).toContain('atomic_unit Wintergarten')
    expect(result.dynamic.markdown).not.toMatch(/(email_message|chat_message) Wintergarten/u)
    expect(result.withoutVector).toBe(1)
  })

  it('shows admitted development evidence with its date and further read path in the visible package', async () => {
    readDevelopment.mockResolvedValueOnce({ revision: 'dev-revision', omitted_count: 0, resolved_count: 0,
      records: [{ ref: 'atomic_unit:a', label: 'dev.finding', kind: 'fact', stage: 'text',
        author_kind: 'unknown', observed_at: '2026-12-14', wording: 'Harness performance improved.',
        subject: { type: 'dev_card', key: '21.42' }, version: '1', source_state: 'active', lifecycle_state: 'active' }] })
    evaluateNativeIntent.mockResolvedValueOnce({ status: 'completed', answers: { E01: { type: 'choice', probabilities: relevance } } })
    const { dynamic } = await buildChatQuestionContextPackage({} as never, {
      tenantId: 'tenant', userId: 'user', agentId: 'agent', threadId: 'thread', sessionId: 'session',
      turnId: 'turn', receiver: 'owner', question: 'What changed in Harness performance?',
    })
    expect(dynamic.markdown).toContain('dev.finding · fact · unknown · 2026-12-14')
    expect(dynamic.markdown).toContain('Harness performance improved.')
    expect(dynamic.markdown).toContain('category=dev')
    expect(dynamic.markdown).toContain('Missing entries do not establish absence.')
  })

  it('makes no model call for a question with a reference word and searches with the prior exchange', async () => {
    read.mockClear()
    evaluateNativeIntent.mockClear()
    const question = 'Have you already received better context?'
    const conversation = { focus: 'Harness', previous_request: 'Check the deployment.', previous_answer: 'Pending.' }
    read.mockResolvedValueOnce({ ranking: { semanticAvailable: true }, vectorRanks: new Map(), omittedCount: 0,
      records: [{ ref: 'atomic_unit:a', label_key: 'dev.finding', unit_type: 'fact',
        observed_at: '2026-12-14', value: 'Harness deployment received better context.' }] })
    evaluateNativeIntent.mockResolvedValueOnce({ status: 'completed', answers: { E01: { type: 'choice', probabilities: relevance } } })
    const result = await buildChatQuestionContextPackage({} as never, {
      tenantId: 'tenant', userId: 'user', agentId: 'agent', threadId: 'thread', sessionId: 'session',
      turnId: 'turn', receiver: 'owner', question, conversation,
    })
    expect(evaluateNativeIntent).toHaveBeenCalledTimes(1)
    expect(evaluateNativeIntent.mock.calls[0]![0].runtime_context.metadata.utility).toBe('chat_question_context_relevance')
    expect(result.referenceMode).toBe('followup')
    expect(result.usesReference).toBe(true)
    expect(read).toHaveBeenCalledWith(expect.objectContaining({
      question,
      questionReference: [conversation.focus, conversation.previous_request, conversation.previous_answer].join('\n'),
      referenceScope: [conversation.focus, conversation.previous_request].join('\n'),
    }))
    expect(result.dynamic.markdown).toContain('dev.finding')
  })

  it('delivers a search package in conversation mode with the continuation hint', async () => {
    read.mockClear()
    evaluateNativeIntent.mockClear()
    const conversation = { focus: 'Harness', previous_request: 'Check the deployment.', previous_answer: 'Done.', optionCount: 1 }
    read.mockResolvedValueOnce({ ranking: { semanticAvailable: true }, vectorRanks: new Map(), omittedCount: 0,
      records: [{ ref: 'atomic_unit:a', label_key: 'dev.finding', unit_type: 'fact',
        observed_at: '2026-12-14', value: 'Harness update.' }] })
    evaluateNativeIntent.mockResolvedValueOnce({ status: 'completed', answers: { E01: { type: 'choice', probabilities: relevance } } })
    const result = await buildChatQuestionContextPackage({} as never, {
      tenantId: 'tenant', userId: 'user', agentId: 'agent', threadId: 'thread', sessionId: 'session',
      turnId: 'turn', receiver: 'owner', question: 'ja', conversation,
    })
    expect(result.referenceMode).toBe('conversation')
    expect(result.usesReference).toBe(true)
    expect(read).toHaveBeenCalled()
    expect(result.dynamic.markdown).toContain('Conversation continuation.')
    expect(result.dynamic.markdown).toContain('Use the last valid offer')
  })

  it('judges the complete versioned union in batches and protects a weak obligation', async () => {
    const records = Array.from({ length: 51 }, (_, index) => ({
      ref: 'atomic_unit:' + index, label_key: 'dev.rule', unit_type: 'rule',
      value: 'Wintergarten ' + index, question_version: [1], action_rank: index === 50 ? 0 : undefined,
    }))
    read.mockResolvedValueOnce({ ranking: { semanticAvailable: false }, omittedCount: 0,
      records: [...records, records[0]] })
    mark.mockClear()
    const sizes: number[] = []
    const judge = async ({ state }: { state: { entries: Record<string, string> } }) => {
      sizes.push(Object.keys(state.entries).length)
      return { status: 'completed', answers: Object.fromEntries(Object.entries(state.entries).map(([key, text]) =>
        [key, { type: 'choice', probabilities: text.endsWith('Wintergarten 50')
          ? { needed: 0, helpful: 0, unrelated: 1 } : relevance }])) }
    }
    evaluateNativeIntent.mockImplementationOnce(judge).mockImplementationOnce(judge)
    const result = await buildChatQuestionContextPackage({} as never, {
      tenantId: 'tenant', userId: 'user', agentId: 'agent', threadId: 'thread', sessionId: 'session',
      turnId: 'batch', receiver: 'owner', question: 'Wintergarten',
    })
    expect(sizes).toEqual([50, 1])
    expect(mark.mock.calls.map(([name]) => name)).toEqual(['rankReady', 'pageChecked', 'pageChecked', 'jevReady'])
    expect(result.judged).toBe(51)
    expect(result.dynamic.shown[0]).toBe('50')
    expect(new Set(result.dynamic.shown).size).toBe(51)
    expect(result.top10.shown).toHaveLength(10)
  })

  it('keeps identifiers, compound terms, separate reference votes and distinct versions', () => {
    const rows = ['12345 und', 'SQL', 'S2', 'F3', 'v2', '#8', '1.110', 'search-index'].map(text => ({ ...unit, id: text, text }))
    const prior = { ...unit, id: 'prior', referenceVectorRank: 1 }
    const result = rankQuestionUnits('12345 und SQL S2 F3 v2 #8 1.110 search', [
      ...rows, prior, prior, { ...prior, version: '2' },
    ], 'reference')
    expect(result.map(item => item.id).sort()).toEqual([...rows.slice(1).map(item => item.id), 'prior', 'prior'].sort())
  })

  it('fuses prefixes and vectors, including new units in the same ranking', () => {
    const result = rankQuestionUnits('Winter', [unit, { ...unit, id: 'b', text: 'Glass house', vectorRank: 1 }])
    expect(result.map(item => item.id).sort()).toEqual(['a', 'b'])
  })

  it('retains whole entries beyond ten, separates evidence and thoughts, and counts questions only', () => {
    const judged = Array.from({ length: 11 }, (_, i) => ({ ...unit, id: String(i), relevance }))
    judged.push({ ...unit, id: 'mail', text: 'x'.repeat(7000) + ' end', label: 'email.fact', relevance },
      { ...unit, id: 'note', text: 'notebook', label: 'sara.chat_note', relevance },
      { ...unit, id: 'ask', text: 'private question', label: 'chat.user_asked', relevance },
      { ...unit, id: 'unrelated', text: 'unrelated example', relevance: { needed: 0.5, helpful: 0, unrelated: 0.5 } })
    const { dynamic, top10 } = renderQuestionPackages({ judged, candidates: 80, searched: 100,
      withoutVector: 3, threshold: 0.3, omitted: 1 })
    expect(dynamic.shown).toHaveLength(13)
    expect(top10.shown).toHaveLength(10)
    expect(dynamic.habits).toBe(1)
    expect(dynamic.markdown).toContain('x'.repeat(7000) + ' end')
    expect(dynamic.markdown).not.toMatch(/private question|unrelated example/u)
    expect(dynamic.markdown).toMatch(/## Evidence.*email.fact.*## Thoughts.*notebook/su)
    expect(dynamic.markdown).toContain('Previous user requests: 1 (chat.user_asked), counted only')
    expect(dynamic.markdown).toContain('Read them by subject with workspace_read')
    for (const block of [dynamic, top10]) {
      expect(block.knowledge_context_tokens_method).toBe('chars_div3')
      expect(block.knowledge_context_tokens).toBe(Math.ceil([...block.markdown].length / 3))
    }
  })
})

it('re-admits the same question after revocation inside a single chat turn', async () => {
  const request = { tenantId: 'tenant', userId: 'user', agentId: 'agent', threadId: 'thread', sessionId: 'session',
    turnId: 'turn', receiver: 'owner' as const, question: 'Wintergarten' }
  const empty = { records: [], omittedCount: 0, vectorRanks: new Map() }
  read.mockClear().mockResolvedValueOnce({ ...empty, records: [{ ref: 'atomic_unit:a', label_key: 'person.fact',
    unit_type: 'fact', value: 'Wintergarten' }] }).mockResolvedValueOnce(empty).mockResolvedValueOnce(empty)
  readUnitVersions.mockResolvedValueOnce(empty)
  await runWithChatTurnSnapshot(request, async () => {
    expect((await prepareNoFocusSearch({} as never, request)).prepared.searched).toBe(1)
    expect((await prepareNoFocusSearch({} as never, request)).prepared.searched).toBe(0)
    expect((await prepareNoFocusSearch({} as never, { ...request, receiver: 'planner' })).prepared.searched).toBe(0)
    expect(await revalidateQuestionUnits({} as never, request, 'owner', [{ a: 'previous' }])).toBe(false)
  })
  expect(read.mock.calls.map(([r]) => r.memoryReceiver)).toEqual(['owner', 'owner', 'planner'])
  expect(readUnitVersions).toHaveBeenCalledWith(expect.objectContaining({ unitRefs: ['atomic_unit:a'], memoryReceiver: 'owner' }))
})

describe('source change during the read', () => {
  const request = { tenantId: 'tenant', userId: 'user', agentId: 'agent', threadId: 'thread', sessionId: 'session',
    turnId: 'reconcile', receiver: 'owner' as const, question: 'Wintergarten' }
  const record = (id: string, value: string, version = 1) => ({ ref: 'atomic_unit:' + id, label_key: 'person.fact',
    unit_type: 'fact', value, question_version: [version] })
  const build = async () => {
    read.mockResolvedValueOnce({ omittedCount: 0, records: [record('a', 'Wintergarten alt'), record('b', 'Wintergarten fest')] })
    evaluateNativeIntent.mockResolvedValueOnce({ status: 'completed', answers: {
      E01: { type: 'choice', probabilities: relevance }, E02: { type: 'choice', probabilities: relevance } } })
    return buildChatQuestionContextPackage({} as never, request)
  }

  it('keeps a changed unit in its current admitted version', async () => {
    read.mockClear(); readUnitVersions.mockClear(); evaluateNativeIntent.mockClear()
    const built = await build()
    expect(built.dynamic.markdown).toContain('Wintergarten alt')
    readUnitVersions.mockResolvedValueOnce({ records: [record('a', 'Wintergarten neu', 2), record('b', 'Wintergarten fest')] })
    const reconciled = await reconcileQuestionPackage({} as never, request, 'owner', built)
    expect(reconciled?.comparison.details).toMatchObject({ changed: 1, dropped: 0 })
    expect(reconciled!.dynamic.markdown).toContain('Wintergarten neu')
    expect(reconciled!.dynamic.markdown).not.toContain('Wintergarten alt')
    expect(reconciled!.dynamic.markdown).toContain('1 changed, 0 dropped')
    expect(reconciled!.dynamic.shown).toEqual(expect.arrayContaining(['a', 'b']))
  })

  it('removes a deleted unit from the package instead of failing it', async () => {
    read.mockClear(); readUnitVersions.mockClear(); evaluateNativeIntent.mockClear()
    const built = await build()
    readUnitVersions.mockResolvedValueOnce({ records: [record('b', 'Wintergarten fest')] })
    const reconciled = await reconcileQuestionPackage({} as never, request, 'owner', built)
    expect(reconciled?.comparison.details).toMatchObject({ changed: 0, dropped: 1 })
    expect(reconciled!.dynamic.markdown).not.toContain('Wintergarten alt')
    expect(reconciled!.dynamic.markdown).toContain('Wintergarten fest')
    expect(reconciled!.dynamic.markdown).toContain('0 changed, 1 dropped')
    expect(reconciled!.dynamic.shown).toEqual(['b'])
  })

  it('removes a NoAI unit that the reader no longer admits', async () => {
    read.mockClear(); readUnitVersions.mockClear(); evaluateNativeIntent.mockClear()
    const built = await build()
    readUnitVersions.mockResolvedValueOnce({ records: [{ ...record('a', 'Wintergarten alt'), lifecycle_notice: 'no_ai' },
      record('b', 'Wintergarten fest')] })
    const reconciled = await reconcileQuestionPackage({} as never, request, 'owner', built)
    expect(reconciled?.comparison.details).toMatchObject({ changed: 0, dropped: 1 })
    expect(reconciled!.dynamic.markdown).not.toContain('Wintergarten alt')
    expect(reconciled!.dynamic.shown).toEqual(['b'])
  })
})

it('keeps mandatory versions beyond the first empty page and reuses judgments only for the same order', async () => {
  const request = { tenantId: 'tenant', userId: 'user', agentId: 'agent', threadId: 'thread', sessionId: 'session',
    turnId: 'ranked', receiver: 'owner' as const, question: 'Wintergarten' }
  const row = (id: number, version: number) => ({ ref: 'atomic_unit:' + id, question_version: [version],
    label_key: 'person.fact', unit_type: 'fact', value: 'No matching token ' + id })
  const nextRankedPage = vi.fn()
  const records = Array.from({ length: 50 }, (_, i) => row(i, 1))
  const first = { revision: 'original', omittedCount: 0, records, nextRankedPage,
    rankedWindow: { offset: 0, total: 52, searched: 87, withoutVector: 3 },
    requiredRecords: [1, 2].map(version => ({ ...row(50, version), action_rank: 0 })) }
  read.mockResolvedValueOnce(first).mockResolvedValueOnce(first).mockResolvedValueOnce({
    ...first, revision: 'new', requiredRecords: [], rankedWindow: { ...first.rankedWindow, total: 50 } })
  const answers = Object.fromEntries(records.map((_, i) => ['E' + String(i + 1).padStart(2, '0'),
    { type: 'choice', probabilities: { needed: 0, helpful: 0, unrelated: 1 } }]))
  evaluateNativeIntent.mockClear().mockResolvedValueOnce({ status: 'completed', answers })
    .mockResolvedValueOnce({ status: 'completed', answers })
  await runWithChatTurnSnapshot(request, async () => {
    const build = () => buildChatQuestionContextPackage({} as never, request)
    const result = await build()
    expect(result.dynamic.shown).toEqual(['50', '50'])
    expect(result.dynamic.remaining).toBe(50)
    expect(result.dynamic.markdown).toContain('2 candidates not judged')
    expect((await build()).dynamic.shown).toEqual(['50', '50'])
    expect(evaluateNativeIntent).toHaveBeenCalledTimes(1)
    expect((await build()).dynamic.shown).toEqual([])
    expect(evaluateNativeIntent).toHaveBeenCalledTimes(2)
    expect(nextRankedPage).not.toHaveBeenCalled()
  })
})

it('discards the count when admission changes during judgment, including an empty order', async () => {
  const request = { tenantId: 'tenant', userId: 'user', agentId: 'agent', threadId: 'thread', sessionId: 'session',
    turnId: 'revoked', receiver: 'owner' as const, question: 'Wintergarten' }
  const validateQuestionOrder = vi.fn().mockRejectedValue(new Error('KNOWLEDGE_POSITION_STALE'))
  read.mockResolvedValueOnce({ revision: 'expired', omittedCount: 0, records: [], requiredRecords: [],
    validateQuestionOrder, rankedWindow: { offset: 0, total: 0, searched: 87, withoutVector: 3 } })
  await expect(buildChatQuestionContextPackage({} as never, request)).rejects.toThrow('KNOWLEDGE_POSITION_STALE')
  expect(validateQuestionOrder).toHaveBeenCalledOnce()
})
