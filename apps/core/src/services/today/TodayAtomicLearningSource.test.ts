import {beforeEach,describe,it,expect,vi} from 'vitest'
import {DummyDriver,Kysely,PostgresAdapter,PostgresIntrospector,PostgresQueryCompiler,type CompiledQuery} from 'kysely'
import {createRequire} from 'node:module'
const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
const mocks=vi.hoisted(()=>({receipts:vi.fn(),resolveTenantConnection:vi.fn()}))
vi.mock('../atomic-units/KnowledgeRetractionService',()=>({KnowledgeRetractionService:class {readReceiptUnits=mocks.receipts}}))
vi.mock('../../db/connection',()=>({resolveTenantConnection:mocks.resolveTenantConnection}))
import {readTodayAtomicLearnings,todayLearningWindow} from './TodayAtomicLearningSource'
import {projectTodayLearnings} from './TodayLearningProjection'
const scope={tenantId:'00000000-0000-4000-8000-000000000001',userId:'84485db2-0c69-411a-bb35-39eeb31349f1'}
const now=new Date('2026-11-10T10:00:00Z'),visit='2026-11-09T18:00:00Z'
const first='10000000-0000-4000-8000-000000000001',second='10000000-0000-4000-8000-000000000002'
const quoteIdentity={address_hash:'a'.repeat(64),source_hash:'b'.repeat(64),source_version:'1',role:'supporting'}
function sourceEvidence(overrides:any={}){return {...quoteIdentity,object_ref_id:'30000000-0000-4000-8000-000000000001',
 object_type:'chat_message',object_id:'30000000-0000-4000-8000-000000000002',
 provenance:{source:'owner',form:'literal',origin:'chat'},locator_type:'text_span',...overrides}}
function receipt(overrides:any={}){return {activated:true,unit_type:'fact',value:{type:'string',value:'Original gespeicherte Aussage'},
 assessment:{confirmation_state:'unreviewed'},lineage:{origin_kind:'model',sources:[],evidence_refs:[sourceEvidence()]},qualifiers:{schema_id:'empty.v1',schema_version:1,fields:{}},...overrides}}
