import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { initializeRunReadHistory } from '../../services/chat/ChatRunReadHistory'

// Dependencies validate the URL at import time. All database access in this file uses the fixture.
vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgres://127.0.0.1:1/unit' })

const harness = vi.hoisted(() => ({ db: null as any, fresh: vi.fn(async (input: any) => input.sources), omissions: vi.fn(async () => new Map()) }))
vi.mock('../../services/chat/ChatSourceTitleReadService', () => ({ readCurrentChatSourceTitles: harness.fresh }))
vi.mock('../../services/chat/memory-pass/ChatAutomaticMemoryReceipt', () => ({ readChatAutomaticMemoryReceipt: vi.fn(async () => []) }))
vi.mock('../../services/atomic-units/KnowledgeRetractionService', () => ({ readReceiptQuoteOmissions: harness.omissions }))
vi.mock('../../config/database', () => ({ getDatabase: () => harness.db }))
vi.mock('../../middleware/auth', () => ({ requireAuth: async (request: any) => {
  request.tenantId = 'tenant-owner'; request.user = { id: 'owner', tenant_id: 'tenant-owner' }
} }))
import { chatRunDetailsRoutes } from './run-details'

const RUN = '11111111-1111-4111-8111-111111111111'
const PASS = '22222222-2222-4222-8222-222222222222'
const MESSAGE = '33333333-3333-4333-8333-333333333333'
function fixture(input: { legacy?: boolean; brokers?: any[]; steps?: any[]; receiptUser?: string; messages?: any[]; visible?: boolean; coverageWarning?: boolean; attempts?: any[]; parentAttempts?: any[]; contextWindow?: number; events?: any[]; checkpoints?: any[]; running?: boolean; memoryPassEntries?: any[]; memoryPassStatus?: 'completed' | 'permanent_error' | 'skipped' } = {}) {
  const selected: string[] = [], predicates: unknown[][] = [], joins: unknown[][] = []
  const run = { id: RUN, session_id: 'session', source_entity_type: 'chat_thread',
    source_entity_id: 'thread', model_id: 'fixture-model', chat_turn_id: 'turn', receipt_user_id: input.receiptUser ?? 'owner',
    tool_scope_snapshot_json: input.legacy ? {} : initializeRunReadHistory({ tools: [], withheld_tools: [] }),
    cumulative_prompt_tokens: 0, cumulative_completion_tokens: 0,
    ...(input.running ? { finished_at: null, active_run_id: RUN, lease_generation: '1' } : {}) }
  if (input.contextWindow) Object.assign(run.tool_scope_snapshot_json, { context_budget: { context_window_tokens: input.contextWindow } })
  harness.db = { isTransaction: true, withTables: () => harness.db, selectFrom(table: string) {
    selected.push(table)
    const queryPredicates: unknown[][] = []
    const query: any = {
      innerJoin: (...args: unknown[]) => { joins.push(args); return query }, leftJoin: () => query, select: () => query, orderBy: () => query,
      clearOrderBy: () => query, clearLimit: () => query, clearOffset: () => query, limit: () => query,
      where: (...args: unknown[]) => { predicates.push(args); queryPredicates.push(args); return query },
      executeTakeFirst: async () => table === 'agent_session_run' && input.memoryPassEntries ? { id: PASS } : table.startsWith('agent_session_run') ? run : table === 'agent_session_event' ? input.coverageWarning ? { id: 'warning-event' } : undefined : input.visible === false ? undefined : { id: 'thread' },
      execute: async () => {
        if (table === 'ai_provider_attempt as attempt' && input.parentAttempts &&
          queryPredicates.some(([key, op]) => key === 'attempt.id' && op === 'in')) return input.parentAttempts
        if (table === 'prepared_job') return input.memoryPassEntries
          ? [{ id: 'pass-job', status: input.memoryPassStatus ?? 'completed', error_json: input.memoryPassStatus === 'skipped' ? { reason: 'source_unavailable' } : null, metrics_json: { memory_pass: { pass_run_id: PASS } } }] : []
        if (table === 'agent_session_step' && queryPredicates.some(([key, , value]) => key === 'run_id' && value === PASS))
          return [{ id: 'memory-pass-step', result_json: { tool_result: { entries: input.memoryPassEntries, pass: input.memoryPassStatus === 'permanent_error' ? { status: 'failed', reason: 'execution_failed', failed_reason: 'INTERNAL' } : { status: 'completed', reason: 'committed' } } } }]
        return table === 'agent_session_event' ? input.events ?? [] : table === 'agent_session_context_block' ? input.checkpoints ?? []
          : table === 'ai_provider_attempt as attempt' ? input.attempts ?? [] : table === 'tool_broker_run' ? input.brokers ?? []
          : table === 'agent_session_step' ? (input.steps ?? []).map((step, index) => ({ id: `step-${index}`, step_index: index, ...step }))
            : table.startsWith('chat_messages') ? input.messages ?? [] : []
      },
    }
    return query
  } }
  return { selected, predicates, joins }
}
async function getDetails() {
  const app = Fastify(); await app.register(chatRunDetailsRoutes)
  try { const response = await app.inject({ method: 'GET', url: '/api/chat/runs/'+RUN+'/details' })
    return { status: response.statusCode, body: response.json() }
  } finally { await app.close() }
}

