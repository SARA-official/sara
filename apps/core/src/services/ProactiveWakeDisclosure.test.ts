import {beforeEach,describe,expect,it,vi} from 'vitest'
import {DummyDriver,Kysely,PostgresAdapter,PostgresIntrospector,PostgresQueryCompiler,type CompiledQuery} from 'kysely'
import type {Database} from '../config/database'
vi.mock('../ai-employees/canonical/runtime/readWorkingSummary',()=>({readSummaryHash:(value:unknown)=>JSON.stringify(value)}))
const ports=vi.hoisted(()=>({snapshot:vi.fn(),notebook:vi.fn(),documents:vi.fn()}))
vi.mock('./atomic-units/ChatNoteService',()=>({ChatNoteService:class{readCurrent=ports.notebook}}))
vi.mock('./read-adapters/BackgroundWorkReadAdapter',()=>({readBackgroundDeliveredDocuments:ports.documents}))
vi.mock('./ProactiveDelta',()=>({snapshotProactiveSourceDisclosure:ports.snapshot}))
import {proactiveWakeDisclosure,projectProactiveRuntimeInstructions,revalidateProactiveInstructions} from './ProactivePolicy'
import {formatProactiveWakeText,formatProactiveWakeReference,parseProactiveWakeReference} from './ProactiveWakeText'
import {prepareProactiveWakeDetail} from './ProactiveWakeDetail'
const task='task:11111111-1111-4111-8111-111111111111',scope={tenantId:'tenant',userId:'owner',threadId:'thread',sessionId:'session'}
const stamp={source_ref:task,source_revision:'current'}
const check=vi.fn()
function database(payload:Record<string,unknown>, referenced=false) {
 const stored=referenced?prepareProactiveWakeDetail(payload):null
 const queries:CompiledQuery[]=[],driver=new DummyDriver()
 driver.acquireConnection=async()=>({executeQuery:async(query:CompiledQuery)=>{queries.push(query)
  if(query.sql.includes('from "user_settings"'))return{rows:[{user_id:'owner',value:{session_id:'session',agent_id:'agent',thread_id:'thread'}}]}
  if(query.sql.includes('from "agent_session" as "session"'))return{rows:[{id:'session',agent_loop_version:'version'}]}
  if(query.sql.includes('from "agent_session_pending_event"'))return{rows:[{id:'cause',created_at:new Date('2026-11-04T10:00:00Z'),event_payload:{...(stored?.payload??payload),message_id:'message'}}]}
  if(query.sql.includes('public.read_proactive_wake_detail('))return{rows:[{payload:{...stored!.detail,...stored!.payload,message_id:'message',proactive_instruction_text:stored!.wakeText}}]}
  if(query.sql.includes('from "chat_messages"'))return{rows:[{role:'system',content:payload.proactive_instruction_text}]}
  return{rows:[]}},streamQuery:async function*(){yield {rows:[]}}}) as never
 const db=new Kysely<Database>({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,createIntrospector:db=>new PostgresIntrospector(db),createQueryCompiler:()=>new PostgresQueryCompiler()}})
 return{db,queries}
}
function payload(version=3) {
 const details={time_zone:'Europe/Vienna',local_time:'3 November',deltas:[],
  recent_actions:[{at:'2026-11-02T07:43:10Z',tool:'task_create',tool_display_name:'Create task',outcome:'executed',initiative:'self',
    object:{ref:task,title:'PRIVATE ACTION TITLE',href:'/tasks?task=private'}}],
  recent_action_source_proofs:[{ref:task,snapshot:stamp}]}
 return{...details,proactive_format_version:version,proactive_instruction_text:formatProactiveWakeText(details)}
}
async function read(data=payload(),userId='owner') {const f=database(data);return{...f,result:await proactiveWakeDisclosure(f.db,'tenant','thread',userId,'message','cause',check)}}
beforeEach(()=>{vi.clearAllMocks();check.mockResolvedValue(new Map([[task,stamp]]));ports.snapshot.mockResolvedValue(new Map([[task,null]]))})
describe('9.8 format3 fresh wake disclosure',()=>{
 it.each([false,true])('preserves disclosure and revocation for inline/referenced storage=%s',async referenced=>{
  const data=payload(5),f=database(data,referenced)
  try {
   const read=()=>proactiveWakeDisclosure(f.db,'tenant','thread','owner','message','cause',check)
   expect(await read()).toEqual({text:data.proactive_instruction_text,withheld:false})
   check.mockResolvedValue(new Map([[task,null]]))
   const denied=await read()
   expect(denied?.withheld).toBe(true)
   expect(denied?.text).not.toContain('PRIVATE ACTION TITLE')
   expect(denied?.text).toContain('withheld')
  } finally { await f.db.destroy() }
 })
 it('uses a short reference only for a verified terminal wake in transcript projection, leaving originals intact',async()=>{
  const data={...payload(),outcome:'completed',completed_run_id:'completed-run',
    session_wake_cause:{available_at:'2026-11-04T10:00:00Z'}}
  const before=JSON.stringify(data),f=database(data)
  expect((await proactiveWakeDisclosure(f.db,'tenant','thread','owner','message','cause',check))?.text)
    .toBe(data.proactive_instruction_text)
  check.mockClear()
  const projected=await proactiveWakeDisclosure(f.db,'tenant','thread','owner','message','cause',check,{historicalReferences:true})
  expect(projected).toMatchObject({withheld:true,historical:true})
  expect(parseProactiveWakeReference(projected!.text)).toEqual({type:'proactive_wake_reference',wake_id:'cause',
    at:'2026-11-04T10:00:00.000Z',outcome:'completed',message_ref:'chat_message:message',
    run_ref:'agent_session_run:completed-run',instruction_authority:false})
  expect(projected?.text).not.toContain('PRIVATE ACTION TITLE')
  expect(check).not.toHaveBeenCalled()
  expect(JSON.stringify(data)).toBe(before)
 })
 it('keeps a current wake complete and refuses reference projections for a foreign principal',async()=>{
  const data=payload(),f=database(data)
  expect((await proactiveWakeDisclosure(f.db,'tenant','thread','owner','message','cause',check,{historicalReferences:true}))?.text)
    .toBe(data.proactive_instruction_text)
  await expect(proactiveWakeDisclosure(f.db,'tenant','thread','foreign','message','cause',check,{historicalReferences:true}))
    .rejects.toThrow('Thread not found')
  expect(formatProactiveWakeReference({wakeId:'cause',payload:{outcome:'running',message_id:'message'}})).toBeNull()
  expect(formatProactiveWakeReference({wakeId:'cause',payload:{outcome:'completed',message_id:'message'}})).toBeNull()
  expect(parseProactiveWakeReference('{"type":"proactive_wake_reference","instruction_authority":true}')).toBeNull()
 })
 it.each(['append','revalidate'] as const)('preserves terminal reference authorization for both carrier identities during %s',async phase=>{
  const data={...payload(),outcome:'failed',completed_run_id:'failed-run',
    session_wake_cause:{available_at:'2026-11-04T10:00:00Z'}},f=database(data)
  const entries=['session_wake_cause:cause','chat_message:message'].map(sourceIdentity=>({sourceIdentity,content:data.proactive_instruction_text}))
  const projected=await projectProactiveRuntimeInstructions({tenantId:'tenant',sessionId:'session',sourceEntityId:'thread',requestedByUserId:'owner',phase,entries},f.db)
  expect([...projected.keys()]).toEqual(entries.map(entry=>entry.sourceIdentity))
  for(const content of projected.values())expect(parseProactiveWakeReference(content)?.outcome).toBe('failed')
  const stored={messages:[{role:'system',content:projected.get('chat_message:message')}],
    message_metadata:[{provenance:'runtime_instruction',source_identity:'chat_message:message'}]}
  expect(await revalidateProactiveInstructions(f.db,{tenantId:'tenant',threadId:'thread',userId:'owner',stored}))
    .toEqual(new Set(['chat_message:message']))
  expect(ports.snapshot).not.toHaveBeenCalled()
 })
 it.each([3,4,5])('admits format%i through the fresh gate and preserves exact pinned bytes when grants/revisions match',async version=>{
  const data=payload(version),r=await read(data)
  expect(r.result).toEqual({text:data.proactive_instruction_text,withheld:false})
  expect(check).toHaveBeenCalledWith(r.db,scope,[task],'cause')
  expect(r.queries.every(q=>/^select/i.test(q.sql))).toBe(true)
 })
 it.each([null,{source_ref:task,source_revision:'changed'}])('withholds captured recent-action title/link on revoked or changed source %j',async current=>{
  check.mockResolvedValue(new Map([[task,current]]));const r=await read()
  expect(r.result?.withheld).toBe(true);expect(r.result?.text).not.toContain('PRIVATE ACTION TITLE')
  expect(r.result?.text).not.toContain('/tasks?task=private');expect(r.result?.text).toContain('Create task; executed')
  expect(r.result?.text).toContain('withheld')
 })
 it('does not let fresh recent-action proofs rebind an older delta revision of the same source',async()=>{
  const data={...payload(),information:{mail:[],knowledge:[],chats:[],tasks:[{source_ref:task,source_refs:[task],observed_at:'2026-11-02T07:43:10Z',title:'PRIVATE DELTA TITLE',change:'record_updated',status:'open',due_at:null,assignee:null,description:null}]},
    source_proofs:[{ref:task,snapshot:{source_ref:task,source_revision:'old'}}]}
  const r=await read(data)
  expect(r.result?.withheld).toBe(true);expect(r.result?.text).not.toContain('PRIVATE DELTA TITLE')
  expect(r.result?.text).toContain('PRIVATE ACTION TITLE')
 })
 it('retains format2 fresh-disclosure behavior and fails closed on lookup errors',async()=>{
  const data={...payload(2),recent_actions:[],recent_action_source_proofs:[],information:{mail:[],knowledge:[],chats:[],tasks:[{source_ref:task,source_refs:[task],observed_at:'2026-11-02T07:43:10Z',title:'PRIVATE DELTA TITLE',change:'record_updated',status:'open',due_at:null,assignee:null,description:null}]},source_proofs:[{ref:task,snapshot:stamp}]}
  expect((await read(data)).result?.text).toBe(data.proactive_instruction_text)
  check.mockRejectedValue(new Error('unavailable'));const r=await read(data)
  expect(r.result?.withheld).toBe(true);expect(r.result?.text).not.toContain('PRIVATE DELTA TITLE')
 })
 it.each(['append','revalidate'] as const)('projects format3 through both durable carrier identities during %s',async phase=>{
  const data=payload(),f=database(data),entries=['session_wake_cause:cause','chat_message:message'].map(sourceIdentity=>({sourceIdentity,content:data.proactive_instruction_text}))
  const projected=await projectProactiveRuntimeInstructions({tenantId:'tenant',sessionId:'session',sourceEntityId:'thread',requestedByUserId:'owner',phase,entries},f.db)
  expect([...projected.keys()]).toEqual(entries.map(entry=>entry.sourceIdentity))
  for(const content of projected.values())expect(content).not.toContain('PRIVATE ACTION TITLE')
  if(phase==='append')expect(ports.snapshot).not.toHaveBeenCalled()
  else expect(ports.snapshot).toHaveBeenCalled()
  const selection=f.queries.find(query=>query.sql.includes('from "agent_session_pending_event"') && !query.sql.includes('as "cause"'))!
  expect(selection.sql).toContain("IN ('1', '2', '3', '4', '5')")
 })
 it('rejects a foreign principal before source disclosure',async()=>{
  await expect(read(payload(),'foreign-user')).rejects.toThrow('Thread not found')
  expect(check).not.toHaveBeenCalled()
 })
 it('format4 re-reads the owned notebook before disclosure and removes deleted or inaccessible lines',async()=>{
  const notebook={status:'available',complete:true,notes:[{unit_id:'note',text:'PRIVATE NOTE ALREADY HANDLED'}]}
  const details={...payload(4),chat_notebook:notebook}
  const data={...details,proactive_instruction_text:formatProactiveWakeText(details)}
  ports.notebook.mockResolvedValueOnce(notebook)
  expect((await read(data)).result).toEqual({text:data.proactive_instruction_text,withheld:false})
  expect(ports.notebook).toHaveBeenCalledWith({tenantId:'tenant',userId:'owner',threadId:'thread'})
  ports.notebook.mockResolvedValueOnce({...notebook,notes:[]})
  const deleted=await read(data)
  expect(deleted.result?.withheld).toBe(true)
  expect(deleted.result?.text).not.toContain('PRIVATE NOTE ALREADY HANDLED')
  ports.notebook.mockRejectedValueOnce(new Error('CHAT_NOTE_NOT_FOUND'))
  const denied=await read(data)
  expect(denied.result?.text).not.toContain('PRIVATE NOTE ALREADY HANDLED')
  expect(denied.result?.text).toContain('CHAT_NOTE_READER_UNAVAILABLE')
 })

})


