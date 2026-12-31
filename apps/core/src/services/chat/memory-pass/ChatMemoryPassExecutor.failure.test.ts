import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import { ProviderOutputLimitRequiredError } from '../../../ai-runtime/capabilities/outputLimit'
const m=vi.hoisted(()=>({skip:vi.fn(),fail:vi.fn(),stop:vi.fn(),events:vi.fn(),outcome:vi.fn(),journal:vi.fn(),empty:vi.fn(),
 checkpointRead:vi.fn(),reserve:vi.fn(),fallback:vi.fn(),commit:vi.fn(),dryRun:true,catalogVariant:false}))
vi.mock('./ChatMemoryPassProposalJournal',async(importOriginal)=>({...await importOriginal<typeof import('./ChatMemoryPassProposalJournal')>(),appendMemoryPassWriterRejections:vi.fn(),appendMemoryPassNoProposalFailure:m.journal,appendMemoryPassEmptyCompletion:m.empty}))
vi.mock('./ChatMemoryPassProposalCheckpoint',async(importOriginal)=>({...await importOriginal<typeof import('./ChatMemoryPassProposalCheckpoint')>(),ChatMemoryPassProposalCheckpoint:class{read=m.checkpointRead;reserve=m.reserve;save=async()=>{}}}))
vi.mock('../ChatAtomicUnitMaterializationTrigger',()=>({createChatAtomicUnitMaterializationTrigger:()=>({dispatchMemoryPassFallback:m.fallback})}))
vi.mock('../ChatAtomicUnitSourceRegistrationService',()=>({createChatAtomicUnitSourceRegistrationService:()=>({})}))
vi.mock('../../atomic-units/MemoryCommitService',()=>({MemoryCommitService:class{commit=m.commit}}))
vi.mock('../../prepared-work/PreparedWorkLedgerService',()=>({PreparedWorkLedgerService:class{extendLease=async()=>true;hasActiveLease=async()=>true;fail=m.fail;skipClaimed=m.skip;complete=async()=>true}}))
vi.mock('../../TenantAccessService',()=>({TenantAccessService:class{async resolveTenantContextFresh(){return{tenantId:id(1),memberships:[{tenant_id:id(1),role:'user'}]}}}}))
vi.mock('../../DatabaseTenantContext',()=>({runWithDatabaseTenantContext:async(_context:unknown,work:()=>unknown)=>work()}))
vi.mock('../../RuntimeInstanceHeartbeatService',()=>({getRuntimeBuildMetadata:()=>({build_commit:'0'.repeat(40)})}))
vi.mock('../../../config/runtimeEnvironment', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../config/runtimeEnvironment')>(),
  getCapturedRuntimeEnvironmentIfPresent: () => undefined,
}))
vi.mock('../../../ai-employees/canonical/runtime/emitRuntimeEvent',()=>({runtimeEventDedupId:(...args:string[])=>args.join(':'),persistRuntimeEventInTransaction:m.events}))
vi.mock('../../../ai-employees/canonical/runtime/harnessInterventions',()=>({createMemoryPassOutcomeIntervention:m.outcome}))
vi.mock('../../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService',()=>({createChatMaterializationLeaseKeeper:()=>({renewed:Promise.resolve(),stop:m.stop})}))
vi.mock('./ChatMemoryPassCandidateBlock',()=>({buildChatMemoryPassCandidateBlock:vi.fn(),MEMORY_PASS_CURRENT_SOURCE_UNAVAILABLE:'MEMORY_PASS_CURRENT_SOURCE_UNAVAILABLE'}))
vi.mock('./ChatMemoryPassTrigger',()=>({CHAT_MEMORY_PASS_VARIANT:'chat_memory_pass',chatMemoryPassRunId:()=>id(10),readChatMemoryPassFlags:async()=>({enabled:true,dry_run:m.dryRun,catalog_variant:m.catalogVariant})}))
import { timeCandidatePhase } from '../../../config/candidate-phase-timings'
import { buildChatMemoryPassCandidateBlock } from './ChatMemoryPassCandidateBlock'
import {ChatMemoryPassExecutor} from './ChatMemoryPassExecutor'
const id=(n:number)=>`${n.toString().padStart(8,'0')}-1111-4111-8111-111111111111`
const source={id:id(2),agent_session_id:id(3),thread_id:id(4),requested_by_user_id:id(5),owner_user_id:id(5),user_message_id:id(6),final_message_id:id(7),model_id:'fixture'}
const lease={tenantId:id(1),preparedJobId:id(8),workerId:'fixture',leaseGeneration:1}
const metadata={source_run_id:id(9),session_id:source.agent_session_id,thread_id:source.thread_id,requested_by_user_id:source.requested_by_user_id,user_message_id:source.user_message_id,reply_message_id:source.final_message_id}
function database(canonicalMain = false,hidden = false){
 const writes:{table:string;value:any}[]=[]
 const db:any={isTransaction:true,transaction:()=>({execute:(work:any)=>work(db)}),selectFrom:(table:string)=>{
  const one=()=>table==='prepared_job'?{id:lease.preparedJobId,source_job_id:source.id,metrics_json:{memory_pass:metadata},attempt:1,created_at:new Date()}:table==='chat_turn as turn'?source:table==='chat_messages'?{hidden,id:source.final_message_id,content:'Already delivered reply.',created_at:new Date()}:table==='ai_provider_attempt'&&canonicalMain?{id:id(11)}:undefined
  const q:any={select:()=>q,selectAll:()=>q,innerJoin:()=>q,where:()=>q,orderBy:()=>q,limit:()=>q,executeTakeFirst:async()=>one(),executeTakeFirstOrThrow:async()=>{const r=one();if(!r)throw Error('Unexpected read');return r},execute:async()=>[]};return q
 },insertInto:(table:string)=>{const q:any={values:(value:any)=>{writes.push({table,value});return q},onConflict:()=>q,execute:async()=>[]};return q},updateTable:(table:string)=>{const q:any={set:(value:any)=>{writes.push({table,value});return q},where:()=>q,execute:async()=>[]};return q}}
 return{db,writes}
}
beforeEach(()=>{m.dryRun=true;m.catalogVariant=false;vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-04T10:00:00Z'));vi.clearAllMocks();m.checkpointRead.mockResolvedValue(null);m.fail.mockResolvedValue('permanent_error');m.skip.mockResolvedValue(true);m.outcome.mockResolvedValue({type:'fixture_intervention'});vi.spyOn(console,'error').mockImplementation(()=>{})})
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers()})
it('a pass without a saved transcript asks no model once its answer is hidden from SARA',async()=>{
 const runner=vi.fn(),{db}=database(false,true)
 await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease)
 expect(runner).not.toHaveBeenCalled()
})
describe('Terminal-schema fallback ownership',()=>{
 const candidates={sources:[],objects:[],memories:[{ref:'m1',unitId:id(12),value:'TEST 1.69 was founded in 2019.',kind:'fact'}],envelope:'known TEST fact'}
 it('reserves the offered IDs before dispatch and falls back once after a definitive schema rejection',async()=>{
  m.dryRun=false;m.catalogVariant=true
  vi.mocked(buildChatMemoryPassCandidateBlock).mockResolvedValueOnce(candidates)
  m.fallback.mockResolvedValueOnce({status:'queued',preparedJobId:'fallback-job',idempotent:false})
  const runner=vi.fn(async()=>{
   expect(m.reserve).toHaveBeenCalledWith([id(12)])
   throw Object.assign(new Error('MEMORY_PASS_SCHEMA_INVALID'),{providerCallStarted:true})
  })
  const {db,writes}=database()
  expect((await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease)).completed).toBe(true)
  expect(runner).toHaveBeenCalledOnce();expect(m.commit).not.toHaveBeenCalled()
  expect(m.fallback).toHaveBeenCalledOnce()
  expect(m.fallback).toHaveBeenCalledWith({tenantId:lease.tenantId,turnId:source.id,runId:metadata.source_run_id,
   sessionId:source.agent_session_id,threadId:source.thread_id,requestedByUserId:source.requested_by_user_id,
   userMessageId:source.user_message_id,finalMessageId:source.final_message_id},lease.preparedJobId)
  expect(writes.find(w=>w.table==='agent_session_step')!.value.result_json.tool_result.pass)
   .toMatchObject({failure_code:'MEMORY_PASS_SCHEMA_INVALID',fallback:{status:'queued',preparedJobId:'fallback-job'}})
 })
 it('does not regenerate an uncertain proposal through fallback',async()=>{
  m.dryRun=false;m.catalogVariant=true
  m.checkpointRead.mockRejectedValueOnce(new Error('MEMORY_PASS_PROPOSAL_PENDING'))
  const {db}=database(),runner=vi.fn()
  await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease)
  expect(runner).not.toHaveBeenCalled();expect(m.reserve).not.toHaveBeenCalled();expect(m.fallback).not.toHaveBeenCalled()
 })
 it('retains the saved proposal owner after an apply conflict instead of extracting again',async()=>{
  m.dryRun=false;m.catalogVariant=true
  m.checkpointRead.mockResolvedValueOnce({candidates,sourceScopes:[],modelResult:{model:'fixture',proposals:{entries:[]},rawArguments:{entries:[]}}})
  m.commit.mockRejectedValueOnce(Object.assign(new Error('apply conflict'),{code:'40001'}))
  const {db}=database(),runner=vi.fn()
  await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease)
  expect(m.commit).toHaveBeenCalledOnce();expect(runner).not.toHaveBeenCalled();expect(m.reserve).not.toHaveBeenCalled();expect(m.fallback).not.toHaveBeenCalled()
 })
})
describe('real memory pass executor failure path with in-memory ports, no DB/provider',()=>{
 it('settles an invalid non-tool answer as a visible failure',async()=>{
  const {db,writes}=database()
  const runner=vi.fn().mockRejectedValue(Object.assign(Error('MEMORY_PASS_SCHEMA_INVALID'),{providerCallStarted:true}))
  await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease)
  expect(runner).toHaveBeenCalledTimes(1)
  expect(m.journal).toHaveBeenCalledWith(db,{tenantId:lease.tenantId,runId:id(10)})
  expect(m.empty).not.toHaveBeenCalled()
  expect(m.fail).toHaveBeenCalledWith(expect.objectContaining({error:expect.objectContaining({cause_code:'MEMORY_PASS_SCHEMA_INVALID'})}))
  expect(writes.filter(w=>w.table==='agent_session_run'&&w.value.finished_at).map(w=>w.value.stop_reason)).toEqual(['memory_pass_failed'])
 })
 it('completes a valid empty proposal once with a visible zero count and no alarm',async()=>{
  const {db,writes}=database()
  const runner=vi.fn().mockResolvedValue({model:'fixture',rawArguments:{entries:[]},proposals:{entries:[]},usage:{}})
  await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease)
  expect(runner).toHaveBeenCalledTimes(1)
  expect(m.fail).not.toHaveBeenCalled();expect(m.journal).not.toHaveBeenCalled()
  expect(m.empty).toHaveBeenCalledTimes(1)
  expect(writes.filter(w=>w.table==='agent_session_run'&&w.value.finished_at).map(w=>w.value.stop_reason)).toEqual(['memory_pass_completed'])
  expect(m.events).not.toHaveBeenCalled()
 })
 it('persists WIRE_UNAVAILABLE distinctly in job, run and step instead of INTERNAL',async()=>{
  const {db,writes}=database(true),runner=vi.fn()
  await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease)
  expect(runner).not.toHaveBeenCalled()
  // Source preparation already runs under the renewing keeper.
  expect(m.stop).toHaveBeenCalledTimes(1)
  expect(m.fail).toHaveBeenCalledWith(expect.objectContaining({error:expect.objectContaining({
   cause_code:'MEMORY_PASS_WIRE_UNAVAILABLE',failed_reason:'MEMORY_PASS_WIRE_UNAVAILABLE'})}))
  const step=writes.find(w=>w.table==='agent_session_step')!.value
  expect(step.result_json.tool_result.pass).toMatchObject({attempt:0,failure_code:'MEMORY_PASS_WIRE_UNAVAILABLE',failed_reason:'MEMORY_PASS_WIRE_UNAVAILABLE'})
  const run=writes.find(w=>w.table==='agent_session_run'&&w.value.finished_at)!.value
  expect(run.error_json.cause_code).toBe('MEMORY_PASS_WIRE_UNAVAILABLE')
 })
 it('retains two provider-reported timeouts without imposing a 20-second background clock',async()=>{
  const {db,writes}=database(),runner=vi.fn(()=>new Promise<never>((_,reject)=>setTimeout(()=>reject(Object.assign(Error('provider liveness timeout'),{code:'TIMEOUT',providerCallStarted:true})),25000)));const started=Date.now();const pending=new ChatMemoryPassExecutor(db,runner as never).executeClaimed(lease)
  await vi.advanceTimersByTimeAsync(50001);const result=await pending
  expect(runner).toHaveBeenCalledTimes(2);expect(Date.now()-started).toBe(50001)
  expect(m.fail).toHaveBeenCalledWith(expect.objectContaining({retryAt:null,error:expect.objectContaining({failed_reason:'TIMEOUT',retryable:false})}))
  const receipts=writes.filter(w=>w.table==='agent_session_step');expect(receipts).toHaveLength(1);expect(receipts[0].value.result_json.tool_result).toMatchObject({entries:[],pass:{status:'failed',failed_reason:'TIMEOUT',attempt:2}})
  expect(result.completed).toBe(true);expect(m.events).toHaveBeenCalledTimes(1);expect(m.stop).toHaveBeenCalledTimes(1);expect(writes.some(w=>['chat_turn','chat_messages'].includes(w.table))).toBe(false)
  const first=(runner.mock.calls[0] as any)[1],second=(runner.mock.calls[1] as any)[1];expect(second.source).toBe(first.source);expect(second.reply).toBe(first.reply);expect(second.snapshot).toBe(first.snapshot)
 })
 it('retries a provider failure immediately with the same input and preserves a successful second result',async()=>{
  const {db,writes}=database(),runner=vi.fn().mockRejectedValueOnce(Object.assign(Error('fixture provider failure'),{providerCallStarted:true})).mockResolvedValueOnce({model:'fixture',proposals:{entries:[]},usage:{}})
  const result=await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease);expect(runner).toHaveBeenCalledTimes(2);expect(m.fail).not.toHaveBeenCalled();expect(result.completed).toBe(true)
  const receipt=writes.find(w=>w.table==='agent_session_step')!.value.result_json.tool_result;expect(receipt.pass).toMatchObject({status:'completed',attempt:2});expect(receipt.entries).toEqual([])
 })
 it('does not restart the model after its one output-limit retry was exhausted',async()=>{
  const {db}=database(),runner=vi.fn().mockRejectedValue(Object.assign(Error('Output truncated'),{code:'MEMORY_PASS_OUTPUT_TRUNCATED',providerCallStarted:true}));await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease);expect(runner).toHaveBeenCalledTimes(1);expect(m.fail).toHaveBeenCalledWith(expect.objectContaining({retryAt:null,error:expect.objectContaining({retryable:false})}))
 })
 it('does not start another attempt after a terminal schema error',async()=>{
  const {db}=database(),runner=vi.fn().mockRejectedValue(Object.assign(Error('fixture schema failure'),{code:'SCHEMA_INVALID',providerCallStarted:true}));await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease);expect(runner).toHaveBeenCalledTimes(1);expect(m.fail).toHaveBeenCalledWith(expect.objectContaining({error:expect.objectContaining({failed_reason:'SCHEMA_INVALID',retryable:false})}))
 })
})

