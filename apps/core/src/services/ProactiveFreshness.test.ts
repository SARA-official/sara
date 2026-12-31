import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Database } from '../config/database'
import type { CanonicalAgentExecutorInput } from '../ai-employees/canonical/tools/executor/shared'
import type { CanonicalAgentToolReferenceStore } from '../ai-employees/canonical/tools/executor/references'
import { extractProactiveObjectRefs, plannerReportEvidenceRefs, proactiveFreshnessRefusal } from './ProactiveFreshness'

vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:test@127.0.0.1:1/unused' })
vi.mock('./atomic-units/KnowledgeRunAuthority', () => ({
  requireKnowledgeRunAuthority: vi.fn(async () => undefined), KnowledgeRunAuthorityError: class extends Error {},
}))
const mocks = vi.hoisted(() => ({ bindings: vi.fn(), read: vi.fn(), thread: vi.fn() }))
vi.mock('./ProactivePolicy', () => ({ readProactiveOperationBindings: mocks.bindings }))
vi.mock('./read-adapters/ReadAdapterRegistry', () => ({
  createDefaultReadAdapterRegistry: () => ({}), readWorkspaceDomain: mocks.read,
}))
vi.mock('./retrieval/EmailRetrievalGatewayService', () => ({
  EmailRetrievalGatewayService: class { threadConversation = mocks.thread },
}))

const tenant = '81000000-0000-4000-8000-000000000001'
const user = '18000000-0000-4000-8000-000000000001'
const task = '10000000-0000-4000-8000-000000000001'
const thread = '20000000-0000-4000-8000-000000000001'
const mail = '30000000-0000-4000-8000-000000000001'
const event = '40000000-0000-4000-8000-000000000001'
const company = '50000000-0000-4000-8000-000000000001'
const contact = '60000000-0000-4000-8000-000000000001'
const at = (minute: number) => `2026-11-03T12:${String(minute).padStart(2, '0')}:00.000Z`
const input = (overrides: Partial<CanonicalAgentExecutorInput> = {}): CanonicalAgentExecutorInput => ({
  tenantId: tenant, agentId: 'agent', userId: user, toolName: 'task_update', payload: { task_id: task, priority: 'high' },
  runtime: { sessionId: 'session', runId: 'run' }, ...overrides,
})
function readStep(refs: string[], minute = 4, overrides: Record<string, unknown> = {}) {
  return { id: `step-${minute}`, tool_key: 'workspace_read', result_status: 'success',
    created_at: at(minute), started_at: at(minute), completed_at: at(minute),
    result_json: { tool_result: JSON.stringify({ result: { status: 'success',
      records: refs.map(ref => ({ ref, title: 'TEST 9.8' })), provenance: { source_refs: refs },
      read_adapter_meta: { query_shape: 'task.direct_lookup', coverage: { has_more: false } } } }) }, ...overrides }
}
function fixture(options: { history?: unknown[]; linked?: Record<string, unknown>; source?: Record<string, unknown>; runStartedAt?: string } = {}) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    const text = query.sql.toLowerCase()
    const rows = text.includes('from agent_session_run') ? [{ started_at: options.runStartedAt ?? at(0) }]
      : text.includes('from agent_session_step') ? options.history ?? []
      : text.includes('from task') ? [{ changed_at: at(3), ...options.linked }]
      : text.includes('from calendar_event') ? [options.source ?? { changed_at: at(3) }]
      : text.includes('from email_message') ? [options.source ?? { changed_at: at(3) }]
      : /from "(person|company)"/.test(text) ? [options.source ?? { changed_at: at(3) }]
      : []
    return { rows }
  } }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  return { db, queries }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.bindings.mockResolvedValue([{ userId: user }])
  mocks.read.mockImplementation(async (_registry, request) => ({
    records: [{ ref: request.recordRef, updated_at: at(3), title: 'TEST 9.8' }],
    meta: { answerability: { answerability: 'SUFFICIENT' } },
  }))
  mocks.thread.mockResolvedValue({ readable: true, executed_shape: 'email.thread_conversation',
    selected_thread_ref: `email_thread:${thread}`, records: [{ ref: `email_message:${mail}`,
      thread_ref: `email_thread:${thread}`, from_name: 'Test correspondent', received_at: at(3) }] })
})