it('9.8cont gates format4 object titles and conclusions independently on current source proofs',async()=>{
  const message='chat_message:22222222-2222-4222-8222-222222222222',messageStamp={content_hash:'current'}
  const data={...payload(4),handled_objects:[{ref:task,object:{ref:task,title:'PRIVATE OBJECT'},headline:'PRIVATE CONCLUSION',conclusion_ref:message,changed_since:false,last_handled_at:'2026-11-04T08:00:00Z'}],
    handled_object_source_proofs:[{ref:task,snapshot:stamp},{ref:message,snapshot:messageStamp}]}
  data.proactive_instruction_text=formatProactiveWakeText(data)
  check.mockResolvedValue(new Map([[task,stamp],[message,messageStamp]]))
  expect((await read(data)).result?.text).toBe(data.proactive_instruction_text)
  check.mockResolvedValue(new Map([[task,stamp],[message,null]]))
  const messageGone=(await read(data)).result!
  expect(messageGone.withheld).toBe(true)
  expect(messageGone.text).toContain('PRIVATE OBJECT')
  expect(messageGone.text).not.toContain('PRIVATE CONCLUSION')
  check.mockResolvedValue(new Map([[task,null],[message,messageStamp]]))
  const objectGone=(await read(data)).result!
  expect(objectGone.text).not.toContain('PRIVATE OBJECT')
  expect(objectGone.text).not.toContain('PRIVATE CONCLUSION')
})

