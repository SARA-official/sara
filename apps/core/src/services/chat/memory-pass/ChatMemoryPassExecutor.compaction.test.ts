import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
const m=vi.hoisted(()=>({fail:vi.fn(),stop:vi.fn(),events:vi.fn(),commit:vi.fn(),candidates:vi.fn(),fallback:vi.fn(),fallbackFactory:vi.fn(),neighbors:vi.fn(),prepare:vi.fn(),delta:vi.fn()}))
vi.mock('../../prepared-work/PreparedWorkLedgerService',()=>({PreparedWorkLedgerService:class{extendLease=async()=>true;hasActiveLease=async()=>true;fail=m.fail;complete=async()=>true}}))
vi.mock('../../TenantAccessService',()=>({TenantAccessService:class{async resolveTenantContextFresh(){return{tenantId:id(1),memberships:[{tenant_id:id(1),role:'user'}]}}}}))
vi.mock('../../DatabaseTenantContext',()=>({runWithDatabaseTenantContext:async(_context:unknown,work:()=>unknown)=>work()}))
vi.mock('../../RuntimeInstanceHeartbeatService',()=>({getRuntimeBuildMetadata:()=>({build_commit:'0'.repeat(40)})}))
vi.mock('../../../config/runtimeEnvironment',async(importOriginal)=>({
  ...await importOriginal<typeof import('../../../config/runtimeEnvironment')>(),
  getCapturedRuntimeEnvironmentIfPresent:()=>null,
}))
vi.mock('../../../ai-employees/canonical/runtime/emitRuntimeEvent',()=>({runtimeEventDedupId:(...args:string[])=>args.join(':'),persistRuntimeEventInTransaction:m.events}))
vi.mock('../../../ai-employees/canonical/runtime/harnessInterventions',()=>({createMemoryPassOutcomeIntervention:async()=>({type:'fixture_intervention'})}))
vi.mock('../../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService',()=>({createChatMaterializationLeaseKeeper:()=>({renewed:Promise.resolve(),stop:m.stop})}))
vi.mock('./ChatMemoryPassCompactionSource',()=>({preparePreCompactionChat:m.prepare}))
vi.mock('./ChatMemoryPassCandidateBlock',()=>({buildChatMemoryPassCandidateBlock:m.candidates}))
vi.mock('../../atomic-units/MemoryCommitService',()=>({MemoryCommitService:class{commit=m.commit}}))
vi.mock('./ChatMemoryPassNeighbors',()=>({finishChatMemoryPassRepresentations:m.neighbors,countChatMemoryPassFactAnchors:(entries:any[])=>new Set(entries.filter(e=>e.unit_id&&e.outcome==='executed'&&e.activated!==false&&['fact','rule','preference'].includes(e.kind)).map(e=>e.unit_id)).size}))
vi.mock('./ChatMemoryPassTrigger',()=>({CHAT_MEMORY_PASS_VARIANT:'chat_memory_pass',chatMemoryPassRunId:(_t:string,_u:string,c?:string)=>c?`checkpoint:${c}`:id(10),readChatMemoryPassFlags:async()=>({enabled:true,dry_run:false,catalog_variant:true})}))
vi.mock('../ChatAtomicUnitMaterializationTrigger',()=>({createChatAtomicUnitMaterializationTrigger:(db:unknown,registration:unknown)=>{m.fallbackFactory(db,registration);return{dispatchMemoryPassFallback:m.fallback}}}))
vi.mock('../ChatAtomicUnitSourceRegistrationService',()=>({createChatAtomicUnitSourceRegistrationService:()=>({})}))
vi.mock('../../../ai-employees/canonical/runtime/chatMemoryPassWire',()=>({readChatMemoryPassDelta:m.delta}))
import {ChatMemoryPassExecutor} from './ChatMemoryPassExecutor'
const id=(n:number)=>`${n.toString().padStart(8,'0')}-1111-4111-8111-111111111111`
const source={id:id(2),agent_session_id:id(3),thread_id:id(4),requested_by_user_id:id(5),owner_user_id:id(5),user_message_id:id(6),final_message_id:id(7),model_id:'fixture'}
const lease={tenantId:id(1),preparedJobId:id(8),workerId:'fixture',leaseGeneration:1}
const metadata={compaction_id:id(11),source_run_id:id(9),session_id:source.agent_session_id,thread_id:source.thread_id,requested_by_user_id:source.requested_by_user_id,user_message_id:source.user_message_id,reply_message_id:source.final_message_id}
function database(regular = false, snapshot = false){
 const writes:{table:string;value:any}[]=[]
 const db:any={transaction:()=>({execute:(work:any)=>work(db)}),selectFrom:(table:string)=>{
  const one=()=>snapshot&&table==='agent_session_context_block'?{metadata:{schema:'sara.chat-memory-pass-wire.v1',source:{tenantId:lease.tenantId,turnId:source.id,sourceRunId:metadata.source_run_id,sessionId:source.agent_session_id,threadId:source.thread_id,userMessageId:source.user_message_id,requestedByUserId:source.requested_by_user_id},wire:{}}}:table==='prepared_job'?{id:lease.preparedJobId,source_job_id:source.id,metrics_json:{memory_pass:{...metadata,...(regular?{compaction_id:undefined}:{})}}}:table==='chat_turn as turn'?source:table==='chat_messages'?{id:source.final_message_id,content:'Already delivered reply.',created_at:new Date()}:undefined
  const q:any={select:()=>q,selectAll:()=>q,innerJoin:()=>q,where:()=>q,orderBy:()=>q,limit:()=>q,executeTakeFirst:async()=>one(),executeTakeFirstOrThrow:async()=>{const r=one();if(!r)throw Error('Unexpected read');return r},execute:async()=>[]};return q
 },insertInto:(table:string)=>{const q:any={values:(value:any)=>{writes.push({table,value});return q},onConflict:()=>q,execute:async()=>[]};return q},updateTable:(table:string)=>{const q:any={set:(value:any)=>{writes.push({table,value});return q},where:()=>q,execute:async()=>[]};return q}}
 return{db,writes}
}
beforeEach(()=>{vi.clearAllMocks();m.neighbors.mockResolvedValue([]);m.prepare.mockResolvedValue(Object.freeze({}));m.fail.mockResolvedValue('permanent_error');vi.spyOn(console,'error').mockImplementation(()=>{})})
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers()})
describe('real executor checkpoint mode with in-memory ports',()=>{
 it('hands server-loaded delta scopes to commit independently of model arguments',async()=>{
  const {db}=database(true,true)
  const scopes=[{tenantId:id(1),requestedByUserId:id(5),threadId:id(4),sessionId:id(3),turnId:id(12),sourceRunId:id(13),userMessageId:id(14),replyMessageId:id(15)}]
  m.delta.mockResolvedValue({schema:'sara.chat-memory-pass-delta.v1',sources:scopes.map(source=>({source}))})
  m.candidates.mockResolvedValue({sources:[],objects:[],memories:[],envelope:''})
  m.commit.mockResolvedValue({entries:[],question_no_store:0,reply_promise_unbacked:false})
  const args={entries:[],sourceScopes:[{sourceRunId:'model-guessed-run'}]}
  const runner=vi.fn().mockResolvedValue({model:'fixture',proposals:{entries:[]},rawArguments:args})
  expect((await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease)).completed).toBe(true)
  expect(m.delta).toHaveBeenCalledOnce()
  expect(m.commit.mock.calls[0][0].authority.sourceScopes).toEqual(scopes)
  expect(m.commit.mock.calls[0][0].arguments).toBe(args)
 })
 it('settles a terminal live pass failure and enqueues its exact-turn fallback in the same transaction',async()=>{
  const {db,writes}=database(true)
  m.candidates.mockResolvedValue({sources:[],objects:[],memories:[],envelope:''})
  m.commit.mockRejectedValue(Object.assign(Error('wrapped conflict'),{code:'ATOMIC_UNIT_FENCE_LOST',cause:{code:'55P03'}}))
  m.fallback.mockImplementation(async()=>{
    expect(m.fail).toHaveBeenCalledTimes(1)
    return{status:'queued',preparedJobId:'fallback-job',idempotent:false}
  })
  const runner=vi.fn().mockImplementation(async(_db,input)=>{
    input.onPhase('setup_started');input.onPhase('profile_resolution_started')
    input.onPhase('profile_resolution_finished');input.onPhase('provider_started')
    await input.onRequest({model:'fixture',protocol:'fixture',attempt:1,phase:'initial',snapshotSha256:null,
      providerAttemptId:'physical-attempt',providerStartedAt:new Date().toISOString(),captureStatus:'disabled',storedRequest:null})
    return{model:'fixture',proposals:{entries:[{ref:'p1',kind:'fact'}]},rawArguments:{entries:[]}}
  })
  await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease)
  expect(m.fallbackFactory).toHaveBeenCalledWith(db,expect.anything())
  expect(m.fallback).toHaveBeenCalledWith({tenantId:lease.tenantId,turnId:source.id,runId:metadata.source_run_id,
    sessionId:source.agent_session_id,threadId:source.thread_id,requestedByUserId:source.requested_by_user_id,
    userMessageId:source.user_message_id,finalMessageId:source.final_message_id},lease.preparedJobId)
  const pass=writes.find(w=>w.table==='agent_session_step')!.value.result_json.tool_result.pass
  expect(pass).toMatchObject({status:'failed',failure_code:'55P03',fallback:{status:'queued',preparedJobId:'fallback-job',failure_code:'55P03'},
    phase_timestamps:{executor_started_at:expect.any(String),candidates_started_at:expect.any(String),candidates_finished_at:expect.any(String),
      model_1_setup_started_at:expect.any(String),model_1_provider_started_at:expect.any(String),commit_started_at:expect.any(String)}})
  expect(runner).toHaveBeenCalledTimes(1)
  const terminalRun=writes.find(w=>w.table==='agent_session_run'&&w.value.finished_at)!.value
  expect(terminalRun.tool_scope_snapshot_json).toMatchObject({kind:'chat_memory_pass',prepared_job_id:lease.preparedJobId,
    phase_timestamps:{wire_read_started_at:expect.any(String),wire_read_finished_at:expect.any(String),
      source_preparation_started_at:expect.any(String),source_preparation_finished_at:expect.any(String),
      lease_keeper_started_at:expect.any(String),lease_keeper_finished_at:expect.any(String),
      candidates_started_at:expect.any(String),candidates_finished_at:expect.any(String),
      model_1_profile_resolution_started_at:expect.any(String),model_1_profile_resolution_finished_at:expect.any(String),
      first_provider_attempt_at:expect.any(String)}})
  expect(terminalRun.tool_scope_snapshot_json.phase_timestamps).toEqual(pass.phase_timestamps)
 })

 it('persists the underlying PostgreSQL conflict code after a wrapped write failure',async()=>{
  const {db,writes}=database()
  m.commit.mockRejectedValue(Object.assign(new Error('not retained SQL prose'),{
   code:'ATOMIC_UNIT_FENCE_LOST',cause:{code:'55P03',message:'private query'}}))
  const runner=vi.fn().mockResolvedValue({model:'fixture',proposals:{entries:[{ref:'n1',kind:'chat_note'}]},rawArguments:{entries:[]}})
  await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease)
  expect(m.fail).toHaveBeenCalledWith(expect.objectContaining({error:expect.objectContaining({cause_code:'55P03',failed_reason:'55P03'})}))
  expect(writes.find(w=>w.table==='agent_session_step')!.value.result_json.tool_result.pass)
   .toMatchObject({status:'failed',failure_code:'55P03',failed_reason:'55P03'})
  expect(JSON.stringify(writes)).not.toContain('private query')
  expect(JSON.stringify(writes)).not.toContain('not retained SQL prose')
 })
 it('exposes the server derivation override count in the durable regular pass receipt',async()=>{
  const {db,writes}=database(true)
  const entries=[{ref:'p1',kind:'fact',unit_id:id(12),action:'stored',outcome:'executed',
   derivation_override:{proposed:'document',assigned:'tool_result',source_ref:'t1'}}]
  m.candidates.mockResolvedValue({sources:[],objects:[],memories:[],envelope:''})
  m.commit.mockResolvedValue({entries,question_no_store:0,reply_promise_unbacked:false})
  const runner=vi.fn().mockResolvedValue({model:'fixture',provider:'fixture',proposals:{entries:[{ref:'p1',kind:'fact'}]},rawArguments:{entries:[]}})
  expect((await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease)).completed).toBe(true)
  const receipt=writes.find(w=>w.table==='agent_session_step')!.value.result_json.tool_result
  expect(receipt).toMatchObject({entries,pass:{status:'completed',derivation_overrides:1}})
  expect(m.fail).not.toHaveBeenCalled()
 })
 it('uses independent durable run/step identities and the same governed memory writer',async()=>{
  const {db,writes}=database()
  const entries=[{ref:'n1',kind:'chat_note',unit_id:id(12),activated:true,action:'stored',outcome:'executed'}]
  m.commit.mockResolvedValue({entries,question_no_store:0,reply_promise_unbacked:false})
  const runner=vi.fn().mockResolvedValue({model:'fixture',provider:'fixture',proposals:{entries:[{ref:'n1',kind:'chat_note'}]},rawArguments:{entries:[]}})
  expect((await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease)).completed).toBe(true)
  expect(runner.mock.calls[0]![1].source.compactionId).toBe(id(11))
  expect(runner.mock.calls[0]![1].snapshot).toBeNull()
  expect(runner.mock.calls[0]![1].preparedCompactionSource).toBe(await m.prepare.mock.results[0]!.value)
  expect(m.prepare).toHaveBeenCalledTimes(1)
  expect(m.candidates).not.toHaveBeenCalled()
  expect(m.commit.mock.calls[0]![0].authority.source.compactionId).toBe(id(11))
  const running=writes.find(w=>w.table==='agent_session_run'&&w.value.finished_at===null)!.value
  expect(running.id).toBe(`checkpoint:${id(11)}`)
  expect(running.tool_scope_snapshot_json.compaction_id).toBe(id(11))
  const step=writes.find(w=>w.table==='agent_session_step')!.value
  expect(step.id).toContain('chat-memory-pass-compaction-step')
  expect(step.id).toContain(id(11));expect(step.run_id).toBe(running.id)
  expect(step.result_json.tool_result.entries).toEqual(entries)
  expect(step.result_json.tool_result.pass.neighbor_check).toEqual({eligible_new_fact_anchors:0,status:'not_applicable',reason:'compaction',judgments:0})
  expect(m.fail).not.toHaveBeenCalled()
  expect(writes.some(w=>w.table==='prepared_job'&&w.value.run_after)).toBe(false)
 })
 it('refuses owner-knowledge proposals before reaching the writer',async()=>{
  const {db}=database();const runner=vi.fn().mockResolvedValue({model:'fixture',proposals:{entries:[{ref:'p1',kind:'fact'}]},rawArguments:{entries:[]}})
  await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease)
  expect(m.commit).not.toHaveBeenCalled()
  expect(m.fail).toHaveBeenCalledWith(expect.objectContaining({error:expect.objectContaining({failed_reason:'SCHEMA_INVALID'})}))
 })
})


