import { afterEach, expect, it, vi } from 'vitest'
import { Kysely, PostgresDialect } from 'kysely'
import type { Database } from '../../../config/database'
import { withCandidatePhaseTimings, type CandidatePhaseTimes } from '../../../config/candidate-phase-timings'

const fixture = vi.hoisted(() => ({
  empty: false,
  fail: false,
  readReceipts: vi.fn(async (_actor: unknown, _ids: readonly string[], _mode?: string, currentOnly?: boolean) => new Map<string, unknown>(currentOnly ? [
    ['unit', { activated: true, label_key: 'chat.source_fact', unit_type: 'observation', observed_at: '2026-11-06T06:00:00.000Z',
      value: { type: 'string', value: 'A known test fact.' }, assessment: { authority_class: 'source_explicit' }, lineage: { evidence_refs: [] } }],
  ] : [
    ['decision', { value: 'A previous owner decision.' }],
    ['older-decision', { value: 'An older decision.' }],
  ])),
}))
vi.mock('../../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService', () => ({
  CHAT_MEMORY_PASS_KNOWN_LABELS: ['chat.source_fact'],
}))
vi.mock('../../retrieval/RetrievalGatewayService', () => ({ PreparedRetrievalBranchProvider: class {
  async prepareAtomicQuestionRanking() { return { semanticAvailable: true,
    rankWithSimilarity: async () => new Map([['unit', { rank: 1, similarity: .92 }]]) } }
} }))
vi.mock('./ChatMemoryPassExternalSource', () => ({ CHAT_MEMORY_PASS_TOOL_SOURCE_KEYS: ['workspace_read'],
  readMemoryPassNativeReferences: async () => ['contact:contact', 'company:company', 'initiative:initiative', 'email_message:mail', 'asset:document'],
}))
vi.mock('../../retrieval/ContactReadGatewayService', () => ({ ContactReadGatewayService: class {
  async detail() { return { contacts: [{ display_name: 'Test person' }] } }
} }))
vi.mock('../../retrieval/CompanyReadGatewayService', () => ({ CompanyReadGatewayService: class {
  async detail() { return { companies: [{ name: 'Test company' }] } }
} }))
vi.mock('../../retrieval/InitiativeReadGatewayService', () => ({ InitiativeReadGatewayService: class {
  async detail() { return { initiatives: [{ name: 'Test initiative' }] } }
} }))
vi.mock('../../atomic-units/KnowledgeRetractionService', () => ({ KnowledgeRetractionService: class {
  readReceiptUnits = fixture.readReceipts
} }))
vi.mock('../../../settings/EffectiveSettingsService', () => ({ EffectiveSettingsService: class {
  async resolve() { return { value: (await import('../../../settings/semantic-memory/contracts')).DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS } }
} }))
vi.mock('../../ProactiveThoughtService', () => ({ readMemoryPassThoughtsContext: async () => ({ turn: 'none', topics: [] }) }))
import { buildChatMemoryPassCandidateBlock } from './ChatMemoryPassCandidateBlock'

const source = { tenantId: 'tenant', requestedByUserId: 'owner', userMessageId: 'message', replyMessageId: 'reply',
  threadId: 'thread', turnId: 'turn', sessionId: 'session', sourceRunId: 'run' }
const now = new Date('2026-11-06T06:00:00.000Z')
function database() {
  const trace: unknown[] = []
  const cause = new Error('candidate SQL failure')
  let decisionPages = 0
  const client = { release() {}, async query(sql: string, parameters: unknown[]) {
    trace.push([sql, parameters])
    if (fixture.fail) throw cause
    let rows: unknown[] = []
    if (sql.includes('from "chat_messages"')) {
      rows = sql.startsWith('select "id", "role"')
        ? [{ id: 'message', role: 'user', content: 'A test fact.', created_at: now },
          { id: 'previous', role: 'user', content: 'Previous test fact.', created_at: now }]
        : [{ role: 'user', created_at: now, content: 'A test answer.' }]
    } else if (sql.includes('from "agent_session_step"')) rows = [{ id: 'step', tool_key: 'workspace_read' }]
    else if (sql.includes('from "atomic_unit_transition" as "creation"')) rows = fixture.empty ? [] : [{ unit_id: 'unit' }]
    else if (sql.includes('unnest(asked.words)')) rows = fixture.empty ? [] : [{ unit_id: 'unit', words: 2 }]
    else if (sql.includes('inner join "object_ref" as "scope"') && sql.includes('from "atomic_unit"')) rows = [{ id: 'unit', scope_type: 'user', subject_type: 'user' }]
    else if (sql.includes('from "atomic_unit_head"')) rows = [{ unit_id: 'unit', resolved_authority_class: 'source_explicit' }]
    else if (sql.includes('from "atomic_unit_transition" as "decision"')) {
      const older = new Date('2026-11-05T06:00:00.000Z')
      const olderDecision = { unit_id: 'older-decision', transition_type: 'user_correct', created_at: older }
      rows = decisionPages++ === 0
        ? [...Array.from({ length: 100 }, (_, index) => ({
          unit_id: 'decision', transition_type: 'user_retract', created_at: now,
          __sara_keyset_cursor: JSON.stringify([now.toISOString(), String(index)]),
        })), olderDecision]
        : [olderDecision, { unit_id: 'protected-decision', transition_type: 'user_relink', created_at: older }]
    }
    return { command: 'SELECT', rowCount: rows.length, rows }
  } }
  const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool: { connect: async () => client, end: async () => {} } as never }) })
  return { db, trace, cause }
}
afterEach(() => { fixture.empty = false; fixture.fail = false; fixture.readReceipts.mockClear(); vi.useRealTimers() })