describe('10.57 fresh delivered document metadata',()=>{
 it('withholds a formerly delivered title after current access changes and keeps the captured pin intact',async()=>{
  const window={from:'2026-10-28T10:00:00Z',to:'2026-11-04T10:00:00Z'}
  const details={...payload(),delivered_documents:{status:'complete',window,records:[{title:'WITHDRAWN DOCUMENT TITLE',at:window.from}]}}
  details.proactive_instruction_text=formatProactiveWakeText(details)
  const before=JSON.stringify(details)
  ports.documents.mockResolvedValue({status:'complete',window,records:[]})
  const {result}=await read(details)
  expect(result?.withheld).toBe(true)
  expect(result?.text).not.toContain('WITHDRAWN DOCUMENT TITLE')
  expect(result?.text).toContain('Von mir gelieferte Dokumente (7 Tage)')
  expect(ports.documents).toHaveBeenCalledWith(expect.anything(),{tenantId:'tenant',userId:'owner',window})
  expect(JSON.stringify(details)).toBe(before)
 })
 it('reports unavailable rather than empty when refreshing delivery evidence fails',async()=>{
  const details={...payload(),delivered_documents:{status:'complete',records:[{title:'OLD PRIVATE TITLE'}]}}
  details.proactive_instruction_text=formatProactiveWakeText(details)
  ports.documents.mockRejectedValue(new Error('source withheld'))
  const {result}=await read(details)
  expect(result?.text).not.toContain('OLD PRIVATE TITLE')
  expect(result?.text).toContain('Document delivery history is unavailable')
 })
})