it('finishes complete source preparation and a 45-second background provider attempt without a chat deadline',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-05T14:00:00Z'))
 const prepared=Object.freeze({})
 m.prepare.mockImplementation(()=>new Promise(resolve=>setTimeout(()=>resolve(prepared),25000)))
 const entries=[{ref:'n1',kind:'chat_note',unit_id:id(12),activated:true,action:'stored',outcome:'executed'}]
 m.commit.mockResolvedValue({entries,question_no_store:0,reply_promise_unbacked:false})
 const runner=vi.fn().mockImplementation(async(_db,input)=>{
  expect(input.preparedCompactionSource).toBe(prepared)
  await new Promise(resolve=>setTimeout(resolve,45000))
  return {model:'fixture',proposals:{entries:[{ref:'n1',kind:'chat_note'}]},rawArguments:{entries:[]}}
 })
 const {db}=database(),pending=new ChatMemoryPassExecutor(db,runner).executeClaimed(lease)
 await vi.advanceTimersByTimeAsync(24999)
 expect(runner).not.toHaveBeenCalled();expect(m.stop).not.toHaveBeenCalled()
 await vi.advanceTimersByTimeAsync(45002)
 expect((await pending).completed).toBe(true)
 expect(runner).toHaveBeenCalledTimes(1);expect(m.prepare).toHaveBeenCalledTimes(1)
 expect(m.fail).not.toHaveBeenCalled();expect(m.commit).toHaveBeenCalledTimes(1);expect(m.stop).toHaveBeenCalledTimes(1)
})