it('keeps a setup output-limit failure distinct from a provider outage in every receipt',async()=>{
 const {db,writes}=database(),runner=vi.fn().mockRejectedValue(new ProviderOutputLimitRequiredError('private model identity'))
 await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease)
 const expected={cause_code:'PROVIDER_OUTPUT_LIMIT_REQUIRED',failed_reason:'PROVIDER_OUTPUT_LIMIT_REQUIRED'}
 expect(m.fail).toHaveBeenCalledWith(expect.objectContaining({error:expect.objectContaining(expected)}))
 for(const table of ['agent_session_run','agent_session_step'])
  expect(writes.find(w=>w.table===table&&w.value.error_json)!.value.error_json).toMatchObject(expected)
 expect(writes.find(w=>w.table==='agent_session_step')!.value.result_json.tool_result.pass)
  .toMatchObject({failure_code:'PROVIDER_OUTPUT_LIMIT_REQUIRED',failed_reason:'PROVIDER_OUTPUT_LIMIT_REQUIRED'})
 expect(m.outcome).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({causeCode:'PROVIDER_OUTPUT_LIMIT_REQUIRED'}))
 expect(JSON.stringify(writes)).not.toContain('private model identity')
})

it('names the current worker when a later claim takes over an existing pass run',async()=>{
 const {db}=database(),patches:any[]=[],insertInto=db.insertInto
 db.insertInto=(table:string)=>{
  const q=insertInto(table)
  if(table==='agent_session_run')q.onConflict=(build:any)=>{build({column:()=>({doUpdateSet:(patch:any)=>{patches.push(patch);return{where:()=>({})}}})});return q}
  return q
 }
 const runner=vi.fn().mockResolvedValue({model:'fixture',rawArguments:{entries:[]},proposals:{entries:[]},usage:{}})
 await new ChatMemoryPassExecutor(db,runner).executeClaimed({...lease,leaseGeneration:2})
 expect(patches).toHaveLength(2)
 for(const patch of patches)expect(patch).toMatchObject({lease_generation:2,last_worker_release_sha:'0'.repeat(40),last_worker_environment:null})
})

