import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../../config/database'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { plannerReportRef } from '../PlannerReportService'
import { PROACTIVE_THOUGHT_EVENT, type ProactiveThought } from '../ProactiveThoughtService'
import { toStoredThought } from '../ProactiveThoughtAge'
import { chatToolModelView } from '../../ai-employees/canonical/runtime/chatToolModelView'
import { brokerPagingTasks } from '../../toolbroker/ToolBrokerPaging'
const sourceRead = vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused'; return {read:vi.fn()} })
const receiptReads = vi.hoisted(() => ({ draft: vi.fn(), unit: vi.fn() }))
vi.mock('../CompanionService', () => ({ COMPANION_KEY: 'sara.companion' }))
vi.mock('../outbound/drafts/OutboundDraftService', () => ({ OutboundDraftService: class { get = receiptReads.draft } }))
vi.mock('../atomic-units/KnowledgeRetractionService', () => ({ KnowledgeRetractionService: class { readReceiptUnit = receiptReads.unit } }))
const freshTenantAccess = vi.hoisted(() => vi.fn())
const reportLanguage = vi.hoisted(() => ({value: 'de'}))
vi.mock('../../ai-employees/canonical/promptContext', () => ({loadCanonicalPromptPreferences: async () =>
  ({user_language: {primary_language: reportLanguage.value, ui_locale: null}})}))
vi.mock('../TenantAccessService', () => ({ TenantAccessService: class {
  resolveTenantContextFresh(input: { requestedTenantId: string }) {
    return freshTenantAccess(input)
  }
} }))
vi.mock('./ReadAdapterRegistry', () => ({createDefaultReadAdapterRegistry:()=>({}),readWorkspaceDomain:sourceRead.read}))
import { BackgroundWorkReadAdapter, backgroundCompletedSummary, backgroundActionOutcome, readBackgroundDeliveredDocuments, readBackgroundActions, readBackgroundDailyUsage, readBackgroundSourceObject, readBackgroundObjects, readProcessedMail, type ProcessedMail } from './BackgroundWorkReadAdapter'
import { workspaceReadSingleSchema } from '../../ai-employees/canonical/tools/schemas'
import { toWorkspaceReadAdapterInput } from './workspaceReadRequest'

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '84485db2-0c69-411a-bb35-39eeb31349f1'
const otherUser = '18000000-0000-4000-8000-000000000002'
const sessionId = '62000000-0000-4000-8000-000000000001'
const threadId = '63000000-0000-4000-8000-000000000001'
const taskId = '64000000-0000-4000-8000-000000000001'
const settings = { schema: 'sara.proactive.settings.v1', enabled: true, interval_minutes: 30, wake_prompt: 'TEST full owner wake instruction ' + 'x'.repeat(5000), thread_id: threadId, session_id: sessionId, agent_id: '65000000-0000-4000-8000-000000000001' }
const scope = { tenantId, userId, count: 1 }
const originalJwt = process.env.JWT_SECRET
beforeEach(() => {
  reportLanguage.value = 'de'
  freshTenantAccess.mockImplementation(async (input: { requestedTenantId: string }) =>
    ({ tenantId: input.requestedTenantId, tenantRole: 'owner', memberships: [{ tenant_id: input.requestedTenantId }] }))
})
afterEach(() => {
  if (originalJwt === undefined) delete process.env.JWT_SECRET
  else process.env.JWT_SECRET = originalJwt
  vi.restoreAllMocks()
  freshTenantAccess.mockReset()
})
function action(index: number, result: unknown = { status: 'success', task: { id: taskId } }) {
  return { id: `70000000-0000-4000-8000-${String(index).padStart(12, '0')}`, at: `2026-11-02T07:43:${String(20-index).padStart(2, '0')}.123456Z`,
    tool_key: 'task_create', input_json: { title: 'Stored private title must not leak' }, normalized_input_json: null,
    result_json: { tool_result: JSON.stringify(result), runtime_timings: { secret: 'private' } }, result_status: 'success',
    action_log_id: null, action_status: null, action_result: null, trigger: 'heartbeat' }
}
function fixture(options: { rows?: ReturnType<typeof action>[]; denied?: boolean; missing?: boolean; usage?: Record<string, unknown>; owner?: string; objects?: any[]; clocks?: any[]; messages?: any[]; documents?: any[]; processed?: ProcessedMail[]; notification?: Record<string, unknown>; mailboxDenied?: boolean; bResults?: { id: string; step_id: string; title: string; subject_object_type: string; subject_object_id: string }[]; deniedObjectId?: string; thoughts?: ProactiveThought[] } = {}) {
  const queries: CompiledQuery[] = [], driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.includes('from "user_settings"')) {
      if (options.missing || query.parameters.includes(otherUser) && options.owner !== otherUser && !query.sql.includes("value->>'thread_id'")) return { rows: [] }
      return { rows: [{ value: settings, user_id: options.owner ?? userId }] }
    }
    if (query.sql.includes('from "agent_session" as "session"')) return { rows: [{ id: sessionId, agent_loop_version: 'current' }] }
    if (query.sql.includes('from "agent_session_pending_event"') && query.parameters.includes(PROACTIVE_THOUGHT_EVENT)) {
      const dedupe = query.parameters.find(value => typeof value === 'string' && value.startsWith('proactive:topic:'))
      return { rows: (options.thoughts ?? []).filter(thought => !dedupe || dedupe === `proactive:topic:${thought.n}`)
        .map(thought => ({ event_payload: toStoredThought(thought) })) }
    }
    if (query.sql.includes('from "object_ref"')) return { rows: options.denied || options.deniedObjectId && query.parameters.includes(options.deniedObjectId) ? [{ id: 'denied' }] : [] }
    if (query.sql.includes('FROM public.b_result')) {
      const rows = (options.bResults ?? []).filter(row => query.parameters.includes(query.sql.includes("provenance->>'step_id' IN") ? row.step_id : row.id))
      return { rows }
    }
    if (query.sql.includes('from "user_notification"')) return { rows: options.notification ? [options.notification] : [] }
    if (query.sql.includes('from "integration_account"')) return { rows: options.mailboxDenied ? [] : [{ id: taskId }] }
    if (query.sql.includes('from "atomic_unit" as "unit"')) return { rows: [{ object_type: 'user', object_id: userId }] }
    if (query.sql.includes('background_delivered_documents')) return { rows: options.documents ?? [] }
    if (query.sql.includes('background_processed_mail')) return { rows: options.processed ?? [] }
    if (query.sql.includes('background_object_steps')) return { rows: options.objects ?? [] }
    if (query.sql.includes('background_object_clocks')) return { rows: options.clocks ?? [] }
    if (query.sql.includes('background_own_message_proofs')) return { rows: options.messages ?? [] }
    if (query.sql.includes('WITH actions AS')) return { rows: [{ entries: options.rows ?? [action(1)], total_count: (options.rows ?? [action(1)]).length }] }
    if (query.sql.includes('WITH attempts AS')) return { rows: [options.usage ?? { attempts: '0', amount_micros: '0', unknown_cost: '0', input_tokens: '0', cached_input_tokens: '0', output_tokens: '0', total_tokens: '0', wakes: '0' }] }
    if (query.sql.includes('from "agent_session"')) return { rows: [{ active_run_id: null, next_recheck_at: new Date('2026-11-03T01:30:00Z') }] }
    return { rows: [] }
  }, streamQuery: async function* () { yield* []; throw new Error('unused') } }) as never
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { db, queries }
}
const readable = vi.fn(async (ref: string) => ({ ref, title: 'NORPRO synthetic task', href: `/tasks?task=${taskId}` }))

