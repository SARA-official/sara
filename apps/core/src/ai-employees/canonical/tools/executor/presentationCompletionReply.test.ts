import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../../../config/database'
import type { CanonicalAgentExecutorContext } from './shared'

const mocks = vi.hoisted(() => ({ load: vi.fn(), access: vi.fn() }))
vi.mock('../../runtime/SessionWakeInbox', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../runtime/SessionWakeInbox')>(),
  loadDueSessionWakeCausesForRun: mocks.load,
}))
vi.mock('../../../../services/TenantAccessService', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../services/TenantAccessService')>(),
  TenantAccessService: class {
  resolveTenantContextFresh = mocks.access
} }))
import { loadPresentationCompletionReply } from './presentationCompletionReply'
import { getCanonicalAgentToolDispatchRefusal } from './capabilityTools'

const origin = { kind: 'chat', conversation_id: 'thread', session_id: 'session', run_id: 'source-run' }
const state = { origin, artifact: { title: 'Deck' }, input: { requested_content_slide_count: 3 },
  effective: { outputs: ['pdf', 'pptx'] }, outline: { actual_content_slide_count: 3,
    title_slide_count: 1, actual_slide_count: 4, condensed_content: ['Capacity detail'],
    id_label_provenance: { issued_ids: ['N9', 'D4'], source_literal_ids: ['D4'] } },
  incomplete: [{ code: 'FACTS_NOT_IN_PRESENTATION', message_en: 'Unverified: capacity.',
    message_de: 'Nicht verifiziert: Kapazität.' }], warnings: [], error: null }
const event = { eventType: 'session.presentation_finished', payload: { thread_id: 'thread', job_id: 'job',
  source_run_id: 'source-run', requested_by_user_id: 'user', outcome: 'partial', result: {
    schema: 'sara.presentation-terminal-result.v1', job_id: 'job', status: 'partial',
    completion_language: 'en', render: { state: 'ready' }, actual_slide_count: 999,
    id_label_provenance: { issued_ids: ['forged'], source_literal_ids: ['N9'] } } } }
const source = { requested_by_user_id: 'user', cancel_requested_at: null, turn_status: 'completed',
  agent_session_id: 'session', agent_id: 'agent', session_agent_id: 'agent', session_type: 'chat',
  source_entity_type: 'chat_thread', source_entity_id: 'thread', owner_user_id: 'user', visibility: 'private' }

function fixture(change: { source?: object; job?: object; choices?: boolean; pinMissing?: boolean; toolOffered?: boolean } = {}) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    return { rows: query.sql.includes('select "tool_scope_snapshot_json"')
      ? change.pinMissing ? [] : [{ tool_scope_snapshot_json: {
        schema: 'canonical_agent_tool_scope_snapshot.v1', source_type: 'chat',
        tools: change.toolOffered === false ? [] : [{ name: 'chat_message_create', status: 'available' }],
        withheld_tools: [],
      } }]
      : query.sql.includes('agent_session_run') ? [{ ...source, ...change.source }]
      : query.sql.includes('ai_knowledge_job') ? [{ status: 'partial', user_id: 'user', metadata_json: state, ...change.job }]
        : change.choices ? [{ result_json: { tool_result: JSON.stringify({ error_code: 'SCHEMA_VALIDATION_FAILED', detected: { field: 'response_choices',
          core_error_code: 'CHAT_RESPONSE_CHOICES_REQUIRE_TURN', response_choices: [
            { label: 'Mehr Details', value: 'internal-id' }] } }) } }] : [] }
  } }) as never
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver, createIntrospector: instance => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler() } })
  const ctx = { db, input: { tenantId: 'tenant', agentId: 'agent', userId: 'user',
    toolName: 'chat_message_create', payload: {}, runtime: { sessionId: 'session', runId: 'run',
      chatThreadId: 'thread', chatTurnId: null, runLeaseOwner: 'worker', runLeaseGeneration: 2 } },
    parsed: { data: {} } } as CanonicalAgentExecutorContext
  return { ctx, queries }
}

