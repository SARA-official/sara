import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { afterAll, describe, expect, it, vi } from 'vitest'
const m=vi.hoisted(()=>{
  const state:any={actualDb:null,starts:[],outcomes:[],calls:0,completed:false}
  state.db=new Proxy({}, {get:(_target,key)=>{const value=state.actualDb?.[key];return typeof value==='function'?value.bind(state.actualDb):value}})
  return state
})
vi.mock('../../config/database',async original=>({...await original<any>(),getDatabase:()=>m.db}))
vi.mock('../../ai-runtime/gateway/capturingProviderClientDispatcher',()=>({createProviderClientDispatcher:(dependencies:any)=>({call:async(input:any)=>{
  if(++m.calls!==1)throw Error('RECOVERY_REPLAY_ONE_LOGICAL_CALL_ONLY')
  const {ProviderClientDispatcher}=await import('../../ai-runtime/gateway/ProviderClientDispatcher')
  const {replayBudget}=await import('../../tests/b-memory-replay-budget')
  const ledger={start:async(value:any)=>{
    if(m.starts.length)throw Error('RECOVERY_REPLAY_ONE_PHYSICAL_ATTEMPT_ONLY')
    m.starts.push(value);return{attemptId:value.attemptId,duplicate:false}
  },finish:async(value:any)=>{m.outcomes.push(value);return{duplicate:false}}}
  const dispatcher=new ProviderClientDispatcher({...dependencies,ledger,budget:replayBudget(m.db,m.starts),
    capacityAdmission:{acquire:async()=>({admitted:true,bypassed:false,waitMs:0,release:async()=>{}})}} as never)
  const request=input.providerRequest.request
  const system=request.messages?.find((message:any)=>message.role==='system')?.content??request.system??request.instructions
  expect(typeof system==='string'&&system.startsWith(m.expectedSystemPrefix)).toBe(true)
  m.wire=input.runtime_context.metadata.recovery_wire
  expect(m.wire.request_projection).toBe('proactive_stopped_request_reference')
  expect(m.wire.estimated_input_tokens).toBeLessThan(30_000)
  console.info('[Recovery shadow]',{stage:'provider_start',estimated_input:m.wire.estimated_input_tokens,source_body_count:m.wire.bodyStepCount})
  const raw=await dispatcher.call({...input,runtime_context:{...input.runtime_context,
    metadata:{...input.runtime_context.metadata,test_actor:'lane:unterbau',run_origin:'lane_test'}}})
  const usage=raw.usage??{},total=usage.prompt_tokens??usage.input_tokens??null
  const cached=usage.prompt_cache_hit_tokens??usage.cache_read_input_tokens??usage.prompt_tokens_details?.cached_tokens??usage.input_tokens_details?.cached_tokens??null
  m.usage={total,cached,new:typeof total==='number'&&typeof cached==='number'?total-cached:null}
  m.finish=raw.choices?.[0]?.finish_reason??raw.stop_reason??raw.status??null
  console.info('[Recovery shadow]',{stage:'provider_return',usage:m.usage,stop_reason:m.finish})
  return raw
}})}))
import {closeDemoReads,createShadowDatabase,readDemo} from '../../tests/b-memory-replay-shadow'
import {enterDatabaseTenantContext} from '../DatabaseTenantContext'
import {renderSharedSaraVoicePrefix} from '../../ai-employees/canonical/sharedVoice'
import {collectStoppedChatReply} from './chatSemanticMessages'
const hash=(text:string)=>createHash('sha256').update(text).digest('hex')
afterAll(async()=>{
  if(process.env.SARA_RECOVERY_REPORT&&!m.completed)writeFileSync(process.env.SARA_RECOVERY_REPORT,JSON.stringify({...m.report,status:'shadow_failed',
    provider_calls:m.calls,physical_attempts:m.starts.length,usage:m.usage??null,stop_reason:m.finish??null,
    recovery_wire:m.wire??null,demo_sql_writes:0},null,2)+'\n')
  await closeDemoReads()
})
describe('stored stopped B recovery: one canonical provider shadow',()=>{
  it.runIf(process.env.SARA_RECOVERY_REPLAY==='1')('runs the actual collector with read-only source and local accounting ports',async()=>{
    const tenant='00000000-0000-4000-8000-000000000001',owner='84485db2-0c69-411a-bb35-39eeb31349f1'
    const input={tenantId:tenant,threadId:'d661344e-7c02-4d4e-a047-ba8c76674cae',
      userMessageId:'6ce78e18-7e89-44a9-95b7-9c2491e4e2e8',runId:'fda1af92-75a3-425b-bdc1-48ad190335d6',userId:owner}
    enterDatabaseTenantContext({tenantId:tenant,userId:owner,tenantRole:'user',isPlatformAdmin:false})
    const shadow=createShadowDatabase();m.actualDb=shadow.db
    const rows=await readDemo(`select metadata->>'owner_prefix' owner_prefix from agent_session_context_block where tenant_id=$1
      and block_type='chat_owner_prompt' and metadata->>'thread_id'=$2 and metadata->>'source_message_id'=$3
      and metadata->>'actor_user_id'=$4`,[tenant,input.threadId,input.userMessageId,owner])
    expect(rows.length).toBe(1);m.expectedSystemPrefix=renderSharedSaraVoicePrefix(rows[0].owner_prefix)
    const steps=readFileSync('/tmp/unterbau1057-recovery-source-steps.jsonl','utf8').trim().split('\n').map(line=>JSON.parse(line))
    const before=hash(JSON.stringify(steps))
    console.info('[Recovery shadow]',{stage:'source_bound',source_steps:steps.length,source_sha256:before})
    const result=await collectStoppedChatReply(shadow.db,input,'runtime_failed',steps)
    const text=result?.content??''
    const partialMarker=/\b(?:teil(?:ergebnis|stand|weise)|zwischenstand|partial|unvollständig)\b/iu.test(text)
    const responsePath=process.env.SARA_RECOVERY_RESPONSE??'/tmp/unterbau-1057-recovery-shadow-response.txt'
    writeFileSync(responsePath,text+'\n',{mode:0o600})
    m.report={scope:'actual stopped collector + canonical AIService/provider gateway; read-only Demo source; local ledger/budget only',
      status:'provider_returned',usage:m.usage,stop_reason:m.finish,provider_calls:m.calls,physical_attempts:m.starts.length,
      nonempty_complete_reply:Boolean(text.trim()&&!result?.messageParams?.outputLimitReached),partial_marker_present:partialMarker,
      raw_uuid_present:/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/iu.test(text),word_count:text.match(/\S+/gu)?.length??0,
      response_sha256:hash(text),response_private_file:responsePath,
      owner_system_prefix_sha256:hash(m.expectedSystemPrefix),fixed_owner_prefix_preserved:true,source_steps_sha256:before,source_steps_unchanged:true,
      recovery_wire:m.wire,demo_sql_writes:0,shadow_sql_writes:shadow.counts.shadowWrites,
      limitations:['Stored-case shadow; not ONLINE recovery acceptance','Truthful-partial wording requires private review; no response text in report']}
    if(process.env.SARA_RECOVERY_REPORT)writeFileSync(process.env.SARA_RECOVERY_REPORT,JSON.stringify(m.report,null,2)+'\n')
    expect(m.calls).toBe(1);expect(m.starts.length).toBe(1)
    expect(m.usage.total).toBeLessThan(30_000);expect(text.trim().length).toBeGreaterThan(0)
    expect(result?.messageParams?.outputLimitReached).toBe(false)
    expect(['length','max_tokens']).not.toContain(m.finish)
    expect(hash(JSON.stringify(steps))).toBe(before)
    if(process.env.SARA_RECOVERY_DENY_UUIDS==='1')expect(m.report.raw_uuid_present).toBe(false)
    m.report.status='completed'
    if(process.env.SARA_RECOVERY_REPORT)writeFileSync(process.env.SARA_RECOVERY_REPORT,JSON.stringify(m.report,null,2)+'\n')
    m.completed=true;await shadow.db.destroy()
  },300000)
})