describe('Thought origin on workspace reads', () => {
  const request = { ...scope, domain: 'my_background_work', readMode: 'topics', answerContract: 'list' } as const
  const thought = (n: number, originClass?: ProactiveThought['origin']['class'], title = `Thought ${n}`): ProactiveThought => ({
    schema: 'sara.topic.v1', n, title, state: 'open', importance: 'normal', importance_reason: null,
    why: null, progress: null, sources: [], findings: [],
    origin: { kind: 'Chat', title: 'Source chat', speaker: 'Owner', at: '2026-12-02T09:00:00Z',
      ...(originClass && { class: originClass, thread_category: null }) },
  })

  it('counts and pages only the standard group while every separate thought is still readable by number', async () => {
    const thoughts = [thought(1, 'owner'), thought(2, 'planner'), { ...thought(3, 'test'), unverifiedFindings: [{ statement: 'TEST: awaiting evidence.' }] }, thought(4, 'system'), thought(5)]
    const { db } = fixture({ thoughts })
    const read = (input: Parameters<BackgroundWorkReadAdapter['read']>[0]) =>
      db.transaction().execute(trx => new BackgroundWorkReadAdapter(trx).read(input))
    const first = await read(request)
    const separate = { count: 2, records: [
      { ref: 'T2', title: 'Thought 2', state: 'open', class: 'planner' },
      { ref: 'T3', title: 'Thought 3', state: 'open', class: 'test' },
    ] }
    expect(first.records.map(row => row.ref)).toEqual(['T1'])
    expect(first.meta).toMatchObject({
      coverage: { total_count: 3, has_more: true, predicate_exhausted: false },
      separate_origin: separate,
    })
    const model = JSON.parse(chatToolModelView('workspace_read', {
      domain: request.domain, read_mode: request.readMode, answer_contract: request.answerContract,
    }, JSON.stringify({ records: first.records, read_adapter_meta: first.meta }), true,
    { readHandle: `chat_read_result:${sessionId}:${'a'.repeat(64)}` }))
    expect(model).toMatchObject({ separate_origin: separate, coverage: { total_count: 3, has_more: true } })

    const second = await read({ ...request, cursor: first.meta.continuation.token!, count: 2 })
    expect(second.records.map(row => row.ref)).toEqual(['T4', 'T5'])
    expect(second.meta.coverage).toMatchObject({ total_count: 3, has_more: false, predicate_exhausted: false })
    const all = await read({ ...request, count: 5 })
    expect(all.meta.coverage).toMatchObject({ total_count: 3, has_more: false, predicate_exhausted: true })
    const detail = await read({ ...request, answerContract: 'fact', recordRef: 'T3' })
    expect(detail.records).toMatchObject([{ ref: 'T3', title: 'Thought 3', origin: { class: 'test' }, thoughts: [{ statement: 'TEST: awaiting evidence.' }] }])
    expect(detail.records[0]).not.toHaveProperty('unverifiedFindings')
    expect(detail.meta).not.toHaveProperty('separate_origin')
    const foreign = { ...request, userId: otherUser }
    expect((await read(foreign)).records).toEqual([])
    await expect(read({ ...foreign, recordRef: 'T3' })).rejects.toMatchObject({ code: 'not_found' })
  })

  it('opens a thought by exact title with case and whitespace folded and the same reading as its T-number', async () => {
    const thoughts = [thought(1, 'owner', 'Weekly finance review'), thought(9)]
    const { db, queries } = fixture({ thoughts })
    const read = (input: Parameters<BackgroundWorkReadAdapter['read']>[0]) =>
      db.transaction().execute(trx => new BackgroundWorkReadAdapter(trx).read(input))
    const beforeTitle = queries.length
    const byTitle = await read({ ...request, answerContract: 'fact', recordRef: '  weekly   FINANCE review ' })
    const titleQueries = queries.length - beforeTitle
    const beforeNumber = queries.length
    const byNumber = await read({ ...request, answerContract: 'fact', recordRef: 'T1' })
    expect(queries.length - beforeNumber).toBe(titleQueries)
    expect(byTitle.records).toMatchObject([{ ref: 'T1', title: 'Weekly finance review' }])
    expect(byNumber.records).toMatchObject([{ ref: 'T1', title: 'Weekly finance review' }])
    expect(byTitle.meta).toMatchObject({ coverage: { total_count: 1, has_more: false } })
  })

  it('names the T-number candidates for an ambiguous title and the list when nothing matches', async () => {
    const thoughts = [thought(1, 'owner', 'Weekly finance review'), thought(2, 'test', 'weekly  FINANCE review')]
    const { db } = fixture({ thoughts })
    const read = (input: Parameters<BackgroundWorkReadAdapter['read']>[0]) =>
      db.transaction().execute(trx => new BackgroundWorkReadAdapter(trx).read(input))
    await expect(read({ ...request, answerContract: 'fact', recordRef: 'Weekly finance review' }))
      .rejects.toMatchObject({ code: 'invalid_request',
        message: expect.stringContaining('T1 "Weekly finance review", T2 "weekly  FINANCE review"') })
    await expect(read({ ...request, answerContract: 'fact', recordRef: 'Quarterly finance review' }))
      .rejects.toMatchObject({ code: 'not_found', message: expect.stringContaining('thought list') })
  })

  it('keeps every separate ref reachable when summaries exceed the existing result envelope', async () => {
    const thoughts = [thought(1, 'owner'), thought(2, 'test', 'x'.repeat(200_000)), thought(3, 'planner')]
    const { db } = fixture({ thoughts })
    const read = (input: Parameters<BackgroundWorkReadAdapter['read']>[0]) =>
      db.transaction().execute(trx => new BackgroundWorkReadAdapter(trx).read(input))
    const page = await read(request)
    expect(page.records.map(row => row.ref)).toEqual(['T1'])
    expect(page.meta).toMatchObject({
      coverage: { total_count: 1, has_more: false, predicate_exhausted: true },
      separate_origin: { count: 2, records: [
        { ref: 'T2', state: 'open', class: 'test', title_in_detail: true },
        { ref: 'T3', state: 'open', class: 'planner', title_in_detail: true },
      ] },
    })
    const detail = await read({ ...request, recordRef: 'T2' })
    expect(detail.records[0]).toMatchObject({ ref: 'T2', json_fragment: expect.any(String) })
    expect(detail.meta.continuation.token).toEqual(expect.any(String))
  })

  it('continues separate refs across byte-bounded pages without advancing the standard cursor', async () => {
    const thoughts = [thought(1, 'owner'), ...Array.from({ length: 1_000 }, (_, i) => thought(i + 2, 'test'))]
    const { db } = fixture({ thoughts })
    const read = (cursor?: string) => db.transaction().execute(trx =>
      new BackgroundWorkReadAdapter(trx).read({ ...request, cursor }))
    const refs: string[] = []
    let cursor: string | undefined
    do {
      const page = await read(cursor)
      expect(page.records.map(row => row.ref)).toEqual(cursor ? [] : ['T1'])
      expect(page.meta.coverage).toMatchObject({ total_count: 1, has_more: false, predicate_exhausted: !cursor })
      const { separate_origin: group } = page.meta as typeof page.meta & {
        separate_origin: { count: number; records: { ref: string }[]; continuation_token?: string }
      }
      expect(group.count).toBe(1_000)
      refs.push(...group.records.map(row => row.ref))
      cursor = group.continuation_token
      if (cursor) {
        const workspace = { domain: request.domain, read_mode: request.readMode, answer_contract: request.answerContract }
        const tasks = brokerPagingTasks({ workspace } as Parameters<typeof brokerPagingTasks>[0],
          { result: { records: page.records, read_adapter_meta: page.meta } } as Parameters<typeof brokerPagingTasks>[1])
        expect(tasks).toMatchObject([{ kind: 'content', intent: { workspace: { continuation_token: cursor } } }])
      }
      expect(refs.length).toBeLessThanOrEqual(1_000)
    } while (cursor)
    expect(refs).toEqual(thoughts.slice(1).map(row => `T${row.n}`))
  })
})