it.each(['SOURCE_CONTEXT_MISMATCH', 'private source text'])('projects only a safe memory-pass cause: %s', async cause => {
  fixture({ events: [{ id: 'pass-event', event_payload: { kind: 'memory_pass_failed', reason: 'execution_failed', cause_code: cause } }] })
  const { status, body } = await getDetails()
  expect(status).toBe(200)
  expect(body.harness_interventions.events[0].metadata).toMatchObject({
    kind: 'memory_pass_failed', cause_code: cause === 'SOURCE_CONTEXT_MISMATCH' ? cause : null,
  })
  expect(JSON.stringify(body)).not.toContain('private source text')
})
function broker(overrides: any = {}) {
  return { id: 'broker', capability_id: 'workspace.read', adapter_key: 'internal', status: 'completed',
    requested_by: 'owner', result_json: { result: { provenance: { source_refs: ['source:fixture'] } } },
    coverage_json: {}, metrics_json: {}, ...overrides }
}

describe('run details recorded read history', () => {
  beforeEach(() => { harness.db = null; harness.fresh.mockClear(); harness.fresh.mockImplementation(async (input: any) => input.sources)
    harness.omissions.mockClear(); harness.omissions.mockResolvedValue(new Map()) })
  it('does not present a committed write as a completed pass after a source withdrawal', async () => {
    fixture({ memoryPassStatus: 'skipped', memoryPassEntries: [] })
    const { body } = await getDetails()
    expect(body.memory_pass).toMatchObject({ status: 'skipped', reason: 'source_unavailable' })
  })
  it.each(['completed', 'permanent_error'] as const)('retains verified activation for no-effect confirmation in a %s pass', async memoryPassStatus => {
    fixture({ memoryPassStatus, memoryPassEntries: [{ unit_id: 'existing-unit', action: 'unchanged', outcome: 'executed_no_effect',
      activated: true, kind: 'fact', value: 'TEST existing fact', derivation: 'owner_statement', sources: [] }] })
    const { status, body } = await getDetails()
    expect(status).toBe(200)
    expect(body.memory_pass.status).toBe(memoryPassStatus === 'permanent_error' ? 'failed' : 'completed')
    expect(body.memory_pass.entries).toMatchObject([{ unit_id: 'existing-unit', action: 'confirmed', activated: true }])
    expect(body.memory_pass.entries.some((e: any) => e.action === 'stored')).toBe(false)
  })
  it.each([undefined, false])('does not infer no-effect activation from missing/false proof (%s)', async activated => {
    fixture({ memoryPassEntries: [{ unit_id: 'unit', action: 'unchanged', outcome: 'executed_no_effect',
      ...(activated === undefined ? {} : { activated }), kind: 'fact', sources: [] }] })
    const { body } = await getDetails()
    expect(body.memory_pass.entries[0]).toMatchObject({ action: 'confirmed', activated: false })
  })
  it.each(['stored', 'updated', 'rejected', 'unconfirmed'])('does not promote a no-effect %s result into active storage', async action => {
    fixture({ memoryPassEntries: [{ unit_id: 'unit', action, outcome: 'executed_no_effect', activated: true, sources: [] }] })
    expect((await getDetails()).body.memory_pass.entries[0].activated).toBe(false)
  })
  it('keeps the owner boundary before reading a no-effect memory-pass receipt', async () => {
    const f = fixture({ receiptUser: 'another-user', memoryPassEntries: [{ unit_id: 'private-unit',
      action: 'unchanged', outcome: 'executed_no_effect', activated: true, sources: [] }] })
    const { body } = await getDetails()
    expect(body.memory_pass).toBeNull()
    expect(f.selected).not.toContain('prepared_job')
    expect(JSON.stringify(body)).not.toContain('private-unit')
  })

  it('exposes only the fixed no-effect outcome from a raw write result', async () => {
    fixture({ steps: [{ tool_key: 'task_create', result_status: 'success', result_json: {
      tool_result: JSON.stringify({ outcome: 'executed_no_effect', id: 'private-task-id',
        task: { title: 'Private task title' }, message: 'Private result body' }),
    } }] })
    const { body } = await getDetails()
    expect(body.tools.executed[0]).toEqual({ tool_key: 'task_create', result_status: 'success', write_outcome: 'executed_no_effect' })
    expect(JSON.stringify(body)).not.toMatch(/private-task-id|Private task title|Private result body/)
  })

  it.each([
    { source: 'record', object_type: 'task', form: 'summarized', origin: 'chat' },
    { source: 'mail', form: 'summarized', origin: 'mail_pipeline' },
    { source: 'document', form: 'summarized', origin: 'document_pipeline' },
  ])('retains approved $source/$origin provenance without exposing arbitrary metadata', async provenance => {
    fixture({ steps: [{ tool_key: 'knowledge_remember', result_json: { tool_result: JSON.stringify({
      entries: [{ action: 'confirmed', unit_id: 'unit', provenance: { ...provenance, private: 'not public' } }],
    }) } }] })
    const { body } = await getDetails()
    expect(body.tools.executed[0].entries[0].provenance).toEqual(provenance)
    expect(JSON.stringify(body)).not.toContain('not public')
  })
  it('projects only approved knowledge receipt fields and retains rejection details', async () => {
    fixture({ steps: [{ tool_key: 'knowledge_retract', result_json: { private: 'not public', tool_result: JSON.stringify({
      entries: [{ unit_id: 'unit', action: 'withdrawn', kind: 'constraint', value: { text: 'Withdrawn test rule' },
        source: { source_message_id: MESSAGE, thread_id: 'thread', source_quote: 'Original test rule', private: 'not public' }, private: 'not public' },
      { unit_id: null, action: 'rejected', value: null, error_code: 'SOURCE_NOT_A_STATEMENT', message: 'Not a statement' }],
      private: 'not public',
    }) } }] })
    const { body } = await getDetails()
    expect(body.tools.executed[0].entries).toEqual([
      { unit_id: 'unit', action: 'withdrawn', kind: 'constraint', value: { text: 'Withdrawn test rule' }, source: { source_message_id: MESSAGE, thread_id: 'thread', source_quote: 'Original test rule' } },
      { unit_id: null, action: 'rejected', kind: null, value: null, source: { source_message_id: null, thread_id: null, source_quote: null }, error_code: 'SOURCE_NOT_A_STATEMENT', message: 'Not a statement' },
    ])
    expect(JSON.stringify(body)).not.toContain('not public')
    expect(body.tools.executed[0]).not.toHaveProperty('result_json')
  })
  it('projects verified confirmation, unresolved subject and unconfirmed outcomes without private receipt metadata', async () => {
    fixture({ steps: [{ tool_key: 'knowledge_remember', result_json: { tool_result: JSON.stringify({ entries: [
      { unit_id: 'unit', action: 'confirmed', activated: true, kind: 'observation',
        value: { type: 'string', value: 'Zoriva has two sites.' }, wording: 'Zoriva has two sites.',
        saved_at: '2026-12-01T10:01:00.000Z', valid_from: '2026-12-01T10:00:00.000Z', valid_until: null, said_by: 'owner',
        provenance: { source: 'owner', form: 'summarized', origin: 'chat', private: 'not public' },
        subject_unresolved: { kind: 'company', name: 'Zoriva', candidate_count: 0, private: 'not public' },
        source: { source_message_id: MESSAGE, source_quote: 'Original statement.', private: 'not public' }, private: 'not public' },
      { unit_id: null, action: 'unconfirmed', activated: false, value: null,
        provenance: { source: 'invented', form: 'invented', origin: 'invented', private: 'not public' },
        error_code: 'KNOWLEDGE_WRITE_OUTCOME_UNVERIFIED', message: 'Das Speichern konnte nicht bestätigt werden.' },
      { action: 'invented', value: 'not public' },
    ], private: 'not public' }) } }] })
    const { body } = await getDetails()
    expect(body.tools.executed[0].entries).toEqual([
      { unit_id: 'unit', action: 'confirmed', activated: true, kind: 'observation',
        value: { type: 'string', value: 'Zoriva has two sites.' }, wording: 'Zoriva has two sites.',
        saved_at: '2026-12-01T10:01:00.000Z', valid_from: '2026-12-01T10:00:00.000Z', valid_until: null, said_by: 'owner',
        provenance: { source: 'owner', form: 'summarized', origin: 'chat' },
        subject_unresolved: { kind: 'company', name: 'Zoriva', candidate_count: 0 },
        source: { source_message_id: MESSAGE, thread_id: null, source_quote: 'Original statement.' } },
      { unit_id: null, action: 'unconfirmed', activated: false, kind: null, value: null,
        provenance: { source: null, form: null, origin: null },
        source: { source_message_id: null, thread_id: null, source_quote: null },
        error_code: 'KNOWLEDGE_WRITE_OUTCOME_UNVERIFIED', message: 'Das Speichern konnte nicht bestätigt werden.' },
    ])
    expect(JSON.stringify(body)).not.toContain('not public')
    expect(body.tools.executed[0]).not.toHaveProperty('result_json')
  })

  it('keeps MAIN and pass actions while omitting NoAI quotes and repeated wording', async () => {
    harness.omissions.mockResolvedValue(new Map([[`chat_message:${MESSAGE}`, 'NO_AI']]))
    fixture({ memoryPassEntries: [{
      unit_id: 'pass-unit', kind: 'fact', action: 'stored', outcome: 'executed', value: 'TEST withheld quote.',
      sources: [{ type: 'chat_message', id: MESSAGE, thread_id: 'thread', quote: 'TEST withheld quote.' }],
    }], steps: [{ tool_key: 'knowledge_remember', result_json: { tool_result: {
      entries: [{ unit_id: 'main-unit', action: 'stored', activated: true,
        value: { type: 'string', value: 'TEST withheld quote.' }, source: { source_message_id: MESSAGE, source_quote: 'TEST withheld quote.' } }],
    } } }] })
    const { status, body } = await getDetails()
    expect(status, JSON.stringify(body)).toBe(200)
    expect(body.tools.executed[0].entries[0]).toMatchObject({ action: 'stored', activated: true, quote_unavailable_reason: 'NO_AI' })
    expect(body.memory_pass.entries[0]).toMatchObject({ action: 'stored', activated: true, quote_unavailable_reason: 'NO_AI' })
    expect(JSON.stringify(body)).not.toContain('TEST withheld quote.')
  })

  it('does not disclose another actors knowledge receipts in a shared run', async () => {
    fixture({ receiptUser: 'another-user', steps: [{ tool_key: 'knowledge_remember', result_json: { tool_result: JSON.stringify({ entries: [{ action: 'stored', activated: true, value: 'Private knowledge', wording: 'Private receipt wording',
      saved_at: '2026-12-01T10:01:00.000Z', valid_from: '2026-12-01T10:00:00.000Z', valid_until: null, said_by: 'sara' }] }) } }] })
    const { body } = await getDetails()
    expect(body.tools.executed[0]).not.toHaveProperty('entries')
    expect(JSON.stringify(body)).not.toContain('Private knowledge')
    expect(JSON.stringify(body)).not.toContain('Private receipt wording')
  })
  it.each([
    { semantic_used: 1, semantic_timed_out: 0, method: 'meaning_and_words' },
    { semantic_used: 0, semantic_timed_out: 1, method: 'words' },
    { semantic_used: 0, semantic_timed_out: 0, method: 'words' },
  ])('shows the executed chat search method ($method), without returning source prose', async timings => {
    fixture({ brokers: [broker({ result_json: { result: {
      records: [{ content: 'Private transcript', relevance: { semantic_indexed: false } }],
      read_adapter_meta: { query_shape: 'chat.topic_search',
        authority: { entity: 'chat_thread', tenant_scoped: true, source_of_truth: 'canonical-chat-read-gateway' }, stage_timings: timings },
    } } })] })
    const { body } = await getDetails()
    expect(body.sources.reads[0].chat_search).toEqual({ method: timings.method,
      semantic_timed_out: timings.semantic_timed_out === 1 })
    expect(JSON.stringify(body)).not.toContain('Private transcript')
  })
  it('does not invent search provenance from a requested mode or another actors result', async () => {
    fixture({ brokers: [broker({ result_json: { result: { intent: { read_mode: 'topic_search' } } } }),
      broker({ id: 'foreign', requested_by: 'other', result_json: { result: {
        read_adapter_meta: { query_shape: 'chat.topic_search', authority: { entity: 'chat_thread', tenant_scoped: true, source_of_truth: 'canonical-chat-read-gateway' },
          stage_timings: { semantic_used: 1 } },
      } } })] })
    const { body } = await getDetails()
    expect(body.sources.reads.every((source: any) => source.chat_search === undefined)).toBe(true)
  })
  it('retains unknown for an old chat search without measured stages or saved semantic hits', async () => {
    fixture({ brokers: [broker({ result_json: { result: {
      read_adapter_meta: { query_shape: 'chat.topic_search', authority: { entity: 'chat_thread', tenant_scoped: true, source_of_truth: 'canonical-chat-read-gateway' } },
    } } })] })
    const { body } = await getDetails()
    expect(body.sources.reads[0].chat_search.method).toBe('unknown')
  })
  it('projects only actual web ranges and never source prose or requested headings', async () => {
    fixture({ brokers: [broker({ capability_id: 'sara.web.research', result_json: { result: {
      intent: { mode: 'page_read', section: '15.5.5' }, records: [{ title: 'RFC 9110',
        url: 'https://www.rfc-editor.org/rfc/rfc9110.html', text: 'Secret source prose',
        warnings: ['text_range:1-12000-of-447588'] }],
    } } })] })
    const { body } = await getDetails()
    expect(body.web_read_history.reads[0].ranges).toEqual([{ start: 1, end: 12000, total: 447588 }])
    expect(JSON.stringify(body.web_read_history)).not.toMatch(/15\.5|Secret source prose/)
  })
  it('does not expose web source metadata from another actor in the same visible run', async () => {
    fixture({ brokers: [broker({ capability_id: 'sara.web.research', requested_by: 'other',
      result_json: { result: { intent: { mode: 'page_read' }, records: [{ title: 'Private title',
        url: 'https://private.example', warnings: ['text_range:1-12000-of-447588'] }] } } })] })
    const { body } = await getDetails()
    expect(body.web_read_history.reads[0]).toMatchObject({ history: 'access_withheld', url: null, title: null, ranges: [] })
    expect(JSON.stringify(body.web_read_history)).not.toContain('Private title')
  })
  it('records an empty new run without inventing a source or knowledge call', async () => {
    fixture(); const response = await getDetails()
    expect(response.status).toBe(200)
    expect(response.body.sources).toEqual({ history: 'recorded', reads: [] })
    expect(response.body.knowledge).toEqual({ history: 'recorded', reads: [] })
  })
  it('retains unknown for empty legacy rows without a capture receipt', async () => {
    fixture({ legacy: true }); const { body } = await getDetails()
    expect(body.sources).toEqual({ history: 'unknown', reads: [] })
    expect(body.knowledge).toEqual({ history: 'unknown', reads: [] })
  })
  it('shows the actual recorded preload instead of replacing it with an empty history', async () => {
    fixture({ brokers: [broker({ adapter_key: 'atomic-units.canonical-agent-context',
      coverage_json: { enabled: true, included_unit_count: 2, omitted_unit_count: 1 } })] })
    const { body } = await getDetails()
    expect(body.sources.history).toBe('recorded')
    expect(body.sources.reads[0].source_refs).toEqual(['source:fixture'])
    expect(body.knowledge).toMatchObject({ history: 'recorded', reads: [
      { broker_run_id: 'broker', enabled: true, included_unit_count: 2, omitted_unit_count: 1 },
    ] })
  })
  it.each([
    { adapter_key: 'atomic-units.semantic-resolution-facade' },
    { capability_id: 'atomic-context.read' },
    { metrics_json: { domain: 'knowledge' } },
  ])('includes the existing knowledge reader $adapter_key $capability_id $metrics_json', async selected => {
    fixture({ brokers: [broker(selected)] }); const { body } = await getDetails()
    expect(body.knowledge.history).toBe('recorded')
    expect(body.knowledge.reads).toHaveLength(1)
  })
  it('preserves recorded source calls on legacy runs without fabricating knowledge', async () => {
    fixture({ legacy: true, brokers: [broker()] }); const { body } = await getDetails()
    expect(body.sources.history).toBe('recorded')
    expect(body.knowledge.history).toBe('unknown')
  })
  it('keeps foreign actor provenance withheld even when the run records read history', async () => {
    fixture({ brokers: [broker({ requested_by: 'another-actor', result_json: {
      result: { provenance: { source_refs: ['foreign-private-source'], provider: 'private-provider' } },
    } })] })
    const { body } = await getDetails()
    expect(body.sources.history).toBe('recorded')
    expect(body.sources.reads[0]).toMatchObject({ history: 'access_withheld', source_refs: null, provider: null })
    expect(JSON.stringify(body)).not.toContain('foreign-private-source')
    expect(JSON.stringify(body)).not.toContain('private-provider')
  })
  it('denies a private thread before reading its traces, and keeps tenant/owner predicates', async () => {
    const f = fixture({ visible: false }); const response = await getDetails()
    expect(response.status).toBe(404)
    expect(f.selected).toEqual(['agent_session_run as run', 'chat_threads'])
    expect(f.predicates).toContainEqual(['run.tenant_id', '=', 'tenant-owner'])
    expect(f.predicates).toContainEqual(['tenant_id', '=', 'tenant-owner'])
  })
  it('does not expose another actors knowledge coverage through the new domain classification', async () => {
    fixture({ brokers: [broker({ requested_by: 'another-actor', metrics_json: { domain: 'knowledge' },
      coverage_json: { included_unit_count: 77, fallback_reason: 'foreign-private-reason' } })] })
    const { body } = await getDetails()
    expect(body.knowledge.history).toBe('recorded')
    expect(body.knowledge.reads[0]).toMatchObject({ included_unit_count: null, fallback_reason: null })
    expect(JSON.stringify(body)).not.toContain('foreign-private-reason')
  })
})


