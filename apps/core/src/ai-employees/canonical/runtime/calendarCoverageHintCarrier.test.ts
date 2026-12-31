import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Kysely, DummyDriver, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
const mocks = vi.hoisted(() => ({ owner: vi.fn(), revision: vi.fn(), reads: vi.fn(), persist: vi.fn() }))
vi.mock('../sharedVoice', () => ({ loadSourceTurnOwnerPrompt: mocks.owner }))
vi.mock('../../../toolbroker/capabilities/CapabilityGraphCacheRevision', () => ({ loadCapabilityGraphCacheRevision: mocks.revision }))
vi.mock('../sources/chat/context', () => ({ revalidateCompactionReplayReads: mocks.reads }))
vi.mock('./loopLifecycle', () => ({ persistRuntimeContextBlock: mocks.persist }))
import { CHAT_READ_ABSENCE_HINT_SENTENCE, retainCalendarCoverageHint, consumeCalendarCoverageHints } from './calendarCoverageHintCarrier'
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const origin = { tenantId: id(1), threadId: id(2), sessionId: id(3), actorUserId: id(4), sourceTurnId: id(5), sourceMessageId: id(6), sourceRunId: id(7) }
const scope = { ...origin, turnId: id(10), sourceMessageId: id(11), runId: id(12) }
const hint = { type: 'runtime_calendar_coverage_hint', authority: 'advisory_data', source: 'jev', confidence: 0.91,
  sentence: 'Jev flags an absence claim.', coverage_facts: [{ source: { domain: 'calendar', broker_run_id: id(8) },
    coverage: { negative_claims_allowed: false }, request: { domain: 'calendar', title_query: 'original complete title' } }] }
const deliveredHint = { type: 'runtime_calendar_coverage_hint', authority: 'advisory_data', source: 'jev', confidence: hint.confidence, threshold: 0.7, sentence: CHAT_READ_ABSENCE_HINT_SENTENCE, options: ['read_more', 'qualify', 'deliver_unchanged'] }
const meta = () => ({ ...origin, schema: 'sara.calendar-coverage-advisory.v1', brokerReadIds: [id(8)], hint })
function harness() {
  const state = { source: true, originalRevision: 'current', nextTurn: id(10), claim: true, metadata: meta() as any,
    runStatus: 'completed', stepStatus: 'success', executionRequest: structuredClone(hint.coverage_facts[0].request),
    executionResult: { broker_run_id: id(8), result: { records: [] } }, queries: [] as any[],
    additionalSteps: [] as Array<{ id: string; result_status: string; normalized_input_json: object; result_json: object }> }
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(),
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  db.getExecutor().executeQuery = async query => {
    state.queries.push(query)
    if (query.sql.includes('FROM public.chat_turn source')) return { rows: state.source ? [{ next_turn_id: state.nextTurn }] : [] }
    if (query.sql.includes('"tool_broker_run"')) return { rows: [{ id: id(8), status: state.runStatus,
      input_versions_json: { cache_revision: state.originalRevision } }] }
    if (query.sql.includes('"agent_session_step"')) return { rows: [{ id: id(9), tool_call_id: 'read-call', tool_key: 'workspace_read',
      result_status: state.stepStatus, normalized_input_json: state.executionRequest,
      result_json: { tool_result: JSON.stringify(state.executionResult) } }, ...state.additionalSteps] }
    if (query.sql.startsWith('update "agent_session_context_block"')) {
      const claim = state.claim; state.claim = false; return { rows: claim ? [{ id: id(20) }] : [] }
    }
    if (query.sql.includes('"agent_session_context_block"')) return { rows: [{ id: id(20), metadata: state.metadata }] }
    throw new Error('Unexpected query')
  }
  return { db, state }
}
function knowledgeDeadline() {
  const value = harness()
  value.state.runStatus = 'partial'
  value.state.stepStatus = 'success'
  value.state.metadata.hint = { ...value.state.metadata.hint, threshold: 0.84, confidence: 0.85,
    coverage_facts: [{ source: { domain: 'knowledge', broker_run_id: id(8) },
      request: { domain: 'knowledge', read_mode: 'object', object_type: 'contact', name: 'Mina' },
      coverage: { status: 'partial', complete_for_request: false, negative_claims_allowed: false },
      answerability: null,
      read_adapter_meta: { query_shape: 'knowledge.object_page', read_outcome: { status: 'deadline', retryable: true, timeout_ms: 45000 }, source_refs: [],
        limitations: ['The profile page read reached its deadline.'] } }] }
  value.state.executionRequest = structuredClone(value.state.metadata.hint.coverage_facts[0].request)
  value.state.executionResult = { broker_run_id: id(8), suggested_sources: [], result: {
    records: [], coverage: structuredClone(value.state.metadata.hint.coverage_facts[0].coverage),
    read_adapter_meta: structuredClone(value.state.metadata.hint.coverage_facts[0].read_adapter_meta),
  } }
  return value
}
const failedReadFact = {
  source: { domain: 'email' },
  request: { domain: 'email', text: 'TEST read scope' },
  coverage: { status: 'failed', failure_code: 'UPSTREAM_UNAVAILABLE' },
}
const failedReadStep = {
  id: id(13),
  result_status: 'error',
  normalized_input_json: { text: 'TEST read scope', domain: 'email' },
  result_json: { tool_result: JSON.stringify({ error_code: 'UPSTREAM_UNAVAILABLE', message: 'Failure details' }) },
}