describe('9.8 own background work', () => {
  it.each(['unknown', 'withheld', 'known'] as const)('keeps exhausted history reachable but allows negative claims only for confirmed readable effects: %s', async kind => {
    const {db} = fixture({ rows: [action(1, kind === 'unknown' ? null : { status: 'success', task: {id:taskId} })] })
    const adapter = new BackgroundWorkReadAdapter(db, {readObject: kind === 'withheld' ? async () => null : readable})
    const result = await adapter.read({ ...scope, domain:'my_background_work', readMode:'actions', answerContract:'list' } as never)
    expect(result.records).toHaveLength(1)
    expect(result.meta.coverage).toMatchObject({ has_more:false, predicate_exhausted:true,
      negative_claims_allowed:kind === 'known' })
    if(kind === 'unknown') expect(JSON.stringify(result)).toContain('no change or sending occurred')
  })

  it('reads the durable pre-compaction action with its authorized title/link and never writes or wakes', async () => {
    const { db, queries } = fixture()
    const page = await readBackgroundActions(db, scope, { readObject: readable })
    expect(page.records[0]).toMatchObject({ at: '2026-11-02T07:43:19.123456Z', tool: 'task_create', outcome: 'executed',
      object: { ref: `task:${taskId}`, title: 'NORPRO synthetic task', href: `/tasks?task=${taskId}` }, initiative: 'self' })
    expect(JSON.stringify(page)).not.toContain('Stored private title')
    expect(JSON.stringify(page)).not.toContain('runtime_timings')
    expect(page.total_count).toBe(1)
    expect(page.source_refs).toContain(`chat_thread:${threadId}`)
    expect(queries.every(query => /^\s*(select|WITH)/i.test(query.sql))).toBe(true)
    const setting = queries[0]!
    expect(setting.sql).toContain('"user_id" =')
    expect(setting.parameters).toContain(userId)
    expect(setting.parameters).toContain(tenantId)
    const steps = queries.find(query => query.sql.includes('WITH actions AS'))!
    expect(steps.sql).toContain('step.tenant_id=')
    expect(steps.sql).toContain('step.session_id=')
    expect(steps.parameters).toContain(sessionId)
    expect(steps.parameters).toContain(tenantId)
  })
  it('returns zero rows for an actor without an own B and never looks up another user session', async () => {
    const { db, queries } = fixture()
    const page = await readBackgroundActions(db, { ...scope, userId: otherUser }, { readObject: readable })
    expect(page.records).toEqual([])
    expect(queries).toHaveLength(1)
    expect(queries[0]!.parameters).toContain(otherUser)
    expect(queries[0]!.parameters).toContain(tenantId)
  })
  it('fails closed when the B source itself is excluded from AI', async () => {
    const { db, queries } = fixture({ denied: true })
    await expect(readBackgroundActions(db, scope)).rejects.toThrow('not readable')
    expect(queries.some(query => query.sql.includes('WITH actions AS'))).toBe(false)
  })
  it('retains a withdrawn action receipt while withholding all source details', async () => {
    const { db } = fixture()
    const page = await readBackgroundActions(db, scope, { readObject: async () => null })
    expect(page.records[0]).toMatchObject({ outcome: 'executed', object: null, source_detail_state: 'withheld' })
    expect(JSON.stringify(page)).not.toContain(taskId)
    expect(JSON.stringify(page)).not.toContain('Stored private title')
    expect(page.limitations.join(' ')).toContain('withheld')
  })
  it('keeps microsecond keysets and refuses cursor reuse by another actor, tenant or date range', async () => {
    process.env.JWT_SECRET = 'synthetic-background-reader-test-secret-32'
    const { db, queries } = fixture({ rows: [action(1), action(2)] })
    const page = await readBackgroundActions(db, scope, { readObject: readable })
    expect(page.records).toHaveLength(1)
    expect(page.has_more).toBe(true)
    expect(page.continuation.token).toBeTypeOf('string')
    expect(workspaceReadSingleSchema.parse({ domain: 'my_background_work', answer_contract: 'list', read_mode: 'actions', continuation_token: page.continuation.token })).toMatchObject({ continuation_token: page.continuation.token })
    expect(page.limitations.join(' ')).toContain('Older actions')
    await readBackgroundActions(db, { ...scope, cursor: page.continuation.token! }, { readObject: readable })
    expect(queries.at(-1)!.parameters).toContain('2026-11-02T07:43:19.123456Z')
    await expect(readBackgroundActions(db, { ...scope, tenantId: '82000000-0000-4000-8000-000000000001', cursor: page.continuation.token! }, { readObject: readable })).rejects.toThrow()
    await expect(readBackgroundActions(db, { ...scope, dateRange: { from: '2026-11-01T00:00:00Z' }, cursor: page.continuation.token! }, { readObject: readable })).rejects.toThrow()
    const foreignActor = fixture({ owner: otherUser })
    await expect(readBackgroundActions(foreignActor.db, { ...scope, userId: otherUser, cursor: page.continuation.token! }, { readObject: readable })).rejects.toThrow()
    expect(foreignActor.queries.some(query => query.sql.includes('WITH actions AS'))).toBe(false)
    // Existing own binding with a forged foreign cursor is refused before reading history.
    const body = page.continuation.token!.split('.')
    body[1] = body[1]!.slice(0, -1) + (body[1]!.endsWith('a') ? 'b' : 'a')
    await expect(readBackgroundActions(db, { ...scope, cursor: body.join('.') }, { readObject: readable })).rejects.toThrow()
  })
  it('admits source objects only through a successful current canonical read, never an insufficient/error-shaped record', async () => {
    const {db}=fixture()
    sourceRead.read.mockResolvedValueOnce({records:[{ref:`task:${taskId}`,title:'Current task'}],meta:{answerability:{answerability:'INSUFFICIENT'}}})
    expect(await readBackgroundSourceObject(db,scope,`task:${taskId}`)).toBeNull()
    sourceRead.read.mockResolvedValueOnce({records:[{ref:`task:${taskId}`,title:'Current task'}],meta:{answerability:{answerability:'AUTHORITATIVE'}}})
    expect(await readBackgroundSourceObject(db,scope,`task:${taskId}`)).toEqual({ref:`task:${taskId}`,title:'Current task',href:`/tasks?task=${taskId}`})
    expect(sourceRead.read.mock.calls.at(-1)![1]).toMatchObject({tenantId,userId,sourceDisclosure:true,recordRef:`task:${taskId}`})
  })
  it('reauthorizes asset topic stops through the scoped document reader and refuses unavailable or mismatched records', async () => {
    const ref=`asset:${taskId}`,{db}=fixture()
    sourceRead.read.mockResolvedValueOnce({records:[{ref,title:'TEST file'}],meta:{answerability:{answerability:'AUTHORITATIVE'}}})
    expect(await readBackgroundSourceObject(db,scope,ref)).toEqual({ref,title:'TEST file',href:`/dam?asset=${taskId}`})
    expect(sourceRead.read.mock.calls.at(-1)![1]).toMatchObject({tenantId,userId,domain:'document',readMode:'detail',recordRef:ref})
    for(const result of [
      {records:[],meta:{answerability:{answerability:'INSUFFICIENT'}}},
      {records:[{ref:'asset:other',title:'Other'}],meta:{answerability:{answerability:'AUTHORITATIVE'}}},
      {records:[{ref,title:'Hidden'}],meta:{read_outcome:'unavailable',answerability:{answerability:'AUTHORITATIVE'}}},
    ]) { sourceRead.read.mockResolvedValueOnce(result);expect(await readBackgroundSourceObject(db,scope,ref)).toBeNull() }
    const denied=fixture({denied:true}),before=sourceRead.read.mock.calls.length
    expect(await readBackgroundSourceObject(denied.db,scope,ref)).toBeNull()
    expect(sourceRead.read.mock.calls.length).toBe(before)
  })
  it('a current source NoAI fence prevents even the canonical content read', async () => {
    const {db}=fixture({denied:true}),before=sourceRead.read.mock.calls.length
    expect(await readBackgroundSourceObject(db,scope,`task:${taskId}`)).toBeNull()
    expect(sourceRead.read.mock.calls.length).toBe(before)
  })
  it('serves the private completed-work keyset with ascending IDs while the public action order remains descending', async () => {
    process.env.JWT_SECRET = 'synthetic-background-reader-test-secret-32'
    const {db,queries}=fixture({rows:[action(1),action(2)]})
    const after={at:'2026-11-02T07:43:00.000000Z',id:'70000000-0000-4000-8000-000000000000',includeTimestamp:true}
    const page=await readBackgroundActions(db,{...scope,serverOrder:'timestamp_desc_id_asc',serverAfter:after},{readObject:readable})
    const first=queries.at(-1)!
    expect(first.sql).toContain('page.id ASC')
    expect(first.sql).toContain('id >')
    expect(first.parameters).toContain(after.id)
    await readBackgroundActions(db,{...scope,serverOrder:'timestamp_desc_id_asc',serverAfter:after,cursor:page.continuation.token!},{readObject:readable})
    expect(queries.at(-1)!.sql).toContain('id >')
    await expect(readBackgroundActions(db,{...scope,cursor:page.continuation.token!},{readObject:readable})).rejects.toThrow()
  })
  it('reports incomplete accounting as unknown and bills every provider attempt once', async () => {
    const { db, queries } = fixture({ usage: { attempts: '2', amount_micros: '13500', unknown_cost: '1', input_tokens: null,
      cached_input_tokens: null, output_tokens: '14', total_tokens: null, wakes: '1' } })
    const usage = await readBackgroundDailyUsage(db, { tenantId, userId, sessionId })
    expect(usage).toMatchObject({ cost_usd: null, recorded_cost_usd: 0.0135, cost_status: 'unknown', input_tokens: null, output_tokens: 14 })
    expect(queries[0]!.sql).toContain('GROUP BY e.attempt_id')
    expect(queries[0]!.sql).toContain("AT TIME ZONE 'Europe/Vienna'")
  })
  it('reads the real responsibility register behind the same own-B binding without a wake', async () => {
    const {db,queries}=fixture()
    const result=await new BackgroundWorkReadAdapter(db).read({...scope,domain:'my_background_work',answerContract:'list',readMode:'responsibility'})
    expect(result.records.find(row=>row.case_type==='outgoing_missing_reply')).toMatchObject({built:false,responsibility:'free',state:'not_built'})
    expect(result.records.find(row=>row.case_type==='incoming_reply_draft')).toMatchObject({built:false,responsibility:'free'})
    expect(result.meta.coverage.total_count).toBe(10)
    expect(result.meta.limitations.join(' ')).not.toContain('not yet integrated')
    expect(queries.every(query=>/^\s*(select|WITH)/i.test(query.sql))).toBe(true)
  })
  it('shows an unset limit, current schedule and no stop defaults without saving settings', async () => {
    const { db, queries } = fixture()
    const result = await new BackgroundWorkReadAdapter(db).read({ ...scope, domain: 'my_background_work', answerContract: 'list', readMode: 'status' })
    expect(result.records[0]).toMatchObject({ wake_prompt: settings.wake_prompt, enabled: true, running: false, topic_stop_count: 0, today: { daily_limit_usd: null, limit_status: 'not set' } })
    expect(queries.every(query => /^\s*(select|WITH)/i.test(query.sql))).toBe(true)
  })
  it.each([
    [{ status: 'success', execution: { status: 'executed_no_effect' } }, 'task_update', 'executed_no_effect'],
    [{ state: 'preview', sent: false }, 'email_draft_create', 'prepared'],
    [{ state: 'created', draft_id: taskId, sent: false }, 'email_draft_create', 'prepared'],
    [{ status: 'rejected' }, 'task_update', 'rejected'],
    [null, 'task_update', 'unknown'],
    [{queued: true}, 'task_update', 'unknown'],
    [{status: 'success', execution: {status: 'executed', mutation_count: 0}}, 'task_update', 'executed_no_effect'],
  ] as const)('does not claim sending or execution from an absent receipt', (receipt, tool, outcome) => {
    expect(backgroundActionOutcome({ tool_key: tool, result_status: 'success', result_json: { tool_result: receipt === null ? null : JSON.stringify(receipt) }, action_status: null, action_result: null })).toBe(outcome)
  })
  it('keeps the final canonical no-effect receipt when a guarded draft sub-attempt was refused', () => {
    const row={tool_key:'email_draft_create',result_status:'success',result_json:{tool_result:JSON.stringify({canonical_receipt:true,outcome:'executed_no_effect',draft_id:taskId,sent:false})},action_status:'failed',action_result:{status:'error'}}
    expect(backgroundActionOutcome(row)).toBe('executed_no_effect')
    expect(backgroundActionOutcome({...row,result_status:'error'})).toBe('rejected')
  })
  it('uses the existing workspace schema and forwards every background selector', () => {
    const workspace = workspaceReadSingleSchema.parse({ domain: 'my_background_work', answer_contract: 'list', read_mode: 'actions',
      continuation_token: 'opaque', date_range: { from: '2026-11-01T00:00:00Z' }, count: 25, question: 'What did you do?' })
    expect(toWorkspaceReadAdapterInput({ workspace, tenantId, userId })).toMatchObject({ domain: 'my_background_work', readMode: 'actions', cursor: 'opaque', count: 25, dateRange: { from: '2026-11-01T00:00:00Z' } })
  })
})