describe('9.8 freshness before B acts', () => {
  it('rejects a changed target once and keeps a blind retry denied until a real read', async () => {
    const first = fixture()
    const result = JSON.parse((await proactiveFreshnessRefusal(first.db, input()))!)
    expect(result).toMatchObject({ status: 'rejected', error_code: 'STALE_CONTEXT', executed: false,
      stale_objects: [{ source_ref: `task:${task}`, observed_at: at(0), changed_at: at(3) }] })
    const warning = { ...readStep([], 3), tool_key: 'task_update', result_status: 'error',
      result_json: { tool_result: JSON.stringify(result) } }
    const retry = fixture({ history: [warning] })
    expect(JSON.parse((await proactiveFreshnessRefusal(retry.db, input()))!)).toMatchObject({
      error_code: 'POLICY_DENIED', reason: 'proactive_read_required', executed: false,
    })
    const reread = fixture({ history: [warning, readStep([`task:${task}`])] })
    expect(await proactiveFreshnessRefusal(reread.db, input())).toBeNull()
    for (const f of [first, retry, reread]) {
      expect(f.queries.every(query => !/\b(insert|update|delete)\b/i.test(query.sql))).toBe(true)
      expect(f.queries.every(query => query.parameters.includes(tenant))).toBe(true)
    }
  })

  it('does not mistake echoed input, failed reads, null results or unbound records for a read', async () => {
    for (const history of [
      [readStep([], 4, { input_json: { task_id: task } })],
      [readStep([`task:${task}`], 4, { result_status: 'error' })],
      [readStep([], 4, { result_json: { tool_result: null } })],
      [readStep([], 4, { result_json: { tool_result: JSON.stringify({ result: {
        records: [{ ref: `task:${task}` }], provenance: { source_refs: [] },
      } }) } })],
    ]) {
      expect(JSON.parse((await proactiveFreshnessRefusal(fixture({ history }).db, input()))!))
        .toMatchObject({ error_code: 'STALE_CONTEXT' })
    }
  })

  it('compares the latest successful actual read in this run, not an earlier write result', async () => {
    const oldRead = readStep([`task:${task}`], 1)
    expect(JSON.parse((await proactiveFreshnessRefusal(fixture({ history: [oldRead] }).db, input()))!))
      .toMatchObject({ error_code: 'STALE_CONTEXT', stale_objects: [{ observed_at: at(1) }] })
    const write = readStep([`task:${task}`], 4, { tool_key: 'task_update' })
    expect(JSON.parse((await proactiveFreshnessRefusal(fixture({ history: [oldRead, write] }).db, input()))!))
      .toMatchObject({ error_code: 'STALE_CONTEXT' })
  })

  it('also recognizes an existing native detail reader result, never its echoed selector', async () => {
    const read = readStep([], 4, { tool_key: 'task_lookup_one', result_json: { tool_result: JSON.stringify({
      task: { id: task, title: 'TEST 9.8' }, source_policy: {},
    }) } })
    expect(await proactiveFreshnessRefusal(fixture({ history: [read] }).db, input())).toBeNull()
    const echoed = { ...read, result_json: { tool_result: { selector: { task_id: task } } } }
    expect(JSON.parse((await proactiveFreshnessRefusal(fixture({ history: [echoed] }).db, input()))!).error_code)
      .toBe('STALE_CONTEXT')
  })

  it('leaves normal chat, reads, new-object-only tools and explicit topic stop untouched', async () => {
    const f = fixture()
    for (const value of [input({ runtime: undefined }), input({ toolName: 'workspace_read', payload: { record_ref: `task:${task}` } }),
      input({ toolName: 'task_create', payload: { title: 'TEST 9.8' } }),
      input({ toolName: 'my_background_work_stop' as never, payload: { source_refs: [`task:${task}`] } })]) {
      expect(await proactiveFreshnessRefusal(f.db, value)).toBeNull()
    }
    expect(f.queries).toHaveLength(0)
    expect(mocks.bindings).not.toHaveBeenCalled()
    mocks.bindings.mockResolvedValue([])
    expect(await proactiveFreshnessRefusal(f.db, input())).toBeNull()
    expect(f.queries).toHaveLength(0)
    expect(mocks.read).not.toHaveBeenCalled()
  })

  it('allows an unchanged old object without requiring a new read', async () => {
    mocks.read.mockResolvedValue({ records: [{ ref: `task:${task}`, updated_at: '2026-11-03T11:59:00Z' }],
      meta: { answerability: { answerability: 'SUFFICIENT' } } })
    expect(await proactiveFreshnessRefusal(fixture({ linked: { changed_at: '2026-11-03T11:59:00Z' } }).db, input())).toBeNull()
  })

  it('detects a source change one microsecond after run start or an actual read in the same millisecond', async () => {
    const before = '2026-11-03T12:00:00.000500Z', after = '2026-11-03T12:00:00.000501Z'
    for (const history of [[], [readStep([`task:${task}`], 0, { started_at: before, created_at: before })]]) {
      const f = fixture({ runStartedAt: before, linked: { changed_at: after }, history })
      const result = JSON.parse((await proactiveFreshnessRefusal(f.db, input()))!)
      expect(result).toMatchObject({ error_code: 'STALE_CONTEXT', stale_objects: [{ observed_at: before, changed_at: after }] })
      expect(f.queries.some(query => query.sql.includes('SS.US'))).toBe(true)
    }
  })

  it.each([
    { toolName: 'crm_contact_update', payload: { contact_id: contact }, domain: 'contact', ref: `person:${contact}` },
    { toolName: 'company_update', payload: { company_id: company }, domain: 'company', ref: `company:${company}` },
  ])('reauthorizes $domain with the bound owner before its source timestamp', async sample => {
    const f = fixture()
    const result = JSON.parse((await proactiveFreshnessRefusal(f.db, input({ toolName: sample.toolName as never, payload: sample.payload })))!)
    expect(result.error_code).toBe('STALE_CONTEXT')
    expect(mocks.read).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      domain: sample.domain, recordRef: sample.ref, tenantId: tenant, userId: user,
    }))
  })

  it('fails closed naming the submitted unreadable reference without disclosing its timestamp or body', async () => {
    mocks.read.mockResolvedValue({ records: [], meta: { answerability: { answerability: 'INSUFFICIENT' } } })
    const f = fixture()
    const text = (await proactiveFreshnessRefusal(f.db, input()))!
    expect(JSON.parse(text)).toMatchObject({ error_code: 'POLICY_DENIED', reason: 'proactive_source_unavailable' })
    expect(JSON.parse(text).message).toContain(`task:${task}`)
    expect(text).not.toContain(at(3))
    expect(f.queries.some(query => query.sql.includes('FROM task'))).toBe(false)
    expect(mocks.read.mock.calls[0]![1]).toMatchObject({ tenantId: tenant, userId: user, sourceDisclosure: true })
  })

  it('names a missing linked source rather than the readable task that led to it', async () => {
    mocks.thread.mockResolvedValue({ readable: false, records: [] })
    const f = fixture({ linked: { waiting_for_object_type: 'email_thread', waiting_for_object_id: thread } })
    const result = JSON.parse((await proactiveFreshnessRefusal(f.db, input()))!)
    expect(result).toMatchObject({ error_code: 'POLICY_DENIED', executed: false })
    expect(result.message).toContain(`email_thread:${thread}`)
  })

  it('reports new authorized thread mail alongside the explicitly linked task', async () => {
    const f = fixture({ linked: { waiting_for_object_type: 'email_thread', waiting_for_object_id: thread } })
    const result = JSON.parse((await proactiveFreshnessRefusal(f.db, input()))!)
    expect(result.stale_objects.map((entry: { source_ref: string }) => entry.source_ref))
      .toEqual(expect.arrayContaining([`task:${task}`, `email_thread:${thread}`, `email_message:${mail}`]))
    expect(result.message).toContain('Mail from Test correspondent')
    expect(mocks.thread).toHaveBeenCalledWith({ tenantId: tenant, userId: user, threadRef: `email_thread:${thread}` })
  })

  it('a candidate, content fragment or old message detail does not clear a stale thread', async () => {
    const f = fixture({ history: [readStep([`email_message:${mail}`], 4)],
      linked: { waiting_for_object_type: 'email_thread', waiting_for_object_id: thread } })
    const result = JSON.parse((await proactiveFreshnessRefusal(f.db, input()))!)
    expect(result.stale_objects.map((entry: { source_ref: string }) => entry.source_ref)).toContain(`email_thread:${thread}`)
    for (const extra of [{ content_fragment: { text: 'partial' } }, { read_selector: { domain: 'task' } }]) {
      const history = [readStep([], 4, { result_json: { tool_result: { result: { status: 'success',
        records: [{ ref: `task:${task}`, ...extra }], provenance: { source_refs: [`task:${task}`] } } } } })]
      expect(JSON.parse((await proactiveFreshnessRefusal(fixture({ history }).db, input()))!).error_code).toBe('STALE_CONTEXT')
    }
  })

  it('accepts the actual complete thread tail plus a fresh task read, including after a persisted refusal', async () => {
    const refs = [`email_message:${mail}`]
    const threadRead = readStep([], 4, { result_json: { tool_result: JSON.stringify({ result: {
      status: 'success', records: [{ ref: refs[0], thread_ref: `email_thread:${thread}`, body_text: 'TEST 9.8' }],
      provenance: { source_refs: refs }, read_adapter_meta: { query_shape: 'email.thread_conversation', coverage: { has_more: false },
        predicate_facts: { executed: { selected_thread_ref: `email_thread:${thread}` } } },
    } }) } })
    const f = fixture({ history: [threadRead, readStep([`task:${task}`], 4)],
      linked: { waiting_for_object_type: 'email_thread', waiting_for_object_id: thread } })
    expect(await proactiveFreshnessRefusal(f.db, input())).toBeNull()
  })

  it('uses the calendar source modification timestamp rather than later enrichment bookkeeping', async () => {
    const f = fixture({ source: { changed_at: '2026-11-03T11:59:00Z' } })
    expect(await proactiveFreshnessRefusal(f.db, input({ toolName: 'calendar_event_update',
      payload: { event_ref: `calendar_event:${event}`, title: 'TEST 9.8' } }))).toBeNull()
    expect(mocks.read.mock.calls[0]![1]).toMatchObject({ domain: 'calendar', recordRef: `calendar_event:${event}`, userId: user })
  })
})