describe('run detail readable source labels', () => {
  const ref = 'email_message:00000000-0000-4000-8000-000000000123'
  it('projects mail headers with the same title resolver, without returning result bodies', async () => {
    fixture({ brokers: [broker({ result_json: { result: {
      provenance: { source_refs: [ref] }, records: [{ ref, subject: 'Rückfrage', sender: { name: 'Ada' },
        timestamp: '2026-10-24T06:00:00Z', body: 'PRIVATE MAIL BODY' }],
    } } })] })
    const { body } = await getDetails()
    expect(body.sources.reads[0].display_sources).toEqual([{ ref, kind: 'email_message', title: 'Rückfrage (Ada, 24.10.2026)' }])
    expect(body.sources.reads[0].source_refs).toEqual([ref])
    expect(JSON.stringify(body)).not.toContain('PRIVATE MAIL BODY')
  })
  it('reuses a native title from another admitted read by the same actor and exact ref', async () => {
    fixture({ brokers: [broker({ id: 'first', result_json: { result: { provenance: { source_refs: [ref] } } } }),
      broker({ id: 'second', result_json: { result: { provenance: { source_refs: [ref] }, records: [{ ref, subject: 'Vorhandener Betreff' }] } } })] })
    const { body } = await getDetails()
    expect(body.sources.reads.map((s: any) => s.display_sources[0].title)).toEqual(['Vorhandener Betreff', 'Vorhandener Betreff'])
  })
  it('never borrows another actors labels even for an identical ref', async () => {
    fixture({ brokers: [broker({ id: 'own', result_json: { result: { provenance: { source_refs: [ref] } } } }),
      broker({ id: 'foreign', requested_by: 'another-actor', result_json: { result: { provenance: { source_refs: [ref] }, records: [{ ref, subject: 'FOREIGN PRIVATE TITLE' }] } } })] })
    const { body } = await getDetails()
    expect(body.sources.reads[0].display_sources[0].title).toBe('Mail')
    expect(body.sources.reads[1]).toMatchObject({ history: 'access_withheld', source_refs: null, display_sources: null })
    expect(JSON.stringify(body)).not.toContain('FOREIGN PRIVATE TITLE')
  })
  it('does not fabricate an empty list when the historical source refs were never recorded', async () => {
    fixture({ legacy: true, brokers: [broker({ result_json: {} })] })
    const { body } = await getDetails()
    expect(body.sources.reads[0]).toMatchObject({ history: 'unknown', source_refs: null, display_sources: null })
  })
})


