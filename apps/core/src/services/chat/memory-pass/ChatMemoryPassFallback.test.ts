import {beforeEach,describe,expect,it,vi} from 'vitest'
const m=vi.hoisted(()=>({access:vi.fn(),completion:vi.fn()}))
vi.mock('../../TenantAccessService',()=>({TenantAccessService:class{resolveTenantContextFresh=m.access},TenantAccessError:class extends Error{}}))
vi.mock('openai',()=>({default:class{chat={completions:{create:m.completion}}}}))
vi.mock('../../TenantProviderTransport',()=>({createProtectedProviderFetch:()=>vi.fn()}))
vi.mock('./ChatMemoryPassTrigger',async importOriginal=>({
  ...await importOriginal<typeof import('./ChatMemoryPassTrigger')>(),
  readChatMemoryPassFlags:async()=>({enabled:true,dry_run:false,catalog_variant:true}),
}))
vi.mock('../../atomic-units/AtomicUnitProductionRuntime',()=>({getAtomicUnitProductionRuntime:()=>({contextRead:{execute:vi.fn()}})}))
vi.mock('../../prepared-work/PreparedRetrievalPipelineService',()=>({enqueueCommittedAtomicUnitRepresentations:async()=>({})}))
vi.mock('../../atomic-units/MemoryWriteJudgment',async importOriginal=>{
  const actual=await importOriginal<typeof import('../../atomic-units/MemoryWriteJudgment')>()
  return {...actual,judgeMemoryWrite:vi.fn(async(input:Parameters<typeof actual.judgeMemoryWrite>[0])=>({
    sourceKey:actual.memoryWriteSourceKey(input),withdraw:false,foreign:false,referent:'neither' as const,skipped:[],
  }))}
})
import {readMemoryPassFallback} from './ChatMemoryPassFallback'
import {chatMemoryPassRunId} from './ChatMemoryPassTrigger'
import {ChatMemoryPassProposalCheckpoint} from './ChatMemoryPassProposalCheckpoint'
import {OpenAIChatAtomicUnitSemanticExtractor,PreparedAtomicUnitChatMaterializationPipelineService} from '../../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService'
const scope={tenantId:'tenant',turnId:'turn',runId:'main',sessionId:'session',threadId:'thread',userMessageId:'user-message',finalMessageId:'reply',requestedByUserId:'owner'}
function fixture(code='TIMEOUT',change:Record<string,unknown>={}) {
  const metadata={dry_run:false,catalog_variant:true,source_run_id:'main',session_id:'session',thread_id:'thread',
    user_message_id:'user-message',reply_message_id:'reply',requested_by_user_id:'owner'}
  const rows:any={prepared_job:{status:'permanent_error',job_version:'chat_memory_pass',source_job_table:'chat_turn',source_job_id:'turn',
    metrics_json:{memory_pass:metadata},error_json:{cause_code:code}},
    chat_turn:{status:'completed',terminal_reason:'assistant_reply_persisted',cancel_requested_at:null,thread_id:'thread',
      requested_by_user_id:'owner',user_message_id:'user-message',final_message_id:'reply',agent_session_id:'session'},
    chat_threads:{owner_user_id:'owner',is_archived:false},...change}
  const where=vi.fn(),db:any={selectFrom:(table:string)=>{const q:any={select:()=>q,selectAll:()=>q,where:(...args:unknown[])=>{where(...args);return q},executeTakeFirst:async()=>rows[table]};return q}}
  return {db,rows,where,metadata}
}
const unitId=(n:number)=>`${n.toString().padStart(8,'0')}-1111-4111-8111-111111111111`
function proposalCheckpoint(ids: readonly string[]) {
  return {metadata:{schema:'sara.chat-memory-pass-proposal.v1',state:'ready',
    run_id:chatMemoryPassRunId(scope.tenantId,scope.turnId),source:{
      tenantId:scope.tenantId,turnId:scope.turnId,sourceRunId:scope.runId,sessionId:scope.sessionId,
      threadId:scope.threadId,requestedByUserId:scope.requestedByUserId,
      userMessageId:scope.userMessageId,replyMessageId:scope.finalMessageId}},
    content:JSON.stringify({payload:{candidates:{memories:ids.map(unitId=>({unitId}))}}})}
}
beforeEach(()=>{vi.clearAllMocks();m.access.mockResolvedValue({tenantId:'tenant',memberships:[{tenant_id:'tenant',role:'user'}]})})
describe('exact-turn technical-pass fallback admission',()=>{
  it('recovers candidate IDs captured before a terminal schema rejection without a ready proposal',async()=>{
    const {db,rows}=fixture('MEMORY_PASS_SCHEMA_INVALID')
    db.insertInto=()=>{const q:any={values:(row:unknown)=>{rows.agent_session_context_block=row;return q},
      onConflict:()=>q,returning:()=>q,executeTakeFirst:async()=>({id:'checkpoint'})};return q}
    await new ChatMemoryPassProposalCheckpoint(db,{...proposalCheckpoint([]).metadata.source},
      chatMemoryPassRunId(scope.tenantId,scope.turnId)).reserve([unitId(1)])
    expect(rows.agent_session_context_block.content).toBe('{}')
    expect(rows.agent_session_context_block.metadata.state).toBe('started')
    expect(await readMemoryPassFallback(db,scope,'pass-job')).toEqual({pass_job_id:'pass-job',
      failure_code:'MEMORY_PASS_SCHEMA_INVALID',candidate_unit_ids:[unitId(1)]})
  })
  it.each(['schema','run_id'])(
    'does not use another pass checkpoint candidate binding: %s',async key=>{
      const checkpoint=proposalCheckpoint([unitId(1)])
      ;(checkpoint.metadata as Record<string,unknown>)[key]='other'
      const {db}=fixture('TIMEOUT',{agent_session_context_block:checkpoint})
      expect(await readMemoryPassFallback(db,scope,'pass-job')).toEqual({pass_job_id:'pass-job',failure_code:'TIMEOUT'})
    })
  it('returns every server-selected native identity from the exact pass checkpoint, without a shortlist cap',async()=>{
    const ids=Array.from({length:25},(_,i)=>unitId(i+1))
    const {db,where}=fixture('TIMEOUT',{agent_session_context_block:proposalCheckpoint([...ids,ids[0]!,'not-a-unit'])})
    expect(await readMemoryPassFallback(db,scope,'pass-job')).toEqual({
      pass_job_id:'pass-job',failure_code:'TIMEOUT',candidate_unit_ids:ids})
    expect(where).toHaveBeenCalledWith('session_id','=','session')
    expect(where).toHaveBeenCalledWith('block_type','=','chat_memory_pass_proposal')
  })
  it.each(['tenantId','turnId','sourceRunId','sessionId','threadId','requestedByUserId','userMessageId','replyMessageId'])(
    'keeps fallback admission but grants no candidate from a mismatched checkpoint %s',async key=>{
      const checkpoint=proposalCheckpoint([unitId(1)])
      ;(checkpoint.metadata.source as Record<string,unknown>)[key]='foreign'
      const {db}=fixture('TIMEOUT',{agent_session_context_block:checkpoint})
      expect(await readMemoryPassFallback(db,scope,'pass-job')).toEqual({pass_job_id:'pass-job',failure_code:'TIMEOUT'})
    })
  it.each(['{}','invalid JSON'])(
    'does not discard the owner turn when a failed checkpoint has no usable candidates: %s',async content=>{
      const checkpoint={...proposalCheckpoint([unitId(1)]),content}
      const {db}=fixture('TIMEOUT',{agent_session_context_block:checkpoint})
      expect(await readMemoryPassFallback(db,scope,'pass-job')).toEqual({pass_job_id:'pass-job',failure_code:'TIMEOUT'})
    })
  it.each(['TIMEOUT','PROVIDER_ERROR','SCHEMA_INVALID','MEMORY_PASS_WIRE_UNAVAILABLE','ATOMIC_UNIT_FENCE_LOST'])(
    'admits a terminal live %s failure through tenant and fresh owner checks',async code=>{
      const {db,where}=fixture(code)
      expect(await readMemoryPassFallback(db,scope,'pass-job')).toEqual({pass_job_id:'pass-job',failure_code:code})
      expect(where).toHaveBeenCalledWith('tenant_id','=','tenant')
      expect(where).toHaveBeenCalledWith('id','=','pass-job')
      expect(m.access).toHaveBeenCalledWith({requestedTenantId:'tenant',userId:'owner'})
    })
  it.each(['MEMORY_PASS_THREAD_ARCHIVED','MEMORY_PASS_SOURCE_FENCE_INVALID','MEMORY_PASS_ACCESS_DENIED',
    'MEMORY_PASS_LEASE_INVALID','MEMORY_PASS_WRITE_DISABLED','MEMORY_PASS_WIRE_SCOPE_MISMATCH','42501'])(
    'does not enqueue around authority denial %s',async code=>{
      const {db}=fixture(code);expect(await readMemoryPassFallback(db,scope,'pass-job')).toBeNull()
      expect(m.access).not.toHaveBeenCalled()
    })
  it.each(['55P03','40001','40P01','57014'].flatMap(code=>[1,2,3].map(attempt=>({code,attempt}))))(
    'runs classic fallback for $code only after both pass retries (attempt $attempt)',async({code,attempt})=>{
      const {db,rows}=fixture(code);rows.prepared_job.attempt=attempt
      expect(await readMemoryPassFallback(db,scope,'pass-job')).toEqual(attempt>=3
        ? {pass_job_id:'pass-job',failure_code:code} : null)
      if(attempt<3)expect(m.access).not.toHaveBeenCalled()
      else expect(m.access).toHaveBeenCalledOnce()
    })
  it.each(['completed','running','retry_scheduled'])('requires permanent_error, not %s',async status=>{
    const {db,rows}=fixture();rows.prepared_job.status=status
    expect(await readMemoryPassFallback(db,scope,'pass-job')).toBeNull()
  })
  it.each(['dry_run','catalog_variant','compaction_id','source_run_id','thread_id','user_message_id','reply_message_id','requested_by_user_id'])(
    'rejects a different pass mode or source identity: %s',async key=>{
      const {db,metadata}=fixture();(metadata as Record<string,unknown>)[key]=key==='dry_run'?true:key==='catalog_variant'?false:'different'
      expect(await readMemoryPassFallback(db,scope,'pass-job')).toBeNull()
    })
  it('rejects a different source turn rather than generalizing fallback to the thread',async()=>{
    const {db,rows}=fixture();rows.prepared_job.source_job_id='other-turn'
    expect(await readMemoryPassFallback(db,scope,'pass-job')).toBeNull()
  })
  it.each(['archived','changed-owner','cancelled','changed-session','membership-revoked'])(
    'rechecks source/owner after pass failure and denies %s',async change=>{
      const {db,rows}=fixture()
      if(change==='archived')rows.chat_threads.is_archived=true
      if(change==='changed-owner')rows.chat_threads.owner_user_id='other-owner'
      if(change==='cancelled')rows.chat_turn.cancel_requested_at=new Date()
      if(change==='changed-session')rows.chat_turn.agent_session_id='other-session'
      if(change==='membership-revoked')m.access.mockResolvedValue({tenantId:'tenant',memberships:[]})
      expect(await readMemoryPassFallback(db,scope,'pass-job')).toBeNull()
    })
})