it('persists why a successful note-only regular pass has no neighbor judgment',async()=>{
 const {db,writes}=database(true)
 const entries=[{ref:'n1',kind:'chat_note',unit_id:id(12),activated:true,action:'stored',outcome:'executed'}]
 const check={eligible_new_fact_anchors:0,status:'not_applicable',reason:'no_comparable_new_entry',judgments:0}
 m.candidates.mockResolvedValue({sources:[],objects:[],memories:[],envelope:''})
 m.commit.mockResolvedValue({entries,question_no_store:0,reply_promise_unbacked:false})
 m.neighbors.mockImplementationOnce(async(_db,input)=>{input.onCheck(check,[]);return[]})
 const runner=vi.fn().mockResolvedValue({model:'fixture',proposals:{entries:[]},rawArguments:{entries:[]}})
 await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease)
 const result=writes.find(w=>w.table==='agent_session_step')!.value.result_json.tool_result
 expect(result).toMatchObject({neighbor_judgments:[],pass:{status:'completed',neighbor_check:check}})
})

it('retains completed pair receipts and check state when a later neighbor judgment fails',async()=>{
 const {db,writes}=database(true)
 const entries=[{ref:'f1',kind:'fact',unit_id:id(12),activated:true,action:'stored',outcome:'executed'}]
 const judgment={unit_id:id(12),other_id:id(13),judgment:'different',judgment_source:'jev'}
 const check={eligible_new_fact_anchors:1,status:'jev_ran',reason:'neighbor_judgment_not_completed',judgments:1}
 m.candidates.mockResolvedValue({sources:[],objects:[],memories:[],envelope:''})
 m.commit.mockResolvedValue({entries,question_no_store:0,reply_promise_unbacked:false})
 m.fallback.mockResolvedValueOnce({status:'not_applicable'})
 m.neighbors.mockImplementationOnce(async(_db,input)=>{input.onCheck(check,[judgment]);throw Object.assign(Error('provider failed'),{code:'PROVIDER_ERROR'})})
 const runner=vi.fn().mockResolvedValue({model:'fixture',proposals:{entries:[]},rawArguments:{entries:[]}})
 await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease)
 const result=writes.find(w=>w.table==='agent_session_step')!.value.result_json.tool_result
 expect(result).toMatchObject({neighbor_judgments:[judgment],pass:{status:'failed',neighbor_check:check,failure_code:'PROVIDER_ERROR'}})
})


it('reports real fact anchors even when compaction mode does not perform neighbor checks',async()=>{
 const {db,writes}=database()
 const entries=[{ref:'f1',kind:'fact',unit_id:id(12),activated:true,action:'stored',outcome:'executed'}]
 m.commit.mockResolvedValue({entries,question_no_store:0,reply_promise_unbacked:false})
 const runner=vi.fn().mockResolvedValue({model:'fixture',proposals:{entries:[]},rawArguments:{entries:[]}})
 await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease)
 const result=writes.find(w=>w.table==='agent_session_step')!.value.result_json.tool_result
 expect(result.pass.neighbor_check).toEqual({eligible_new_fact_anchors:1,status:'not_applicable',reason:'compaction',judgments:0})
 expect(m.neighbors).not.toHaveBeenCalled()
})
