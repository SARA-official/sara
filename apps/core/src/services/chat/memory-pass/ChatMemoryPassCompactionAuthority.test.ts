import {beforeEach,describe,expect,it,vi} from 'vitest'
import {createRecordingKysely} from '../../../tests/recording-kysely'
const m=vi.hoisted(()=>({lease:vi.fn(),access:vi.fn()}))
vi.mock('../../prepared-work/PreparedWorkLedgerService',()=>({PreparedWorkLedgerService:class{hasActiveLease=m.lease}}))
vi.mock('../../TenantAccessService',()=>({TenantAccessService:class{resolveTenantContextFresh=m.access}}))
vi.mock('./ChatMemoryPassTrigger',()=>({readChatMemoryPassFlags:async()=>({enabled:true,dry_run:false,catalog_variant:true}),
 chatMemoryPassSourceRunId:(source:{turnId:string;compactionId?:string})=>`${source.turnId}:${source.compactionId??'normal'}`}))
import {requireChatMemoryPassAuthority} from './ChatMemoryPassAuthority'
const id=(n:number)=>`${String(n).padStart(8,'0')}-1111-4111-8111-111111111111`
const source={tenantId:id(1),requestedByUserId:id(2),threadId:id(3),sessionId:id(4),turnId:id(5),sourceRunId:id(6),userMessageId:id(7),replyMessageId:id(8),compactionId:id(9)}
const authority={source,preparedJobId:id(10),workerId:'test',leaseGeneration:1}
function database(change:Record<string,unknown>={}){
 const rows:any={prepared_job:{source_job_id:source.turnId,job_version:'chat_memory_pass',metrics_json:{memory_pass:{source_run_id:source.sourceRunId,compaction_id:source.compactionId}}},
  chat_turn:{status:'completed',terminal_reason:'assistant_reply_persisted',cancel_requested_at:null,final_message_id:source.replyMessageId,user_message_id:source.userMessageId,requested_by_user_id:source.requestedByUserId,thread_id:source.threadId,agent_session_id:source.sessionId},
  chat_threads:{owner_user_id:source.requestedByUserId,is_archived:false},
  agent_session_run:{finished_at:null,session_id:source.sessionId,chat_turn_id:source.turnId,tool_scope_snapshot_json:{kind:'chat_memory_pass',prepared_job_id:authority.preparedJobId,compaction_id:source.compactionId}},...change}
 const {db,queries}=createRecordingKysely(index=>index===0
  ? [{job:rows.prepared_job,turn:rows.chat_turn,thread:rows.chat_threads,external_runs:[]}]
  : [rows.agent_session_run])
 return{admit:()=>db.transaction().execute(trx=>requireChatMemoryPassAuthority(trx,authority)),queries}
}
beforeEach(()=>{vi.clearAllMocks();m.lease.mockResolvedValue(true);m.access.mockResolvedValue({tenantId:source.tenantId,memberships:[{tenant_id:source.tenantId,role:'user'}]})})
describe('checkpoint-bound pass authority',()=>{
 it('continues denying an archived thread with its own actionable failure code',async()=>{
  const{admit}=database({chat_threads:{owner_user_id:source.requestedByUserId,is_archived:true}})
  await expect(admit()).rejects.toThrow('MEMORY_PASS_THREAD_ARCHIVED')
  expect(m.access).not.toHaveBeenCalled()
 })
 it('retains the finished-answer, lease and current owner fences for a new checkpoint run',async()=>{
  const{admit,queries}=database();await admit()
  expect(queries).toHaveLength(2)
  expect(queries[1]!.sql).toContain('"agent_session_run"."tenant_id"')
  expect(queries[1]!.parameters).toEqual(expect.arrayContaining([source.tenantId,`${source.turnId}:${source.compactionId}`]))
  expect(m.access).toHaveBeenCalledWith({requestedTenantId:source.tenantId,userId:source.requestedByUserId})
 })
 it('denies a different checkpoint even when the same turn already had a pass',async()=>{
  const{admit}=database({prepared_job:{source_job_id:source.turnId,job_version:'chat_memory_pass',metrics_json:{memory_pass:{source_run_id:source.sourceRunId,compaction_id:id(11)}}}})
  await expect(admit()).rejects.toThrow('MEMORY_PASS_SOURCE_FENCE_INVALID')
 })
 it('denies a stale lease before looking at source rows',async()=>{
  m.lease.mockResolvedValue(false);const{admit,queries}=database()
  await expect(admit()).rejects.toThrow('MEMORY_PASS_LEASE_INVALID')
  expect(queries).toHaveLength(0)
 })
 it('denies another owner of the thread',async()=>{
  const{admit}=database({chat_threads:{owner_user_id:id(12),is_archived:false}})
  await expect(admit()).rejects.toThrow('MEMORY_PASS_SOURCE_FENCE_INVALID')
 })
})