it('persists inner candidate markers in the existing run and step phase times on failure',async()=>{
 m.dryRun=false
 const cause=Object.assign(new Error('fixture failed query'),{code:'MEMORY_PASS_CURRENT_SOURCE_UNAVAILABLE'})
 vi.mocked(buildChatMemoryPassCandidateBlock).mockImplementationOnce(()=>timeCandidatePhase('current_message',async()=>{throw cause}))
 const {db,writes}=database(),runner=vi.fn()
 await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease)
 expect(runner).not.toHaveBeenCalled()
 const step=writes.find(w=>w.table==='agent_session_step')!.value.result_json.tool_result.pass.phase_timestamps
 const run=writes.find(w=>w.table==='agent_session_run'&&w.value.finished_at)!.value.tool_scope_snapshot_json.phase_timestamps
 expect(run).toEqual(step)
 expect(run.candidates_current_message_1_failed).toBe(1)
 expect(run.candidates_current_message_1_started_at).toBeTypeOf('string')
 expect(run.candidates_current_message_1_finished_at).toBeTypeOf('string')
 expect(run.candidates_current_message_1_duration_ms).toBeGreaterThanOrEqual(0)
 expect(run.candidates_marker_recording_ms).toBeGreaterThanOrEqual(0)
 expect(writes.some(w=>['chat_turn','chat_messages'].includes(w.table))).toBe(false)
})