it('uses the exact persisted chip title only for this readers admitted refs in the same run/thread', async () => {
  const ref = 'email_message:00000000-0000-4000-8000-000000000123'
  const f = fixture({ brokers: [broker({ result_json: { result: { provenance: { source_refs: [ref] },
    records: [{ ref, subject: 'Native historical variant' }] } } })], messages: [{ sources: [
      { entity_id: ref, title: 'Canonical shown chip title' },
      { entity_id: 'person:unbound', title: 'Unbound private title' },
    ] }] })
  const { body } = await getDetails()
  expect(body.sources.reads[0].display_sources).toEqual([{ ref, kind: 'email_message', title: 'Canonical shown chip title' }])
  expect(JSON.stringify(body)).not.toContain('Unbound private title')
  expect(f.predicates).toContainEqual(['message.thread_id', '=', 'thread'])
  expect(f.predicates).toContainEqual(['source_thread.tenant_id', '=', 'tenant-owner'])
  expect(f.joins).toContainEqual(['chat_threads as source_thread', 'source_thread.id', 'message.thread_id'])
  expect(f.predicates).toContainEqual(['message.agent_session_run_id', '=', RUN])
})


it('uses current authorized source titles instead of the neutral historical label', async () => {
  const ref = 'email_message:00000000-0000-4000-8000-000000000123'
  fixture({ brokers: [broker({ result_json: { result: { provenance: { source_refs: [ref] } } } })] })
  harness.fresh.mockImplementationOnce(async () => [{ ref, kind: 'email_message', title: 'Frisch gelesen (Ada, 24.10.2026)', availability: 'available' }])
  const { body } = await getDetails()
  expect(body.sources.reads[0].display_sources[0]).toMatchObject({ ref, title: 'Frisch gelesen (Ada, 24.10.2026)', availability: 'available' })
  expect(harness.fresh).toHaveBeenLastCalledWith(expect.objectContaining({ tenantId: 'tenant-owner', userId: 'owner', sources: [{ ref, kind: 'email_message', title: 'Mail' }] }))
})