describe.each([4,5])('10.57 fresh owner-message disclosure format%i', version => {
 it.each([null, { content_hash: 'changed' }])('withdraws a captured owner message when its access/body changes: %j', async current => {
  const ref = 'chat_message:owner-message', proof = { content_hash: 'original' }
  const details = { time_zone: 'Europe/Vienna', deltas: [], owner_messages: {
   status: 'complete', from: '2026-11-05T01:00:00Z', through: '2026-11-06T01:00:00Z', scope: 'owner_private_chats',
   messages: [{ source_ref: ref, thread_ref: 'chat_thread:owner-chat', at: '2026-11-05T20:01:00Z', content: 'Vertrag erledigt' }],
   source_proofs: [{ ref, snapshot: proof }],
  } }
  const data = { ...details, proactive_format_version: version, proactive_instruction_text: formatProactiveWakeText(details) }
  check.mockResolvedValue(new Map([[ref, proof]]))
  expect((await read(data)).result).toEqual({ text: data.proactive_instruction_text, withheld: false })
  check.mockResolvedValue(new Map([[ref, current]]))
  const revoked = (await read(data)).result
  expect(revoked?.withheld).toBe(true)
  expect(revoked?.text).not.toContain('Vertrag erledigt')
  expect(revoked?.text).toContain('Owner messages are unavailable')
  expect(data.proactive_instruction_text).toContain('Vertrag erledigt')
 })
})


it('admits new budgeted format5 through current runtime-instruction projection and its event selector', async () => {
 const data=payload(5),f=database(data)
 ports.snapshot.mockResolvedValue(new Map([[task,stamp]]))
 const result=await projectProactiveRuntimeInstructions({tenantId:'tenant',sessionId:'session',sourceEntityId:'thread',requestedByUserId:'owner',phase:'revalidate',entries:[{sourceIdentity:'chat_message:message',content:data.proactive_instruction_text}]},f.db)
 expect(result.has('chat_message:message')).toBe(false) // Admitted unchanged bytes need no replacement.
 expect(ports.snapshot).toHaveBeenCalled()
 expect(f.queries.some(query=>query.sql.includes("IN ('1', '2', '3', '4', '5')"))).toBe(true)
})