function fixture(candidates:any[], revoked=new Set<string>()){
 let offset=0
 const queries:CompiledQuery[]=[],driver=new DummyDriver()
 const visibilityQueries:CompiledQuery[]=[]
 driver.acquireConnection=async()=>({executeQuery:async(query:CompiledQuery)=>{
  if(query.sql === "SELECT set_config('app.atomic_unit_visibility_mode', 'bulk', true)"){
   visibilityQueries.push(query)
   return {rows:[]}
  }
  queries.push(query)
  if(query.sql.includes('atomic_unit_today_learning_v3')){
   const rows=candidates.slice(offset,offset+101).map(candidate=>({quoted_evidence:[quoteIdentity],...candidate,__sara_keyset_cursor:JSON.stringify([candidate.created_at,candidate.id])}))
   offset+=100
   return {rows}
  }
  if(query.sql.includes('from "atomic_unit" as "unit"'))return {rows:candidates.filter(row=>query.parameters.includes(row.id)&&!revoked.has(row.id))
    .map(row=>({unit_id:row.id,object_type:row.id===first?'contact':null,object_id:row.id===first?'20000000-0000-4000-8000-000000000001':null}))}
  throw Error('unexpected query/write')
 }})as never
 const db=new Kysely<any>({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,createIntrospector:db=>new PostgresIntrospector(db),createQueryCompiler:()=>new PostgresQueryCompiler()}})
 mocks.resolveTenantConnection.mockReturnValue(db)
 return {db,queries,visibilityQueries}
}
beforeEach(()=>{vi.clearAllMocks();mocks.receipts.mockResolvedValue(new Map())})
describe('K3b atomic learned source',()=>{
 it.each([0,1,100,101])('hydrates only the current page and rechecks %i visible origins',async count=>{
  const rows=Array.from({length:count},(_,i)=>({id:'10000000-0000-4000-8000-'+String(i+1).padStart(12,'0'),created_at:now.toISOString()}))
  const revoked=new Set<string>(),f=fixture(rows,revoked)
  mocks.receipts.mockImplementation(async (_scope,ids:string[])=>{
   revoked.add(first)
   return new Map(ids.map(id=>[id,receipt()]))
  })
  try{
   const result=await readTodayAtomicLearnings(f.db,scope,now,visit)
   expect(result.items.map(item=>item.metadata.atomic_unit_id)).toEqual(rows.slice(1).map(row=>row.id))
   expect(result.receipts.has(first)).toBe(false)
   expect(mocks.receipts.mock.calls.map(([,ids])=>ids.length)).toEqual(count===101?[100,1]:count?[count]:[])
   if(count===101)expect(f.queries.map(q=>q.sql.includes('atomic_unit_today_learning_v3'))).toEqual([true,false,true,false])
  }finally{await f.db.destroy()}
 })
 it('requires a quoted external evidence link and accepts only owner-authored chat messages',async()=>{
  const f=fixture([]),stored=new DatabaseSync(':memory:')
  try{
   await readTodayAtomicLearnings(f.db,scope,now,visit)
   const query=f.queries[0]!.sql
   const joinStart=query.indexOf('JOIN atomic_unit_evidence evidence')
   const filterStart=query.indexOf('AND evidence.quote_text IS NOT NULL',joinStart)
   const groupStart=query.indexOf('GROUP BY',filterStart)
   const havingStart=query.indexOf('HAVING bool_or(',groupStart)
   const end=query.indexOf('), heartbeat_units AS MATERIALIZED',havingStart)
   expect(joinStart).toBeGreaterThan(0);expect(filterStart).toBeGreaterThan(joinStart)
   expect(groupStart).toBeGreaterThan(filterStart);expect(havingStart).toBeGreaterThan(groupStart)
   expect(end).toBeGreaterThan(havingStart)
   // SQLite uses max over booleans in place of PostgreSQL bool_or.
   stored.function('btrim', (value) => typeof value === 'string' ? value.replace(/^ +| +$/g, '') : null)
   const joins=query.slice(joinStart,query.indexOf('WHERE unit.confirmation_state',joinStart))
   const quoteFilter=query.slice(filterStart,groupStart)
   const having=query.slice(havingStart,end).replace('bool_or(', 'max(')
   stored.exec(`
    CREATE TABLE atomic_unit(id TEXT,tenant_id TEXT,workspace_key TEXT);
    CREATE TABLE atomic_unit_evidence(unit_id TEXT,tenant_id TEXT,workspace_key TEXT,evidence_object_ref_id TEXT,quote_text TEXT);
    CREATE TABLE object_ref(id TEXT,tenant_id TEXT,workspace_key TEXT,object_type TEXT,object_id TEXT,deleted_at TEXT,no_ai_usage INTEGER);
    CREATE TABLE chat_messages(id TEXT,thread_id TEXT,role TEXT);
    CREATE TABLE chat_threads(id TEXT,tenant_id TEXT,owner_user_id TEXT);
    INSERT INTO atomic_unit VALUES
      ('email-quote','tenant','workspace'),('owner-message-quote','tenant','workspace'),
      ('run-only','tenant','workspace'),('assistant-quote','tenant','workspace'),
      ('blank-quote','tenant','workspace'),('foreign-owner','tenant','workspace'),
      ('deleted-source','tenant','workspace'),('no-ai-source','tenant','workspace'),
      ('foreign-evidence-tenant','tenant','workspace'),('foreign-evidence-workspace','tenant','workspace');
    INSERT INTO object_ref VALUES
      ('email-ref','tenant','workspace','email_message','email',NULL,0),
      ('owner-msg-ref','tenant','workspace','chat_message','owner-msg',NULL,0),
      ('run-ref','tenant','workspace','chat_run','run',NULL,0),
      ('assistant-msg-ref','tenant','workspace','chat_message','assistant-msg',NULL,0),
      ('blank-ref','tenant','workspace','contact','contact',NULL,0),
      ('foreign-msg-ref','tenant','workspace','chat_message','foreign-msg',NULL,0),
      ('deleted-ref','tenant','workspace','document','doc','deleted',0),
      ('no-ai-ref','tenant','workspace','contact','contact-no-ai',NULL,1),
      ('foreign-tenant-ref','other-tenant','workspace','contact','other-contact',NULL,0),
      ('foreign-workspace-ref','tenant','other-workspace','contact','other-contact',NULL,0);
    INSERT INTO chat_threads VALUES ('owner-thread','tenant','84485db2-0c69-411a-bb35-39eeb31349f1'),('foreign-thread','tenant','other-owner');
    INSERT INTO chat_messages VALUES ('owner-msg','owner-thread','user'),('assistant-msg','owner-thread','assistant'),('foreign-msg','foreign-thread','user');
    INSERT INTO atomic_unit_evidence VALUES
      ('email-quote','tenant','workspace','email-ref','quoted mail text'),
      ('owner-message-quote','tenant','workspace','owner-msg-ref','owner said this'),
      ('run-only','tenant','workspace','run-ref','run has no external source'),
      ('assistant-quote','tenant','workspace','assistant-msg-ref','assistant said this'),
      ('blank-quote','tenant','workspace','blank-ref','   '),
      ('foreign-owner','tenant','workspace','foreign-msg-ref','other user text'),
      ('deleted-source','tenant','workspace','deleted-ref','deleted document quote'),
      ('no-ai-source','tenant','workspace','no-ai-ref','restricted quote'),
      ('foreign-evidence-tenant','other-tenant','workspace','foreign-tenant-ref','foreign tenant quote'),
      ('foreign-evidence-workspace','tenant','other-workspace','foreign-workspace-ref','foreign workspace quote');
   `)
   const selected=stored.prepare(`WITH request_scope AS (SELECT $owner_user_id AS user_id)
    SELECT unit.id FROM atomic_unit unit CROSS JOIN request_scope scope ${joins}
    WHERE true ${quoteFilter} GROUP BY unit.id ${having} ORDER BY unit.id`).all({'$owner_user_id':scope.userId} as never)
   expect(selected.map((row:any)=>row.id)).toEqual(['email-quote','owner-message-quote'])
  }finally{stored.close();await f.db.destroy()}
 })
 it('excludes proactive subjects and heartbeat origins while keeping owner-chat and missing-lineage rows',async()=>{
  const f=fixture([])
  const stored=new DatabaseSync(':memory:')
  try{
   await readTodayAtomicLearnings(f.db,scope,now,visit)
   // Execute the production exclusion sets and membership predicates against the scoped fixture.
   const query=f.queries[0]!.sql
   const setStart=query.indexOf('proactive_subjects AS MATERIALIZED')
   const setEnd=query.indexOf(', assessed_units AS (',setStart)
   const proactiveStart=query.indexOf('AND (unit.subject_object_ref_id IS NULL',setEnd)
   const proactiveEnd=query.indexOf('AND EXISTS (',proactiveStart)
   const heartbeatStart=query.indexOf('heartbeat_units AS MATERIALIZED',proactiveEnd)
   const heartbeatEnd=query.indexOf('SELECT unit.id, unit.created_at, unit.quoted_evidence',heartbeatStart)
   const start=query.indexOf('WHERE unit.id NOT IN (SELECT unit_id FROM heartbeat_units)',heartbeatEnd)
   const end=query.indexOf(') as "repository_rows"',start)
   expect(setStart).toBeGreaterThan(0);expect(setEnd).toBeGreaterThan(setStart)
   expect(proactiveStart).toBeGreaterThan(setEnd);expect(proactiveEnd).toBeGreaterThan(proactiveStart)
   expect(heartbeatStart).toBeGreaterThan(proactiveEnd);expect(heartbeatEnd).toBeGreaterThan(heartbeatStart)
   expect(start).toBeGreaterThan(heartbeatEnd);expect(end).toBeGreaterThan(start)
   const exclusionSets=query.slice(setStart,setEnd)
   const proactiveExclusion=query.slice(proactiveStart,proactiveEnd)
   const heartbeatUnits=query.slice(heartbeatStart,heartbeatEnd)
   const exclusion=query.slice(start,end)
   stored.exec(`
    CREATE TABLE atomic_unit(id TEXT,tenant_id TEXT,workspace_key TEXT,subject_object_ref_id TEXT);
    CREATE TABLE object_ref(id TEXT,tenant_id TEXT,object_type TEXT,object_id TEXT);
    CREATE TABLE chat_threads(id TEXT,tenant_id TEXT,assigned_agent_id TEXT);
    CREATE TABLE agent(id TEXT,tenant_id TEXT,agent_key TEXT);
    CREATE TABLE atomic_unit_materialization_operation(unit_id TEXT,tenant_id TEXT,workspace_key TEXT,candidate_id TEXT,candidate_created_at TEXT,outcome TEXT);
    CREATE TABLE atomic_unit_candidate(id TEXT,tenant_id TEXT,workspace_key TEXT,origin_run_id TEXT,created_at TEXT);
    CREATE TABLE agent_session_run(id TEXT,tenant_id TEXT,run_type TEXT);
    INSERT INTO agent VALUES ('b','owner','sara-proactive-owner'),('a','owner','sara-assistant');
    INSERT INTO chat_threads VALUES ('b-thread','owner','b'),('owner-thread','owner','a');
    INSERT INTO object_ref VALUES ('b-subject','owner','chat_thread','b-thread'),
      ('owner-subject','owner','chat_thread','owner-thread'),('user-subject','owner','user','user');
    INSERT INTO atomic_unit VALUES
      ('b-manual','owner','workspace','b-subject'),
      ('b-heartbeat-user','owner','workspace','user-subject'),
      ('owner-chat','owner','workspace','owner-subject'),
      ('owner-no-origin','owner','workspace','owner-subject'),
      ('other-tenant-origin','owner','workspace','owner-subject'),
      ('other-workspace-origin','owner','workspace','owner-subject'),
      ('owner-duplicate','owner','workspace','owner-subject'),('stale-candidate','owner','workspace','owner-subject'),
      ('no-subject','owner','workspace',NULL);
    INSERT INTO agent_session_run VALUES ('heartbeat','owner','heartbeat'),('chat','owner','chat'),('foreign','other','heartbeat');
    INSERT INTO atomic_unit_candidate VALUES ('hb','owner','workspace','heartbeat','1'),('chat','owner','workspace','chat','1'),
      ('foreign','other','workspace','foreign','1'),('foreign-workspace','owner','other','heartbeat','1');
    INSERT INTO atomic_unit_materialization_operation VALUES ('b-heartbeat-user','owner','workspace','hb','1','activated'),
      ('owner-chat','owner','workspace','chat','1','activated'),('other-tenant-origin','other','workspace','foreign','1','activated'),
      ('other-workspace-origin','owner','other','foreign-workspace','1','activated'),
      ('owner-duplicate','owner','workspace','hb','1','duplicate_merged'),('stale-candidate','owner','workspace','hb','0','activated');
   `)
   const selected=stored.prepare(`WITH request_scope AS (SELECT 'owner' AS tenant_id, 'workspace' AS workspace_key),
    ${exclusionSets}, quoted_units AS (SELECT unit.* FROM atomic_unit unit WHERE true ${proactiveExclusion}),
    ${heartbeatUnits} SELECT unit.id FROM quoted_units unit ${exclusion} ORDER BY unit.id`).all()
   expect(selected.map(row=>row.id)).toEqual(['no-subject','other-tenant-origin','other-workspace-origin','owner-chat','owner-duplicate','owner-no-origin','stale-candidate'])
   expect(mocks.receipts).not.toHaveBeenCalled()
  }finally{stored.close();await f.db.destroy()}
 })
 it('uses the saved visit, falling back to seven days only for an unusable boundary',()=>{
  expect(todayLearningWindow(now,visit).from.toISOString()).toBe(visit.replace('Z','.000Z'))
  for(const missing of [undefined,null,'invalid','2027-01-01T00:00:00Z']){
   expect(todayLearningWindow(now,missing)).toMatchObject({from:new Date('2026-11-03T10:00:00Z'),basis:'seven_days'})
  }
 })
 it('selects model/unreviewed identities without a result cap and reads values only through AU4',async()=>{
  const f=fixture([{id:first,created_at:'2026-11-10T09:00:00Z'},{id:second,created_at:'2026-11-10 08:00:00.123456+00'}])
  mocks.receipts.mockResolvedValue(new Map([[first,receipt()],[second,receipt()]]))
  try{
   const source=await readTodayAtomicLearnings(f.db,scope,now,visit)
   const result=projectTodayLearnings(source.items,source.receipts,source.subjects)
   expect(f.visibilityQueries).toHaveLength(1)
   expect(result.learned.map(row=>row.unit_id)).toEqual([first,second])
   expect(result.learned[0]).toMatchObject({text:'Original gespeicherte Aussage',metadata:{primary_entity_type:'contact',primary_entity_id:'20000000-0000-4000-8000-000000000001',content_source:'atomic'}})
   expect(result.learned[1]!.metadata?.primary_entity_id).toBeNull()
   expect(result.learned[1]!.created_at).toBe('2026-11-10 08:00:00.123456+00')
   expect(mocks.receipts).toHaveBeenCalledWith(scope,[first,second])
   const query=f.queries[0]!
   expect(query.sql).toContain("unit.creation_origin_kind = 'model'")
   expect(query.sql).toContain("unit.confirmation_state = 'unreviewed'")
   expect(query.sql).toContain('SELECT DISTINCT ON (unit.id, unit.created_at)')
   expect(query.sql).toContain('ORDER BY unit.id, unit.created_at, assessment.created_at DESC, assessment.id DESC')
   expect(query.sql).toContain('order by "created_at" desc nulls last, "id" desc nulls last')
   expect(query.sql).toContain('evidence.tenant_id = unit.tenant_id')
   expect(query.sql).toContain('evidence.workspace_key = unit.workspace_key AND evidence.unit_id = unit.id')
   expect(query.sql).toContain('evidence.quote_text IS NOT NULL AND length(btrim(evidence.quote_text)) > 0')
   expect(query.sql).toContain("evidence.evidence_role IN ('supporting', 'independent_confirmation', 'visual_confirmation')")
   expect(query.sql).not.toContain("'quote',evidence.quote_text")
   expect(source).toMatchObject({candidateCount:2,modelOnlyCount:0,unverifiedCount:0})
   expect(query.sql).not.toMatch(/unit\.(?:value_json|value_ciphertext)/)
   expect(query.parameters).toEqual([scope.tenantId,'00000000-0000-0000-0000-000000000000',new Date(visit),now,scope.userId,101])
   expect(f.queries[1]!.sql).toContain('"subject"."deleted_at" is null')
   expect(f.queries[1]!.sql).toContain('"subject"."no_ai_usage" =')
   expect(f.queries[1]!.sql).toContain('"subject"."tenant_id" = "unit"."tenant_id"')
  }finally{await f.db.destroy()}
 })
 it('excludes owner-confirmed, rejected, retired, unreadable and non-model results even after candidate selection',async()=>{
  const ids=Array.from({length:6},(_,i)=>`10000000-0000-4000-8000-00000000000${i+1}`)
  const f=fixture(ids.map(id=>({id,created_at:now})))
  mocks.receipts.mockResolvedValue(new Map([
   [ids[0],receipt({assessment:{confirmation_state:'user_confirmed'}})],
   [ids[1],receipt({assessment:{confirmation_state:'user_rejected'}})],
   [ids[2],receipt({activated:false})],
   [ids[3],receipt({lineage:{origin_kind:'user',sources:[]}})],
   [ids[4],receipt({assessment:{confirmation_state:'system_confirmed'}})],
  ]))
  try{const result=await readTodayAtomicLearnings(f.db,scope,now,visit);expect(result.items).toEqual([]);expect(f.queries).toHaveLength(1)}finally{await f.db.destroy()}
 })
 it('excludes model-only and missing per-unit proof without hiding the inventory',async()=>{
  const f=fixture([{id:first,created_at:now},{id:second,created_at:now,quoted_evidence:[]}])
  mocks.receipts.mockResolvedValue(new Map([
   [first,receipt({lineage:{origin_kind:'model',sources:[],evidence_refs:[sourceEvidence({
    provenance:{source:'sara',form:'inferred',origin:'chat'}})]}})],
   [second,receipt()],
  ]))
  try{
   const result=await readTodayAtomicLearnings(f.db,scope,now,visit)
   expect(result.items).toEqual([])
   expect(result).toMatchObject({candidateCount:2,modelOnlyCount:1,unverifiedCount:1})
   expect(mocks.receipts).toHaveBeenCalledWith(scope,[first,second])
   expect(f.queries).toHaveLength(1)
  }finally{await f.db.destroy()}
 })
 it('requires the quoted evidence identity itself to survive current AU4 source admission',async()=>{
  const ids=Array.from({length:5},(_,i)=>`10000000-0000-4000-8000-00000000000${i+1}`)
  const f=fixture(ids.map(id=>({id,created_at:now})))
  mocks.receipts.mockResolvedValue(new Map([
   [ids[0],receipt({lineage:{origin_kind:'model',sources:[],evidence_refs:[sourceEvidence({address_hash:'c'.repeat(64)})]}})],
   [ids[1],receipt({lineage:{origin_kind:'model',sources:[],evidence_refs:[sourceEvidence({source_hash:'c'.repeat(64)})]}})],
   [ids[2],receipt({lineage:{origin_kind:'model',sources:[],evidence_refs:[sourceEvidence({source_version:'2'})]}})],
   [ids[3],receipt({lineage:{origin_kind:'model',sources:[],evidence_refs:[sourceEvidence({role:'contextual'})]}})],
   [ids[4],receipt({lineage:{origin_kind:'model',sources:[sourceEvidence()],evidence_refs:[]}})],
  ]))
  try{
   const result=await readTodayAtomicLearnings(f.db,scope,now,visit)
   expect(result.items).toEqual([])
   expect(result).toMatchObject({candidateCount:5,modelOnlyCount:0,unverifiedCount:5})
   expect(f.queries).toHaveLength(1)
  }finally{await f.db.destroy()}
 })
 it('admits genuine quoted external evidence alongside assistant evidence and links only per-unit mail proof',async()=>{
  const contextual={...sourceEvidence(),object_type:'email_message',object_id:'40000000-0000-4000-8000-000000000001'}
  const mail=sourceEvidence({object_type:'email_message',object_id:'40000000-0000-4000-8000-000000000002',
   provenance:{source:'mail',form:'summarized',origin:'chat'}})
  const f=fixture([{id:first,created_at:now}])
  mocks.receipts.mockResolvedValue(new Map([[first,receipt({lineage:{origin_kind:'model',sources:[contextual],evidence_refs:[
   sourceEvidence({address_hash:'d'.repeat(64),provenance:{source:'sara',form:'inferred',origin:'chat'}}),mail,
  ]}})]]))
  try{
   const result=await readTodayAtomicLearnings(f.db,scope,now,visit)
   expect(result.items).toHaveLength(1)
   expect(result.items[0]!.metadata.mail_source_refs).toEqual([`email_message:${mail.object_id}`])
   expect(result).toMatchObject({candidateCount:1,modelOnlyCount:0,unverifiedCount:0})
  }finally{await f.db.destroy()}
 })
 it('does not call a reader or invent data for an empty inventory',async()=>{
  const f=fixture([])
  try{expect((await readTodayAtomicLearnings(f.db,scope,now,null)).items).toEqual([]);expect(mocks.receipts).not.toHaveBeenCalled()}finally{await f.db.destroy()}
 })
})