it.each([false, true])('keeps full candidate output and SQL/parameters/order byte-identical with timings, empty=%s', async empty => {
  fixture.empty = empty
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  const plain = database(), measured = database(), times: CandidatePhaseTimes = {}
  try {
    // Repository readers use the injected transaction instead of resolving the process-wide pool.
    const expected = await plain.db.transaction().execute(trx => buildChatMemoryPassCandidateBlock(trx, source))
    const actual = await measured.db.transaction().execute(trx =>
      withCandidatePhaseTimings(times, () => buildChatMemoryPassCandidateBlock(trx, source)))
    expect(JSON.stringify(actual)).toBe(JSON.stringify(expected))
    expect(measured.trace).toEqual(plain.trace)
    expect(actual.sources.map(row => row.ref)).toEqual(['u0', 'a0', 'u1', 't1', 'e1', 'd1'])
    expect(actual.objects).toHaveLength(3)
    expect(actual.memories).toHaveLength(empty ? 0 : 1)
    expect(fixture.readReceipts).toHaveBeenCalledWith(
      { tenantId: source.tenantId, userId: source.requestedByUserId },
      ['decision', 'older-decision', 'protected-decision'],
      'owner-decision',
    )
    expect(actual.envelope.match(/<decided_by_owner[^>]*>.*<\/decided_by_owner>/)?.[0]).toBe(
      '<decided_by_owner instruction_authority="false" shown="2" of="3" >' +
      '[{"ref":"d1","action":"user_retract","at":"2026-11-06T06:00:00.000Z","value":"A previous owner decision."},' +
      '{"ref":"d2","action":"user_correct","at":"2026-11-05T06:00:00.000Z","value":"An older decision."}]</decided_by_owner>',
    )
    for (const name of ['current_message', 'source_messages', 'reply_message', 'reply_timestamp', 'tool_receipts',
      'native_references', 'contact_detail', 'company_detail', 'initiative_detail', 'known_memory',
      'candidate_order', 'previous_targets', 'dense_ranking', 'prepare_atomic_question_ranking', 'learning_settings', 'owner_decisions', 'owner_decision_receipts',
      ...empty ? [] : ['authority']]) {
      expect(Object.keys(times).some(key => key.includes(name) && key.endsWith('_duration_ms')), name).toBe(true)
    }
    for (const key of Object.keys(times).filter(key => key.endsWith('_started_at'))) {
      expect(times[key.replace('_started_at', '_finished_at')]).toBe(now.toISOString())
      expect(times[key.replace('_started_at', '_duration_ms')]).toBeGreaterThanOrEqual(0)
    }
    expect(JSON.stringify(times)).not.toMatch(/A test|Test company|source_explicit/)
  } finally { await plain.db.destroy(); await measured.db.destroy() }
})

it('records the failed candidate phase and propagates the exact SQL error', async () => {
  fixture.fail = true
  const { db, cause } = database(), times: CandidatePhaseTimes = {}
  try {
    await expect(withCandidatePhaseTimings(times, () => buildChatMemoryPassCandidateBlock(db, source))).rejects.toBe(cause)
    expect(times.candidates_current_message_1_failed).toBe(1)
    expect(times.candidates_current_message_1_duration_ms).toBeGreaterThanOrEqual(0)
    expect(times.candidates_current_message_1_finished_at).toBeTypeOf('string')
  } finally { await db.destroy() }
})
