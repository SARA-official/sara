import {describe,it,expect,vi} from 'vitest'
import { randomUUID } from 'node:crypto'
import { KnowledgeAtomicReadGateway, type KnowledgeAtomicReadResult } from '../services/read-adapters/KnowledgeAtomicReadGateway'
import { KnowledgeReadAdapter } from '../services/read-adapters/KnowledgeReadAdapter'
import { buildReadAdapterResult, sealReadCursor, openReadCursor, openStoredReadCursor, readCursorBinding, readCursorExpiresAt, readStoredCursorExpiresAt, publishReadAdapterPartial, readAdapterDeadline, runReadAdapterWithDeadline, type ReadAdapterResult } from '../services/read-adapters/ReadAdapter'
import {BROKER_PAGING_STATE_TOO_LARGE,brokerPagingContentTasks,brokerPagingQuery,brokerPagingTasks,compactBrokerPagingState,restoreBrokerPagingState,executeBrokerPaging,currentBrokerDeadlineReads,withBrokerDeadlineReads,type BrokerPagingState} from './ToolBrokerPaging'
import {ToolBrokerError} from './errors/ToolBrokerError'
import {deliveredMailKey} from '../services/read-adapters/EmailReadCursor'
import type {ExecuteToolBrokerReadInput as Input,ExecuteToolBrokerReadOutput as Output} from './ToolBrokerService'
import type {ToolBrokerIntent} from './types'

// Keep the runtime persistence facade out of the paging fixture's import graph.
vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused' })
vi.mock('../services/atomic-units/AtomicUnitStore', () => import('../services/atomic-units/AtomicUnitStoreDomain'))