it('never submits another actors retained refs to the fresh title reader', async () => {
  const ref = 'email_message:00000000-0000-4000-8000-000000000123'
  fixture({ brokers: [broker({ requested_by: 'another-actor', result_json: { result: { provenance: { source_refs: [ref] } } } })] })
  await getDetails()
  expect(harness.fresh).toHaveBeenLastCalledWith(expect.objectContaining({ sources: [] }))
})


it('shows only the known post-answer coverage diagnostic after the same tenant/run authorization', async () => {
  const f = fixture({ coverageWarning: true })
  const response = await getDetails()
  expect(response.status).toBe(200)
  expect(response.body.read_coverage_warning).toBe(true)
  expect(f.selected).toContain('agent_session_event')
  expect(f.predicates).toContainEqual(['tenant_id', '=', 'tenant-owner'])
  expect(f.predicates).toContainEqual(['run_id', '=', RUN])
  expect(f.predicates).toContainEqual(['event_type', '=', 'runtime.diagnostic.detected'])
})
it('does not read a warning event for an unauthorized thread', async () => {
  const f = fixture({ visible: false, coverageWarning: true })
  expect((await getDetails()).status).toBe(404)
  expect(f.selected).not.toContain('agent_session_event')
})


describe('4.18 recorded provider attempts', () => {
  const failed = { id: 'primary', run_id: RUN, runtime_key: 'canonical_agent.chat',
    resolved_provider: 'deepseek', resolved_model: 'deepseek-chat', terminal_status: 'timed_out',
    input_tokens: null, output_tokens: null, reasoning_tokens: null, total_tokens: null,
    started_at: '2026-11-06T10:00:00.123Z' }
  const succeeded = { id: 'fallback', run_id: RUN, runtime_key: 'canonical_agent.chat',
    resolved_provider: 'qwen', resolved_model: 'qwen3.8-flash', terminal_status: 'succeeded',
    input_tokens: 123, output_tokens: 45, reasoning_tokens: 7, total_tokens: 168,
    started_at: '2026-11-06T10:00:01.456Z' }

  it('lists attributed helpers without changing the answer models, calls, traces or missing usage', async () => {
    fixture({ attempts: [succeeded] })
    const previous = (await getDetails()).body
    const helper = { ...succeeded, run_id: null, chat_origin_run_id: RUN, trace_id: 'helper-trace',
      runtime_key: 'prepared.embedding.query', workload: 'prepared.query_embedding', id: 'query',
      protocol: 'openai_embeddings', resolved_model: 'text-embedding-3-small', output_tokens: null }
    const { predicates } = fixture({ attempts: [succeeded, helper, { ...helper, id: 'page', workload: 'document.page_read',
      runtime_key: 'document.page_read', protocol: 'openai_chat_completions', resolved_model: 'reader', output_tokens: 12 }] })
    const { body } = await getDetails()
    expect(body.model).toEqual(previous.model)
    expect(body.tokens).toEqual(previous.tokens)
    expect(body.provider_calls.map((call: { role: string }) => call.role)).toEqual(['execution', 'helper', 'helper'])
    expect(predicates.find(([key]) => key === 'trace_id')?.[2]).toEqual([RUN])
    fixture({ attempts: [succeeded, { ...helper, chat_origin_run_id: null, run_id: RUN }] })
    const direct = (await getDetails()).body
    expect(direct.tokens).toMatchObject({ total_calls: 2, missing_usage_calls: 0 })
    expect(direct.model.actual_models).toEqual(previous.model.actual_models)
  })

  it.each(['first', 'remembered', 'legacy', 'cooldown', 'working'])('explains Token Plan routing: %s', async mode => {
    const working = mode === 'working', remembered = mode === 'remembered'
    const primary = { ...failed, resolved_provider: 'tokenplan', resolved_model: 'deepseek-v4.1-flash-1214',
      run_id: remembered ? PASS : RUN, terminal_status: working ? 'succeeded' : 'failed',
      http_status: working ? 200 : mode === 'cooldown' ? null : 402,
      error_code: working ? null : mode === 'cooldown' ? 'route_bypassed_429_cooldown' : 'PROVIDER_HTTP_ERROR' }
    const direct = { ...succeeded, resolved_provider: 'deepseek', resolved_model: 'deepseek-flash', parent_attempt_id: primary.id }
    const f = fixture({ attempts: working ? [primary] : remembered ? [direct] : [primary, direct],
      parentAttempts: remembered ? [primary] : [] })
    const { status, body } = await getDetails()
    expect(status).toBe(200)
    expect(body.tokens.total_calls).toBe(working || remembered ? 1 : 2)
    expect(body.provider_calls.at(-1).route_fallback).toEqual(working ? null : {
      from_provider: 'tokenplan', from_model: primary.resolved_model,
      http_status: primary.http_status, error_code: primary.error_code,
    })
    if (remembered) expect(f.predicates).toContainEqual(['attempt.id', 'in', [primary.id]])
  })

  it('retains known usage after a timed-out attempt without usage and discloses one of two missing', async () => {
    fixture({ attempts: [failed, succeeded] })
    const { status, body } = await getDetails()
    expect(status).toBe(200)
    expect(body.tokens).toMatchObject({ prompt: 123, completion: 45, reasoning: 7,
      missing_usage_calls: 1, total_calls: 2, source: 'ai_provider_attempt_outcome' })
  })

  it('keeps all unknown usage null and discloses two of two missing instead of zero tokens', async () => {
    fixture({ attempts: [failed, { ...failed, id: 'fallback' }] })
    const { body } = await getDetails()
    expect(body.tokens).toMatchObject({ prompt: null, completion: null, reasoning: null,
      missing_usage_calls: 2, total_calls: 2 })
  })

  it('marks only the failed provider attempt and keeps each stored occurrence time', async () => {
    fixture({ attempts: [failed, succeeded] })
    const { body } = await getDetails()
    expect(body.provider_calls).toHaveLength(2)
    expect(body.provider_calls.filter((call: any) => call.status === 'error')).toHaveLength(1)
    expect(body.provider_calls).toMatchObject([
      { id: failed.id, status: 'error', created_at: failed.started_at },
      { id: succeeded.id, status: 'succeeded', created_at: succeeded.started_at },
    ])
  })

  it('counts and displays an attempt ID only once when the query returns it twice', async () => {
    fixture({ attempts: [failed, succeeded, { ...succeeded }] })
    const { body } = await getDetails()
    expect(body.provider_calls.map((call: any) => call.id)).toEqual(['primary', 'fallback'])
    expect(body.tokens).toMatchObject({ prompt: 123, completion: 45, reasoning: 7,
      missing_usage_calls: 1, total_calls: 2 })
    expect(body.tokens.provider_usage).toHaveLength(2)
  })
})


