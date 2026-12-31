import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../../../tests/recording-kysely'
const m=vi.hoisted(()=>({settings:vi.fn(),ensure:vi.fn(),claim:vi.fn(),execute:vi.fn()}))
vi.mock('../../TenantSettingsService',()=>({TenantSettingsService:class{getSetting=m.settings}}))
vi.mock('../../prepared-work/PreparedWorkLedgerService',()=>({PreparedWorkLedgerService:class{ensure=m.ensure;claim=m.claim}}))
vi.mock('./ChatMemoryPassExecutor',()=>({ChatMemoryPassExecutor:class{executeClaimed=m.execute}}))
import {chatMemoryPassRunId,writePreCompactionScratchpad} from './ChatMemoryPassTrigger'
const id=(n:number)=>`${String(n).padStart(8,'0')}-1111-4111-8111-111111111111`
const input={tenantId:id(1),userId:id(2),threadId:id(3),sessionId:id(4),compactionId:id(10)}
beforeEach(()=>{vi.clearAllMocks();m.settings.mockResolvedValue({enabled:true,dry_run:false,catalog_variant:true});m.ensure.mockResolvedValue({id:id(11)});m.claim.mockResolvedValue({claimed:true,envelope:{leaseGeneration:1}});m.execute.mockResolvedValue({completed:true})})
describe('pre-compaction uses the existing claimed memory writer',()=>{
 it('binds a separate checkpoint job/run to the last completed owned turn and awaits its note receipt',async()=>{
  const {db,queries}=createRecordingKysely(index=>index===0?[{id:id(5),user_message_id:id(6),final_message_id:id(7),agent_session_run_id:id(8)}]
   :index===1?[{id:id(5)}]:index===2?[{status:'completed',metrics_json:{}}]
   :[{result_json:{tool_result:{entries:[{kind:'chat_note',unit_id:id(12),activated:true}]}}}])
  expect(await writePreCompactionScratchpad(db,input)).toEqual({status:'committed',unitIds:[id(12)],sourceTurnId:id(5)})
  expect(m.ensure.mock.calls[0]![0]).toMatchObject({sourceJobId:id(5),jobVersion:'chat_memory_pass',
   idempotencyKey:`chat-memory-pass:compaction:${input.compactionId}`,
   metrics:{memory_pass:{compaction_id:input.compactionId,source_run_id:id(8),requested_by_user_id:input.userId}}})
  expect(m.execute).toHaveBeenCalledWith(expect.objectContaining({tenantId:input.tenantId,preparedJobId:id(11),leaseGeneration:1}))
  expect(queries[0]!.sql).toContain('"thread"."owner_user_id" =')
  expect(queries[0]!.parameters).toEqual(expect.arrayContaining([input.tenantId,input.userId,input.threadId,input.sessionId,'assistant_reply_persisted']))
  expect(chatMemoryPassRunId(input.tenantId,id(5),input.compactionId)).not.toBe(chatMemoryPassRunId(input.tenantId,id(5)))
  expect(chatMemoryPassRunId(input.tenantId,id(5),input.compactionId)).toBe(chatMemoryPassRunId(input.tenantId,id(5),input.compactionId))
  await db.destroy()
 })
 it('honors disabled or dry-run settings instead of creating a bypass writer',async()=>{
  m.settings.mockResolvedValue({enabled:true,dry_run:true,catalog_variant:true})
  const {db,queries}=createRecordingKysely(()=>[])
  expect(await writePreCompactionScratchpad(db,input)).toEqual({status:'memory_pass_disabled',unitIds:[]})
  expect(m.ensure).not.toHaveBeenCalled();expect(queries).toHaveLength(0)
  await db.destroy()
 })
 it('does not invent a source when no completed owned turn exists',async()=>{
  const {db}=createRecordingKysely(()=>[])
  expect(await writePreCompactionScratchpad(db,input)).toEqual({status:'no_completed_source_turn',unitIds:[]})
  expect(m.ensure).not.toHaveBeenCalled()
  await db.destroy()
 })
})