describe('9.8cont object stand', () => {
  const eventRef = `calendar_event:${taskId}`
  const event = { ref: eventRef, title: 'TEST 9.8cont calendar', starts_at:'2026-11-04T15:00:00Z', ends_at:'2026-11-04T16:00:00Z', status:'confirmed', attendees:[] }
  const history = [1,2,3].map(i => ({...action(i), at:`2026-11-04T0${9-i}:00:00.000000Z`, tool_key:'workspace_read', conclusion_id:taskId,
    normalized_input_json:{domain:'calendar',read_mode:'range',time_range:{start:'2026-11-04T00:00:00Z',end:'2026-11-05T00:00:00Z'}},
    result_json:{tool_result:JSON.stringify({result:{records:[event],read_adapter_meta:{coverage:{has_more:false,predicate_exhausted:true}}}})}}))
  it('groups three day reads by the returned event, ignores sync-only clock changes, detects a field update and never writes', async () => {
    const {db,queries}=fixture({objects:history,messages:[{id:taskId,content:'Calendar conclusion\nOther details'}],
      clocks:[{id:taskId,at:'2026-11-04T12:00:00.000000Z'}]})
    const meta={answerability:{answerability:'AUTHORITATIVE'},coverage:{has_more:false}}
    sourceRead.read.mockResolvedValue({records:[event],meta})
    const before=await readBackgroundObjects(db,{...scope,count:15})
    expect(before.records).toHaveLength(1)
    expect(before.records[0]).toMatchObject({ref:eventRef,changed_since:false,last_handled_at:history[0]!.at,headline:'Calendar conclusion',conclusion_ref:`chat_message:${taskId}`})
    expect(sourceRead.read.mock.calls.at(-1)![1]).toMatchObject({tenantId,userId,domain:'calendar',readMode:'detail',recordRef:eventRef})
    sourceRead.read.mockResolvedValue({records:[{...event,title:'Changed title'}],meta})
    const after=await readBackgroundObjects(db,{...scope,count:15})
    expect(after.records[0]?.changed_since).toBe(true)
    expect(queries.every(query=>/^\s*(select|WITH|\/\*)/i.test(query.sql))).toBe(true)
    // Reading completed proactive.wakeup receipts is allowed; creating a wake or any other write is not.
    expect(queries.some(query=>/\b(?:insert|update|delete)\b|updateTable/i.test(query.sql))).toBe(false)
    expect(queries.find(query=>query.sql.includes('background_object_steps'))?.parameters).toContain(tenantId)
    expect(queries.find(query=>query.sql.includes('background_object_steps'))?.parameters).toContain(sessionId)
  })
  it('retains the exact returned identities from a broker-wrapped range like wake4 without fabricating delta-only objects', async () => {
    const secondId='64000000-0000-4000-8000-000000000002',thirdId='64000000-0000-4000-8000-000000000003',fourthId='64000000-0000-4000-8000-000000000004'
    const returned=[event,{...event,ref:`calendar_event:${secondId}`},{...event,ref:`calendar_event:${thirdId}`},
      {...event,ref:`calendar_event:${fourthId}`,attendees:undefined}]
    const observed={...history[0]!,result_json:{tool_result:JSON.stringify({broker_run_id:'broker',result:{status:'success',records:returned,
      read_adapter_meta:{coverage:{has_more:false,predicate_exhausted:true}},provenance:{source_refs:returned.map(row=>row.ref)}}})}}
    const {db}=fixture({objects:[observed],clocks:returned.map(row=>({id:row.ref.split(':')[1],at:'2026-11-04T12:00:00.000000Z'}))})
    sourceRead.read.mockImplementation(async(_registry,input)=>({records:returned.filter(row=>row.ref===input.recordRef).map(row=>({...row,attendees:[]})),
      meta:{answerability:{answerability:'AUTHORITATIVE'},coverage:{has_more:false}}}))
    const page=await readBackgroundObjects(db,{...scope,count:15})
    expect(page.records.map(row=>row.ref)).toEqual(returned.map(row=>row.ref))
    expect(page.records.some(row=>row.ref.startsWith('calendar_range:'))).toBe(false)
    expect(page.records.slice(0,3).every(row=>row.changed_since===false)).toBe(true)
    expect(page.records[3]?.changed_since).toBeNull() // Historical overview had no participant state.
    expect(page.records.some(row=>row.ref.startsWith('task:')||row.ref.startsWith('email_message:'))).toBe(false)
  })
  it('keeps the existing empty-range receipt and does not interpret an incomplete range as empty',async()=>{
    const empty={...history[0]!,result_json:{tool_result:JSON.stringify({result:{records:[],read_adapter_meta:{coverage:{has_more:false,predicate_exhausted:true}}}})}}
    const {db}=fixture({objects:[empty]})
    sourceRead.read.mockResolvedValue({records:[],meta:{answerability:{answerability:'AUTHORITATIVE'},coverage:{has_more:false}}})
    const page=await readBackgroundObjects(db,{...scope,count:15})
    expect(page.records).toHaveLength(1)
    expect(page.records[0]?.ref).toMatch(/^calendar_range:/u)
    expect(page.records[0]?.changed_since).toBe(false)
    sourceRead.read.mockResolvedValue({records:[],meta:{answerability:{answerability:'AUTHORITATIVE'},coverage:{has_more:true}}})
    expect((await readBackgroundObjects(db,{...scope,count:15})).records[0]?.changed_since).toBeNull()
  })
  it('reads batched object clocks and detects updates without losing timestamp microseconds',async()=>{
    const {db}=fixture({objects:[{...action(1),conclusion_id:null}],clocks:[{id:taskId,at:'2026-11-02T07:43:19.123457Z'}]})
    const result=await readBackgroundObjects(db,scope,{readObject:readable})
    expect(result.records[0]).toMatchObject({changed_since:true,headline:null,conclusion_ref:null})
  })
  it('returns no foreign user objects or conclusion and does not query steps',async()=>{
    const {db,queries}=fixture({objects:history,messages:[{id:taskId,content:'Private conclusion'}]})
    expect((await readBackgroundObjects(db,{...scope,userId:otherUser})).records).toEqual([])
    expect(queries).toHaveLength(1)
  })
  it('withholds revoked object details and never treats an incomplete calendar range as unchanged',async()=>{
    const {db}=fixture({objects:history})
    const denied=await readBackgroundObjects(db,scope,{readObject:async()=>null})
    expect(denied.records).toEqual([])
    expect(denied.limitations.join(' ')).toContain('withheld')
    sourceRead.read.mockResolvedValue({records:[event],meta:{answerability:{answerability:'AUTHORITATIVE'},coverage:{has_more:true}}})
    expect((await readBackgroundObjects(db,scope)).records[0]?.changed_since).toBeNull()
  })
  it('keeps a complete signed continuation over grouped objects and rejects reuse by a different scope',async()=>{
    process.env.JWT_SECRET='synthetic-background-reader-test-secret-32'
    const {db}=fixture({objects:[{...action(1),normalized_input_json:{record_ref:`task:${taskId}`}},
      {...action(2),result_json:{tool_result:JSON.stringify({task:{id:threadId}})}}]})
    const first=await readBackgroundObjects(db,scope,{readObject:readable})
    expect(first).toMatchObject({total_count:2,has_more:true})
    const next=await readBackgroundObjects(db,{...scope,cursor:first.continuation.token!},{readObject:readable})
    expect(next.records[0]?.ref).toBe(`task:${threadId}`)
    expect(next.has_more).toBe(false)
    await expect(readBackgroundObjects(db,{...scope,tenantId:threadId,cursor:first.continuation.token!},{readObject:readable})).rejects.toThrow()
  })
  it('names page position and cumulative stand, keeps this page examined count and separates unresolvable references across three pages',async()=>{
    process.env.JWT_SECRET='synthetic-background-reader-test-secret-32'
    const range={from:'2026-11-01T00:00:00Z',to:'2026-11-03T00:00:00Z'}
    const taskRef=(i:number)=>`task:64000000-0000-4000-8000-${String(i).padStart(12,'0')}`
    const unitRef=(i:number)=>`atomic_unit:65000000-0000-4000-8000-${String(i).padStart(12,'0')}`
    const rows=Array.from({length:30},(_,i)=>i<10
      ? {...action(i),at:`2026-11-02T07:${String(59-i).padStart(2,'0')}:00.000000Z`,tool_key:'task_create',
        normalized_input_json:{record_ref:taskRef(i)},
        result_json:{tool_result:JSON.stringify({status:'success',task:{id:taskRef(i).slice(5)}})}}
      : {...action(i),at:`2026-11-02T07:${String(59-i).padStart(2,'0')}:00.000000Z`,tool_key:'knowledge_remember',
        normalized_input_json:null,
        result_json:{tool_result:JSON.stringify({activated:true,status:'activated',unitId:unitRef(i).slice(12)})}})
    const missing=taskRef(9)
    const readObject=async (ref:string)=>ref.startsWith('task:')&&ref!==missing?{ref,title:'TEST task',href:`/tasks?task=${ref.slice(5)}`}:null
    const {db}=fixture({objects:rows})
    // The step pager only uses the passed connection when it is a transaction; keep the fixture offline.
    Object.defineProperty(db,'isTransaction',{value:true})
    const first=await readBackgroundObjects(db,{...scope,count:10,dateRange:range},{readObject})
    expect(first).toMatchObject({examined_count:10,total_count:30,has_more:true})
    expect(first.records).toHaveLength(9)
    expect(first.limitations).toContain('Enumeration page 1 of 3, offset 0, 10 of 30 references examined on this page, 10 examined so far; 9 readable objects delivered on this page.')
    expect(first.limitations.join(' ')).toContain('Some handled sources are no longer readable')
    expect(first.limitations.join(' ')).not.toContain('not resolvable as objects')
    const second=await readBackgroundObjects(db,{...scope,count:10,dateRange:range,cursor:first.continuation.token!},{readObject})
    expect(second).toMatchObject({examined_count:10,total_count:30,has_more:true})
    expect(second.records).toHaveLength(0)
    expect(second.limitations).toContain('Enumeration page 2 of 3, offset 10, 10 of 30 references examined on this page, 20 examined so far; 0 readable objects delivered on this page.')
    expect(second.limitations.join(' ')).toContain('10 atomic units not resolvable as objects')
    expect(second.limitations.join(' ')).not.toContain('no longer readable')
    const third=await readBackgroundObjects(db,{...scope,count:10,dateRange:range,cursor:second.continuation.token!},{readObject})
    expect(third).toMatchObject({examined_count:10,total_count:30,has_more:false})
    expect(third.limitations).toContain('Enumeration page 3 of 3, offset 20, 10 of 30 references examined on this page, 30 examined so far; 0 readable objects delivered on this page.')
    expect(third.continuation.token).toBeNull()
  })
  it('shows the own B reply headline only with server wake admission; ordinary receipts stay withheld',async()=>{
    const row={...action(1),tool_key:'chat_message_create',result_json:{message_id:taskId}}
    const {db}=fixture({rows:[row],messages:[{id:taskId,content:'TEST conclusion\nPrivate body'}]})
    const normal=await readBackgroundActions(db,scope)
    expect(normal.records[0]?.object).toBeNull()
    const wake=await readBackgroundActions(db,{...scope,wakeReceiptDetails:true})
    expect(wake.records[0]?.object).toMatchObject({ref:`chat_message:${taskId}`,title:'TEST conclusion'})
    expect(wake.records[0]?.object?.href).toBe(`/chat?conversation=${threadId}&message=${taskId}`)
  })
})