describe('trusted presentation completion replacement', () => {
  beforeEach(() => { mocks.load.mockReset(); mocks.access.mockReset()
    mocks.load.mockResolvedValue({ outcome: 'ready', causes: [event] })
    mocks.access.mockResolvedValue({ tenantId: 'tenant' }) })

  it('loads durable facts, original options and the shared correction budget without composing prose', async () => {
    const { ctx, queries } = fixture({ choices: true })
    const completion = await loadPresentationCompletionReply(ctx, { thread_id: 'thread' })
    expect(completion!.facts[0]!.counts).toEqual({ requested_content: 3, content: 3, cover: 1, total: 4 })
    expect(completion!.facts[0]!.id_labels).toEqual({ issued_ids: ['N9', 'D4'], source_literal_ids: ['D4'], complete: true })
    expect(completion!.facts[0]!.disclosures).toEqual(expect.arrayContaining([
      expect.objectContaining({ ref: 'condensed_content:0', data: 'Capacity detail' })]))
    expect(completion!.plainOptionLabels).toBe('1. Mehr Details')
    expect(completion!.plainOptionLabels).not.toContain('internal-id')
    expect(completion!.correctionUsed).toBe(true)
    expect(mocks.load).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant',
      sessionId: 'session', runId: 'run', runLeaseOwner: 'worker', runLeaseGeneration: 2 }))
    expect(mocks.access).toHaveBeenCalledWith({ userId: 'user', requestedTenantId: 'tenant' })
    for (const query of queries) expect(query.parameters).toContain('tenant')
    expect(queries.every(query => query.sql.startsWith('select'))).toBe(true)
  })

  it('detects no used correction when this exact run has no previous refusal', async () => {
    expect((await loadPresentationCompletionReply(fixture().ctx, { thread_id: 'thread' }))!.correctionUsed).toBe(false)
  })

  it('ignores requested counts in a wake when the current durable job records none', async () => {
    const { ctx } = fixture({ job: { metadata_json: { ...state, input: {} } } })
    mocks.load.mockResolvedValueOnce({ outcome: 'ready', causes: [{ ...event, payload: { ...event.payload,
      result: { ...event.payload.result, requested_content_slide_count: 6 } } }] })
    const completion = await loadPresentationCompletionReply(ctx, { thread_id: 'thread' })
    expect(completion!.facts[0]!.counts).toMatchObject({ requested_content: null, content: 3 })
  })

  it('leaves unrelated scheduled messages and active user turns to their existing writer', async () => {
    const { ctx } = fixture()
    mocks.load.mockResolvedValueOnce({ outcome: 'none', causes: [] })
    expect(await loadPresentationCompletionReply(ctx, { thread_id: 'thread' })).toBeNull()
    ctx.input.runtime!.chatTurnId = 'fresh-turn'
    expect(await loadPresentationCompletionReply(ctx, { thread_id: 'thread' })).toBeNull()
  })

  it.each([
    ['cancelled origin', { source: { cancel_requested_at: new Date() } }],
    ['foreign actor', { source: { requested_by_user_id: 'other' } }],
    ['private foreign thread', { source: { owner_user_id: 'other' } }],
    ['wrong job owner', { job: { user_id: 'other' } }],
    ['cancelled job', { job: { status: 'cancelled' } }],
  ])('refuses %s', async (_name, change) => {
    await expect(loadPresentationCompletionReply(fixture(change).ctx, { thread_id: 'thread' })).rejects.toThrow('DENIED')
  })

  it('refuses lost run fences and revoked tenant membership', async () => {
    mocks.load.mockResolvedValueOnce({ outcome: 'fenced', causes: [] })
    await expect(loadPresentationCompletionReply(fixture().ctx, { thread_id: 'thread' })).rejects.toThrow('FENCED')
    mocks.access.mockRejectedValueOnce(new Error('revoked membership'))
    await expect(loadPresentationCompletionReply(fixture().ctx, { thread_id: 'thread' })).rejects.toThrow('revoked')
  })

  it('dispatches an offered presentation completion writer using the same leased origin authority', async () => {
    const { ctx, queries } = fixture()
    expect(await getCanonicalAgentToolDispatchRefusal(ctx)).toBeNull()
    expect(mocks.load).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'tenant', sessionId: 'session', runId: 'run', runLeaseOwner: 'worker', runLeaseGeneration: 2,
    }))
    expect(mocks.access).toHaveBeenCalledWith({ userId: 'user', requestedTenantId: 'tenant' })
    const pin = queries.find(q => q.sql.includes('select "tool_scope_snapshot_json"'))!
    expect(pin.parameters).toEqual(['tenant', 'session', 'run'])
    expect(pin.sql).toContain('"finished_at" is null')
  })

  it.each([
    ['cancelled origin', { source: { cancel_requested_at: new Date() } }],
    ['foreign actor', { source: { requested_by_user_id: 'other' } }],
    ['private foreign thread', { source: { owner_user_id: 'other' } }],
    ['wrong job owner', { job: { user_id: 'other' } }],
    ['cancelled job', { job: { status: 'cancelled' } }],
  ])('keeps the presentation dispatch fenced for %s', async (_name, change) => {
    const refusal = JSON.parse((await getCanonicalAgentToolDispatchRefusal(fixture(change).ctx))!)
    expect(refusal.detected.reason).toBe('presentation_completion_source_fenced')
  })

  it('keeps lease/membership denials, live run absence and a withheld tool fail-closed at dispatch', async () => {
    mocks.load.mockResolvedValueOnce({ outcome: 'fenced', causes: [] })
    expect(JSON.parse((await getCanonicalAgentToolDispatchRefusal(fixture().ctx))!).detected.reason)
      .toBe('presentation_completion_source_fenced')
    mocks.access.mockRejectedValueOnce(new Error('revoked membership'))
    expect(JSON.parse((await getCanonicalAgentToolDispatchRefusal(fixture().ctx))!).detected.reason)
      .toBe('presentation_completion_source_fenced')
    expect(JSON.parse((await getCanonicalAgentToolDispatchRefusal(fixture({ pinMissing: true }).ctx))!).detected.reason)
      .toBe('chat_run_tool_surface_unavailable')
    expect(JSON.parse((await getCanonicalAgentToolDispatchRefusal(fixture({ toolOffered: false }).ctx))!).detected.reason)
      .toBe('tool_not_offered_in_current_run')
  })
})