it('carries a permanent source mismatch into job, run, step, outcome event and safe log',async()=>{
 const {db,writes}=database(),cause=Object.assign(Error('private mail and SQL text'),{name:'AtomicUnitCandidateRecordFactoryError',code:'SOURCE_CONTEXT_MISMATCH'})
 m.dryRun=false
 vi.mocked(buildChatMemoryPassCandidateBlock).mockRejectedValueOnce(cause)
 const runner=vi.fn()
 await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease)
 expect(m.fail).toHaveBeenCalledWith(expect.objectContaining({error:expect.objectContaining({cause_code:'SOURCE_CONTEXT_MISMATCH',failed_reason:'SOURCE_CONTEXT_MISMATCH'})}))
 for(const table of ['agent_session_run','agent_session_step']){
  const stored=writes.find(w=>w.table===table&&w.value.error_json)!.value
  expect(stored.error_json).toEqual({code:'MEMORY_PASS_EXECUTION_FAILED',cause_code:'SOURCE_CONTEXT_MISMATCH',failed_reason:'SOURCE_CONTEXT_MISMATCH'})
 }
 expect(m.outcome).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({status:'failed',causeCode:'SOURCE_CONTEXT_MISMATCH'}))
 expect(console.error).toHaveBeenCalledWith('[Chat memory pass failed]',expect.objectContaining({code:'SOURCE_CONTEXT_MISMATCH'}))
 expect(JSON.stringify(writes)).not.toContain('private mail and SQL text')
})