const intent:ToolBrokerIntent={operation:'read',entity:'workspace',mode:'read',result_level:'preview',workspace:{domain:'chat',answer_contract:'list',read_mode:'transcript',record_ref:'chat_thread:source',count:30}}
const req=(extra:Partial<Input>={}):Input=>({tenantId:'tenant',requestedBy:'actor',agentSessionRunId:'run',chatThreadId:'thread',toolBrokerSessionId:'session',surface:'chat',idempotencyKey:'root',intent,...extra})
const page=(id:string,body:string,next:string|null=null):Output=>({broker_run_id:id,trace_id:'trace',capability:{id:'workspace.read',version:'1',adapter_id:'sara',adapter_version:'1'},suggested_sources:[],result:{status:'success',intent:{operation:'read',entity:'workspace',mode:'read',provider:'sara',count:30,coverage_goal:'bounded',result_level:'preview'},records:[{body}],continuation:{supported:true,token:next},coverage:{has_more:!!next,status:next?'partial':'complete_for_request',returned_count:1},provenance:{source_refs:[id]},warnings:[]} as any})
const judge=async()=>({status:'completed',answers:{relevant_0:{type:'noul',noul:1}}})
const staleRevision = (field: string) => new ToolBrokerError({
 code:'INVALID_ARGUMENT',error_class:'STALE_CURSOR',field,message:'The source revision changed.',
 retryable:false,safe_details:{reason:'revision_changed'},
})
describe('broker-owned paging',()=>{
 it('binds source selectors and reuses the stored original window size',()=>{
  const hash=brokerPagingQuery(intent)
  expect(brokerPagingQuery({...intent,workspace:{...intent.workspace!,count:25,continuation_token:'private'}} as ToolBrokerIntent)).toBe(hash)
  expect(brokerPagingQuery({...intent,workspace:{...intent.workspace!,record_ref:'chat_thread:other'}} as ToolBrokerIntent)).not.toBe(hash)
  expect(brokerPagingQuery({...intent,filters:{cursor:'business A'}})).not.toBe(brokerPagingQuery({...intent,filters:{cursor:'business B'}}))
 })
 it('keeps parent and independent message tails in separate tasks',()=>{
  const raw=page('p','x','parent');raw.result.records=[{messages:[{content_token:'child-one'},{content_token:'child-two'}]}]
  const tasks=brokerPagingTasks(intent,raw)
  expect(tasks.map(t=>[t.kind,(t.intent.workspace as any).continuation_token])).toEqual([['source','parent'],['content','child-one'],['content','child-two']])
  expect(new Set(tasks.map(t=>t.key)).size).toBe(3)
 })
 it('keeps the latest email body on byte pages and continues native recency as metadata only', () => {
  const selectors = { domain: 'email', read_mode: 'list', answer_contract: 'fact', direction: 'inbound',
    order_by: 'newest_first', participants: [{ name: 'Example', role: 'sender' }], count: 1,
    source_account_ids: ['11111111-1111-4111-8111-111111111111'] } satisfies NonNullable<ToolBrokerIntent['workspace']>
  const email: ToolBrokerIntent = { ...intent, workspace: { ...selectors, include_latest_body: true } }
  const token = (shape: string) => sealReadCursor({ adapter: 'email', shape,
    scope: { tenantId: 'tenant', actorId: 'actor' }, binding: 'same-query', position: { origin: null } })
  const bytes = token('email.byte_page')
  const [fragment] = brokerPagingTasks(email, page('first', 'part', bytes))
  expect(fragment!.intent.workspace).toEqual({ ...email.workspace, email_cursor: bytes })
  const ref = 'email_message:22222222-2222-4222-8222-222222222222'
  const detail = token('email.message_detail')
  for (const shape of ['email.sender_recency', 'email.participant_recency']) {
    const next = token(shape)
    const raw = page('complete', 'summary', next)
    raw.result.records = [{ ref, latest_message_detail: { read_adapter_meta: { continuation: { token: detail } } } }]
    for (const base of [email, fragment!.intent]) {
      const tasks = brokerPagingTasks(base, raw)
      expect(tasks.map(task => task.kind)).toEqual(['source', 'content'])
      expect(tasks[0]!.intent.workspace).toEqual({ ...selectors, email_cursor: next })
      expect(tasks[1]!.intent.workspace).toEqual({ domain: 'email', answer_contract: 'fact', read_mode: 'detail',
        record_ref: ref, count: 1, source_account_ids: selectors.source_account_ids, email_cursor: detail })
    }
  }
  expect(email.workspace).toMatchObject({ include_latest_body: true })
 })
 it('joins knowledge full-record pieces privately while preserving its list position',()=>{
  const raw=page('p','x','parent');raw.result.records=[{full_record_cursor_suffix:'tail'}]
  ;(raw.result as any).read_adapter_meta={atomic_window:{full_record_cursor_prefix:'prefix-'}}
  const tasks=brokerPagingTasks({...intent,workspace:{domain:'knowledge',answer_contract:'list',read_mode:'search',question:'source'}} as ToolBrokerIntent,raw)
  expect(tasks.map(t=>(t.intent.workspace as any).knowledge_cursor)).toEqual(['parent','prefix-tail'])
 })
 it('Resumes a committed order across process loss without consuming an undelivered page', async () => {
  const knowledge: ToolBrokerIntent = { ...intent,
   workspace: { domain: 'knowledge', read_mode: 'search', question: 'saved order', rank_question: true, answer_contract: 'fact' } }
  const token = 'signed-knowledge-order'
  const checkpoint = page('first', '', token)
  const saved = buildReadAdapterResult<Record<string, unknown>>({
   records: [], sourceRefs: [], examinedCount: 0, hasMore: true, predicateExhausted: false,
   negativeClaimsAllowed: false, authority: { entity: 'atomic_unit', source_of_truth: 'atomic_unit_head',
    tenant_scoped: true, read_path: 'canonical_domain_service' },
   queryShape: 'knowledge.atomic_search', answerContract: 'fact', continuation: { supported: true, token },
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  try {
   const retained = vi.fn()
   const attempt = runReadAdapterWithDeadline({
    timeoutMs: 10, emptyResult: { ...saved, meta: { ...saved.meta, continuation: { supported: false, token: null } } },
    continuation: { token: 'process-local', retain: retained },
    read: signal => {
     readAdapterDeadline(signal)
     publishReadAdapterPartial(signal, saved)
     return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    },
   })
   await vi.advanceTimersByTimeAsync(10)
   const result = await attempt
   expect(retained).not.toHaveBeenCalled()
   expect(result.meta.read_outcome?.state).toBeUndefined()
   expect(result.meta.continuation.token).toBe(token)
   checkpoint.result.records = []
   checkpoint.result.coverage.returned_count = 0
   checkpoint.result.read_adapter_meta = result.meta
  } finally { vi.useRealTimers() }
  let state: BrokerPagingState | null = null
  const positions: unknown[] = []
  const run = (pageNext: boolean, output: Output) => executeBrokerPaging({
   request: req({ intent: knowledge, pageNext }), state, judge,
   read: async (request, options) => {
    expect(options?.resumeDeadline).toBeUndefined()
    positions.push(request.intent.workspace?.domain === 'knowledge' && request.intent.workspace.knowledge_cursor)
    return output
   },
   persist: async next => { state = restoreBrokerPagingState(JSON.parse(JSON.stringify(compactBrokerPagingState(next)))) },
  })
  for (const next of [false, true]) {
   const result = await run(next, checkpoint)
   expect(result.paging).toMatchObject({ read_pages: 0, has_more: true })
   expect(JSON.stringify(result.model_view)).not.toContain(token)
   expect(state).toMatchObject({ pages: 0, visited: [], deferred: [], pending: [{ intent: { workspace: { knowledge_cursor: token } } }] })
  }
  const last = await run(true, page('second', 'authorized'))
  expect(last.result.records).toEqual([{ body: 'authorized' }])
  expect(last.paging?.has_more).toBe(false)
  expect(positions).toEqual([undefined, token, token])
 })
 it('retains one receipt entry per knowledge page and walks the list before reopening full records', async () => {
  const knowledge = {...intent,workspace:{domain:'knowledge',answer_contract:'list',read_mode:'about_me'}} as ToolBrokerIntent
  const listPage = (id: string, next: string | null, count: number) => {
   const output = page(id, '', next)
   output.result.records = Array.from({length:count}, (_, index) => ({
    body:`${id}-${index}`,full_record_cursor:`${id}-${index}.${'signed-token'.repeat(35)}`,
   }))
   return output
  }
  const first = listPage('list-one','list-next',234)
  const second = listPage('list-two',null,2)
  const cursors: Array<string | undefined> = []
  const reopened: string[] = []
  let state: BrokerPagingState | null = null
  const turn = async (pageNext: boolean) => await executeBrokerPaging({
   request:req({intent:knowledge,pageNext}),state,
   read:async request => {
    const cursor = (request.intent.workspace as {knowledge_cursor?:string}).knowledge_cursor
    cursors.push(cursor)
    if (!cursor) return first
    if (cursor === 'list-next') return second
    return page('detail',cursor.split('.')[0]!)
   },
   judge:async () => ({status:'unavailable'}),
   reopenContent:async ({intent,runId,readKey}) => {
    expect({runId,readKey}).toEqual({runId:'list-one',readKey:'root'})
    reopened.push(runId)
    return brokerPagingContentTasks(intent,first)
   },
   persist:async next => {
    const stored = JSON.stringify(compactBrokerPagingState(next))
    expect(Buffer.byteLength(stored)).toBeLessThan(32_768)
    expect(stored).not.toContain('signed-token')
    state = restoreBrokerPagingState(JSON.parse(stored))
   },
  })
  expect((await turn(false)).result.records).toHaveLength(234)
  expect(state).toMatchObject({pending:[{kind:'source'},{kind:'content_of',runId:'list-one',offset:0}]})
  expect((await turn(true)).result.records).toHaveLength(2)
  expect(state).toMatchObject({pending:[{kind:'content_of',runId:'list-one'},{kind:'content_of',runId:'list-two'}]})
  expect(reopened).toEqual([])
  expect((await turn(true)).result.records).toEqual([{body:'list-one-0'}])
  expect((await turn(true)).result.records).toEqual([{body:'list-one-1'}])
  expect(reopened).toEqual(['list-one','list-one'])
  expect(cursors).toEqual([undefined,'list-next',...first.result.records.slice(0,2).map(row =>
   (row as {full_record_cursor:string}).full_record_cursor)])
  expect(state).toMatchObject({pending:[{kind:'content_of',runId:'list-one',offset:2},{kind:'content_of',runId:'list-two'}]})
 })
 it('requires a restart when the origin receipt for remaining bodies has expired', async () => {
  const raw = page('list','retained')
  raw.result.records = [{messages:[{content_token:'original'}]}]
  let state: BrokerPagingState | null = null
  await executeBrokerPaging({request:req(),state,read:async () => raw,judge,persist:async next => {state=next}})
  await expect(executeBrokerPaging({request:req({pageNext:true}),state,
   read:async () => {throw Error('An unavailable receipt must not trigger a source read')},
   reopenContent:async () => [],judge,persist:async () => {throw Error('Expired state must not advance')},
  })).rejects.toMatchObject({error_class:'PAGING_RECEIPT_UNAVAILABLE',message:expect.stringContaining('Restart')})
 })
 it('publishes the admitted page on a paging state overflow and propagates a concurrent update', async () => {
  const raw = page('list','admitted','pending-position')
  const execute = (error: ToolBrokerError) => executeBrokerPaging({request:req(),state:null,read:async () => raw,judge,
   persist:async () => {throw error},
  })
  const result = await execute(new ToolBrokerError({code:'PARTIAL_RESULT',error_class:BROKER_PAGING_STATE_TOO_LARGE,
   message:'Paging state exceeds budget'}))
  expect(result.result).toMatchObject({records:raw.result.records,coverage:{has_more:true,negative_claims_allowed:false},
   continuation:{supported:false,token:null}})
  expect(result.paging).toMatchObject({has_more:true})
  expect(result.paging?.next_cursor).toBeUndefined()
  expect(result.model_view).toMatchObject({paging_notice:expect.stringContaining('Restart the same read from the first page'),
   paging_facts:{more_available:false,source_scope_incomplete:true}})
  expect(raw.result.continuation?.token).toBe('pending-position')
  const conflict = new ToolBrokerError({code:'RUN_ALREADY_ACTIVE',message:'Paging state changed concurrently'})
  await expect(execute(conflict)).rejects.toBe(conflict)
 })
 it('budgets full raw pages and recovers fetched overflow with the original signed token and count',async()=>{
  let saved:BrokerPagingState|null=null;const calls:Input[]=[]
  const read=async(r:Input)=>{calls.push(r);return (r.intent.workspace as any).continuation_token==='signed-next'?page('two','second full body'):page('one','first full body','signed-next')}
  const first=await executeBrokerPaging({request:req({workspaceResultFits:o=>o.result.records.length<=1}),state:null,read,judge,persist:async s=>{saved=structuredClone(s)}})
  expect(calls.length).toBe(2);expect(first.result.records).toEqual([{body:'first full body'}]);expect(first.paging?.has_more).toBe(true)
  expect(JSON.stringify(first.model_view)).not.toContain('signed-next')
  const next=await executeBrokerPaging({request:req({pageNext:true,workspaceResultFits:()=>true}),state:saved,read,judge,persist:async()=>{}})
  expect(next.result.records).toEqual([{body:'second full body'}]);expect(calls.at(-1)!.intent.workspace?.count).toBe(30);expect(next.paging?.has_more).toBe(false)
 })
 it.each([[3,2],[3,1],[2,4],[5,2]])('uses the latest chat recency window when %i eligible conversations become %i', async (initial, remaining) => {
  const list: ToolBrokerIntent = { ...intent,
   workspace: { domain: 'chat', read_mode: 'thread_recency', answer_contract: 'list', count: 1 } }
  const result = await executeBrokerPaging({
   request: req({intent: list, workspaceResultFits: output => output.result.records.length <= 2}),
   state: null, judge, persist: async () => {},
   read: async request => {
    const index = Number((request.intent.workspace as any).continuation_token ?? 0)
    const examined = index === 0 ? initial : remaining - (index - 1)
    const output = page('row-' + index, String(index), examined > 1 ? String(index + 1) : null)
    output.result.read_adapter_meta = { query_shape: 'chat.thread_recency',
     continuation: output.result.continuation, coverage: { ...output.result.coverage,
      examined_count: examined, omitted_count: examined - 1 } } as any
    return output
   },
  })
  expect(result.result.coverage).toMatchObject({returned_count: 2, examined_count: remaining + 1, omitted_count: remaining - 1})
  expect(result.result.read_adapter_meta?.coverage).toMatchObject({omitted_count: remaining - 1})
  expect(result.paging?.has_more).toBe(remaining > 1)
  if (initial !== remaining + 1) {
   expect(result.result.coverage).toMatchObject({population_changed: true, complete_for_request: false})
   expect(result.result.read_adapter_meta?.limitations?.join(' ')).toContain('list changed between pages')
  } else expect(result.result.coverage).not.toHaveProperty('population_changed')
 })
 it('resumes a held chat position and fills the next response using actual variable lengths', async () => {
  const lengths = [17_000, 17_000, 34_000, 1_500]
  const search: ToolBrokerIntent = { ...intent,
   workspace: { domain: 'chat', read_mode: 'topic_search', question: 'Ideas', answer_contract: 'list', count: 1 } }
  let state: BrokerPagingState | null = null
  const read = async (request: Input) => {
   const index = Number((request.intent.workspace as any).continuation_token ?? 0)
   const output = page('source-' + index, String(index).repeat(lengths[index]!),
    index + 1 < lengths.length ? String(index + 1) : null)
   output.result.read_adapter_meta = { query_shape: 'chat.topic_search',
    continuation: output.result.continuation, coverage: { ...output.result.coverage, examined_count: lengths.length,
     shown_before: index, omitted_count: lengths.length - index - 1 } } as any
   return output
  }
  const run = () => executeBrokerPaging({
   request: req({intent: search, pageNext: !!state, workspaceResultFits: output =>
    Buffer.byteLength(JSON.stringify(output.result.records)) <= 65_536}),
   state, read, judge, persist: async next => {
    state = restoreBrokerPagingState(JSON.parse(JSON.stringify(compactBrokerPagingState(next))))
   },
  })
  const first = await run()
  expect(first.result.coverage).toMatchObject({returned_count: 2, examined_count: 4, omitted_count: 2})
  expect(state).toMatchObject({ pages: 2, deferred: [], pending: [{intent: {workspace: {continuation_token: '2'}}}] })
  const next = await run()
  expect(next.result.coverage).toMatchObject({returned_count: 2, examined_count: 4, omitted_count: 0})
  expect(next.paging?.has_more).toBe(false)
  expect([...first.result.records,...next.result.records].map(row => (row as any).body)).toEqual(lengths.map((n,i)=>String(i).repeat(n)))
 })
 it('reuses one knowledge read for an oversized follow-up and reads it afresh on page next in the same turn', async () => {
  const knowledge: ToolBrokerIntent = { ...intent,
   workspace: { domain: 'knowledge', answer_contract: 'list', read_mode: 'search', question: 'Regel', count: 1 } }
  const records = ['first', 'second'].map(ref => ({
   ref: `atomic_unit:${ref}`, value: ref.repeat(360), sources: [],
  }))
  const execute = vi.fn(async (): Promise<KnowledgeAtomicReadResult> => ({
   records, revision: 'same-admitted-revision', examinedCount: records.length, omittedCount: 0,
   participation: { considered: 0, without_units: 0, unresolved: 0 },
  }))
  const gateway = new KnowledgeAtomicReadGateway({} as never)
  vi.spyOn(gateway as unknown as { prepareRead(): Promise<{ execute: typeof execute }> }, 'prepareRead')
   .mockResolvedValue({ execute })
  const adapter = new KnowledgeReadAdapter({} as never, {} as never, { atomic: gateway })
  const nativePages: Record<string, unknown>[][] = []
  let state: BrokerPagingState | null = null
  const read = (pageNext: boolean) => executeBrokerPaging({
   request: req({ intent: knowledge, pageNext, workspaceResultFits: output =>
    Buffer.byteLength(JSON.stringify(output.result.records), 'utf8') <= 3_000 }),
   state, judge,
   read: async request => {
    const workspace = request.intent.workspace
    if (workspace?.domain !== 'knowledge') throw new Error('Expected the knowledge reader')
    const result = await adapter.read({ domain: 'knowledge', readMode: 'search', answerContract: 'list',
     tenantId: request.tenantId, userId: request.requestedBy!, question: workspace.question,
     count: 1, requestedCount: workspace.count, cursor: workspace.knowledge_cursor, signal: request.signal })
    nativePages.push(result.records)
    const output = page(`knowledge-page-${nativePages.length}`, '', result.meta.continuation.token)
    output.result.records = result.records
    return output
   },
   persist: async next => { state = restoreBrokerPagingState(JSON.parse(JSON.stringify(compactBrokerPagingState(next)))) },
  })

  const first = await read(false)
  expect(execute).toHaveBeenCalledTimes(1)
  expect(nativePages.map(rows => rows.map(row => row.ref))).toEqual([['atomic_unit:first'], ['atomic_unit:second']])
  expect(first.result.records).toEqual(nativePages[0])
  expect(first.paging).toMatchObject({ read_pages: 1, has_more: true })
  expect(state).toMatchObject({ deferred: [{ kind: 'deferred', runId: 'knowledge-page-2' }] })

  const next = await read(true)
  expect(execute).toHaveBeenCalledTimes(2)
  expect(next.result.records).toEqual(nativePages[1])
 })
 it('stops behind a page that already fills the response and continues exactly after it', async () => {
  let state: BrokerPagingState | null = null
  const read = vi.fn(async (request: Input) => {
   const second = Boolean((request.intent.workspace as { continuation_token?: string }).continuation_token)
   const output = page(second ? 'second' : 'first', second ? 'rest' : 'filled', second ? null : 'next')
   if (!second) (output.result as any).read_adapter_meta = { response_full: true }
   return output
  })
  const run = (pageNext: boolean) => executeBrokerPaging({ request: req({ pageNext, workspaceResultFits: () => true }),
   state, judge, read, persist: async next => { state = structuredClone(next) } })
  expect((await run(false)).paging).toMatchObject({ read_pages: 1, has_more: true })
  expect(read).toHaveBeenCalledOnce()
  expect((await run(true)).result.records).toEqual([{ body: 'rest' }])
  expect(read).toHaveBeenCalledTimes(2)
 })
 it('does not run a text search again for a page that no longer fits, and continues exactly there', async () => {
  let state: BrokerPagingState | null = null
  const mails: ToolBrokerIntent = { ...intent, workspace: { domain: 'email', answer_contract: 'research', question: 'offer', topic_terms: ['offer'], count: 25 } }
  const read = vi.fn(async (request: Input) => {
   const second = Boolean((request.intent.workspace as { email_cursor?: string }).email_cursor)
   const output = page(second ? 'second' : 'first', (second ? 'b' : 'a').repeat(1_000), second ? null : 'signed-mail-page-two')
   const meta = (output.result as any).read_adapter_meta
   ;(output.result as any).read_adapter_meta = { ...meta, query_shape: 'email.text_search' }
   return output
  })
  const run = (pageNext: boolean, bytes: number) => executeBrokerPaging({ request: req({ intent: mails, pageNext,
    workspaceResultFits: output => output.result.records.reduce<number>((n, row) => n + String((row as any).body).length, 0) <= bytes }),
   state, judge, read, persist: async next => { state = structuredClone(next) } })
  const first = await run(false, 1_500)
  expect(read).toHaveBeenCalledOnce()
  expect(first.paging).toMatchObject({ read_pages: 1, has_more: true })
  expect((await run(true, 1_500)).result.records).toEqual([{ body: 'b'.repeat(1_000) }])
  expect(read).toHaveBeenCalledTimes(2)
  // With room for both, one answer still brings both pages.
  state = null
  expect((await run(false, 5_000)).result.records).toHaveLength(2)
 })
 it('resumes oversized SDK pages exactly, without a model selection', async () => {
  const task: ToolBrokerIntent = { ...intent, sdk_collection_read: { singlePage: false },
    workspace: { domain: 'task', answer_contract: 'list', read_mode: 'open_enumeration', count: 25 } }
  const first = page('root-read', 'a'.repeat(80_000), 'signed-task-page-two')
  const second = page('second-read', 'b'.repeat(80_000))
  const positions: Array<string | undefined> = []
  let state: BrokerPagingState | null = null
  let modelCalls = 0
  const readSdk = (bytes: number, pageNext = false) => executeBrokerPaging({
   request: req({ intent: task, pageNext, dataQueryAll: true, workspaceResultFits: () => true,
    reserveSdkResult: output => Buffer.byteLength(JSON.stringify(output.result.records)) <= bytes }),
   state,
   read: async input => {
    const position = (input.intent.workspace as { task_cursor?: string }).task_cursor
    positions.push(position)
    return position === 'signed-task-page-two' ? second : first
   },
   judge: async () => { modelCalls++; return { status: 'unavailable' } },
   persist: async next => { state = restoreBrokerPagingState(JSON.parse(JSON.stringify(compactBrokerPagingState(next)))) },
  })

  const omittedFirst = await readSdk(79_000)
  expect(omittedFirst.result.records).toEqual([])
  expect(omittedFirst.paging).toMatchObject({ read_pages: 0, reason: 'byte_limit', next_cursor: 'root-read' })
  expect(state).toMatchObject({ pages: 0, pending: [{ kind: 'source', intent: task }] })

  const admittedFirst = await readSdk(81_000, true)
  expect(admittedFirst.result.records).toEqual(first.result.records)
  expect(admittedFirst.paging).toMatchObject({ count: 1, reason: 'byte_limit', next_cursor: 'root-read' })
  expect(state).toMatchObject({ pages: 1, pending: [{ kind: 'source', intent: { workspace: { task_cursor: 'signed-task-page-two' } } }] })

  const admittedSecond = await readSdk(81_000, true)
  expect(admittedSecond.result.records).toEqual(second.result.records)
  expect(admittedSecond.paging).toMatchObject({ count: 2, has_more: false, page_choice_calls: 0 })
  expect(positions).toEqual([undefined, undefined, 'signed-task-page-two', 'signed-task-page-two'])
  expect(modelCalls).toBe(0)
 })
 it('aborts a waiting SDK reader and suppresses a dispatch delayed in admission', async () => {
  const task: ToolBrokerIntent = { ...intent, sdk_collection_read: { singlePage: false },
    workspace: { domain: 'task', answer_contract: 'list', read_mode: 'open_enumeration', count: 25 } }
  let dispatches = 0
  let abortedReaders = 0
  let pagingCommits = 0
  const judge = async () => { throw new Error('SDK paging must not call the model') }
  const persist = async () => { pagingCommits++ }
  const waiting = new AbortController()
  const entered = Promise.withResolvers<void>()
  const operation = executeBrokerPaging({
   state: null, request: req({ intent: task, signal: waiting.signal }), judge, persist,
   read: async ({ signal }) => {
    dispatches++
    return new Promise<Output>((_, reject) => {
     signal!.addEventListener('abort', () => { abortedReaders++; reject(signal!.reason) }, { once: true })
     entered.resolve()
    })
   },
  })
  await entered.promise
  waiting.abort()
  await expect(operation).rejects.toBe(waiting.signal.reason)

  const delayed = new AbortController()
  const admission = Promise.withResolvers<boolean>()
  const late = executeBrokerPaging({
   state: null, request: req({ intent: task, signal: delayed.signal, shouldCancel: () => admission.promise }), judge, persist,
   read: async () => { dispatches++; return page('unexpected', 'late page') },
  })
  delayed.abort()
  admission.resolve(false)
  await expect(late).rejects.toBe(delayed.signal.reason)
  expect({ dispatches, abortedReaders, pagingCommits }).toEqual({ dispatches: 1, abortedReaders: 1, pagingCommits: 0 })
 })
 it('delivers the whole admitted page in rank order after the page choice timer ended the selection', async () => {
  const admitted = page('page-1', '')
  admitted.result.records = [{ body: 'rank one' }, { body: 'rank two' }, { body: 'rank three' }]
  admitted.result.coverage = { ...admitted.result.coverage, returned_count: 3 }
  let nativePageChoiceTimeouts = 0
  let calls = 0
  const gateway = (signal: AbortSignal) => new Promise<{ status: string; answers: Record<string, unknown> }>((resolve, reject) => {
   const timer = setTimeout(() => resolve({ status: 'completed', answers: {} }), 1000)
   signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
  })
  const judgeWithTimer = async () => {
   calls++
   const timeout = AbortSignal.timeout(20)
   try { return await gateway(timeout) }
   catch {
    if (timeout.aborted) {
     nativePageChoiceTimeouts++
     return { status: 'unavailable', reason: 'page_choice_timeout_8s' }
    }
    throw new Error('unexpected page choice failure')
   }
  }
  const output = await executeBrokerPaging({ request: req(), state: null, read: async () => admitted,
   judge: judgeWithTimer, persist: async () => {} })
  expect({ calls, nativePageChoiceTimeouts }).toEqual({ calls: 1, nativePageChoiceTimeouts: 1 })
  expect(output.paging).toMatchObject({ page_choice_calls: 1, read_pages: 1 })
  expect((output.model_view as any).not_selected)
   .toContain('Seitenauswahl nach 8 s beendet: die ganze Seite steht in Rangfolge, ohne Auswahl.')
  expect((output.model_view as any).page.result.records).toEqual(admitted.result.records)
  expect(output.model_view).toMatchObject({ delivery_scope: { full_items: 3, short_only_items: 0 } })
 })
 it('keeps a caller abort while the page choice timer runs', async () => {
  const controller = new AbortController()
  const gateway = (signal: AbortSignal) => new Promise<never>((_, reject) => {
   signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  const judgeWithTimer = async () => {
   const timeout = AbortSignal.timeout(60_000)
   try { return await gateway(AbortSignal.any([controller.signal, timeout])) }
   catch {
    controller.signal.throwIfAborted()
    if (timeout.aborted && !controller.signal.aborted) return { status: 'unavailable', reason: 'page_choice_timeout_8s' }
    return { status: 'unavailable' }
   }
  }
  const operation = executeBrokerPaging({ request: req({ signal: controller.signal }), state: null,
   read: async () => page('p', 'x'), judge: judgeWithTimer, persist: async () => {} })
  setTimeout(() => controller.abort(), 10)
  await expect(operation).rejects.toMatchObject({ name: 'AbortError' })
 })
 it('serves previously deferred full bodies before further paging, without another relevance decision',async()=>{
  let saved:BrokerPagingState|null=null;const raw=page('one','retained full body')
  const first=await executeBrokerPaging({request:req({workspaceResultFits:()=>true}),state:null,read:async()=>raw,judge:async()=>({status:'completed',answers:{relevant_0:{type:'noul',noul:.14}}}),persist:async s=>{saved=structuredClone(s)}})
  expect((first.model_view as any).result.records).toEqual([]);expect(first.result.records).toEqual(raw.result.records)
  const next=await executeBrokerPaging({request:req({pageNext:true,workspaceResultFits:()=>true}),state:saved,read:async()=>raw,judge:async()=>{throw Error('No second selection')},persist:async()=>{}})
  expect((next.model_view as any).result.records).toEqual(raw.result.records)
 })
 it('stores repeated selectors once and restores exact signed values and removed selectors',()=>{
  const base={...intent,workspace:{...intent.workspace!,question:'long unchanged source question '.repeat(30),date_range:{from:'2026-01-01'}}} as ToolBrokerIntent
  const state:BrokerPagingState={schema:'sara.broker-paging.v1',query:'query',thread:'thread',surface:'chat',version:1,rootRunId:'root',rootTask:{kind:'source',intent:base,key:'root-key'},pending:[
    {kind:'source',intent:{...base,workspace:{...base.workspace!,continuation_token:'exact.signed.token'}} as ToolBrokerIntent,key:'next-key'},
    {kind:'content',intent:{...base,workspace:{domain:'chat',answer_contract:'list',read_mode:'transcript',record_ref:'chat_thread:source',continuation_token:'exact.child.token'}} as ToolBrokerIntent,key:'child-key'},
  ],deferred:[],visited:['root-key'],pages:1}
  const stored=compactBrokerPagingState(state)
  expect(JSON.stringify(stored).split('long unchanged source question').length).toBe(31)
  expect(restoreBrokerPagingState(JSON.parse(JSON.stringify(stored)))).toEqual(state)
  expect(restoreBrokerPagingState({schema:'sara.broker-paging.v1'})).toBeNull()
 })
 it('reopens a large signed Knowledge position through the existing task-bound paging state',async()=>{
  const scope={tenantId:randomUUID(),actorId:randomUUID()}
  const request={user:{tenantId:scope.tenantId,userId:scope.actorId,workspace:'workspace'},runId:randomUUID(),question:'the same knowledge search',area:'knowledge',view:'current',revision:randomUUID()}
  const ids=Array.from({length:136},()=>randomUUID())
  const resolvedIssues=Array.from({length:72},()=>`atomic_unit:${randomUUID()}`)
  const position={request,token:JSON.stringify({ids,examined:144,limitations:[
    'Ranked candidates left for source verification: 136. '+ 'Long source verification caveat. '.repeat(12),
    'Some original sources changed or became unavailable.',
  ],through:8}),through:8,incomplete:true,resolvedIssues}
  const claims={scope,adapter:'knowledge' as const,shape:'chat.knowledge.current.search',
    binding:readCursorBinding({question:request.question,view:'current',run:request.runId,count:8,area:'knowledge'}),revision:request.revision}
  const signed=sealReadCursor({...claims,position})
  expect(signed.length).toBeGreaterThan(4096)
  expect(readCursorExpiresAt(signed,scope)).toBeNull()
  expect(readStoredCursorExpiresAt(signed,scope)).toBeTypeOf('string')
  const knowledge={...intent,workspace:{domain:'knowledge',read_mode:'search',question:request.question,rank_question:true}} as ToolBrokerIntent
  const state:BrokerPagingState={schema:'sara.broker-paging.v1',query:brokerPagingQuery(knowledge,'chat'),thread:'thread',surface:'chat',version:1,
    rootRunId:'root',rootTask:{kind:'source',intent:knowledge,key:'root'},
    pending:[{kind:'source',intent:{...knowledge,workspace:{...knowledge.workspace,knowledge_cursor:signed}},key:'next'}],
    deferred:[],visited:[],pages:1}
  const persisted=JSON.stringify(compactBrokerPagingState(state))
  expect(Buffer.byteLength(persisted)).toBeLessThan(32*1024)
  expect(persisted).toContain(signed)
  const restored=restoreBrokerPagingState(JSON.parse(persisted))!
  let retained: string | undefined
  const output=await executeBrokerPaging({request:req({intent:knowledge,pageNext:true}),state:restored,
    read:async (_request,options)=>{retained=options?.retainedCursor;openStoredReadCursor({...claims,token:retained!,field:'knowledge_cursor'});return page('next','page')},
    judge,persist:async()=>{}})
  expect(retained).toBe(signed)
  expect(output.result.records).toEqual([{body:'page'}])
  expect(()=>openReadCursor({...claims,token:signed,field:'knowledge_cursor'})).toThrow()
 })
 function deadlinePage(id: string, token: string): Output {
  const output = page(id, '', token)
  const {records, meta} = buildReadAdapterResult({
   records: [], sourceRefs: [], examinedCount: 0, hasMore: true, predicateExhausted: false,
   negativeClaimsAllowed: false, answerContract: 'list', queryShape: 'current_state.open_and_new',
   authority: {entity: 'current_state', source_of_truth: 'fixture', tenant_scoped: true, read_path: 'canonical_domain_service'},
   continuation: {supported: true, token}, limitations: ['Call the same read with page next to receive its result.'],
  })
  output.result.status = 'partial'
  output.result.records = records
  output.result.coverage.returned_count = records.length
  output.result.read_adapter_meta = {...meta, read_outcome: {status: 'deadline', retryable: true, elapsed_ms: 15_000}}
  return output
 }

 it('names empty knowledge follow-ups and preserves their continuation across a read restart', async () => {
  vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'performance']})
  try {
   const knowledge = {...intent, workspace: {domain: 'knowledge', read_mode: 'about_me', answer_contract: 'list', count: 25}} as ToolBrokerIntent
   const empty = buildReadAdapterResult<Record<string, unknown>>({
    records: [], sourceRefs: [], examinedCount: 0, hasMore: false, predicateExhausted: false,
    negativeClaimsAllowed: false, answerContract: 'list', queryShape: 'knowledge.deadline_unserved',
    authority: {entity: 'knowledge', source_of_truth: 'fixture', tenant_scoped: true, read_path: 'canonical_domain_service'},
   })
   let finishRead: (result: ReadAdapterResult<Record<string, unknown>>) => void
   const source = vi.fn(() => new Promise<ReadAdapterResult<Record<string, unknown>>>(resolve => { finishRead = resolve }))
   let saved: BrokerPagingState | null = null
   const persist = async (value: BrokerPagingState) => {
    saved = restoreBrokerPagingState(JSON.parse(JSON.stringify(compactBrokerPagingState(value))))
   }
   let calls = 0
   const read = async (request: Input, options?: {resumeDeadline?: string}) => {
    expect(request.intent).toEqual(knowledge)
    const id = `broker-run-${++calls}`
    const reads = currentBrokerDeadlineReads()!
    const previousToken = options?.resumeDeadline
    const pending = previousToken ? reads.get(previousToken) : undefined
    const token = pending && previousToken ? previousToken : id
    const {records, meta} = await runReadAdapterWithDeadline({timeoutMs: 10, emptyResult: empty, read: source,
     continuation: {token, pending, restarting: Boolean(previousToken && !pending), retain: read => reads.set(token, read)},
    })
    const output = page(id, '', meta.continuation.token)
    output.result.records = records
    output.result.coverage.returned_count = records.length
    output.result.read_adapter_meta = meta
    return output
   }
   const follow = (pageNext = true) => executeBrokerPaging({
    request: req({intent: knowledge, pageNext}), state: saved, read, judge, persist,
   })
   const runToDeadline = async (pageNext = true) => {
    const result = follow(pageNext)
    await vi.advanceTimersByTimeAsync(10)
    return await result
   }
   const expectEmptyFollowUp = (output: Output, fields: Record<string, unknown>) => {
    const facts = {status: 'deadline', waited_ms: 10, cursor_consumed: false, records_delivered_this_page: 0, ...fields}
    expect(output.result.read_adapter_meta?.read_outcome).toMatchObject(facts)
    expect(output.model_view).toMatchObject({
     paging_facts: {more_available: true}, result: {records: [], read_adapter_meta: {read_outcome: facts}},
    })
   }

   await withBrokerDeadlineReads(async () => {
    const first = await runToDeadline(false)
    expect(first.result.read_adapter_meta?.read_outcome?.state).toBeUndefined()
    await vi.advanceTimersByTimeAsync(40)
    for (const [repeatCount, elapsedMs] of [[1, 60], [2, 70]] as const) {
     const next = await runToDeadline()
     expectEmptyFollowUp(next, {state: 'still_running', elapsed_ms: elapsedMs, repeat_count: repeatCount,
      directive: expect.stringMatching(/no new records.*selectors and cursor are unchanged.*page next.*continue/i)})
     expect(next.result.read_adapter_meta?.continuation.token).toBe('broker-run-1')
     expect(saved).toMatchObject({pages: 0, deferred: [{deadline: {token: 'broker-run-1'}}]})
    }
    expect(source).toHaveBeenCalledTimes(1)
   })

   await withBrokerDeadlineReads(async () => {
    const restarted = await runToDeadline()
    expectEmptyFollowUp(restarted, {state: 'restarted', elapsed_ms: 10, restart_required: true, repeat_count: 0,
     directive: expect.stringMatching(/no new records.*restarted.*same selectors.*page next/i)})
    expect(restarted.result.read_adapter_meta?.continuation.token).toBe('broker-run-4')
    expect(saved).toMatchObject({pages: 0, deferred: [{deadline: {token: 'broker-run-4'}}]})
    expect(source).toHaveBeenCalledTimes(2)

    const resumed = follow()
    finishRead!({...empty, records: [{body: 'newly delivered'}]})
    expect((await resumed).result.records).toEqual([{body: 'newly delivered'}])
    expect(saved).toMatchObject({pages: 1, deferred: []})
    expect(source).toHaveBeenCalledTimes(2)
   })
  } finally { vi.useRealTimers() }
 })

 it('persists and resumes the new deadline from an exhausted root without reading twice', async () => {
  const original = {...intent, workspace: {domain: 'current_state', read_mode: 'open_and_new', answer_contract: 'list', count: 25}} as ToolBrokerIntent
  let saved: BrokerPagingState | null = null
  const persist = vi.fn(async (state: BrokerPagingState) => {
   saved = restoreBrokerPagingState(JSON.parse(JSON.stringify(compactBrokerPagingState(state))))
  })
  const choosePage = vi.fn(judge)
  await executeBrokerPaging({
   request: req({intent: original, idempotencyKey: 'root-key'}), state: null,
   read: async () => page('root-run', 'already delivered'), judge: choosePage, persist,
  })
  expect(saved).toMatchObject({rootRunId: 'root-run', version: 1, pages: 1, pending: [], deferred: []})

  const token = 'new-deadline-token'
  const read = vi.fn()
   .mockResolvedValueOnce(deadlinePage('fresh-run', token))
   .mockResolvedValueOnce(page('resumed-run', 'newly delivered'))
  const request = req({intent: {...original, workspace: {...original.workspace!, count: 5}} as ToolBrokerIntent,
   pageNext: true, idempotencyKey: 'next-key'})
  const deadline = await executeBrokerPaging({request, state: saved, read, judge: choosePage, persist})
  expect(read).toHaveBeenCalledTimes(1)
  expect(read).toHaveBeenCalledWith({...request, intent: original, idempotencyKey: 'root-key', pageNext: false})
  expect(choosePage).not.toHaveBeenCalled()
  expect(saved).toMatchObject({rootRunId: 'root-run', version: 2, pages: 1, pending: [],
   deferred: [{kind: 'deferred', intent: original, key: 'root-key', deadline: {token, kind: 'source'}}]})
  expect(deadline.paging).toMatchObject({has_more: true, next_cursor: 'root-run'})
  expect(deadline.model_view).toMatchObject({
   paging_facts: {more_available: true},
   result: {read_adapter_meta: {read_outcome: {status: 'deadline'},
    limitations: expect.arrayContaining(['Call the same read with page next to receive its result.'])}},
  })

  const resumed = await executeBrokerPaging({request, state: saved, read, judge: choosePage, persist})
  expect(read).toHaveBeenCalledTimes(2)
  expect(read).toHaveBeenNthCalledWith(2, expect.objectContaining({intent: original, pageNext: false}), {resumeDeadline: token})
  expect(resumed.result.records).toEqual([{body: 'newly delivered'}])
  expect(saved).toMatchObject({rootRunId: 'root-run', version: 3, pages: 2, deferred: []})
 })

 it.each(['without a deadline token', 'with the old root deadline token'])(
  'returns the ordinary exhausted page when reauthorization responds %s', async response => {
  let saved:BrokerPagingState|null=null;const raw=page('one','previously delivered')
  ;(raw.result as any).read_adapter_meta={query_shape:'fixture',coverage:{has_more:false,complete_for_request:true,predicate_exhausted:true,negative_claims_allowed:true,returned_count:1},limitations:[]}
  await executeBrokerPaging({request:req(),state:null,read:async()=>raw,judge,persist:async s=>{saved=structuredClone(s)}})
  const reauthorized = response === 'without a deadline token'
   ? {...raw, broker_run_id: 'fresh-run'} : deadlinePage('one', 'old-deadline-token')
  const read = vi.fn().mockResolvedValue(reauthorized)
  const persist = vi.fn()
  const output=await executeBrokerPaging({request:req({pageNext:true}),state:saved,read,judge,persist})
  const view=output.model_view as any
  expect(read).toHaveBeenCalledTimes(1)
  expect(persist).not.toHaveBeenCalled()
  expect(output.paging).toMatchObject({read_pages: 0, has_more: false})
  expect(output.paging?.next_cursor).toBeUndefined()
  expect(view.result.records).toEqual([])
  expect(view.paging_notice).toContain('not a fresh no-hit search')
  expect(view.result.read_adapter_meta.query_shape).toBe(reauthorized.result.read_adapter_meta?.query_shape)
  expect(view.result.read_adapter_meta.coverage).toMatchObject({has_more:false,complete_for_request:false,predicate_exhausted:false,negative_claims_allowed:false})
  expect(raw.result.records).toEqual([{body:'previously delivered'}])
 })
 it('never stubs native domains whose existing schema has no paging field',async()=>{
  const native={...intent,workspace:{domain:'calendar',answer_contract:'list',read_mode:'enumeration',question:'Read my calendar'}} as ToolBrokerIntent
  const raw=page('one','full canonical calendar record')
  const output=await executeBrokerPaging({request:req({intent:native,workspaceResultFits:()=>true}),state:null,read:async()=>raw,
    judge:async()=>{throw Error('No selection without a complete access path')},persist:async()=>{}})
  expect((output.model_view as any).result.records).toEqual(raw.result.records)
  expect((output.model_view as any).delivery_scope.short_only_items).toBe(0)
  expect(output.paging?.page_choice_calls).toBe(0)
 })
 it('keeps task paging reachable in the real task run without fabricating a chat thread',async()=>{
  let saved:BrokerPagingState|null=null;const reads:Input[]=[]
  const task={...intent,coverage_goal:'bounded',workspace:{domain:'task',answer_contract:'list',read_mode:'open_enumeration',count:25}} as ToolBrokerIntent
  const read=async(r:Input)=>{reads.push(r);return (r.intent.workspace as any).task_cursor==='task-signed-next'?page('two','second task'):page('one','first task','task-signed-next')}
  const first=await executeBrokerPaging({request:req({surface:'task',chatThreadId:null,intent:task,workspaceResultFits:()=>true}),state:null,read,judge,persist:async s=>{saved=structuredClone(s)}})
  expect(first.paging?.has_more).toBe(true);expect(saved).toMatchObject({surface:'task',thread:''})
  const next=await executeBrokerPaging({request:req({surface:'task',chatThreadId:null,intent:task,pageNext:true,workspaceResultFits:()=>true}),state:saved,read,judge,persist:async()=>{}})
  expect(next.result.records).toEqual([{body:'second task'}]);expect(reads.every(r=>!r.chatThreadId)).toBe(true)
  expect(brokerPagingQuery(task,'task')).not.toBe(brokerPagingQuery(task,'chat'))
 })
 it('keeps only matching activity beyond the joined pages in the remainder', async () => {
  const native = { ...intent, workspace: { domain: 'activity', read_mode: 'recents', answer_contract: 'list', name: 'Example', count: 1 } } as ToolBrokerIntent
  const pages = [0, 1].map(index => {
   const row = page('row' + index, String(index), index ? null : 'more')
   row.result.read_adapter_meta = { query_shape: 'activity.recents', continuation: row.result.continuation,
    coverage: { ...row.result.coverage, examined_count: 1320, total_count: 2, shown_before: index, omitted_count: 1 - index },
   } as any
   return row
  })
  const output = await executeBrokerPaging({ request: req({ intent: native, workspaceResultFits: () => true }),
   state: null, read: async () => pages.shift()!, judge, persist: async () => {} })
  expect(output.result.coverage).toMatchObject({ returned_count: 2, examined_count: 1320, omitted_count: 0, has_more: false })
 })
 it('counts a calendar window over all its pages, although each page counts only itself and what follows',async()=>{
  const native={...intent,workspace:{domain:'calendar',answer_contract:'list',read_mode:'range'}} as ToolBrokerIntent
  const at=(id:string,examined:number,token?:string)=>{const raw=page(id,id,token);raw.result.coverage={...raw.result.coverage,returned_count:1,examined_count:examined,has_more:Boolean(token)}
   ;(raw.result as any).read_adapter_meta={query_shape:'calendar.range_search',limitations:[],coverage:{...raw.result.coverage},continuation:{supported:true,token:token ?? null}};return raw}
  const pages=[at('one',3,'t1'),at('two',2,'t2'),at('three',1)]
  const output=await executeBrokerPaging({request:req({intent:native,workspaceResultFits:()=>true}),state:null,read:async()=>pages.shift()!,judge,persist:async()=>{}})
  expect(output.result.records).toHaveLength(3)
  expect(output.result.coverage).toMatchObject({returned_count:3,examined_count:3,omitted_count:0,has_more:false})
  expect(output.result.read_adapter_meta!.coverage).toMatchObject({returned_count:3,examined_count:3})
 })
 it.each([['email','email.sender_recency'],['note','note.recency'],['task','task.due_scan']])('keeps the total of the first page when it joins pages of %s that count what is left',async(domain,query_shape)=>{
  const native={...intent,workspace:{domain,answer_contract:'list',read_mode:'list'}} as ToolBrokerIntent
  const at=(id:string,rows:number,left:number,token?:string)=>{const raw=page(id,id,token);raw.result.records=Array.from({length:rows},(_,n)=>({body:id+n}))
   raw.result.coverage={...raw.result.coverage,returned_count:rows,examined_count:left,has_more:Boolean(token)}
   ;(raw.result as any).read_adapter_meta={query_shape,limitations:[],coverage:{...raw.result.coverage},continuation:{supported:true,token:token ?? null}};return raw}
  const read=async(pages:ReturnType<typeof at>[])=>(await executeBrokerPaging({request:req({intent:native,workspaceResultFits:()=>true}),state:null,read:async()=>pages.shift()!,judge,persist:async()=>{}})).result.coverage
  // 10 shown of 32, then 22 were left: the whole is 32 and never 22.
  expect(await read([at('one',10,32,'t1'),at('two',10,22,'t2'),at('three',12,12)])).toMatchObject({returned_count:32,examined_count:32,omitted_count:0})
  // A reader that counts only its own page gives no more than what was delivered.
  expect(await read([at('one',10,10,'t1'),at('two',5,5)])).toMatchObject({returned_count:15,examined_count:15})
 })
 it('counts what was shown before a joined reading from its first page',async()=>{
  const {mailMarkdown}=await import('../ai-employees/canonical/runtime/mailMarkdown')
  const native={...intent,workspace:{domain:'email',answer_contract:'list',read_mode:'list'}} as ToolBrokerIntent
  const at=(id:string,rows:number,left:number,before:number,token?:string)=>{const raw=page(id,id,token);raw.result.records=Array.from({length:rows},(_,n)=>({ref:'email_message:'+id+n,subject:id+n}))
   raw.result.coverage={...raw.result.coverage,returned_count:rows,examined_count:left,has_more:Boolean(token)}
   ;(raw.result as any).read_adapter_meta={query_shape:'email.sender_recency',limitations:[],coverage:{...raw.result.coverage,...(before?{shown_before:before}:{})},continuation:{supported:true,token:token ?? null}};return raw}
  const read=async(pages:ReturnType<typeof at>[])=>(await executeBrokerPaging({request:req({intent:native,workspaceResultFits:()=>true}),state:null,read:async()=>pages.shift()!,judge,persist:async()=>{}})).result
  // 14 were shown by an earlier read. This one joins 10 and 3 of the 13 that were left.
  const later=await read([at('one',10,13,14,'t1'),at('two',3,3,24)])
  expect(later.read_adapter_meta!.coverage).toMatchObject({returned_count:13,examined_count:13,shown_before:14})
  expect(mailMarkdown(later as never,undefined,true)).toContain('27 of 27 matching mails shown, 13 of them on this page · no further page')
  // A first reading shows nothing before its own pages.
  const start=await read([at('one',10,13,0,'t1'),at('two',3,3,10)])
  expect(mailMarkdown(start as never)).toContain('13 of 13 matching mails shown · no further page')
 })
 it('unsupported source remainder is explicit but never advertises a reachable next page',async()=>{
  let saved:BrokerPagingState|null=null;const raw=page('one','partial source');raw.result.coverage.has_more=true
  const first=await executeBrokerPaging({request:req(),state:null,read:async()=>raw,judge,persist:async s=>{saved=structuredClone(s)}})
  expect((first.model_view as any).paging_facts).toMatchObject({more_available:false,source_scope_incomplete:true})
  expect(first.paging?.has_more).toBe(true)
  const next=await executeBrokerPaging({request:req({pageNext:true}),state:saved,read:async()=>raw,judge,persist:async()=>{}})
  expect((next.model_view as any).paging_facts).toMatchObject({more_available:false,source_scope_incomplete:true})
 })
 it('keeps the declared bounded TASK open-enumeration first page while retaining next',async()=>{
  let reads=0
  const task={...intent,coverage_goal:'bounded',workspace:{domain:'task',answer_contract:'list',read_mode:'open_enumeration',count:25}} as ToolBrokerIntent
  const output=await executeBrokerPaging({request:req({intent:task,workspaceResultFits:()=>true}),state:null,read:async()=>{reads++;return page('task','task one','task-next')},judge,persist:async()=>{}})
  expect(reads).toBe(1);expect(output.paging?.has_more).toBe(true)
 })
 it('starts changed queries at page one and propagates canonical revision refusals unchanged',async()=>{
  let saved:BrokerPagingState|null=null
  await executeBrokerPaging({request:req(),state:null,read:async()=>page('one','body','original-signed-token'),judge,persist:async s=>{saved=structuredClone(s)}})
  const seen:Input[]=[]
  await executeBrokerPaging({request:req({pageNext:true,intent:{...intent,workspace:{...intent.workspace!,record_ref:'chat_thread:new'}} as ToolBrokerIntent}),state:saved,read:async r=>{seen.push(r);return page('new','new query')},judge,persist:async()=>{}})
  expect((seen[0]!.intent.workspace as any).continuation_token).toBeUndefined()
  const stale=Object.assign(Error('The data changed; restart this read.'),{reason:'revision_changed'})
  await expect(executeBrokerPaging({request:req({pageNext:true}),state:saved,read:async r=>{expect((r.intent.workspace as any).continuation_token).toBe('original-signed-token');throw stale},judge,persist:async()=>{}})).rejects.toBe(stale)
 })

 it.each(['source', 'deferred'])('reauthorizes a stale %s knowledge page without advancing the checkpoint', async kind => {
  const knowledge = {...intent,workspace:{domain:'knowledge',answer_contract:'list',read_mode:'search',question:'match'}} as ToolBrokerIntent
  let saved: BrokerPagingState | null = null
  const first = page('first','previous record','knowledge-next')
  const prefetched = page('second','prefetched record')
  const initial = await executeBrokerPaging({
   request:req({intent:knowledge,
    workspaceResultFits:kind === 'deferred' ? output => output.result.records.length <= 1 : undefined}),
   state:null,judge,
   read:async request => request.intent.workspace?.domain === 'knowledge' && request.intent.workspace.knowledge_cursor ? prefetched : first,
   persist:async state => {saved=restoreBrokerPagingState(JSON.parse(JSON.stringify(compactBrokerPagingState(state))))},
  })
  expect(saved).toMatchObject(kind === 'deferred'
   ? {deferred:[{kind,runId:'second',intent:{workspace:{knowledge_cursor:'knowledge-next'}}}]}
   : {pending:[{kind,intent:{workspace:{knowledge_cursor:'knowledge-next'}}}]})
  const firstDelivery = structuredClone(initial)
  const reauthorized = page('current','current first-page record','current-next')
  const calls: Input[] = []
  const deny = new ToolBrokerError({code:'AUTHORIZATION_DENIED',message:'Source access was revoked.',retryable:false})
  const stale = staleRevision('knowledge_cursor')
  const resume = (rootError?: ToolBrokerError, selectors = knowledge) => executeBrokerPaging({
   request:req({intent:selectors,pageNext:true,agentSessionRunId:'new-turn'}),state:saved,judge,
   read:async request => {
    calls.push(request)
    if (request.intent.workspace?.domain === 'knowledge' && request.intent.workspace.knowledge_cursor) throw stale
    if (rootError) throw rootError
    return reauthorized
   },
   persist:async () => {throw Error('Stale knowledge state must not advance')},
  })
  const output = await resume()
  expect(calls.map(call => call.intent.workspace)).toEqual([
   {...knowledge.workspace,knowledge_cursor:'knowledge-next'},knowledge.workspace,
  ])
  expect(calls[1]).toMatchObject({agentSessionRunId:'new-turn',pageNext:false})
  expect(calls[1]?.idempotencyKey).not.toBe('root')
  expect(output.result).toMatchObject({status:'partial',records:[],provenance:{source_refs:[]},
   coverage:{returned_count:0,has_more:true,negative_claims_allowed:false},
   continuation:{supported:false,token:null}})
  expect(output.model_view).toMatchObject({result:{records:[]},
   paging_notice:expect.stringContaining('Restart the same read from the first page'),
   paging_facts:{pages_read:0,more_available:false,source_scope_incomplete:true}})
  expect(output.paging).toMatchObject({has_more:true,read_pages:0})
  expect(output.paging?.next_cursor).toBeUndefined()
  expect(initial).toEqual(firstDelivery)
  expect(initial.result.records).toEqual([{body:'previous record'}])
  await expect(resume(deny)).rejects.toBe(deny)
  calls.length = 0
  const explicit = {...knowledge,workspace:{...knowledge.workspace,knowledge_cursor:'explicit-cursor'}} as ToolBrokerIntent
  await expect(resume(undefined, explicit)).rejects.toBe(stale)
  expect(calls).toHaveLength(1)
 })

 it.each([false,true])('restarts stale mail from page one and reports the retained count when available (legacy state: %s)', async legacy => {
  const email = {...intent,workspace:{domain:'email',answer_contract:'list',read_mode:'list'}} as ToolBrokerIntent
  let saved: BrokerPagingState | null = null
  const first = page('old-root','first old record','mail-next')
  first.result.records.push({body:'second old record'})
  await executeBrokerPaging({request:req({intent:email}),state:null,read:async () => first,judge,
   persist:async state => {
    const stored = JSON.parse(JSON.stringify(compactBrokerPagingState(state)))
    expect(stored.emailDeliveredCount).toBe(2)
    if (legacy) delete stored.emailDeliveredCount
    saved=restoreBrokerPagingState(stored)
   },
  })
  const calls: Input[] = []
  const output = await executeBrokerPaging({request:req({intent:email,pageNext:true,agentSessionRunId:'new-turn'}),state:saved,judge,
   read:async request => {
    calls.push(request)
    if (request.intent.workspace?.domain === 'email' && request.intent.workspace.email_cursor) throw staleRevision('email_cursor')
    return page('new-root','new first page','new-next')
   },
   persist:async state => {
    expect(state).toMatchObject({rootRunId:'new-root',rootTask:{key:calls[1]?.idempotencyKey},version:1,emailDeliveredCount:1})
   },
  })
  expect(calls.map(call => call.intent.workspace)).toEqual([{...email.workspace,email_cursor:'mail-next'},email.workspace])
  expect(output.result.records).toEqual([{body:'new first page'}])
  expect(output.paging?.next_cursor).toBe('new-root')
  expect(output.model_view).toMatchObject({result:{warnings:[{message:expect.stringContaining(
   legacy ? 'The number of previously delivered records is unavailable' : '2 records had already been delivered',
  )}]}})
  expect(output.result.warnings[0]?.message).toContain('restarted from the first page')
 })
 it('goes on behind the mails already delivered instead of starting a changed list again', async () => {
  const email = {...intent,workspace:{domain:'email',answer_contract:'list',read_mode:'list',topic_terms:['invoice']}} as ToolBrokerIntent
  const mail = (id:string,refs:string[],next:string|null=null) => {
   const output = page(id,'',next)
   output.result.records = refs.map(ref => ({ref:'email_message:'+ref}))
   return output
  }
  let saved: BrokerPagingState | null = null
  const persist = async (state:BrokerPagingState) => {saved = restoreBrokerPagingState(JSON.parse(JSON.stringify(compactBrokerPagingState(state))))}
  const calls: Input[] = []
  const run = (output:Output,pageNext = true,extra:Partial<Input> = {}) => executeBrokerPaging({request:req({intent:email,pageNext,...extra}),state:saved,judge,persist,
   read:async request => {calls.push(request);return output}})
  await run(mail('root',['a','b'],'two'),false)
  expect(calls[0]!.deliveredMail).toBeUndefined()
  await run(mail('second',['c'],'three'))
  await run(mail('third',['d']))
  expect(calls.map(call => (call.intent.workspace as any).email_cursor)).toEqual([undefined,'two','three'])
  expect(calls.map(call => call.deliveredMail && [...call.deliveredMail])).toEqual([undefined,
   ['a','b'].map(ref => deliveredMailKey({ref:'email_message:'+ref})),['a','b','c'].map(ref => deliveredMailKey({ref:'email_message:'+ref}))])
  expect(saved!.emailDelivered).toHaveLength(32)
 })
 it('remembers the conversations of chat search and recency, but not the messages of a transcript', async () => {
  const states: Array<string | undefined> = []
  for (const read_mode of ['topic_search','thread_recency','transcript']) {
   const chat = {...intent,workspace:{domain:'chat',answer_contract:'research',read_mode,question:'release'}} as ToolBrokerIntent
   const output = page('root','','two')
   output.result.records = [{ref:'chat_thread:a'}]
   await executeBrokerPaging({request:req({intent:chat}),state:null,judge,read:async () => output,persist:async state => {states.push(state.emailDelivered)}})
  }
  expect(states).toEqual([deliveredMailKey({ref:'chat_thread:a'}),deliveredMailKey({ref:'chat_thread:a'}),undefined])
 })
 it('reads a mail page again when it was put aside for its size, and does not count it as delivered', async () => {
  const email = {...intent,workspace:{domain:'email',answer_contract:'list',read_mode:'list',participants:[{name:'Example',role:'any'}]}} as ToolBrokerIntent
  const mail = (id:string,ref:string,next:string|null) => {
   const output = page(id,'',next)
   output.result.records = [{ref:'email_message:'+ref}]
   return output
  }
  let saved: BrokerPagingState | null = null
  const calls: Input[] = []
  const run = (pageNext:boolean) => executeBrokerPaging({request:req({intent:email,pageNext,workspaceResultFits:output => output.result.records.length < 2}),state:saved,judge,
   persist:async state => {saved = restoreBrokerPagingState(JSON.parse(JSON.stringify(compactBrokerPagingState(state))))},
   read:async request => {
    calls.push(request)
    return (request.intent.workspace as any).email_cursor ? mail('second','b',null) : mail('root','a','two')
   }})
  const first = await run(false)
  expect(first.result.records).toEqual([{ref:'email_message:a'}])
  expect(saved).toMatchObject({deferred:[],pending:[{kind:'source'}],emailDelivered:deliveredMailKey({ref:'email_message:a'})})
  const second = await run(true)
  expect(second.result.records).toEqual([{ref:'email_message:b'}])
  expect(second.paging?.has_more).toBe(false)
  expect([...calls.at(-1)!.deliveredMail!]).toEqual([deliveredMailKey({ref:'email_message:a'})])
 })
 it('keeps the signed position when the delivered mails no longer fit the paging state', async () => {
  const email = {...intent,workspace:{domain:'email',answer_contract:'list',read_mode:'list'}} as ToolBrokerIntent
  const output = page('root','','two')
  output.result.records = [{ref:'email_message:a'}]
  const states: Array<string | undefined> = []
  const result = await executeBrokerPaging({request:req({intent:email}),state:null,judge,read:async () => output,persist:async state => {
   states.push(state.emailDelivered)
   if (state.emailDelivered) throw new ToolBrokerError({code:'PARTIAL_RESULT',error_class:BROKER_PAGING_STATE_TOO_LARGE,message:'too large',retryable:false})
  }})
  expect(states).toEqual([deliveredMailKey({ref:'email_message:a'}),undefined])
  expect(result.paging?.next_cursor).toBe('root')
 })
 it('offers one open_and_new part continuation with the selectors page next needs', async () => {
  const open: ToolBrokerIntent = {...intent,workspace:{domain:'current_state',read_mode:'open_and_new',answer_contract:'list',count:25}}
  const token = 'current-state:sealed-part-position'
  const partContinue = {domain:'current_state',read_mode:'open_and_new',answer_contract:'list',
   date_range:{from:'2026-12-01T00:00:00+01:00'},continuation_token:token}
  const first = page('root-run','',null)
  first.result.records = [{since:'2026-12-01T00:00:00+01:00',as_of:'2026-12-02T00:00:00+01:00',
   waited_on_you:{returned_count:31,total_count:56,complete:false,continue:partContinue}}]
  first.result.coverage = {has_more:true,status:'partial',returned_count:1,examined_count:1,
   predicate_exhausted:false,negative_claims_allowed:false,complete_for_request:false}
  first.result.read_adapter_meta = {continuation:{supported:true,token},
   coverage:first.result.coverage} as any
  const calls: Input[] = []
  let state: BrokerPagingState | null = null
  const run = (pageNext: boolean) => executeBrokerPaging({
   request:req({intent:open,pageNext}),state,judge,
   read:async request => {
    calls.push(request)
    return request.pageNext ? page('part-run','second part page') : first
   },
   persist:async next => {state = restoreBrokerPagingState(JSON.parse(JSON.stringify(compactBrokerPagingState(next))))},
  })
  const root = await run(false)
  expect(root.paging).toMatchObject({has_more:true,next_cursor:'root-run'})
  expect(state).toMatchObject({pending:[{kind:'source',intent:{workspace:partContinue}}]})
  await run(true)
  expect(calls[1]!.intent.workspace).toEqual(partContinue)
 })
 it('publishes the counts once in the reading and keeps only has_more on each page', async () => {
  const chat: ToolBrokerIntent = {...intent,workspace:{domain:'chat',answer_contract:'list',read_mode:'transcript',record_ref:'chat_thread:source',count:30}}
  const reading = () => {
   let state: BrokerPagingState | null = null
   const run = async (first: Output, second: Output) => await executeBrokerPaging({
    request:req({intent:chat,dataQueryAll:true,workspaceResultFits:()=>true}),state,judge,
    read:async request => request.intent.workspace?.continuation_token === 'next' ? second : first,
    persist:async next => {state = next},
   })
   return run
  }
  const completeFirst = page('one','a','next')
  completeFirst.result.coverage = {has_more:true,status:'partial',returned_count:1,examined_count:3,
   predicate_exhausted:false,negative_claims_allowed:false,complete_for_request:false}
  const completeSecond = page('two','b')
  completeSecond.result.coverage = {has_more:false,status:'success',returned_count:1,examined_count:3,
   predicate_exhausted:true,negative_claims_allowed:true,complete_for_request:true}
  const combined = await reading()(completeFirst, completeSecond)
  expect(combined.result.coverage).toMatchObject({returned_count:2,omitted_count:1,complete_for_request:true,
   predicate_exhausted:true,negative_claims_allowed:true,status:'success'})
  expect(combined.result.page_metadata).toMatchObject([
   {record_count:1,coverage:{has_more:true}},
   {record_count:1,coverage:{has_more:false}},
  ])
  expect(combined.result.page_metadata?.every(page => {
   const coverage = page.coverage as Record<string, unknown>
   return !('examined_count' in coverage) && !('returned_count' in coverage) && !('omitted_count' in coverage)
  })).toBe(true)

  const excerptFirst = page('one','a','next')
  excerptFirst.result.coverage = {has_more:true,status:'partial',returned_count:1,examined_count:3,
   predicate_exhausted:false,negative_claims_allowed:false,complete_for_request:false}
  const excerptLast = page('two','b')
  excerptLast.result.coverage = {has_more:false,status:'partial',returned_count:1,examined_count:3,
   predicate_exhausted:false,negative_claims_allowed:false,complete_for_request:false}
  const withheld = await reading()(excerptFirst, excerptLast)
  expect(withheld.result.coverage).toMatchObject({complete_for_request:false,predicate_exhausted:false,
   negative_claims_allowed:false,status:'partial'})
  expect(withheld.result.page_metadata).toMatchObject([
   {coverage:{has_more:true}},
   {coverage:{has_more:false}},
  ])
 })
 it('uses the count a walked reader declared for its page instead of examined minus page', async () => {
  const actions = page('root','a',null)
  actions.result.coverage = {has_more:false,status:'success',returned_count:25,examined_count:1979,
   omitted_count:1954,predicate_exhausted:false,negative_claims_allowed:false,complete_for_request:false}
  actions.result.read_adapter_meta = {query_shape:'my_background_work.actions',
   coverage:{...actions.result.coverage, omitted_count:1929}} as any
  const output = await executeBrokerPaging({
   request:req({intent:{...intent,workspace:{domain:'my_background_work',answer_contract:'list',read_mode:'actions',count:25}} as any}),
   state:null,judge,read:async()=>actions,persist:async()=>{}})
  expect(output.result.coverage.omitted_count).toBe(1929)
  expect(output.result.read_adapter_meta?.coverage.omitted_count).toBe(1929)
 })
 it('names the background object page position per page and carries exactly one envelope summary', async () => {
  const background: ToolBrokerIntent = {...intent,workspace:{domain:'my_background_work',answer_contract:'list',read_mode:'objects',count:10} as any}
  const line=(page:number,offset:number)=>`Enumeration page ${page} of 3, offset ${offset}, 10 of 30 references examined on this page, ${offset+10} examined so far; 10 readable objects delivered on this page.`
  const enumerationPage=(id:string,next:string|null,pageNo:number,offset:number):Output=>{
    const output=page(id,`body-${pageNo}`,next)
    output.result.records=Array.from({length:10},(_,index)=>({ref:`task:${String(pageNo*100+index).padStart(8,'0')}`}))
    output.result.coverage={has_more:!!next,status:next?'partial':'success',returned_count:10,examined_count:10,
      total_count:30,predicate_exhausted:!next,negative_claims_allowed:!next,complete_for_request:!next} as any
    output.result.read_adapter_meta={query_shape:'my_background_work.objects',coverage:output.result.coverage,
      limitations:[line(pageNo,offset)]} as any
    output.result.warnings=[]
    return output
  }
  const pages=[enumerationPage('one','p2',1,0),enumerationPage('two','p3',2,10),enumerationPage('three',null,3,20)]
  let state:BrokerPagingState|null=null
  const read=async (request:Input)=>{const token=(request.intent.workspace as any)?.continuation_token
    return token==='p2'?pages[1]!:token==='p3'?pages[2]!:pages[0]!}
  const output=await executeBrokerPaging({request:req({intent:background,workspaceResultFits:()=>true}),state:null,read,
    judge:async()=>({status:'completed',answers:{}}),persist:async next=>{state=structuredClone(next)}})
  expect(output.result.records).toHaveLength(30)
  expect(output.result.page_metadata).toHaveLength(3)
  const limitations=output.result.read_adapter_meta?.limitations ?? []
  expect(limitations.filter(message=>message.startsWith('Enumeration summary:'))).toHaveLength(1)
  expect(limitations.find(message=>message.startsWith('Enumeration summary:')))
    .toContain('30 readable objects delivered from 30 handled references; 30 of 30 references examined in 3 pages')
  expect(limitations.some(message=>message.startsWith('Enumeration page '))).toBe(false)
  expect(output.result.page_metadata?.map(metadata=>metadata.read_adapter_meta?.limitations?.[0]))
    .toEqual([line(1,0),line(2,10),line(3,20)])
 })
})

it('derives stable paging keys for a retried tool step instead of creating fresh Broker runs', async () => {
  const run = async () => {
    const keys: string[] = []
    await executeBrokerPaging({
      request: req({ idempotencyKey: undefined as never, workspaceResultFits: output => output.result.records.length <= 1 }),
      state: null,
      read: async request => {
        keys.push(request.idempotencyKey!)
        return (request.intent.workspace as any).continuation_token === 'signed-next'
          ? page('two', 'second full body')
          : page('one', 'first full body', 'signed-next')
      },
      judge,
      persist: async () => {},
    })
    return keys
  }
  const first = await run()
  const retry = await run()
  expect(first).toHaveLength(2)
  expect(retry).toEqual(first)
})

it('stops after the latest resolved inbound header and preserves its next source page', async () => {
 const sender = { ...intent, workspace: { domain:'email', answer_contract:'fact', read_mode:'list',
    order_by:'newest_first', direction:'inbound', participants:[{role:'sender',name:'Alex'}],count:1 } } as ToolBrokerIntent
 let pageNumber = 0
 const read = vi.fn(async () => {
  pageNumber++
  const ref = 'email_message:' + (pageNumber === 1 ? 'latest' : 'older')
  const token = pageNumber === 1 ? 'older-page' : null
  const output = page(ref, 'subject', token)
  output.result.records = [{ ref, direction:'inbound' }]
  output.result.read_adapter_meta = { query_shape:'email.sender_recency',source_refs:[ref],limitations:[],
    continuation: { supported:true, token }, coverage:output.result.coverage, answerability: {
      resolution:{outcome:'unambiguous'},answerability:'USEFUL_PARTIAL' } } as any
  return output
 })
 let state: BrokerPagingState | null = null
 const run = (pageNext: boolean) => executeBrokerPaging({ request:req({intent:sender,pageNext,workspaceResultFits:()=>true}),
   state, read, judge, persist:async next => {state=next} })
 const first = await run(false)
 expect(first.result.records).toEqual([{ref:'email_message:latest',direction:'inbound'}])
 expect(first.paging?.has_more).toBe(true)
 expect(read).toHaveBeenCalledOnce()
 const next = await run(true)
 expect(next.result.records).toEqual([{ref:'email_message:older',direction:'inbound'}])
 expect(read).toHaveBeenCalledTimes(2)
})

describe('one latest inbound original and independent older messages', () => {
  const sender: ToolBrokerIntent = { ...intent, workspace: { domain: 'email', answer_contract: 'fact',
    read_mode: 'list', order_by: 'newest_first', direction: 'inbound', count: 1,
    participants: [{ role: 'sender', name: 'Alex' }], include_latest_body: true } }
  const token = (shape: string) => sealReadCursor({ adapter: 'email', shape,
    scope: { tenantId: 'tenant', actorId: 'actor' }, binding: 'same-query', position: { origin: null } })
  const older = token('email.sender_recency')
  const ref = 'email_message:latest'
  const original = () => {
    const output = page(ref, 'subject', older)
    output.result.records = [{ ref, direction: 'inbound', latest_message_detail: {
      records: [{ ref, body_preview: 'A😊', body_chars: 2, body_total_chars: 2,
        has_more_body: false, body_truncated: false }],
      provenance: { source_refs: [ref] },
      read_adapter_meta: { source_refs: [ref], query_shape: 'email.message_detail',
        coverage: { complete_for_request: true, has_more: false }, continuation: { token: null } },
    } }]
    output.result.read_adapter_meta = { query_shape: 'email.sender_recency', source_refs: [ref],
      limitations: ['An inactive mailbox is outside the read.'], coverage: output.result.coverage,
      continuation: { supported: true, token: older }, answerability: {
        resolution: { outcome: 'unambiguous' }, answerability: 'USEFUL_PARTIAL' } } as any
    return output
  }

  it('keeps the complete original and reads the older metadata only on an explicit continuation', async () => {
    const first = original()
    const previous = original()
    const previousRef = 'email_message:older'
    const further = sealReadCursor({ adapter: 'email', shape: 'email.sender_recency',
      scope: { tenantId: 'tenant', actorId: 'actor' }, binding: 'same-query', position: { origin: 'older' } })
    previous.broker_run_id = previousRef
    previous.result.records = [{ ref: previousRef, direction: 'inbound' }]
    previous.result.provenance.source_refs = [previousRef]
    previous.result.read_adapter_meta!.source_refs = [previousRef]
    previous.result.read_adapter_meta!.continuation.token = further
    const read = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(previous)
    let state: BrokerPagingState | null = null
    const run = (pageNext: boolean) => executeBrokerPaging({
      request: req({ intent: sender, pageNext, workspaceResultFits: () => true }),
      state, read, judge, persist: async next => { state = next },
    })
    const direct = await run(false)
    expect(read).toHaveBeenCalledOnce()
    expect(direct.result.records).toEqual(first.result.records)
    expect(direct.result.read_adapter_meta?.limitations).toContain('An inactive mailbox is outside the read.')
    expect(direct.paging?.has_more).toBe(true)
    const next = await run(true)
    expect(read).toHaveBeenCalledTimes(2)
    expect(read.mock.calls[1]![0].intent.workspace).toMatchObject({ email_cursor: older })
    expect(read.mock.calls[1]![0].intent.workspace).not.toHaveProperty('include_latest_body')
    expect(next.result.records).toEqual(previous.result.records)
    expect(next.paging?.has_more).toBe(true)
  })

  it.each(['ambiguous', 'missing', 'wrong source', 'truncated', 'different length', 'partial', 'body cursor', 'exhaustive'])(
    'does not use the bounded-original shortcut for %s', async mode => {
      const first = original()
      const header = first.result.records[0] as any
      const detail = header.latest_message_detail
      if (mode === 'ambiguous') (first.result.read_adapter_meta as any).answerability.resolution.outcome = 'ambiguous'
      if (mode === 'missing') delete header.latest_message_detail
      if (mode === 'wrong source') detail.provenance.source_refs = ['email_message:different']
      if (mode === 'truncated') detail.records[0].body_truncated = true
      if (mode === 'different length') detail.records[0].body_preview = 'A'
      if (mode === 'partial') detail.read_adapter_meta.coverage.complete_for_request = false
      if (mode === 'body cursor') detail.read_adapter_meta.continuation.token = token('email.message_detail')
      const read = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(page('older', 'Older metadata'))
      const request = req({ intent: mode === 'exhaustive' ? { ...sender, coverage_goal: 'exhaustive' } : sender,
        workspaceResultFits: output => output.result.records.length <= 1 })
      const response = await executeBrokerPaging({ request, state: null, read, judge, persist: async () => {} })
      expect(read).toHaveBeenCalledTimes(2)
      expect(response.paging?.has_more).toBe(true)
      if (mode === 'body cursor') expect(brokerPagingContentTasks(sender, first)[0]?.intent.workspace)
        .toMatchObject({ read_mode: 'detail', record_ref: ref, email_cursor: detail.read_adapter_meta.continuation.token })
    })
})

it('keeps retries on their source page and resumes the deferred page without attributing checkpoint work to it', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const directory = await mkdtemp(tmpdir() + '/sara-broker-read-')
  vi.resetModules()
  vi.stubEnv('LOGOLYTICS_ROOT', directory)
  try {
    const { summarizeLogolyticsChatTurn, currentChatRead, withChatRead } = await import('../observability/logolytics')
    const { executeBrokerPaging } = await import('./ToolBrokerPaging')
    const { readFilledPage } = await import('../services/read-adapters/knowledgeFirstPage')
    const emptyResult = buildReadAdapterResult<Record<string, unknown>>({
      records: [], sourceRefs: [], examinedCount: 0, hasMore: false, predicateExhausted: false,
      negativeClaimsAllowed: false, authority: { entity: 'atomic_unit', source_of_truth: 'atomic_unit',
        tenant_scoped: true, read_path: 'canonical_domain_service' },
      queryShape: 'knowledge.deadline_unserved', answerContract: 'list',
    })
    let checkpoint: BrokerPagingState | null = null
    const observed: ReturnType<typeof currentChatRead>[] = []
    const run = (readId: string) => withChatRead({ readId, attempt: 1 }, () => executeBrokerPaging({
      request: req({ pageNext: !!checkpoint, workspaceResultFits: output => output.result.records.length <= 1 }),
      state: checkpoint, judge,
      read: async request => {
        if (request.intent.workspace?.domain === 'chat' && request.intent.workspace.continuation_token) {
          observed.push(currentChatRead())
          return page('second', 'two')
        }
        await readFilledPage({ timeoutMs: 1000, emptyResult, continuation: { token: 'private', retain: vi.fn() },
          readAt: vi.fn(), read: async () => {
            observed.push(currentChatRead())
            return observed.length === 1 ? { ...emptyResult, meta: { ...emptyResult.meta,
              read_outcome: { status: 'deadline', retryable: true } } } : { ...emptyResult, records: [{}] }
          } })
        return page('first', 'one', 'signed-next')
      },
      persist: async state => {
        expect(currentChatRead()).toEqual({ readId, attempt: 1 })
        checkpoint = structuredClone(state)
      },
    }))
    await summarizeLogolyticsChatTurn({ tenantId: '00000000-0000-4000-8000-000000000001',
      turnId: '00000000-0000-4000-8000-000000000002', workerBuild: 'test', claimReceivedAtMs: 1, queueMs: 0 }, async () => {
      await run('direct')
      await run('next')
      expect(currentChatRead()).toBeUndefined()
    })
    expect(observed).toEqual([
      { readId: 'direct', page: 1, attempt: 1 }, { readId: 'direct', page: 1, attempt: 2 },
      { readId: 'direct', page: 2, attempt: 1 }, { readId: 'next', page: 2, attempt: 1 },
    ])
  } finally {
    vi.unstubAllEnvs()
    vi.resetModules()
    await rm(directory, { recursive: true, force: true })
  }
})