beforeEach(() => {
  vi.clearAllMocks(); mocks.owner.mockResolvedValue({}); mocks.revision.mockResolvedValue('current')
  mocks.reads.mockResolvedValue({ deniedIds: new Set(), proofs: [] }); mocks.persist.mockResolvedValue(undefined)
})
describe('source-bound next-turn calendar advice in the existing context store', () => {
  it('retains a failed read without a broker ID and delivers the fixed Jev advice exactly once on the next turn', async () => {
    const { db, state } = harness()
    state.additionalSteps.push(failedReadStep)
    await retainCalendarCoverageHint(db, origin, JSON.stringify({ ...hint, coverage_facts: [failedReadFact] }))
    expect(mocks.persist).toHaveBeenCalledOnce()
    expect(mocks.persist).toHaveBeenCalledWith(expect.objectContaining({
      blockType: 'calendar_coverage_advisory',
      metadata: expect.objectContaining({ brokerReadIds: [], hint: expect.objectContaining({ source: 'jev' }) }),
    }))
    state.metadata = mocks.persist.mock.calls[0][0].metadata
    expect(await consumeCalendarCoverageHints(db, scope)).toEqual([JSON.stringify(deliveredHint)])
    expect(await consumeCalendarCoverageHints(db, scope)).toEqual([])
    expect(state.queries.find(q => q.sql.includes('"result_status" in'))?.parameters).toEqual(expect.arrayContaining(['success', 'error']))
    expect(state.queries.some(q => q.sql.includes('"tool_broker_run"'))).toBe(false)
  })

  it.each([
    ['error code', { ...failedReadFact, coverage: { ...failedReadFact.coverage, failure_code: 'UPSTREAM_TIMEOUT' } }],
    ['request', { ...failedReadFact, request: { ...failedReadFact.request, text: 'Different read scope' } }],
  ])('does not retain a failed read fact with a different %s', async (_field, fact) => {
    const { db, state } = harness()
    state.additionalSteps.push(failedReadStep)
    await retainCalendarCoverageHint(db, origin, JSON.stringify({ ...hint, coverage_facts: [fact] }))
    expect(mocks.persist).not.toHaveBeenCalled()
  })

  it('retains mixed successful and failed read facts with the same broker checks for the successful read', async () => {
    const { db, state } = knowledgeDeadline()
    state.additionalSteps.push(failedReadStep)
    const mixedHint = { ...state.metadata.hint, coverage_facts: [...state.metadata.hint.coverage_facts, failedReadFact] }
    await retainCalendarCoverageHint(db, origin, JSON.stringify(mixedHint))
    expect(mocks.persist).toHaveBeenCalledOnce()

    state.originalRevision = 'revoked'
    await retainCalendarCoverageHint(db, origin, JSON.stringify(mixedHint))
    expect(mocks.persist).toHaveBeenCalledOnce()
  })

  it('retains one deterministic source-turn block without truncating coverage metadata', async () => {
    const { db } = harness()
    await retainCalendarCoverageHint(db, origin, JSON.stringify(hint)); await retainCalendarCoverageHint(db, origin, JSON.stringify(hint))
    expect(mocks.persist).toHaveBeenCalledTimes(2)
    const a = mocks.persist.mock.calls[0][0], b = mocks.persist.mock.calls[1][0]
    expect(a.id).toBe(b.id); expect(a.blockType).toBe('calendar_coverage_advisory')
    expect(a.content).toBe(CHAT_READ_ABSENCE_HINT_SENTENCE); expect(a.metadata.hint).toEqual(hint)
  })
  it('claims only at the explicit MAIN consumer, delivers the fixed advice, and cannot claim twice', async () => {
    const { db, state } = harness()
    expect(state.queries).toEqual([])
    expect(await consumeCalendarCoverageHints(db, scope)).toEqual([JSON.stringify(deliveredHint)])
    expect(await consumeCalendarCoverageHints(db, scope)).toEqual([])
    const claims = state.queries.filter(q => q.sql.startsWith('update '))
    expect(claims[0].sql).toContain("metadata->>'consumed_by_turn_id' IS NULL")
    expect(mocks.owner.mock.calls.at(-1)?.[1]).toMatchObject({ turnId: scope.turnId, actorUserId: scope.actorUserId })
  })
  it('does not inject or claim source rows denied by fresh NoAI/privacy/final-run authority', async () => {
    const { db, state } = harness(); state.source = false
    expect(await consumeCalendarCoverageHints(db, scope)).toEqual([])
    const source = state.queries.find(q => q.sql.includes('FROM public.chat_turn source')).sql
    for (const fence of ['ref.no_ai_usage', 'ref.deleted_at', 'message.ai_context_enabled = true', 'source.requested_by_user_id', "actor.role IN ('admin', 'user')", 'message.agent_session_run_id = source_run.id']) expect(source).toContain(fence)
    expect(state.queries.some(q => q.sql.startsWith('update '))).toBe(false)
  })
  it('denies revoked grant revisions and missing historic source authority', async () => {
    const first = harness(); first.state.originalRevision = 'revoked'
    expect(await consumeCalendarCoverageHints(first.db, scope)).toEqual([])
    const third = harness(); mocks.owner.mockRejectedValue(new Error('source no longer authorized'))
    expect(await consumeCalendarCoverageHints(third.db, scope)).toEqual([])
    for (const h of [first, third]) expect(h.state.queries.some(q => q.sql.startsWith('update '))).toBe(false)
  })
  it('withholds wrong-actor and old-source hints without granting another turn access', async () => {
    const actor = harness(); actor.state.metadata.actorUserId = id(99)
    expect(await consumeCalendarCoverageHints(actor.db, scope)).toEqual([])
    expect(actor.state.queries.some(q => q.sql.includes('FROM public.chat_turn source'))).toBe(false)
    const old = harness(); old.state.nextTurn = id(98)
    expect(await consumeCalendarCoverageHints(old.db, scope)).toEqual([])
    expect(old.state.queries.some(q => q.sql.startsWith('update '))).toBe(false)
  })
  it('retains an incomplete knowledge deadline receipt only when its stored metadata matches the scoped hint fact', async () => {
    const deadline = knowledgeDeadline()
    await retainCalendarCoverageHint(deadline.db, origin, JSON.stringify(deadline.state.metadata.hint))
    expect(mocks.persist).toHaveBeenCalledOnce()
    expect(mocks.persist.mock.calls[0][0].metadata.hint.coverage_facts[0].source.domain).toBe('knowledge')
    expect(mocks.reads).not.toHaveBeenCalled()

    const wrongScope = knowledgeDeadline()
    wrongScope.state.metadata.hint.coverage_facts[0].request.name = 'Different person'
    await retainCalendarCoverageHint(wrongScope.db, origin, JSON.stringify(wrongScope.state.metadata.hint))
    expect(mocks.persist).toHaveBeenCalledOnce()
    expect(wrongScope.state.queries.some(q => q.sql.startsWith('update '))).toBe(false)

    const wrongOutcome = knowledgeDeadline()
    wrongOutcome.state.metadata.hint.coverage_facts[0].read_adapter_meta.read_outcome.status = 'timed_out'
    await retainCalendarCoverageHint(wrongOutcome.db, origin, JSON.stringify(wrongOutcome.state.metadata.hint))
    expect(mocks.persist).toHaveBeenCalledOnce()
    expect(wrongOutcome.state.queries.some(q => q.sql.startsWith('update '))).toBe(false)
  })
  it('does not let a valid fact authorize changed sibling metadata for the same broker read', async () => {
    const { db, state } = knowledgeDeadline()
    const changed = structuredClone(state.metadata.hint.coverage_facts[0])
    changed.read_adapter_meta.read_outcome.timeout_ms = 1
    state.metadata.hint.coverage_facts.push(changed)
    await retainCalendarCoverageHint(db, origin, JSON.stringify(state.metadata.hint))
    expect(mocks.persist).not.toHaveBeenCalled()
  })
  it('keeps knowledge deadline hints behind current grant revision and actor authorization', async () => {
    const revoked = knowledgeDeadline(); revoked.state.originalRevision = 'revoked'
    await retainCalendarCoverageHint(revoked.db, origin, JSON.stringify(revoked.state.metadata.hint))
    expect(mocks.persist).not.toHaveBeenCalled()

    const wrongActor = knowledgeDeadline(); wrongActor.state.metadata.actorUserId = id(99)
    expect(await consumeCalendarCoverageHints(wrongActor.db, scope)).toEqual([])
    expect(wrongActor.state.queries.some(q => q.sql.includes('FROM public.chat_turn source'))).toBe(false)
  })

  it('delivers advice when the old full-source replay would deny it, without replaying any source field', async () => {
    const { db, state } = knowledgeDeadline()
    mocks.reads.mockResolvedValue({ deniedIds: new Set(['read-call']), proofs: [] })
    state.executionResult.result.records = [{ body: 'PRIVATE source body' }] as any
    state.metadata.hint.sentence = 'PRIVATE forged sentence'
    state.metadata.hint.options = ['PRIVATE forged option']
    state.metadata.hint.extra = 'PRIVATE saved field'
    await retainCalendarCoverageHint(db, origin, JSON.stringify(state.metadata.hint))
    expect(mocks.persist).toHaveBeenCalledOnce()
    const delivered = await consumeCalendarCoverageHints(db, scope)
    expect(delivered.map(value => JSON.parse(value))).toEqual([{ ...deliveredHint, confidence: 0.85, threshold: 0.84 }])
    expect(delivered.join('')).not.toContain('PRIVATE')
    expect(delivered.join('')).not.toContain('Mina')
    expect(delivered.join('')).not.toContain('coverage_facts')
    expect(mocks.reads).not.toHaveBeenCalled()
  })
  it.each(['tenantId', 'threadId', 'sessionId'] as const)('does not consume another %s hint', async key => {
    const { db, state } = harness(); state.metadata[key] = id(99)
    expect(await consumeCalendarCoverageHints(db, scope)).toEqual([])
    expect(state.queries.some(q => q.sql.startsWith('update '))).toBe(false)
  })
  it('validates persisted Jev threshold and confidence as finite values in range', async () => {
    const { db } = harness()
    const badThreshold = { ...hint, threshold: Number.NaN }
    await retainCalendarCoverageHint(db, origin, JSON.stringify(badThreshold))
    expect(mocks.persist).not.toHaveBeenCalled()
    const lowConfidence = { ...hint, threshold: 0.95 }
    await retainCalendarCoverageHint(db, origin, JSON.stringify(lowConfidence))
    expect(mocks.persist).not.toHaveBeenCalled()
  })
})