it('persists both protocol values of MODEL_PROTOCOL_CHANGED in job, run, step and pass receipt',async()=>{
 const {db,writes}=database(),failureDetail={pass_resolved_protocol:'openai_chat_completions',frozen_wire_protocol:'anthropic_messages',prose:'private text with spaces'}
 const runner=vi.fn().mockRejectedValue(Object.assign(Error('MEMORY_PASS_MODEL_PROTOCOL_CHANGED'),{failureDetail}))
 await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease)
 const detail={pass_resolved_protocol:'openai_chat_completions',frozen_wire_protocol:'anthropic_messages'}
 expect(m.fail).toHaveBeenCalledWith(expect.objectContaining({error:expect.objectContaining({cause_code:'MEMORY_PASS_MODEL_PROTOCOL_CHANGED',failure_detail:detail})}))
 for(const table of ['agent_session_run','agent_session_step'])
  expect(writes.find(w=>w.table===table&&w.value.error_json)!.value.error_json).toMatchObject({cause_code:'MEMORY_PASS_MODEL_PROTOCOL_CHANGED',failure_detail:detail})
 expect(writes.find(w=>w.table==='agent_session_step')!.value.result_json.tool_result.pass).toMatchObject({failure_detail:detail})
 expect(JSON.stringify(writes)).not.toContain('private text')
})