describe('10.57 wake delivery inventory', () => {
  it('excludes memory_commit before the wake ten-action window but keeps normal history complete', async () => {
    for (const wakeReceiptDetails of [true, false]) {
      const { db, queries } = fixture()
      try {
        await readBackgroundActions(db, { ...scope, count: 10, wakeReceiptDetails }, { readObject: readable })
        const query = queries.find(query => query.sql.includes('WITH actions AS'))!
        expect(query.sql.includes("AND step.tool_key <> 'memory_commit'")).toBe(wakeReceiptDetails)
        if (wakeReceiptDetails) expect(query.sql.indexOf("AND step.tool_key <> 'memory_commit'"))
          .toBeLessThan(query.sql.indexOf('count(*) FROM actions'))
      } finally { await db.destroy() }
    }
  })
  it('reads all seven-day own B document deliveries with current fences, not creation receipts', async () => {
    const document = { at: '2026-11-05T20:00:00Z', title: 'TEST delivered document', artifact_ref: 'art_test',
      revision_ref: taskId, message_ref: 'chat_message:'+taskId, href: '/chat?message='+taskId }
    const { db, queries } = fixture({ documents: [document] })
    const window = { from: '2026-10-30T00:00:00Z', to: '2026-11-06T00:00:00Z' }
    try {
      const page = await readBackgroundDeliveredDocuments(db, { tenantId, userId, window })
      expect(page).toEqual({ status: 'complete', window, records: [document] })
      const query = queries.find(query => query.sql.includes('background_delivered_documents'))!
      for (const predicate of ["card.semantic_type='artifact_revision'", "card.role='system'", 'card.ai_context_enabled=true',
        'artifact.owner_user_id=', 'revision.causative_session_id=', 'thread.owner_user_id=',
        'card.superseded_by_message_id IS NULL', 'artifact.deleted_at IS NULL', 'policy.no_ai_usage'])
        expect(query.sql).toContain(predicate)
      for (const bound of [tenantId, userId, threadId, sessionId, window.from, window.to]) expect(query.parameters).toContain(bound)
      expect(query.sql).not.toMatch(/\bLIMIT\b/i)
      expect(queries.every(query => /^\s*(select|WITH)/i.test(query.sql.replace(/\/\*[\s\S]*?\*\//g, '')))).toBe(true)
    } finally { await db.destroy() }
  })
  it('N10 reads the full delivered inventory without a lower age bound, preserving all existing fences', async()=>{
    const {db,queries}=fixture()
    try {
      await readBackgroundDeliveredDocuments(db,{tenantId,userId,window:{to:'2026-11-10T00:00:00Z'}})
      const query=queries.find(query=>query.sql.includes('background_delivered_documents'))!
      expect(query.sql).not.toContain('card.created_at >=')
      expect(query.sql).not.toMatch(/\bLIMIT\b/i)
      for(const predicate of ['revision.revision_number','revision.created_at','artifact_instance:','artifact_revision:','chat_message:','chat_thread:','asset:',
        "card.ai_context_enabled=true",'thread.owner_user_id=','artifact.owner_user_id=','revision.causative_session_id=',
        "thread.visibility='private'",'NOT thread.is_archived','card.deleted_at IS NULL','card.superseded_by_message_id IS NULL',
        'artifact.deleted_at IS NULL','policy.no_ai_usage'])expect(query.sql).toContain(predicate)
      for(const bound of [tenantId,userId,sessionId,threadId])expect(query.parameters).toContain(bound)
    } finally {await db.destroy()}
  })
  it('does not disclose document metadata without an own admitted B', async () => {
    for (const change of [{ missing: true }, { denied: true }]) {
      const { db, queries } = fixture(change)
      try {
        if ('denied' in change) await expect(readBackgroundDeliveredDocuments(db, scope)).rejects.toThrow('not readable')
        else expect((await readBackgroundDeliveredDocuments(db, scope)).status).toBe('unavailable')
        expect(queries.some(query => query.sql.includes('background_delivered_documents'))).toBe(false)
      } finally { await db.destroy() }
    }
  })
  it('withholds delivered titles after fresh tenant membership is revoked', async () => {
    freshTenantAccess.mockResolvedValue({ tenantId, tenantRole: null, memberships: [] })
    const { db, queries } = fixture({ documents: [{ title: 'must not leak' }] })
    try {
      expect(await readBackgroundDeliveredDocuments(db, scope)).toMatchObject({ status: 'unavailable', records: [] })
      expect(freshTenantAccess).toHaveBeenCalledWith({ requestedTenantId: tenantId, userId })
      expect(queries).toHaveLength(0)
    } finally { await db.destroy() }
  })
})


describe('Processed mail receipts', () => {
  const mailId = '64000000-0000-4000-8000-000000000010'
  const mailRef = `email_message:${mailId}`
  const range = { from: '2026-11-01T00:00:00Z', to: '2026-11-08T00:00:00Z' }
  const receipt = (patch: Partial<ProcessedMail> = {}): ProcessedMail => ({ ref: mailRef,
    thread_ref: `email_thread:${threadId}`, processed_at: '2026-11-02T07:43:19.123456Z',
    processed_by: 'wake', changed_since: false, changed_at: null, ...patch })

  it('reads complete processed mail in one scoped data SELECT and refuses failed/index-only/hidden wakes', async () => {
    const { db, queries } = fixture({ processed: [receipt()] })
    expect(await readProcessedMail(db, { tenantId, userId, dateRange: range })).toEqual([receipt()])
    const reads = queries.filter(query => query.sql.includes('background_processed_mail'))
    expect(reads).toHaveLength(1)
    const query = reads[0]!
    expect(query.parameters).toEqual(expect.arrayContaining([tenantId, userId, sessionId, range.from, range.to]))
    expect(query.sql).toContain('receipts AS MATERIALIZED')
    expect(query.sql).toContain("wake.event_payload->>'outcome'='completed'")
    expect(query.sql).toContain("NOT(item ? 'mail_tier') OR item->'mail_tier'->>'tier' IN ('1','2')")
    expect(query.sql).toContain("item->'mail_tier'->>'hard_rejected'")
    expect(query.sql).toContain("wake.event_payload->'information'->'idle_mail'")
    expect(query.sql).toContain('mailbox_read_setting')
    expect(query.sql).toContain('policy.no_ai_usage')
    expect(query.sql).not.toMatch(/\bLIMIT\b|message\.(?:subject|body|snippet)/i)
    expect(queries.every(query => /^\s*(select|WITH|\/\*)/i.test(query.sql))).toBe(true)
    await db.destroy()
  })

  it.each(['wake', 'idle', 'opened', 'owner'] as const)('keeps the %s processing receipt visible without inventing a mutation outcome', async processed_by => {
    const marker = receipt({ processed_by })
    const { db } = fixture({ processed: [marker] })
    const page = await readBackgroundObjects(db, { ...scope, dateRange: range }, { readObject: readable })
    expect(page.records).toHaveLength(1)
    expect(page.records[0]).toMatchObject({ ref: mailRef, last_handled_at: marker.processed_at,
      last_action: `processed_by_${processed_by}`, changed_since: false, outcome: 'unknown', headline: null, conclusion_ref: null })
    expect(page.source_refs).toContain(mailRef)
    await db.destroy()
  })

  it('requires successful exact detail opens and current owner done/ignored/snoozed receipts', async () => {
    const { db, queries } = fixture()
    await readProcessedMail(db, { tenantId, userId, dateRange: range })
    const query = queries.find(query => query.sql.includes('background_processed_mail'))!
    expect(query.sql).toContain("step.tool_key='workspace_read' AND step.result_status='success'")
    expect(query.sql).toContain("arguments->>'domain'='email' AND arguments->>'read_mode'='detail'")
    expect(query.sql).toContain('state.user_id=')
    expect(query.sql).toContain("state.state IN ('done','ignored')")
    expect(query.sql).toContain("state.state='snoozed' AND state.snooze_until>")
    await db.destroy()
  })

  it('retains reopened thread rows and uses ingestion, not provider date, for the new-mail test', async () => {
    const marker = receipt({ changed_since: true, changed_at: '2026-11-03T07:43:19.123457Z' })
    const { db, queries } = fixture({ processed: [marker] })
    expect(await readProcessedMail(db, { tenantId, userId, dateRange: range })).toEqual([marker])
    const query = queries.find(query => query.sql.includes('background_processed_mail'))!
    expect(query.sql).toContain('message.thread_id=latest.thread_id')
    expect(query.sql).toContain('AND message.ingested_at>=')
    expect(query.sql.indexOf('AND message.ingested_at>=')).toBeLessThan(query.sql.indexOf('), completed_wakes'))
    expect(query.sql).not.toContain('message.effective_at>=')
    expect(query.sql).toContain('message.id<>latest.id AND message.ingested_at>latest.seen_through')
    expect(query.sql).toContain("wake.event_payload->'source_pages'->'mail'->>'through'")
    expect(query.sql).toContain('step.created_at AS seen_through')
    expect(query.sql).toContain('max(receipt.seen_through) OVER(PARTITION BY message.id)')
    expect(query.sql).not.toContain('message.ingested_at>latest.at')
    const page = await readBackgroundObjects(db, { ...scope, dateRange: range }, { readObject: readable })
    expect(page.records[0]).toMatchObject({ changed_since: true, changed_at: marker.changed_at })
    await db.destroy()
  })

  it('merges mail receipts before signed pagination, deduplicates generic mail actions and retains other objects', async () => {
    process.env.JWT_SECRET = 'synthetic-background-reader-test-secret-32'
    const genericMail = { ...action(1), tool_key: 'workspace_read', normalized_input_json: { domain: 'email', read_mode: 'detail', record_ref: mailRef }, conclusion_id: null }
    const { db } = fixture({ objects: [genericMail, { ...action(2), conclusion_id: null }], processed: [receipt()] })
    const first = await readBackgroundObjects(db, { ...scope, dateRange: range }, { readObject: readable })
    expect(first).toMatchObject({ total_count: 2, has_more: true })
    expect(first.records[0]?.ref).toBe(mailRef)
    const next = await readBackgroundObjects(db, { ...scope, dateRange: range, cursor: first.continuation.token! }, { readObject: readable })
    expect(next.records.map(row => row.ref)).toEqual([`task:${taskId}`])
    expect(next.has_more).toBe(false)
    expect(first.limitations.join(' ')).toContain('read_mode=actions')
    await db.destroy()
  })

  it('fails closed for missing/foreign B and for revoked canonical mail details', async () => {
    for (const options of [{ missing: true }, { owner: userId }]) {
      const { db, queries } = fixture({ ...options, processed: [receipt()] })
      expect(await readProcessedMail(db, { tenantId, userId: otherUser, dateRange: range })).toEqual([])
      expect(queries.some(query => query.sql.includes('background_processed_mail'))).toBe(false)
      await db.destroy()
    }
    const { db } = fixture({ processed: [receipt()] })
    const withheld = await readBackgroundObjects(db, { ...scope, dateRange: range }, { readObject: async () => null })
    expect(withheld.records).toEqual([])
    expect(withheld.limitations.join(' ')).toContain('withheld')
    await db.destroy()
  })
})


describe('9.8 F8 concrete completed work', () => {
  it.each(['de', 'en'])('labels a report from its canonical own topic in %s without an object link', async language => {
    reportLanguage.value = language
    const noteName = 'issued-report.md', topic = 'TEST Kalenderfehler'
    const row = {...action(1, {outcome: 'executed', canonical_receipt: true, id: noteName}), tool_key: 'planner_report'}
    const {db} = fixture({rows: [row]})
    const readReports = vi.fn(async () => [{ref: plannerReportRef(noteName), topic} as any])
    const page = await runWithDatabaseTenantContext({tenantId, userId}, () => readBackgroundActions(db, scope, {readReports}))
    const title = `${language === 'de' ? 'An die Entwicklung gemeldet' : 'Reported to development'}: ${topic}`
    expect(page.records[0]).toMatchObject({tool: 'planner_report', source_detail_state: 'none', object: null,
      tool_display_name: title, report: {topic, language, instruction_authority: false}})
    expect(backgroundCompletedSummary(page.records[0]!)).toEqual({title, href: null})
    expect(readReports).toHaveBeenCalledWith({tenantId, userId})
    expect(page.total_count).toBe(1)
  })
  it.each(['missing', 'unreadable', 'foreign_actor'])('uses a plain report fact without reconstructing a topic: %s', async mode => {
    const row = {...action(1, {outcome: 'executed', id: 'secret-topic-slug.md'}), tool_key: 'planner_report',
      input_json: {topic: 'must not be restored from old input'}}
    const {db} = fixture({rows: [row]})
    const readReports = vi.fn(async () => {
      if (mode === 'unreadable') throw new Error('Report inventory unavailable')
      return [{ref: plannerReportRef('different-report.md'), topic: 'must not use unrelated report'} as any]
    })
    const page = await runWithDatabaseTenantContext({tenantId, userId: mode === 'foreign_actor' ? otherUser : userId},
      () => readBackgroundActions(db, scope, {readReports}))
    expect(backgroundCompletedSummary(page.records[0]!)).toEqual({title: 'An die Entwicklung gemeldet', href: null})
    expect(page.records[0]!.report?.topic).toBeNull()
    if (mode === 'foreign_actor') expect(readReports).not.toHaveBeenCalled()
  })
  it('shares a scoped latest-wakeup map across the action page without changing trigger fallback or initiative', async () => {
    const rows = ['heartbeat', 'manual', 'message', 'schedule'].map((trigger, index) => ({ ...action(index + 1), trigger }))
    const {db, queries} = fixture({rows})
    const page = await readBackgroundActions(db, {...scope, count: 4, completedWork: true}, {readObject: readable})
    expect(page.records.map(row => [row.trigger, row.initiative])).toEqual([
      ['heartbeat', 'self'], ['manual', 'commissioned'], ['message', 'commissioned'], ['schedule', 'triggered by schedule'],
    ])
    const query = queries.find(query => query.sql.includes('WITH actions AS'))!
    expect(query.sql.match(/FROM agent_session_pending_event wake/g)).toHaveLength(1)
    const wakeMap = query.sql.split('wake_triggers AS MATERIALIZED (')[1]!.split('SELECT (SELECT count(*)')[0]!
    expect(wakeMap).toContain("DISTINCT ON (wake.event_payload->>'chat_turn_id')")
    expect(wakeMap).toMatch(/WHERE wake.tenant_id=\$\d+::uuid AND wake.session_id=\$\d+::uuid/)
    expect(wakeMap).toContain("wake.event_type='proactive.wakeup'")
    expect(wakeMap).toContain("ORDER BY wake.event_payload->>'chat_turn_id', wake.created_at DESC, wake.id DESC")
    expect(query.parameters.filter(value => value === sessionId)).toHaveLength(2)
    expect(query.sql).toContain("WHERE wake.chat_turn_id=run.chat_turn_id::text LIMIT 1), 'message')")
    await db.destroy()
  })
  it('filters internal steps before paging only for the server completed projection; history remains complete', async () => {
    const {db,queries}=fixture()
    await readBackgroundActions(db,{...scope,completedWork:true},{readObject:readable})
    const selected=queries.find(query=>query.sql.includes('WITH actions AS'))!
    expect(selected.sql).toContain("step.tool_key NOT IN ('chat_message_create', 'memory_commit')")
    expect(selected.sql).toContain("step.result_status = 'success'")
    // The counted population contains identifiers only; receipt hydration follows the page limit.
    expect(selected.sql.split('), selected AS')[0]).not.toContain('step.result_json')
    expect(selected.sql.indexOf('LIMIT')).toBeLessThan(selected.sql.indexOf('step.result_json'))
    const history=fixture()
    await readBackgroundActions(history.db,scope,{readObject:readable})
    expect(history.queries.find(query=>query.sql.includes('WITH actions AS'))!.sql).not.toContain("step.result_status = 'success'")
  })
  it.each([
    ['task_create',{status:'success',task:{id:taskId}},`task:${taskId}`,'Aufgabe angelegt'],
    ['email_draft_create',{draft_id:taskId,sent:false},`outbound_draft:${taskId}`,'Entwurf vorbereitet'],
    ['note_create',{status:'success',note_id:taskId},`note:${taskId}`,'Notiz gespeichert'],
    ['knowledge_remember',{status:'activated',activated:true,unitId:taskId},`atomic_unit:${taskId}`,'Wissen gemerkt'],
    ['user_info_send',{outcome:'executed',id:taskId},`notification:${taskId}`,'Info gesendet'],
  ])('maps %s to its current authorized object title and link', async (tool,result,ref,label) => {
    const {db}=fixture({rows:[{...action(1,result),tool_key:tool as string}]})
    const readObject=vi.fn(async(ref:string)=>({ref,title:'TEST 9.8 Ergebnis',href:'/current-object'}))
    const page=await readBackgroundActions(db,{...scope,completedWork:true},{readObject})
    expect(readObject).toHaveBeenCalledWith(ref,expect.objectContaining({tenantId,userId}))
    expect(backgroundCompletedSummary(page.records[0]!)).toEqual({title:`${label}: TEST 9.8 Ergebnis`,href:'/current-object'})
  })
  it('excludes replies, memory maintenance, failed attempts, unknown effects and no-ops from done work', async () => {
    const {db}=fixture();const row=(await readBackgroundActions(db,scope,{readObject:readable})).records[0]!
    for(const tool of ['chat_message_create','memory_commit']) expect(backgroundCompletedSummary({...row,tool})).toBeNull()
    for(const outcome of ['unknown','rejected','executed_no_effect'] as const) expect(backgroundCompletedSummary({...row,outcome})).toBeNull()
  })
  it('uses the canonical exact unit reader and never discloses an inactive or unreadable unit', async () => {
    const {db}=fixture();receiptReads.unit.mockResolvedValueOnce({activated:true,value:{type:'string',value:'TEST 9.8 gemerkt'}})
    expect(await readBackgroundSourceObject(db,scope,`atomic_unit:${taskId}`)).toEqual({ref:`atomic_unit:${taskId}`,title:'TEST 9.8 gemerkt',href:`/settings/memory/user?object=${userId}`})
    expect(receiptReads.unit).toHaveBeenCalledWith(expect.objectContaining({tenantId,userId,unitId:taskId}))
    for(const unit of [null,{activated:false,value:{type:'string',value:'private'}}]) {
      receiptReads.unit.mockResolvedValueOnce(unit)
      expect(await readBackgroundSourceObject(db,scope,`atomic_unit:${taskId}`)).toBeNull()
    }
  })
  it('requires owner-scoped draft lookup, mailbox admission and a readable reply source', async () => {
    const draft={state:'draft',subject:'TEST 9.8 Entwurf',source_account_id:taskId,reply_message_id:taskId}
    receiptReads.draft.mockResolvedValue(draft)
    sourceRead.read.mockResolvedValue({records:[{subject:'TEST reply'}],meta:{answerability:{answerability:'AUTHORITATIVE'}}})
    const {db}=fixture()
    expect(await readBackgroundSourceObject(db,scope,`outbound_draft:${taskId}`)).toMatchObject({title:draft.subject,href:`/emails?draft=${taskId}&timeframe=all`})
    expect(receiptReads.draft).toHaveBeenCalledWith(expect.objectContaining({tenantId,userId}),taskId)
    expect(await readBackgroundSourceObject(fixture({mailboxDenied:true}).db,scope,`outbound_draft:${taskId}`)).toBeNull()
    sourceRead.read.mockResolvedValue({records:[],meta:{answerability:{answerability:'INSUFFICIENT'}}})
    expect(await readBackgroundSourceObject(db,scope,`outbound_draft:${taskId}`)).toBeNull()
    receiptReads.draft.mockRejectedValueOnce(new Error('DRAFT_NOT_FOUND'))
    await expect(readBackgroundSourceObject(db,{...scope,userId:otherUser},`outbound_draft:${taskId}`)).rejects.toThrow('DRAFT_NOT_FOUND')
  })
  it.each(['receipt', 'historical'] as const)('resolves editorial Info %s to its title and admitted source link with scoped reads', async mode => {
    const resultId = '66000000-0000-4000-8000-000000000001'
    const rows = [1, 2].map(index => ({ ...action(index, {outcome:'executed', what:'note',
      ...(mode === 'receipt' ? {id:resultId, where:`b_result:${resultId}`} : {})}), tool_key:'user_info_send' }))
    const {db, queries} = fixture({rows, bResults:rows.map(row => ({id:resultId, step_id:row.id,
      title:'TEST 9.8 editorial subject', subject_object_type:'email_message', subject_object_id:taskId}))})
    sourceRead.read.mockResolvedValue({records:[{subject:'TEST source'}],meta:{answerability:{answerability:'AUTHORITATIVE'}}})
    const page = await readBackgroundActions(db, {...scope, count:2})
    for (const row of page.records) {
      expect(row).toMatchObject({source_detail_state:'readable', object:{ref:`b_result:${resultId}`,
        title:'TEST 9.8 editorial subject', href:`/emails?message=${taskId}&timeframe=all`, source_refs:[`email_message:${taskId}`]}})
      expect(backgroundCompletedSummary(row)?.title).not.toContain('Details nicht verfügbar')
    }
    const resultQueries = queries.filter(query => query.sql.includes('FROM public.b_result'))
    expect(resultQueries.filter(query => query.sql.includes("provenance->>'step_id' IN"))).toHaveLength(mode === 'historical' ? 1 : 0)
    for (const query of resultQueries) {
      expect(query.sql).toContain('tenant_id=')
      expect(query.sql).toContain('user_id=')
      expect(query.parameters).toContain(tenantId)
      expect(query.parameters).toContain(userId)
    }
  })
  it.each(['no_ai', 'deleted', 'missing_result'] as const)('withholds editorial titles and links when the current source is %s', async state => {
    const resultId = '66000000-0000-4000-8000-000000000001'
    const row = {...action(1, {outcome:'executed', what:'note', id:resultId, where:`b_result:${resultId}`}), tool_key:'user_info_send'}
    const {db} = fixture({rows:[row], deniedObjectId:state === 'no_ai' ? taskId : undefined,
      bResults:state === 'missing_result' ? [] : [{id:resultId, step_id:row.id, title:'TEST withheld editorial title',
        subject_object_type:'email_message', subject_object_id:taskId}]})
    sourceRead.read.mockResolvedValue({records:[],meta:{answerability:{answerability:'INSUFFICIENT'}}})
    const readsBefore = sourceRead.read.mock.calls.length
    const page = await readBackgroundActions(db, scope)
    if (state !== 'deleted') expect(sourceRead.read.mock.calls.length).toBe(readsBefore)
    expect(page.records[0]).toMatchObject({outcome:'executed', source_detail_state:'withheld', object:null})
    expect(JSON.stringify(page)).not.toContain('TEST withheld editorial title')
    expect(JSON.stringify(page)).not.toContain(taskId)
  })
  it('reauthorizes an Info source; an old delivery is never a fresh read grant', async () => {
    const {db,queries}=fixture({notification:{title:'TEST 9.8 Info',entity_type:'task',entity_id:taskId,href:'/untrusted'}})
    sourceRead.read.mockResolvedValue({records:[{title:'TEST task'}],meta:{answerability:{answerability:'AUTHORITATIVE'}}})
    expect(await readBackgroundSourceObject(db,scope,`notification:${taskId}`)).toEqual({ref:`notification:${taskId}`,title:'TEST 9.8 Info',href:`/tasks?task=${taskId}`})
    const notification=queries.find(query=>query.sql.includes('from "user_notification"'))!
    expect(notification.parameters).toEqual(expect.arrayContaining([tenantId,userId,'sara.info']))
    sourceRead.read.mockResolvedValue({records:[],meta:{answerability:{answerability:'INSUFFICIENT'}}})
    expect(await readBackgroundSourceObject(db,scope,`notification:${taskId}`)).toBeNull()
    expect(await readBackgroundSourceObject(fixture().db,scope,`notification:${taskId}`)).toBeNull()
  })
  it('N4 retains only mail provenance admitted through the same current source reader', async()=>{
    const mailRef='email_message:64000000-0000-4000-8000-000000000099'
    const {db}=fixture({notification:{title:'TEST N4 Info',entity_type:'task',entity_id:taskId,metadata:{source_ref:mailRef}}})
    sourceRead.read.mockResolvedValue({records:[{title:'Visible source'}],meta:{answerability:{answerability:'AUTHORITATIVE'}}})
    expect(await readBackgroundSourceObject(db,scope,`notification:${taskId}`)).toMatchObject({source_refs:[mailRef]})
    expect(sourceRead.read.mock.calls.at(-1)![1]).toMatchObject({tenantId,userId,domain:'email',recordRef:mailRef})
    sourceRead.read.mockImplementation(async (_registry,input)=>input.domain==='email'
      ? {records:[],meta:{answerability:{answerability:'INSUFFICIENT'}}}
      : {records:[{title:'Visible task'}],meta:{answerability:{answerability:'AUTHORITATIVE'}}})
    expect(await readBackgroundSourceObject(db,scope,`notification:${taskId}`)).not.toHaveProperty('source_refs')
  })
  it('binds a completed-only cursor to that server projection and refuses reuse as full history', async () => {
    process.env.JWT_SECRET='synthetic-background-reader-test-secret-32'
    const {db}=fixture({rows:[action(1),action(2)]})
    const page=await readBackgroundActions(db,{...scope,completedWork:true},{readObject:readable})
    await expect(readBackgroundActions(db,{...scope,cursor:page.continuation.token!},{readObject:readable})).rejects.toThrow()
  })

})