describe('last MAIN context occupancy', () => {
  const main = (id: string, input: number | string | null, cached: number | string | null = 0) => ({
    id, run_id: RUN, runtime_key: 'canonical_agent.chat', input_tokens: input,
    cached_input_tokens: cached, output_tokens: 10, reasoning_tokens: null,
  })
  it.each([1_000_000, 2_000_000])('keeps run sums separate and uses the saved %i-token model window', async window => {
    fixture({ contextWindow: window, attempts: [main('first', 200_000), main('last', 391_458, 381_824),
      { ...main('utility', 17), runtime_key: 'chat.utility' },
      { ...main('foreign-run', 31), run_id: 'another-run' }] })
    const { status, body } = await getDetails()
    expect(status).toBe(200)
    expect(body.tokens).toMatchObject({ prompt: 591_506, context_used_tokens: 391_458,
      cached_input_tokens: 381_824, context_window_tokens: window, context_used_percent: 391_458 / window * 100 })
  })
  it.each(['86784', '0'])('reads actual Postgres bigint usage strings and preserves cache %s', async cached => {
    fixture({ contextWindow: 1_000_000, attempts: [main('last', '91759', cached)] })
    const { body } = await getDetails()
    expect(body.tokens).toMatchObject({ context_used_tokens: 91759, cached_input_tokens: Number(cached),
      context_window_tokens: 1_000_000 })
    expect(body.tokens.context_used_percent).toBeCloseTo(9.1759, 10)
  })
  it('does not borrow an earlier MAIN usage or cache when the final retry is unknown', async () => {
    fixture({ contextWindow: 1_000_000, attempts: [main('first', 200_000, 10_000), main('last', null, null)] })
    const { body } = await getDetails()
    expect(body.tokens).toMatchObject({ prompt: 200_000, context_used_tokens: null,
      cached_input_tokens: null, context_window_tokens: 1_000_000, context_used_percent: null })
  })
  it('does not use a current profile or aggregate usage as historical occupancy', async () => {
    const f = fixture({ attempts: [main('last', 391_458, 0)] })
    const { body } = await getDetails()
    expect(body.tokens).toMatchObject({ context_used_tokens: 391_458, cached_input_tokens: 0,
      context_window_tokens: null, context_used_percent: null })
    expect(f.selected).not.toContain('ai_runtime_profile')
  })
})