it.each(['before_model','after_model'] as const)('records an archived-thread policy skip without an error step: %s',async phase=>{
 const {db,writes}=database(),runner=vi.fn().mockRejectedValue(new Error('MEMORY_PASS_THREAD_ARCHIVED'))
 if(phase==='before_model'){m.dryRun=false;vi.mocked(buildChatMemoryPassCandidateBlock).mockRejectedValueOnce(new Error('MEMORY_PASS_THREAD_ARCHIVED'))}
 const result=await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease)
 expect(m.fail).not.toHaveBeenCalled()
 expect(m.skip).toHaveBeenCalledWith(expect.objectContaining({preparedJobId:lease.preparedJobId,reason:'thread_archived'}))
 expect(result.completed).toBe(true)
 const steps=writes.filter(w=>w.table==='agent_session_step');expect(steps).toHaveLength(1)
 const step=steps[0]!.value
 expect(step.result_status).toBe('success');expect(step.status).toBe('completed')
 expect(step.error_json).toBeNull()
 if(phase==='before_model')expect(runner).not.toHaveBeenCalled();else expect(runner).toHaveBeenCalled()
 expect(step.result_json.tool_result.pass).toMatchObject({status:'skipped',reason:'thread_archived',failure_code:'MEMORY_PASS_THREAD_ARCHIVED',failed_reason:'MEMORY_PASS_THREAD_ARCHIVED'})
 const run=writes.find(w=>w.table==='agent_session_run'&&w.value.finished_at)!.value
 expect(run.stop_reason).toBe('memory_pass_skipped');expect(run.error_json).toBeNull()
 const metrics=writes.filter(w=>w.table==='prepared_job'&&w.value.metrics_json)
 expect(metrics.length).toBeGreaterThan(0)
 expect(m.outcome).not.toHaveBeenCalled();expect(m.events).not.toHaveBeenCalled()
 expect(writes.some(w=>['chat_turn','chat_messages'].includes(w.table))).toBe(false)
})

it('does not claim a skip when the lease was lost while the thread was archived',async()=>{
 const {db}=database(),runner=vi.fn().mockRejectedValue(new Error('MEMORY_PASS_THREAD_ARCHIVED'))
 m.skip.mockResolvedValue(false)
 const result=await new ChatMemoryPassExecutor(db,runner).executeClaimed(lease)
 expect(result.completed).toBe(false);expect(m.fail).not.toHaveBeenCalled()
})
