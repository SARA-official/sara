import { createHash, randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { afterAll, describe, expect, it, vi } from 'vitest'
const m=vi.hoisted(()=>{
 const state:any={actualDb:null,tables:null,job:null,writes:[],providerStarts:[],providerOutcomes:[],proposals:null,dispatcher:null,responses:[]}
 state.db=new Proxy({}, {get:(_target,key)=>{const value=state.actualDb?.[key];return typeof value==='function'?value.bind(state.actualDb):value}})
 return state
})
vi.mock('../../../config/database',async original=>({...await original<any>(),getDatabase:()=>m.db}))
vi.mock('../../../ai-runtime/gateway/capturingProviderClientDispatcher',()=>({createProviderClientDispatcher:(_dependencies:any,observer:any)=>({call:async(input:any)=>{
 if(!m.dispatcher){
  const {ProviderClientDispatcher}=await import('../../../ai-runtime/gateway/ProviderClientDispatcher')
  const ledger={start:async(value:any)=>{m.providerStarts.push(value);return{attemptId:value.attemptId,duplicate:false}},finish:async(value:any)=>{m.providerOutcomes.push(value);return{duplicate:false}}}
  // Persistence ports are local shadow state. The real gateway still owns credential selection,
  // egress policy, serialization, transport, and the admitted model's output capability.
  const {replayBudget}=await import('../../../tests/b-memory-replay-budget')
  const budget=replayBudget(m.db,m.providerStarts);m.budget=budget
  m.dispatcher=new ProviderClientDispatcher({ledger,budget,capacityAdmission:{acquire:async()=>({admitted:true,bypassed:false,waitMs:0,release:async()=>{}})}} as never)
 }
 await observer?.({identity:{startedAt:new Date(),resolvedModel:input.providerRequest.request.model,toolRound:input.runtime_context.metadata?.tool_round},status:'disabled',storedRequest:null})
 console.info('[B replay provider]',{model:input.providerRequest.request.model,max_output_tokens:input.providerRequest.request.max_tokens??input.providerRequest.request.max_output_tokens})
 if(m.expectedSystem)expect(input.providerRequest.request.messages?.[0]).toEqual(m.expectedSystem)
 if(m.expectedSeparateSystem!==undefined)expect(input.providerRequest.request.system??input.providerRequest.request.instructions).toEqual(m.expectedSeparateSystem)
 const raw=await m.dispatcher.call({...input,runtime_context:{...input.runtime_context,metadata:{...input.runtime_context.metadata,test_actor:'lane:unterbau',run_origin:'lane_test'}}})
 const {DeepSeekChatCompletionsAdapter}=await import('../../../ai-runtime/adapters/DeepSeekChatCompletionsAdapter')
 const {readMemoryPassProposal}=await import('../../../services/chat/memory-pass/ChatMemoryPassModel')
 const parsed=new DeepSeekChatCompletionsAdapter().parseResponse({profile:{} as never,raw_response:raw,previous_messages:[],runtime_context:input.runtime_context})
 const reported=raw.usage??{}, cached=reported.prompt_cache_hit_tokens??reported.cache_read_input_tokens??reported.prompt_tokens_details?.cached_tokens??reported.input_tokens_details?.cached_tokens??null
 const safeKeys=(value:any)=>value&&typeof value==='object'&&!Array.isArray(value)?Object.keys(value).filter(key=>/^[A-Za-z_][A-Za-z0-9_]{0,47}$/.test(key)).slice(0,20):[]
 const diagnostic:any={stop_reason:parsed.stop_reason,usage:{...parsed.usage,cached_input_tokens:cached,new_input_tokens:typeof cached==='number'?parsed.usage.input_tokens-cached:null},tool_validation_codes:parsed.tool_calls.map(c=>c.validation_error?.code??null),argument_shapes:parsed.tool_calls.map(c=>({root_keys:safeKeys(c.arguments_json),entries_type:Array.isArray((c.arguments_json as any)?.entries)?'array':typeof (c.arguments_json as any)?.entries,entry_count:Array.isArray((c.arguments_json as any)?.entries)?(c.arguments_json as any).entries.length:null}))}
 try{readMemoryPassProposal(parsed);diagnostic.valid=true}catch(error){diagnostic.valid=false;diagnostic.fields=(error as any).fields??[];diagnostic.code=(error as any).code??null}
 m.responses.push(diagnostic);console.info('[B replay response]',diagnostic)
 return raw
}})}))
import { closeDemoReads, createShadowDatabase, readBootstrap, readDemo } from '../../../tests/b-memory-replay-shadow'
import { runtimeEventDedupId } from './emitRuntimeEvent'
import { enterDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
afterAll(async()=>{
 if(process.env.SARA_MEMORY_DELTA_REPORT && !m.completed)writeFileSync(process.env.SARA_MEMORY_DELTA_REPORT,JSON.stringify({status:'shadow_failed',responses:m.responses,provider_outcomes:m.providerOutcomes.map((x:any)=>({status:x.terminalStatus,usage:x.usage,error:x.errorCode})),demo_sql_writes:0},null,2)+'\n')
 await closeDemoReads()
})
const T='00000000-0000-4000-8000-000000000001',U='84485db2-0c69-411a-bb35-39eeb31349f1'
describe('stored B source: detached memory delta shadow replay',()=>{
 it.runIf(process.env.SARA_MEMORY_DELTA_REPLAY==='1')('uses the production delta selector and real model without persistent writes',async()=>{
  const jobId=process.env.SARA_MEMORY_DELTA_JOB_ID??'8041f810-60b0-4c85-a511-d8a70803c07b'
  expect(jobId).toMatch(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu)
  const seed=readBootstrap(`select j.metrics_json->'memory_pass' as metadata,t.*,th.owner_user_id,a.model_id,a.ingress_environment,a.ingress_release_sha,a.tool_scope_snapshot_json,a.id as agent_session_run_id from prepared_job j join chat_turn t on t.id=j.source_job_id::uuid and t.tenant_id=j.tenant_id join chat_threads th on th.id=t.thread_id and th.tenant_id=t.tenant_id join agent_session_run a on a.id=(j.metrics_json->'memory_pass'->>'source_run_id')::uuid and a.tenant_id=t.tenant_id where j.id='${jobId}' and j.tenant_id='${T}'`)[0]
  expect(Boolean(seed && seed.owner_user_id===U && seed.requested_by_user_id===U)).toBe(true)
  enterDatabaseTenantContext({tenantId:T,userId:seed.requested_by_user_id,tenantRole:'user',isPlatformAdmin:false})
  const shadow=createShadowDatabase();m.actualDb=shadow.db;m.tables=shadow.tables
  const source={tenantId:T,turnId:seed.id,sessionId:seed.agent_session_id,sourceRunId:seed.metadata.source_run_id,threadId:seed.thread_id,requestedByUserId:seed.requested_by_user_id,userMessageId:seed.user_message_id,replyMessageId:seed.final_message_id}
  const wireId=runtimeEventDedupId('chat-memory-pass-wire',T,source.sourceRunId)
  const saved=(await readDemo(`select metadata from agent_session_context_block where tenant_id=$1 and session_id=$2 and id=$3 and block_type='chat_memory_pass_wire'`,[T,source.sessionId,wireId]))[0]
  expect(Boolean(saved)).toBe(true)
  const snapshot={source,metadata:saved.metadata.wire}
  const first=snapshot.metadata.messages_json[0]
  const policy=first?.images.length===0?JSON.parse(first.segments.join('')):null
  m.expectedSystem=policy?.role==='system'||policy?.role==='developer'?policy:null
  m.expectedSeparateSystem=snapshot.metadata.system_json===undefined?undefined:JSON.parse(snapshot.metadata.system_json)
  expect(m.expectedSystem!==null||m.expectedSeparateSystem!==undefined).toBe(true)
  const reply=(await readDemo(`select id,thread_id,role,semantic_type,content,message_params from chat_messages where id=$1 and thread_id=$2`,[source.replyMessageId,source.threadId]))[0]
  expect(reply.role).toBe('assistant')
  const beforeHash=createHash('sha256').update(JSON.stringify(saved.metadata)).digest('hex')
  console.info('[Memory delta shadow]',{stage:'scoped_source_loaded'})
  // The same server-owned range selector and private model builder used by the executor.
  const delta=await (await import('./chatMemoryPassWire')).readChatMemoryPassDelta(shadow.db,source)
  console.info('[Memory delta shadow]',{stage:'delta_selected',source_turns:delta.sources.length,has_previous_pass:delta.previous_pass_ref!==null})
  if (process.env.SARA_MEMORY_DELTA_SELECT_ONLY==='1') {
    const projected=(await import('../../../services/chat/memory-pass/ChatMemoryPassRequestBuilder')).projectChatMemoryPassDelta(source,delta)
    if(process.env.SARA_MEMORY_DELTA_REPORT)writeFileSync(process.env.SARA_MEMORY_DELTA_REPORT,JSON.stringify({selector_only:true,source_run_id:source.sourceRunId,receipt:projected.receipt,projected_chars:JSON.stringify(projected.body).length,source_wire_sha256:beforeHash},null,2)+'\n')
    m.completed=true;await shadow.db.destroy();return
  }
  const {buildChatMemoryPassCandidateBlock}=await import('../../../services/chat/memory-pass/ChatMemoryPassCandidateBlock')
  const {runChatMemoryPassModel}=await import('../../../services/chat/memory-pass/ChatMemoryPassModel')
  const candidates=await buildChatMemoryPassCandidateBlock(shadow.db,source)
  const result=await runChatMemoryPassModel(shadow.db,{source,authorizedSource:source,runId:randomUUID(),snapshot,delta,reply:{...reply,tenant_id:T},candidateEnvelope:candidates.envelope})
  expect(Array.isArray(result.proposals.entries)).toBe(true)
  expect(m.responses.at(-1)?.valid).toBe(true)
  expect(createHash('sha256').update(JSON.stringify(saved.metadata)).digest('hex')).toBe(beforeHash)
  const report={scope:'production delta selector and detached MemoryPass model; real provider gateway, read-only Demo source, local shadow usage/budget ports; no MemoryCommitService writes',source_run_id:source.sourceRunId,turn_id:source.turnId,source_wire_sha256:beforeHash,delta,proposed_entry_count:(result.proposals.entries as unknown[]).length,proposed_note_count:(result.proposals.entries as any[]).filter(entry=>entry.kind==='chat_note').length,delta_receipt:result.deltaReceipt??null,usage:{total:result.usage?.input_tokens??null,cached:result.usage?.cached_input_tokens??null,new:result.usage?.input_tokens!==undefined&&result.usage?.cached_input_tokens!==undefined?result.usage.input_tokens-result.usage.cached_input_tokens:null},fixed_system_preserved:!!m.expectedSystem||m.expectedSeparateSystem!==undefined,provider_outcomes:m.providerOutcomes.map((x:any)=>({status:x.terminalStatus,usage:x.usage,error:x.errorCode})),demo_sql_writes:0,limitations:['Shadow proposal only; no durable notes committed','Not a live B wake acceptance']}
  // The full delta contains owner evidence: retain counts/hash only in the report.
  delete (report as any).delta
  if(process.env.SARA_MEMORY_DELTA_REPORT)writeFileSync(process.env.SARA_MEMORY_DELTA_REPORT,JSON.stringify(report,null,2)+'\n')
  m.completed=true
  await shadow.db.destroy()
 },360000)
})