describe('fallback correction with a stale selected target',()=>{
  it('completes with the corrected owner fact at the governed writer and no replacement',async()=>{
    const s={tenantId:unitId(101),turnId:unitId(102),runId:unitId(103),sessionId:unitId(104),
      threadId:unitId(105),userMessageId:unitId(106),finalMessageId:unitId(107),requestedByUserId:unitId(108)}
    const at=new Date('2026-11-16T12:00:00Z'),hash='a'.repeat(64),stale=unitId(109),saved=unitId(110)
    const sourceRef={id:unitId(111),source_hash:hash,source_version:1,creator_user_id:s.requestedByUserId,no_ai_usage:false,deleted_at:null}
    const messages=[{id:unitId(112),role:'assistant',content:'TEST 1.69 was founded in 2019.',created_at:new Date(at.getTime()-1000)},
      {id:s.userMessageId,role:'user',content:'No, 2021, please remember that.',created_at:at,ai_context_enabled:true},
      {id:s.finalMessageId,role:'assistant',content:'Understood.',created_at:new Date(at.getTime()+1000),agent_session_run_id:s.runId,chat_turn_id:s.turnId}]
    const metadata={dry_run:false,catalog_variant:true,source_run_id:s.runId,session_id:s.sessionId,thread_id:s.threadId,
      user_message_id:s.userMessageId,reply_message_id:s.finalMessageId,requested_by_user_id:s.requestedByUserId}
    const metrics={tenant_id:s.tenantId,thread_id:s.threadId,turn_id:s.turnId,run_id:s.runId,user_message_id:s.userMessageId,
      final_message_id:s.finalMessageId,requested_by_user_id:s.requestedByUserId,memory_pass_fallback:{pass_job_id:'pass-job',failure_code:'MEMORY_PASS_SCHEMA_INVALID'}}
    const rows:Record<string,unknown>={
      object_ref:sourceRef,
      chat_turn:{status:'completed',terminal_reason:'assistant_reply_persisted',completed_at:at,cancel_requested_at:null,
        thread_id:s.threadId,requested_by_user_id:s.requestedByUserId,user_message_id:s.userMessageId,final_message_id:s.finalMessageId,agent_session_id:s.sessionId},
      chat_threads:{owner_user_id:s.requestedByUserId,is_archived:false},
      agent_session_context_block:{content:'{}',metadata:{schema:'sara.chat-memory-pass-proposal.v1',state:'started',
        run_id:chatMemoryPassRunId(s.tenantId,s.turnId),source:{tenantId:s.tenantId,turnId:s.turnId,sourceRunId:s.runId,
          sessionId:s.sessionId,threadId:s.threadId,requestedByUserId:s.requestedByUserId,
          userMessageId:s.userMessageId,replyMessageId:s.finalMessageId},candidate_unit_ids:[stale]}},
    }
    const db:any={transaction:()=>({setIsolationLevel:()=>({execute:async(work:any)=>work(db)})}),selectFrom:(table:string)=>{
      const filters:Array<[string,unknown]>=[]
      const one=()=>{
        const id=filters.find(([key])=>key==='id')?.[1]
        if(table==='chat_messages')return messages.find(message=>message.id===id)
        if(table==='prepared_job')return id==='pass-job'
          ? {status:'permanent_error',job_version:'chat_memory_pass',source_job_table:'chat_turn',source_job_id:s.turnId,
            metrics_json:{memory_pass:metadata},error_json:{cause_code:'MEMORY_PASS_SCHEMA_INVALID'}}
          : {requirement_id:null,metrics_json:metrics}
        if(table==='agent_session_run')return {id:s.runId}
        return rows[table]
      }
      const q:any={select:()=>q,selectAll:()=>q,distinct:()=>q,innerJoin:()=>q,orderBy:()=>q,forShare:()=>q,forUpdate:()=>q, forNoKeyUpdate: ()=>q,
        where:(key:string,_op:unknown,value:unknown)=>{filters.push([key,value]);return q},
        executeTakeFirst:async()=>one(),execute:async()=>table==='chat_messages'?messages.slice(0,2):[]}
      return q
    }}
    m.access.mockResolvedValue({tenantId:s.tenantId,memberships:[{tenant_id:s.tenantId,role:'user'}]})
    m.completion.mockResolvedValue({choices:[{finish_reason:'stop',message:{content:JSON.stringify({
      source_message_id:s.userMessageId,abstain:false,proposals:[{assertion_id:'a1',source_act:'assertion',label_key:'chat.source_fact',
        statement:'TEST 1.69 was founded in 2021.',source_quote:'No, 2021',provenance:{speaker:'owner',form:'summarized'},updates:'m1',
        about:{kind:'initiative',name:'TEST 1.69'}}],unsupported_statements:[],
    })}}]})
    const extractor=new OpenAIChatAtomicUnitSemanticExtractor(db,{resolve:async()=>({execution:{
      provider_name:'test',model:'test-model',apiKey:'test-only',credentialId:'test-credential',
    }})} as never)
    const materialize=vi.fn(async(_input:unknown)=>({status:'activated' as const,unitId:saved})),stageArtifact=vi.fn(async()=>true)
    const service=new PreparedAtomicUnitChatMaterializationPipelineService(db,{
      store:{loadClaimed:async()=>({preparedJobId:'fallback-job',tenantId:s.tenantId,workerId:'worker',leaseGeneration:1,
        objectRefId:sourceRef.id,sourceHash:hash,sourceVersion:1,processingRevision:'test-v1',priorityClass:'p2',
        parentBrokerRunId:null,noAiUsage:false,deletedAt:null,metrics}),stageArtifact},
      extractor,materializer:{materialize},ledger:{complete:async()=>true,fail:vi.fn()},
    })
    const result=await service.executeClaimed({tenantId:s.tenantId,preparedJobId:'fallback-job',workerId:'worker',leaseGeneration:1})
    expect(result).toMatchObject({completed:true,metrics:{activated:1,rejected:0,unit_ids:[saved],source_complete:true}})
    expect(materialize).toHaveBeenCalledOnce()
    const input=materialize.mock.calls[0]![0] as unknown as {proposal:Record<string,unknown>;extraction:{knownMemoryUnitIds:string[]}}
    expect(input.proposal).toMatchObject({source_quote:'No, 2021',meaning:{value:{type:'string',value:'TEST 1.69 was founded in 2021.'}}})
    expect(input.proposal).not.toHaveProperty('updates')
    expect(input.extraction.knownMemoryUnitIds).toEqual([])
    expect(stageArtifact).toHaveBeenCalledWith(expect.objectContaining({artifact:expect.objectContaining({unit_ids:[saved],unstored_statements:[]})}))
  })
})