describe('5.58-bound compaction details', () => {
  const checkpoint = '22222222-2222-4222-8222-222222222222'
  const event = { id: 'event', occurred_at: '2026-11-04T04:20:00Z', event_payload: {
    kind: 'compaction', reason: 'transcript_budget', checkpoint_id: checkpoint, size_before: 796000, size_after: 480000, size_unit: 'estimated_tokens',
  } }
  it('joins the event checkpoint and discloses the reason without inventing an original link', async () => {
    const f = fixture({ events: [event], checkpoints: [{ id: checkpoint, generation: 2, message_count: 36 }] })
    const { body } = await getDetails()
    expect(body.compactions).toEqual([{ event_id: 'event', occurred_at: event.occurred_at,
      checkpoint_id: checkpoint, generation: 2, message_count: 36, reason: 'transcript_budget',
      tokens_before: 796000, tokens_after: 480000, size_counting_source: 'estimate',
      configured_threshold_tokens: null, effective_threshold_tokens: null, trigger_count_source: null,
      trigger_input_tokens: null, trigger_cached_input_tokens: null, trigger_new_input_tokens: null,
      replacement_kind: null, model_window_too_small: null }])
    expect(f.predicates).toContainEqual(['session_id', '=', 'session'])
    expect(f.predicates).toContainEqual(['tenant_id', '=', 'tenant-owner'])
    expect(f.predicates).toContainEqual(['id', 'in', [checkpoint]])
    expect(f.selected.filter(table => table === 'agent_session_context_block')).toHaveLength(1)
  })
  it('separates saved provider trigger usage from estimated before/after sizes', async () => {
    fixture({ events: [event], checkpoints: [{ id: checkpoint,
      context_budget_report: { configured_threshold_tokens: 500000, effective_threshold_tokens: 112000,
        outcome: 'full_compaction', model_window_too_small: true },
      token_count_before_compaction: { source: 'provider', inputTokens: 120000, cachedInputTokens: 90000, newInputTokens: 30000 } }] })
    const { body } = await getDetails()
    expect(body.compactions[0]).toMatchObject({ configured_threshold_tokens: 500000, effective_threshold_tokens: 112000,
      size_counting_source: 'estimate', trigger_count_source: 'provider', trigger_input_tokens: 120000,
      trigger_cached_input_tokens: 90000, trigger_new_input_tokens: 30000, replacement_kind: 'full_compaction',
      model_window_too_small: true })
  })
  it('keeps invalid fields unknown and never reports estimate cache as provider usage', async () => {
    fixture({ events: [event], checkpoints: [{ id: checkpoint,
      context_budget_report: { configured_threshold_tokens: -1, effective_threshold_tokens: 'bad',
        model_window_too_small: 'true', replacement_kind: 'PRIVATE TEXT',
        count_before: { source: 'estimate', inputTokens: 100, cachedInputTokens: 10, newInputTokens: 90 } } }] })
    const { body } = await getDetails()
    expect(body.compactions[0]).toMatchObject({ configured_threshold_tokens: null, effective_threshold_tokens: null,
      trigger_count_source: 'estimate', trigger_input_tokens: 100, trigger_cached_input_tokens: null,
      trigger_new_input_tokens: null, replacement_kind: null, model_window_too_small: null })
    expect(JSON.stringify(body)).not.toContain('PRIVATE TEXT')
  })
  it.each(['read_reference_projection', 'read_notes_projection'])('maps %s to pointers without inventing a budget', async reason => {
    fixture({ events: [{ ...event, event_payload: { ...event.event_payload, reason } }] })
    const { body } = await getDetails()
    expect(body.compactions[0]).toMatchObject({ replacement_kind: 'pointers', configured_threshold_tokens: null,
      effective_threshold_tokens: null, trigger_count_source: null })
  })
  it('keeps an unknown reason explicitly unknown and never copies arbitrary event prose', async () => {
    fixture({ events: [{ ...event, event_payload: { ...event.event_payload, reason: 'PRIVATE SOURCE TEXT' } }] })
    const { body } = await getDetails()
    expect(body.compactions[0].reason).toBeNull()
    expect(JSON.stringify(body)).not.toContain('PRIVATE SOURCE TEXT')
  })
  it('does not manufacture a compaction from checkpoints or another intervention type', async () => {
    const f = fixture({ events: [{ ...event, event_payload: { kind: 'refusal' } }],
      checkpoints: [{ id: checkpoint, generation: 2, message_count: 36 }] })
    const { body } = await getDetails()
    expect(body.compactions).toEqual([])
    expect(f.selected).not.toContain('agent_session_context_block')
  })
  it('retains the recorded event with unknown count/generation when the checkpoint is missing', async () => {
    fixture({ events: [event] })
    const { body } = await getDetails()
    expect(body.compactions[0]).toMatchObject({ event_id: 'event', checkpoint_id: null,
      generation: null, message_count: null })
  })
})


