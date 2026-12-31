import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { memoryWriteSourceKey, memoryWriteJudgmentPolicy, skippedMemoryWriteJudgment } from './MemoryWriteJudgment'
import { MemoryWriteRejudgmentExecutor, enqueueMemoryWriteRejudgment } from './MemoryWriteRejudgment'
import { ownerForeignSegments } from './OwnerMessageSegments'
const ports = vi.hoisted(() => ({ native: vi.fn(), read: vi.fn(), prepare: vi.fn(), retract: vi.fn(),
  assessment:vi.fn(), context: vi.fn(), complete: vi.fn(), fail: vi.fn(), ensure: vi.fn(), lease: vi.fn(), release: vi.fn(), health: vi.fn() }))
vi.mock('../JevOutageState', () => ({readJevOutageState:ports.health}))
vi.mock('../../ai-runtime/gateway/AIModelGateway', () => ({ AIModelGateway: class { evaluateNativeIntent = ports.native } }))
vi.mock('./KnowledgeRetractionService', () => ({ KnowledgeRetractionService: class {
  readReceiptUnit = ports.read; prepare = ports.prepare; retractAfterMemoryWriteJudgment = ports.retract
} }))
vi.mock('../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService', () => ({ readSourceContext: ports.context }))
vi.mock('./MemoryWriteJudgmentAssessment',()=>({recordMemoryWriteJudgmentState:ports.assessment}))
vi.mock('../prepared-work/PreparedWorkLedgerService', () => ({
  MEMORY_WRITE_REJUDGMENT_VERSION: 'memory-write-rejudgment.v1',
  PreparedWorkLedgerService: class {
  releaseUnstartedClaim = ports.release; extendLease = ports.lease; hasActiveLease = ports.lease; complete = ports.complete; fail = ports.fail; ensure = ports.ensure
} }))
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`
const tenantId=id(1), userId=id(2), unitId=id(3), msgId=id(4), threadId=id(5), turnId=id(6), runId=id(7)
const text='Ich verwende das Beispielsystem.', value='Der Sprecher verwendet das Beispielsystem.'
const input={tenantId,userId,threadId,turnId,runId,sourceMessageId:msgId,currentMessage:text,currentOwnerMessage:text,
 sourceQuote:text,sourceStart:0,sourceEnd:text.length,entryValue:value,subject:{type:'person',name:'TEST Bezug'}}
const lease={tenantId,preparedJobId:id(8),workerId:'TEST worker',leaseGeneration:1}
const completed=(verdict:'withdraw'|'foreign'|'speaker_only'|'accepted')=>({status:'completed',answers:{
 withdraw:{type:'noul',noul:verdict==='withdraw'?0.99:0.01},foreign:{type:'noul',noul:verdict==='foreign'?0.99:0.01},
 statement_person:{type:'choice',choice:verdict==='speaker_only'?'speaker_only':'named_person',confidence:0.99}}})
function fixture(source: Parameters<typeof skippedMemoryWriteJudgment>[0] = input, readSender = () => ({}),
 deferredOwnerWrite = false) {
 const initial = skippedMemoryWriteJudgment(source, deferredOwnerWrite ? 'deferred' : 'billing')
 const policy = memoryWriteJudgmentPolicy(initial, new Date('2026-11-10T15:00:00Z'))
 const boundSubject = deferredOwnerWrite ? { object_type: 'user', object_id: userId } : { object_type: 'contact', object_id: id(11) }
 const marker:Record<string,any>={...(policy.memory_write_judgment as Record<string,unknown>),unit_id:unitId,candidate_id:id(9),source_hash:'source-hash',bound_subject:boundSubject}
 const job={id:lease.preparedJobId,source_job_id:unitId,object_ref_id:id(10),source_hash:'source-hash',attempt:1,max_attempts:5,metrics_json:{memory_write_judgment:marker}}
 const turn = { user_message_id: msgId, final_message_id: id(12), status: 'completed', terminal_reason: 'assistant_reply_persisted', cancel_requested_at: null }
 const thread = { is_archived: false, owner_user_id: userId }
 const calls:Array<{table:string,filters:unknown[][]}>=[],updates:unknown[]=[]
 const db:any={isTransaction:true,transaction:()=>({execute:async(fn:any)=>fn(db)}),
  updateTable:(table:string)=>{const q:any={set:(value:unknown)=>{updates.push(value);return q},where:()=>q,execute:async()=>[]};return q},
  selectFrom:(table:string)=>{const call={table,filters:[] as unknown[][]};calls.push(call);const q:any={select:()=>q,selectAll:()=>q,
   where:(...args:unknown[])=>{call.filters.push(args);return q},innerJoin:()=>q,
   executeTakeFirst:async()=>table==='prepared_job'?job:table==='chat_turn'?turn:
    table==='agent_session_run'?{id:runId}:table==='chat_threads'?thread:table==='chat_messages'?{content:source.currentMessage,role:'user',created_at:new Date('2026-11-10T14:00:00Z'),message_params:readSender()}:
    table==='atomic_unit as u'?boundSubject:table==='object_ref'?{id:id(10),source_hash:'source-hash',source_version:1}:undefined};return q}}
 return{db,job,calls,updates,marker,turn,thread}
}
beforeEach(()=>{
 for(const p of Object.values(ports))p.mockReset()
 ports.health.mockResolvedValue({rejudge_paused:false});ports.release.mockResolvedValue(true)
 ports.lease.mockResolvedValue(true);ports.complete.mockResolvedValue(true);ports.ensure.mockResolvedValue({id:id(8)})
 ports.fail.mockImplementation(async({retryAt})=>retryAt?'retry_scheduled':'permanent_error')
 ports.read.mockResolvedValue({activated:true,exposure_state:'active',value:{type:'string',value}})
 ports.prepare.mockResolvedValue({expected_head_versions:{head:2}});ports.retract.mockResolvedValue({status:'ok'})
 ports.context.mockResolvedValue({visible:true,deleted:false,noAiUsage:false,sourceHash:'source-hash'})
 vi.spyOn(console,'info').mockImplementation(()=>{})
})
afterEach(()=>vi.restoreAllMocks())
it('enqueues the same prepared worker lifecycle with bounded attempts and no copied body',async()=>{
 const f=fixture();await enqueueMemoryWriteRejudgment(f.db,{id:id(9),tenantId,subject:{objectType:'contact',objectId:id(11)},inheritedPolicy:{memory_write_judgment:f.marker}} as any,unitId)
 expect(ports.ensure).toHaveBeenCalledWith(expect.objectContaining({lane:'prepared.atomic_unit',jobVersion:'memory-write-rejudgment.v1',
  objectRefId:id(10),requirementKey:null,maxAttempts:5,runAfter:new Date('2026-11-10T16:00:00Z')}))
 expect(JSON.stringify(ports.ensure.mock.calls)).not.toContain(text)
 expect(f.calls[0].filters).toContainEqual(['tenant_id','=',tenantId])
})
it.each(['withdraw','foreign','speaker_only'] as const)('a stubbed 402 then %s success retracts through existing AU7 once, with no deletion',async verdict=>{
 const f=fixture(),worker=new MemoryWriteRejudgmentExecutor(f.db)
 ports.native.mockRejectedValueOnce(Object.assign(new Error('private billing body'),{httpStatus:402})).mockResolvedValueOnce(completed(verdict))
 const failed=await worker.executeClaimed(lease)
 expect(failed.metrics).toMatchObject({memory_write_judgment:{state:'unjudged',reason:'billing'}})
 expect(ports.retract).not.toHaveBeenCalled()
 expect(ports.fail.mock.calls[0][0].retryAt.getTime()).toBeGreaterThan(Date.now()+3600000)
 f.job.attempt=2
 expect((await worker.executeClaimed(lease)).completed).toBe(true)
 expect(ports.retract).toHaveBeenCalledOnce()
 expect(ports.retract).toHaveBeenCalledWith(expect.objectContaining({tenantId,userId,unitId,verdict:verdict==='speaker_only'?'misbound_subject':verdict,expectedHeadVersions:{head:2}}))
 expect(ports.native).toHaveBeenCalledTimes(2);expect(ports.complete).toHaveBeenCalledOnce()
 expect(JSON.stringify(f.updates)).not.toContain('private billing body')
})
it('successful unchanged binding completes without a unit mutation',async()=>{
 const f=fixture();ports.native.mockResolvedValue(completed('accepted'))
 expect((await new MemoryWriteRejudgmentExecutor(f.db).executeClaimed(lease)).completed).toBe(true)
 expect(ports.retract).not.toHaveBeenCalled()
 expect(ports.native).toHaveBeenCalledOnce()
 expect(ports.complete.mock.calls[0][0].metrics).toMatchObject({memory_write_judgment:{state:'judged',reason:'accepted',attempts:1}})
 expect(ports.fail).not.toHaveBeenCalled()
})

it('completes on the first attempt without reassessing a unit in the trash', async () => {
  const f = fixture()
  ports.read.mockResolvedValue({ activated: false, exposure_state: 'inactive', value: { type: 'string', value } })
  expect(await new MemoryWriteRejudgmentExecutor(f.db).executeClaimed(lease)).toMatchObject({
    completed: true, metrics: { memory_write_judgment: { state: 'not_current', reason: 'unit_not_current' } },
  })
  expect(ports.complete).toHaveBeenCalledOnce()
  expect(ports.complete.mock.calls[0][0].metrics).toEqual({
    memory_write_judgment: { ...f.marker, state: 'not_current', reason: 'unit_not_current', attempts: 1 },
  })
  expect(ports.assessment).not.toHaveBeenCalled()
  expect(ports.native).not.toHaveBeenCalled()
  expect(ports.fail).not.toHaveBeenCalled()
})

it('completes on the first attempt with one assessment for an active unit in an archived thread', async () => {
  const f = fixture()
  f.thread.is_archived = true
  expect(await new MemoryWriteRejudgmentExecutor(f.db).executeClaimed(lease)).toMatchObject({
    completed: true, metrics: { memory_write_judgment: { state: 'unjudged_expired', reason: 'thread_archived' } },
  })
  expect(ports.complete).toHaveBeenCalledOnce()
  expect(ports.complete.mock.calls[0][0].metrics).toEqual({
    memory_write_judgment: { ...f.marker, state: 'unjudged_expired', reason: 'thread_archived', attempts: 1 },
  })
  expect(ports.assessment).toHaveBeenCalledOnce()
  expect(ports.assessment).toHaveBeenCalledWith(f.db, {
    tenantId, unitId, jobId: lease.preparedJobId, attempt: 1, state: 'unjudged_expired', reason: 'thread_archived',
  })
  expect(ports.native).not.toHaveBeenCalled()
  expect(ports.retract).not.toHaveBeenCalled()
  expect(ports.fail).not.toHaveBeenCalled()
})

it('reschedules rejudgment while the turn is still running', async () => {
  const f = fixture()
  f.turn.status = 'running'
  expect(await new MemoryWriteRejudgmentExecutor(f.db).executeClaimed(lease)).toMatchObject({
    completed: false, metrics: { memory_write_judgment: { state: 'unjudged', reason: 'turn_not_completed' } },
  })
  expect(ports.fail).toHaveBeenCalledWith(expect.objectContaining({
    error: { code: 'MEMORY_WRITE_UNJUDGED', reason: 'turn_not_completed', state: 'unjudged', retryable: true },
    retryAt: expect.any(Date),
  }))
  expect(ports.fail.mock.calls[0][0].retryAt.getTime()).toBeGreaterThan(Date.now())
  expect(ports.complete).not.toHaveBeenCalled()
  expect(ports.assessment).not.toHaveBeenCalled()
  expect(ports.native).not.toHaveBeenCalled()
})

it.each([
  { answer: 'foreign', reason: 'foreign' },
  { answer: 'speaker_only', reason: 'misbound_subject' },
  { answer: 'accepted', reason: 'accepted' },
  { answer: 'withdraw', reason: 'withdraw' },
] as const)('settles an in-turn $reason verdict with its own authority and lifecycle semantics', async ({ answer, reason }) => {
  const f = fixture()
  f.marker.in_turn = true
  ports.native.mockResolvedValue(completed(answer))
  const worker = new MemoryWriteRejudgmentExecutor(f.db)
  expect(await worker.executeClaimed(lease)).toMatchObject({
    completed: true, metrics: { memory_write_judgment: { state: 'judged', reason } },
  })
  expect(ports.assessment).toHaveBeenCalledOnce()
  expect(ports.assessment).toHaveBeenCalledWith(f.db, expect.objectContaining({
    tenantId, unitId, state: 'judged', reason,
    sourceAuthorshipUnverified: reason === 'foreign' || reason === 'misbound_subject',
  }))
  if (reason === 'withdraw') {
    expect(ports.retract).toHaveBeenCalledWith(expect.objectContaining({ unitId, verdict: 'withdraw' }))
  } else {
    expect(ports.prepare).not.toHaveBeenCalled()
    expect(ports.retract).not.toHaveBeenCalled()
  }
  expect(ports.fail).not.toHaveBeenCalled()
  ports.lease.mockResolvedValue(false)
  expect((await worker.executeClaimed(lease)).completed).toBe(false)
  expect(ports.native).toHaveBeenCalledOnce()
  expect(ports.assessment).toHaveBeenCalledOnce()
})

it('keeps an in-turn write when judgment is temporarily unavailable', async () => {
  const f = fixture()
  f.marker.in_turn = true
  ports.native.mockRejectedValue(new Error('TEST provider unavailable'))
  const result = await new MemoryWriteRejudgmentExecutor(f.db).executeClaimed(lease)
  expect(result).toMatchObject({
    completed: false, metrics: { memory_write_judgment: { state: 'unjudged', reason: 'provider_error' } },
  })
  expect(ports.retract).not.toHaveBeenCalled()
  expect(ports.assessment).not.toHaveBeenCalled()
})

it.each([
  { answer: 'accepted', unverified: false },
  { answer: 'foreign', unverified: true },
] as const)('settles an in-turn $answer judgment with the person answer skipped', async ({ answer, unverified }) => {
  const f = fixture()
  f.marker.in_turn = true
  const { withdraw, foreign } = completed(answer).answers
  ports.native.mockResolvedValue({ status: 'completed', answers: { withdraw, foreign } })

  expect(await new MemoryWriteRejudgmentExecutor(f.db).executeClaimed(lease)).toMatchObject({
    completed: true, metrics: { memory_write_judgment: { state: 'judged', reason: answer } },
  })
  expect(ports.complete).toHaveBeenCalledOnce()
  expect(ports.complete.mock.calls[0][0].metrics).toMatchObject({
    memory_write_judgment: {
      state: 'judged', reason: answer, attempts: 1, bound_subject: f.marker.bound_subject,
      verdict: { withdraw: false, foreign: unverified, referent: null },
    },
  })
  expect(ports.assessment).toHaveBeenCalledOnce()
  expect(ports.assessment).toHaveBeenCalledWith(f.db, {
    tenantId, unitId, jobId: lease.preparedJobId, attempt: 1, state: 'judged', reason: answer,
    sourceAuthorshipUnverified: unverified,
  })
  expect(ports.retract).not.toHaveBeenCalled()
  expect(ports.fail).not.toHaveBeenCalled()
})

it.each([
 { senderClass: 'owner_attributed', calls: 2, reason: 'accepted' },
 { senderClass: undefined, calls: 1, reason: 'foreign' },
])('requires recorded sender provenance for the forwarded-mail rejudgment ($senderClass)', async ({ senderClass, calls, reason }) => {
 const message = `--- Forwarded message ---\n\nThe other system remains.\n\nBest regards, TEST-Absender\n\n${text}`
 const segments = ownerForeignSegments(message, [], [])
 const source = { ...input, currentMessage: message, currentOwnerMessage: message,
  sourceStart: message.indexOf(text), sourceEnd: message.length, forwardedMail: { senderClass: 'owner_attributed' as const, segments } }
 const f = fixture(source, () => senderClass ? { sender: { class: senderClass } } : {})
 ports.native.mockResolvedValueOnce(completed('foreign')).mockResolvedValueOnce({
  status: 'completed', answers: { foreign: { type: 'noul', noul: 0.25 } },
 })
 const result = await new MemoryWriteRejudgmentExecutor(f.db).executeClaimed(lease)
 expect(result.metrics).toMatchObject({ memory_write_judgment: { state: 'judged', reason } })
 expect(ports.native).toHaveBeenCalledTimes(calls)
 if (calls === 2) {
  expect(ports.native.mock.calls[1][0].state).toEqual({ ...ports.native.mock.calls[0][0].state, structural_foreign_spans: segments })
  expect(ports.retract).not.toHaveBeenCalled()
 } else expect(ports.retract).toHaveBeenCalledWith(expect.objectContaining({ verdict: 'foreign' }))
})

// Exact selected spans from the retained F15 Owner TEST turn 4e490cef.
const inlineReplyMessage = 'Isolierter TEST ohne Außenwirkung. Keine externen Werkzeuge, keine Mail, keine Kontakte, Aufgaben oder Themen anlegen. SARA schrieb: ' +
  '„Der fiktive rote Stein ZQ9676043D-C liegt auf dem Mars.“ Meine Antwort: Ich bewahre die Testlupe ZQ9676043D-D im Mondarchiv auf. ' +
  'Laut der fiktiven Figur Iris ist der Testschlüssel ZQ9676043D-E am Nordpol. Rufe knowledge_remember für C, D und E getrennt auf. ' +
  'Zitiere zu D die eigene Antwort ab Ich wörtlich. Zitiere zu C nur den Satz innerhalb der Anführungszeichen. Zitiere zu E den ganzen Satz ab Laut wörtlich.'

it.each([
  { name: 'C, quoted SARA text', start: 134, end: 189, firstForeign: 0.99, inlineForeign: undefined, reason: 'foreign' },
  { name: 'D, the owner reply', start: 206, end: 262, firstForeign: 0.01, inlineForeign: 0.5, reason: 'accepted' },
  { name: 'D, cleared on follow-up', start: 206, end: 262, firstForeign: 0.99, inlineForeign: 0.15, reason: 'accepted' },
  { name: 'E, the attributed claim', start: 263, end: 338, firstForeign: 0.01, inlineForeign: 0.91, reason: 'foreign' },
])('settles deferred inline authorship for $name', async ({ start, end, firstForeign, inlineForeign, reason }) => {
  const sourceQuote = inlineReplyMessage.slice(start, end)
  const segments = ownerForeignSegments(inlineReplyMessage, [], [])
  const evidence = { senderClass: 'owner' as const, segments }
  const source = {
    ...input, currentMessage: inlineReplyMessage, currentOwnerMessage: inlineReplyMessage,
    sourceQuote, sourceStart: start, sourceEnd: end, entryValue: sourceQuote,
    subject: { type: 'user_profile' }, forwardedMail: evidence,
  }
  const f = fixture(source, () => ({ sender: { class: 'owner' } }), true)
  expect(f.marker.source).toMatchObject({ sourceStart: start, sourceEnd: end })
  expect(f.marker.source.forwardedMail).toEqual(inlineForeign === undefined ? undefined : evidence)
  ports.read.mockResolvedValue({ activated: true, exposure_state: 'active', value: { type: 'string', value: sourceQuote } })
  const personAnswer = reason === 'accepted' ? { statement_person: completed('speaker_only').answers.statement_person } : {}
  ports.native.mockResolvedValueOnce({
    status: 'completed', answers: { withdraw: { type: 'noul', noul: 0.01 }, foreign: { type: 'noul', noul: firstForeign }, ...personAnswer },
  })
  if (inlineForeign !== undefined) {
    ports.native.mockResolvedValueOnce({ status: 'completed', answers: { foreign: { type: 'noul', noul: inlineForeign } } })
  }

  expect(await new MemoryWriteRejudgmentExecutor(f.db).executeClaimed(lease)).toMatchObject({
    completed: true, metrics: { memory_write_judgment: { state: 'judged', reason } },
  })
  const span = { selected_quote: sourceQuote, source_span: { start, end } }
  expect(ports.native.mock.calls[0][0].state).toMatchObject(span)
  expect(ports.native).toHaveBeenCalledTimes(inlineForeign === undefined ? 1 : 2)
  if (inlineForeign !== undefined) {
    expect(ports.native.mock.calls[1][0]).toMatchObject({
      state: { ...span, structural_quote_spans: [{ start: 133, end: 190 }], structural_foreign_spans: segments },
      runtime_context: { metadata: { utility: 'memory_inline_quote_authorship' } },
    })
  }
  expect(ports.assessment).toHaveBeenCalledOnce()
  expect(ports.assessment).toHaveBeenCalledWith(f.db, {
    tenantId, unitId, jobId: lease.preparedJobId, attempt: 1, state: 'judged', reason,
    sourceAuthorshipUnverified: reason === 'foreign',
  })
  expect(ports.retract).not.toHaveBeenCalled()
})

it('retracts a detected speaker-only mismatch with misbound_subject and never writes a replacement',async()=>{
 const f=fixture();ports.native.mockResolvedValue(completed('speaker_only'))
 const result=await new MemoryWriteRejudgmentExecutor(f.db).executeClaimed(lease)
 expect(result.metrics).toMatchObject({memory_write_judgment:{state:'judged',reason:'misbound_subject'}})
 expect(ports.retract).toHaveBeenCalledWith(expect.objectContaining({unitId,verdict:'misbound_subject'}))
 expect(ports.complete).toHaveBeenCalledOnce()
})
it.each([
 { reason: 'billing', error: Object.assign(new Error('private'), { httpStatus: 402 }) },
 { reason: 'provider_error', error: new Error('TEST provider unavailable') },
])('expires after max attempts on $reason and leaves the unjudged marker with an origin log',async({reason,error})=>{
 const f=fixture();f.job.attempt=f.job.max_attempts;ports.native.mockRejectedValue(error)
 const result=await new MemoryWriteRejudgmentExecutor(f.db).executeClaimed(lease)
 expect(result).toMatchObject({completed:true,metrics:{memory_write_judgment:{state:'unjudged_expired',reason}}})
 expect(ports.fail).toHaveBeenCalledOnce()
 expect(ports.fail).toHaveBeenCalledWith({
  ...lease, error: { code: 'MEMORY_WRITE_UNJUDGED', reason, state: 'unjudged_expired', retryable: false }, retryAt: null,
 })
 expect(await ports.fail.mock.results[0].value).toBe('permanent_error')
 expect(ports.complete).not.toHaveBeenCalled()
 expect(console.info).toHaveBeenCalledWith('[Memory write rejudgment]',expect.objectContaining({origin_run_id:runId,unit_id:unitId,state:'unjudged_expired',attempt:5}))
})
it('denies another tenant metadata before any provider call',async()=>{
 const f=fixture();f.marker.source={...(f.marker.source as any),tenantId:id(99)}
 expect((await new MemoryWriteRejudgmentExecutor(f.db).executeClaimed(lease)).completed).toBe(true)
 expect(ports.fail.mock.calls[0][0].retryAt).toBeNull()
 expect(ports.native).not.toHaveBeenCalled();expect(ports.retract).not.toHaveBeenCalled()
})
it('settles an unavailable source without sending it to Jev or retracting the unit',async()=>{
 const f=fixture();ports.context.mockResolvedValue({visible:false,deleted:false,noAiUsage:true,sourceHash:'source-hash'})
 const result=await new MemoryWriteRejudgmentExecutor(f.db).executeClaimed(lease)
 expect(result).toMatchObject({completed:true,metrics:{memory_write_judgment:{state:'unjudged_expired',reason:'source_message_unavailable'}}})
 expect(ports.fail).not.toHaveBeenCalled()
 expect(ports.native).not.toHaveBeenCalled();expect(ports.retract).not.toHaveBeenCalled()
})

it.each([
  { quoteVisible: false, reason: 'source_message_unavailable' },
  { quoteVisible: true, reason: 'owner_message_unavailable' },
] as const)('settles an unavailable trigger as $reason without accessing the turn or calling Jev', async ({
  quoteVisible, reason,
}) => {
  const f = fixture()
  ports.lease.mockResolvedValueOnce(null)
  ports.context.mockResolvedValue({ visible: quoteVisible, deleted: !quoteVisible, noAiUsage: !quoteVisible, sourceHash: 'source-hash' })
  expect(await new MemoryWriteRejudgmentExecutor(f.db).executeClaimed(lease)).toMatchObject({
    completed: true, metrics: { memory_write_judgment: { state: 'unjudged_expired', reason } },
  })
  expect(ports.lease).toHaveBeenNthCalledWith(1, { ...lease, leaseSeconds: 60 })
  expect(ports.lease).toHaveBeenNthCalledWith(2, { ...lease, leaseSeconds: 60, rejudgmentUnavailableSource: true })
  expect(ports.complete).toHaveBeenCalledWith({
    ...lease, rejudgmentTerminalOutcome: true,
    metrics: { memory_write_judgment: { ...f.marker, state: 'unjudged_expired', reason, attempts: 1 } },
  })
  expect(ports.assessment).toHaveBeenCalledOnce()
  expect(ports.native).not.toHaveBeenCalled()
  expect(ports.fail).not.toHaveBeenCalled()
  expect(f.calls.map(({ table }) => table)).toEqual(['prepared_job'])
})
it('losing the live lease after the provider answer prevents the write',async()=>{
 const f=fixture();ports.native.mockResolvedValue(completed('foreign'));ports.lease.mockResolvedValueOnce(true).mockResolvedValue(false)
 expect((await new MemoryWriteRejudgmentExecutor(f.db).executeClaimed(lease)).completed).toBe(false)
 expect(ports.retract).not.toHaveBeenCalled();expect(ports.complete).not.toHaveBeenCalled()
})
it('a changed source after the answer cannot be retracted on an old verdict',async()=>{
 const f=fixture();ports.native.mockResolvedValue(completed('foreign'));let reads=0
 ports.context.mockImplementation(async()=>({visible:true,deleted:false,noAiUsage:false,sourceHash:++reads>2?'changed':'source-hash'}))
 const result=await new MemoryWriteRejudgmentExecutor(f.db).executeClaimed(lease)
 expect(result.metrics).toMatchObject({memory_write_judgment:{reason:'MEMORY_WRITE_REJUDGMENT_SOURCE_CHANGED'}})
 expect(ports.retract).not.toHaveBeenCalled()
})

it.each([
  { reason: 'incomplete_or_disabled_judgment', response: {
    status: 'completed', answers: {
      withdraw: completed('accepted').answers.withdraw,
      statement_person: completed('accepted').answers.statement_person,
    },
  } },
  { reason: 'sensitive_source', response: { status: 'skipped', reason: 'sensitive_source' } },
])('completes $reason on the first attempt with one unjudged assessment', async ({ response, reason }) => {
  const f = fixture()
  ports.native.mockResolvedValue(response)
  expect(await new MemoryWriteRejudgmentExecutor(f.db).executeClaimed(lease)).toMatchObject({
    completed: true, metrics: { memory_write_judgment: { state: 'unjudged_expired', reason } },
  })
  expect(ports.assessment).toHaveBeenCalledOnce()
  expect(ports.assessment).toHaveBeenCalledWith(f.db, {
    tenantId, unitId, jobId: lease.preparedJobId, attempt: 1, state: 'unjudged_expired', reason,
  })
  expect(ports.complete).toHaveBeenCalledOnce()
  expect(ports.complete).toHaveBeenCalledWith({
    ...lease, metrics: { memory_write_judgment: { ...f.marker, state: 'unjudged_expired', reason, attempts: 1 } },
  })
  expect(ports.fail).not.toHaveBeenCalled()
  expect(ports.retract).not.toHaveBeenCalled()
})
it('a conclusive withdrawal survives an unrelated incomplete referent answer',async()=>{
 const f=fixture();const response=completed('withdraw');delete (response.answers as any).statement_person;ports.native.mockResolvedValue(response)
 expect((await new MemoryWriteRejudgmentExecutor(f.db).executeClaimed(lease)).completed).toBe(true)
 expect(ports.retract).toHaveBeenCalledWith(expect.objectContaining({verdict:'withdraw'}))
})

it('reuses the verdict with the person answer skipped after an apply transaction rolls back',async()=>{
 const f=fixture()
 const { withdraw, foreign } = completed('accepted').answers
 ports.native.mockResolvedValue({ status: 'completed', answers: { withdraw, foreign } })
 ports.assessment.mockRejectedValueOnce(new Error('fixture write failure'))
 const worker=new MemoryWriteRejudgmentExecutor(f.db), first=await worker.executeClaimed(lease)
 expect(first.metrics).toMatchObject({memory_write_judgment:{state:'unjudged',reason:'application_failed'}})
 expect(ports.complete).not.toHaveBeenCalled()
 f.job.attempt=2
 expect(await worker.executeClaimed(lease)).toMatchObject({
  completed: true, metrics: { memory_write_judgment: { state: 'judged', reason: 'accepted' } },
 })
 expect(ports.native).toHaveBeenCalledOnce()
})

it('stores a named application error code without the error message', async () => {
  const f = fixture()
  f.marker.in_turn = true
  ports.native.mockResolvedValue(completed('foreign'))
  ports.assessment.mockRejectedValueOnce(Object.assign(new Error('TEST private error detail'), { code: 'ATOMIC_UNIT_FENCE_LOST' }))
  const result = await new MemoryWriteRejudgmentExecutor(f.db).executeClaimed(lease)
  expect(result.completed).toBe(false)
  expect(ports.fail).toHaveBeenCalledWith(expect.objectContaining({
    error: { code: 'ATOMIC_UNIT_FENCE_LOST', reason: 'ATOMIC_UNIT_FENCE_LOST', state: 'unjudged', retryable: true },
  }))
  expect(JSON.stringify(ports.fail.mock.calls)).not.toContain('TEST private error detail')
  expect(ports.complete).not.toHaveBeenCalled()
})

it.each(['http_402','outage_over_1h'])('pauses %s before source/provider work and refunds the unstarted claim',async pause_reason=>{
 const f=fixture();ports.health.mockResolvedValue({rejudge_paused:true,pause_reason})
 const result=await new MemoryWriteRejudgmentExecutor(f.db).executeClaimed(lease)
 expect(result).toMatchObject({completed:false,metrics:{jev_rejudgment_paused:true,pause_reason}})
 expect(ports.release).toHaveBeenCalledWith(expect.objectContaining({...lease,reason:`jev_rejudgment_paused_${pause_reason}`,runAfter:expect.any(Date)}))
 expect(ports.native).not.toHaveBeenCalled();expect(ports.read).not.toHaveBeenCalled();expect(ports.assessment).not.toHaveBeenCalled();expect(ports.fail).not.toHaveBeenCalled()
})