describe('9.19 planner reports with unavailable evidence', () => {
  it('bypasses freshness only for planner_report, including changed or missing evidence', async () => {
    const f = fixture()
    mocks.read.mockRejectedValue(new Error('private reader failure'))
    expect(await proactiveFreshnessRefusal(f.db, input({ toolName: 'planner_report',
      payload: { evidence_refs: [`email_message:${mail}`] } }))).toBeNull()
    expect(f.queries).toHaveLength(0)
    expect(mocks.read).not.toHaveBeenCalled()
    const result = JSON.parse((await proactiveFreshnessRefusal(f.db, input({
      toolName: 'email_draft_create', payload: { reply_message_id: mail },
    })))!)
    expect(result).toMatchObject({ error_code: 'POLICY_DENIED', executed: false })
    expect(result.message).toContain(`email_message:${mail}`)
    expect(result.message).not.toContain('private reader failure')
  })

  it('preserves readable, changed and opaque evidence, marking each unavailable reference', async () => {
    const f = fixture({ linked: { waiting_for_object_type: 'email_thread', waiting_for_object_id: thread } })
    mocks.thread.mockResolvedValue({ readable: false, records: [] })
    mocks.read.mockImplementation(async (_registry, request) => ({
      records: request.domain === 'email' ? [] : [{ ref: request.recordRef }],
      meta: { answerability: { answerability: 'SUFFICIENT' } },
    }))
    expect(await plannerReportEvidenceRefs(f.db, tenant, user,
      [`email_message:${mail}`, `task:${task}`, 'run:observed-failure']))
      .toEqual([`email_message:${mail} (nicht auffindbar)`, `task:${task}`, 'run:observed-failure'])
    expect(mocks.read).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ tenantId: tenant, userId: user }))
    expect(mocks.thread).not.toHaveBeenCalled()
  })

  it('stores a real mailbox note for a missing reference and keeps retries stable when it becomes readable', async () => {
    const { PlannerReportService, PLANNER_REPORT_OWNER_TENANT_ID } = await import('./PlannerReportService')
    const { runWithDatabaseTenantContext } = await import('./DatabaseTenantContext')
    const directory = await mkdtemp(join(tmpdir(), 'sara-919-freshness-'))
    try {
      const f = fixture()
      const service = new PlannerReportService(f.db, { outboxDirectory: directory })
      const reportInput = { scope: { tenantId: PLANNER_REPORT_OWNER_TENANT_ID, userId: user,
        sessionId: 'session', runId: 'run', stepId: 'step', leaseOwner: 'lease', leaseGeneration: 1 },
        topic: 'TEST 9.19 missing evidence', wording: 'TEST missing mail', steps: [], evidenceRefs: [`email_message:${mail}`] }
      const within = <T>(work: () => T) => runWithDatabaseTenantContext({
        tenantId: PLANNER_REPORT_OWNER_TENANT_ID, userId: user, tenantRole: 'user', isPlatformAdmin: false,
      }, work)
      mocks.read.mockResolvedValue({ records: [], meta: { answerability: { answerability: 'INSUFFICIENT' } } })
      const receipt = await within(() => service.report(reportInput))
      expect(receipt).toMatchObject({ status: 'received', canonical_receipt: true, occurrence_added: true })
      const text = await readFile(join(directory, receipt.note_name), 'utf8')
      const note = JSON.parse(text.slice(text.indexOf('\n```json\n') + 9, text.lastIndexOf('\n```')))
      expect(note.occurrences[0].evidence_refs).toEqual([`email_message:${mail} (nicht auffindbar)`])
      expect(note.instruction_authority).toBe(false)
      mocks.read.mockClear()
      mocks.read.mockResolvedValue({ records: [{ ref: `email_message:${mail}` }],
        meta: { answerability: { answerability: 'SUFFICIENT' } } })
      const retry = await within(() => service.report(reportInput))
      expect(retry).toMatchObject({ status: 'duplicate', occurrence_added: false, note_name: receipt.note_name })
      expect(await readdir(directory)).toEqual([receipt.note_name])
      expect(mocks.read).not.toHaveBeenCalled()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})

describe('exact existing-object references for freshness and topic stop', () => {
  it('normalizes typed refs and explicit IDs without treating prose or Chat routing as object authority', () => {
    const store = { calendarEventIdsByRef: new Map([['event_7', event]]) } as CanonicalAgentToolReferenceStore
    expect(extractProactiveObjectRefs({ task_id: task, source_refs: [`person:${contact}`, `company:${company}`],
      event_ref: 'event_7', thread_id: thread, description: `email_thread:${thread}` }, store, 'task_update'))
      .toEqual(expect.arrayContaining([{ kind: 'task', id: task, source_ref: `task:${task}` },
        { kind: 'contact', id: contact, source_ref: `contact:${contact}` },
        { kind: 'company', id: company, source_ref: `company:${company}` },
        { kind: 'calendar_event', id: event, source_ref: `calendar_event:${event}` }]))
    expect(extractProactiveObjectRefs({ thread_id: thread, description: `task:${task}` }, store, 'task_update')).toEqual([])
    expect(extractProactiveObjectRefs({ reply_message_id: mail, thread_id: thread }, undefined, 'email_draft_create'))
      .toHaveLength(2)
  })

  it('covers supported bulk Task and contact-merge selectors and explicit mail/calendar IDs', () => {
    expect(extractProactiveObjectRefs({ task_ids: [task], target_contact_id: contact,
      source_contact_ids: [company], accepted_contact_id: contact, calendar_event_id: event }))
      .toEqual(expect.arrayContaining([
        { kind: 'task', id: task, source_ref: `task:${task}` },
        { kind: 'contact', id: contact, source_ref: `contact:${contact}` },
        { kind: 'contact', id: company, source_ref: `contact:${company}` },
        { kind: 'calendar_event', id: event, source_ref: `calendar_event:${event}` },
      ]))
    expect(extractProactiveObjectRefs({ message_id: mail, thread_ids: [thread] }, undefined, 'email_message_lookup_one'))
      .toHaveLength(2)
    expect(extractProactiveObjectRefs({ message_id: mail }, undefined, 'chat_message_create')).toEqual([])
  })
})