it('shows receipts for queued knowledge writes under the committed answer', async () => {
  const receipt = { unit_id: 'queued-unit', action: 'stored', activated: true, kind: 'fact',
    value: { type: 'string', value: 'Queued test fact' }, wording: 'Queued test fact',
    saved_at: '2026-12-19T22:00:00.000Z', valid_from: '2026-12-19T22:00:00.000Z', valid_until: null, said_by: 'owner',
    source: { source_message_id: MESSAGE, thread_id: 'thread', source_quote: 'Queued owner statement' } }
  fixture({ steps: [
    { tool_key: 'chat_message_create', tool_call_id: 'queued-reply', result_status: 'success',
      result_json: { message_id: 'reply-message', queued_memory: { call_ids: ['remember-1'], lease_generation: 1 } } },
    { tool_key: 'knowledge_remember', tool_call_id: 'remember-1', result_status: 'success',
      result_json: { memory_call_id: 'remember-1', tool_result: JSON.stringify({
        status: 'activated', activated: true, unitId: 'queued-unit', entries: [receipt],
      }) } },
  ] })
  const { status, body } = await getDetails()
  expect(status).toBe(200)
  expect(body.tools.executed[1].entries).toMatchObject([{ action: 'stored', unit_id: 'queued-unit', wording: 'Queued test fact' }])
  expect(body.tools.executed[1].after_answer).toBe(true)
  expect(JSON.stringify(body.tools.executed)).not.toContain('KNOWLEDGE_QUEUE_INTERRUPTED')
})

it.each([
  ['still waits', [], true, null],
  ['was made', [{ action: 'stored', activated: true, unit_id: 'unit' }], undefined, null],
  ['failed', [{ action: 'rejected', activated: false, unit_id: null, error_code: 'QUOTE_NOT_IN_OWNER_MESSAGE' }], undefined, 'QUOTE_NOT_IN_OWNER_MESSAGE'],
] as const)('says what is true while the run of the answer goes on: a save that %s', async (_, entries, saving, code) => {
  fixture({ running: true, steps: [
    { tool_key: 'chat_message_create', result_status: 'success', result_json: { queued_memory: { call_ids: ['one'], lease_generation: 1 } } },
    { tool_key: 'knowledge_remember', result_status: entries.length ? 'success' : 'unknown',
      result_json: { memory_call_id: 'one', tool_result: entries.length ? JSON.stringify({ entries }) : null } },
  ] })
  const { body } = await getDetails()
  expect(body.memory_pass?.saving).toBe(saving)
  expect(body.tools.executed[1].entries?.[0]?.error_code ?? null).toBe(code)
})
