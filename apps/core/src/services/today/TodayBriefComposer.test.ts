vi.mock('./TodayAtomicLearningSource',()=>({readTodayAtomicLearnings:async()=>({items:[],receipts:new Map(),subjects:new Map()})}))
vi.mock('./TodaySourceProjection',async importOriginal=>({...await importOriginal<typeof import('./TodaySourceProjection')>(),readTodaySourceLabels:async()=>[]}))
vi.mock('../read-adapters/BackgroundWorkReadAdapter',()=>({readBackgroundDeliveredDocuments:async()=>({status:'complete',records:[]}),readBackgroundSourceObjects:mocks.resultObjects,readBackgroundSourceObject:vi.fn(async()=>null)}))
vi.mock('../StartService',()=>({StartService:class {readAttentionSection=mocks.attention}}))
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
const mocks = vi.hoisted(() => ({attention:vi.fn(),infos:vi.fn(),summary:vi.fn(),issues:vi.fn(),needsYou:vi.fn(),questions:vi.fn(),results:vi.fn(),resultObjects:vi.fn()}))
vi.mock('../TaskWaitRecipient',()=>({loadOpenTaskHumanQuestions:mocks.questions}))
vi.mock('../NotificationService',()=>({NotificationService:class {readTodayResultReady=mocks.results;readOpenSaraInfos=mocks.infos;readStoredSummary=mocks.summary;readOpenIntegrationIssues=mocks.issues;readOpenTaskNeedsYou=mocks.needsYou}}))
vi.mock('../../config/database',async(importOriginal)=>({
  ...await importOriginal<typeof import('../../config/database')>(),
  getDatabase:vi.fn(),
}))
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { TodayBriefComposer, emptyTodayPage, TODAY_SOURCE_SECTIONS } from './TodayBriefComposer'
import { defaultBriefingBuildScope } from '../lagebild/BriefingBuildScope'
import { projectSavedBriefingHints } from '../lagebild/BriefingProjection'
import { todayResponseSchema } from '@sara/contracts'
const scope = {tenantId:'tenant',userId:'user'}
const now = new Date('2026-11-09T12:00:00.000Z')
const withScope = <T>(run:()=>T) => runWithDatabaseTenantContext({...scope,tenantRole:'user',isPlatformAdmin:false},run)
function fixture(rows:any[],allowLocaleRead=false) {
  const queries:CompiledQuery[] = [],registryQueries:CompiledQuery[]=[], driver = new DummyDriver()
  driver.acquireConnection = async () => ({executeQuery:async (query:CompiledQuery) => {
    if(allowLocaleRead&&query.sql.includes('from "user_preferences"'))return {rows:[{ui_locale:'de'}]}
    if(query.sql.includes('public.test_object_marker')){registryQueries.push(query);return {rows:[]}}
    queries.push(query)
    if (!query.sql.startsWith('select') || !query.sql.includes('from "lagebild_section"')) throw Error('unexpected source/write')
    return {rows:rows.map(row=>({section:'today',...row}))}
  }}) as never
  const db = new Kysely<any>({dialect:{createDriver:()=>driver,createAdapter:()=>new PostgresAdapter(),createIntrospector:d=>new PostgresIntrospector(d),createQueryCompiler:()=>new PostgresQueryCompiler()}})
  return {db,queries,registryQueries,service:new TodayBriefComposer(db)}
}
beforeEach(()=>{vi.clearAllMocks();mocks.results.mockResolvedValue([]);mocks.resultObjects.mockResolvedValue(new Map());mocks.attention.mockResolvedValue({items:[],source_status:{}});mocks.summary.mockImplementation(async(input:any)=>({open_integration_issues:await mocks.issues(input),unread_count:0,new_count:0,test_count:0,active_issue_count:0,toast_pending_count:0}));mocks.issues.mockResolvedValue([]);mocks.infos.mockResolvedValue([]);mocks.needsYou.mockResolvedValue([]);mocks.questions.mockResolvedValue([])})
describe('10.78 S-01 saved Today carrier',()=>{
  it('builds only from allowed saved sections, no debug payloads or test rows enter the page',async()=>{
    const f=fixture(TODAY_SOURCE_SECTIONS.map(section=>({section,as_of:now,state:'ready',stale_since:null,
      payload:{items:[{title:'TEST 10.78 1200',is_test:true}],test_items:[{title:'TEST hidden'}],decision_trace:'private trace',excluded_items:['secret'],starter_x:'secret',saved_hints:{items:[],test_items:[],limitations:[]}}})))
    const result=await withScope(()=>f.service.compose(scope,now,'Europe/Vienna'))
    expect(f.queries).toHaveLength(1)
    expect(f.queries[0]!.parameters).toEqual([scope.tenantId,scope.userId,...TODAY_SOURCE_SECTIONS])
    expect(f.queries[0]!.sql).not.toContain('user_notification')
    expect(result.today.page).toEqual({...emptyTodayPage(now,'Europe/Vienna'),prepared:[],counts:{call:0,fix:0,prep:0,know:0,done:0,work:0,tasks_open:0},hints:[],integration_issues:[],hint_types:{holiday:true,overlap:true,mail:true,calendar_change:true}})
    expect(result.today.parts.hints).toEqual({as_of:now.toISOString(),state:'ready',stale_since:null})
    expect(JSON.stringify(result.today.page)).not.toContain('TEST')
    expect(JSON.stringify(result)).not.toMatch(/private trace|excluded_items|starter_x|secret/)
    expect(result.items).toEqual([]);expect(result.test_items.length).toBeGreaterThan(0)
    await f.db.destroy()
  })
  it('GET reads saved Today/calendar/task carriers in one SELECT with both actor fences and returns a valid pending page without any initializer',async()=>{
    const f=fixture([])
    const result=await withScope(()=>f.service.read(scope))
    expect(result.state).toBe('pending');expect(result.as_of).toBeNull();expect(result.source_reads).toBe(0)
    expect(todayResponseSchema.safeParse(result).success).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(100_000)
    expect(f.queries).toHaveLength(1)
    expect(mocks.issues).not.toHaveBeenCalled();expect(mocks.needsYou).not.toHaveBeenCalled();expect(mocks.questions).not.toHaveBeenCalled()
    expect(f.queries[0]!.parameters).toEqual([scope.tenantId,scope.userId,'today',...TODAY_SOURCE_SECTIONS])
    // Of the other sections only their stand is read, never their content.
    expect(f.queries[0]!.sql).toContain("WHEN section IN ('today','tasks') THEN payload\n      END")
    expect(result.page.items).toEqual([])
    await f.db.destroy()
  })
  it('keeps the last stored page when stale or unavailable, exposes per-part timestamps, strips debug fields',async()=>{
    const page=emptyTodayPage(now), staleSince='2026-11-09T12:01:00.000Z'
    page.summary=['A saved literal fact']
    const f=fixture([{payload:{time_zone:'Europe/Vienna',today:{page:{...page,decision_trace:'secret'},parts:{tasks:{as_of:now.toISOString(),state:'unavailable',stale_since:null}}}},as_of:now,state:'unavailable',stale_since:staleSince}])
    const result=await withScope(()=>f.service.read(scope))
    expect(result.page.summary).toEqual(page.summary);expect(result.state).toBe('unavailable')
    expect(result.parts.tasks?.state).toBe('unavailable');expect(result.parts.tasks?.as_of).toBe(now.toISOString())
    expect(result.stale_since).toBe(staleSince);expect(JSON.stringify(result)).not.toContain('secret')
    expect(f.queries).toHaveLength(1)
    await f.db.destroy()
  })
  it('discloses sanitized saved Test rows only on explicit opt-in, with exact stored counts and no source read',async()=>{
    const page=emptyTodayPage(now)
    const f=fixture([{payload:{time_zone:'Europe/Vienna',collapsed_test_count:1,test_items:[{section:'tasks',ref:'task:test',title:'TEST 10.78 task',source_refs:['task:test'],raw_headers:'secret'}],today:{page,parts:{},test_counts:{tasks:1}}},as_of:now,state:'ready'}])
    const ordinary=await withScope(()=>f.service.read(scope,{locale:'de'}))
    expect(ordinary).toMatchObject({test_count:1,test_counts:{tasks:1},locale:'de',source_reads:0})
    expect(ordinary.test_items).toBeUndefined();expect(JSON.stringify(ordinary)).not.toContain('TEST')
    const tests=await withScope(()=>f.service.read(scope,{includeTests:true,locale:'de'}))
    expect(tests.test_items).toEqual([{section:'tasks',ref:'task:test',title:'TEST 10.78 task',source_refs:['task:test']}])
    expect(JSON.stringify(tests)).not.toContain('secret');expect(f.queries).toHaveLength(2)
    expect(mocks.issues).not.toHaveBeenCalled();await f.db.destroy()
  })
  it('never serves an old ready page after registry invalidation cleared the carrier',async()=>{
    const f=fixture([{section:'today',payload:null,as_of:now,state:'pending',stale_since:now}])
    const result=await withScope(()=>f.service.read(scope,{includeTests:true}))
    expect(result.state).toBe('pending')
    expect(result.page.items).toEqual([])
    expect(result.page.atHand.tasks.items).toEqual([])
    expect(result.source_reads).toBe(0)
    expect(f.registryQueries).toHaveLength(0)
    await f.db.destroy()
  })
  it('rejects absent or foreign actor before touching the DB',async()=>{
    const f=fixture([])
    await expect(f.service.read(scope)).rejects.toMatchObject({code:'TODAY_USER_CONTEXT_REQUIRED'})
    await expect(withScope(()=>f.service.compose({...scope,userId:'other'},now,'UTC'))).rejects.toMatchObject({code:'TODAY_USER_CONTEXT_REQUIRED'})
    expect(f.queries).toHaveLength(0);await f.db.destroy()
  })
})

describe('10.78 S-03 saved hints and integration facts',()=>{
  it('uses the same saved hint selection as Briefing, literal sentences/refs and no model or debug fields',async()=>{
    const saved={items:[
      {ref:'lagebild_hint:overlap:a',type:'overlap',sentence:'Two real appointments overlap.',source_refs:['calendar_event:a','calendar_event:b'],decision_trace:['secret'],is_test:false},
      {ref:'lagebild_hint:mail:a',type:'mail',sentence:'Disabled mail hint.',source_refs:['email_message:a'],is_test:false}],
      test_items:[{ref:'lagebild_hint:overlap:test',type:'overlap',sentence:'TEST 10.78 1240',is_test:true,source_refs:['calendar_event:test']}],
      limitations:[],source_refs:[],collapsed_test_count:1}
    const config=defaultBriefingBuildScope();config.hint_types.mail=false
    const f=fixture([{section:'important_mail',as_of:now,state:'ready',stale_since:null,payload:{briefing_scope:config,saved_hints:saved}}])
    const issue={id:'issue',account_id:'account',provider:'imap',account_email:'owner@example.test',error_class:'auth',href:'/settings/integrations',read_at:null,created_at:now.toISOString()}
    mocks.issues.mockResolvedValue([issue])
    const result=await withScope(()=>f.service.compose(scope,now,'Europe/Vienna'))
    const canonical=projectSavedBriefingHints(saved,config.hint_types)
    expect(result.today.page.hints.map((h:any)=>h.sentence)).toEqual(canonical.items.map(h=>h.sentence))
    expect(result.today.page.hints).toEqual([{ref:'lagebild_hint:overlap:a',type:'overlap',sentence:'Two real appointments overlap.',source_refs:['calendar_event:a','calendar_event:b'],overlap_state:'pending',conflicts:[]}])
    expect(result.today.page.integration_issues).toEqual([issue])
    expect(result.today.page.hint_types.mail).toBe(false)
    expect(result.source_refs).toEqual(['calendar_event:test','calendar_event:a','calendar_event:b','notification:issue'])
    expect(JSON.stringify(result.today.page)).not.toMatch(/TEST|Disabled mail/)
    expect(JSON.stringify(result)).not.toMatch(/secret|decision_trace|Disabled mail/)
    expect(mocks.issues).toHaveBeenCalledWith(scope)
    await f.db.destroy()
  })
  it('respects saved disabled hints even if the next configuration would enable them',async()=>{
    const config=defaultBriefingBuildScope();config.sections.hints=false
    const f=fixture([{section:'important_mail',as_of:now,state:'ready',stale_since:null,payload:{briefing_scope:config,saved_hints:{items:[{sentence:'hidden'}],test_items:[],limitations:[]}}}])
    const result=await withScope(()=>f.service.compose(scope,now,'Europe/Vienna',defaultBriefingBuildScope()))
    expect(result.today.page.hints).toEqual([]);expect(result.today.page.integration_issues).toEqual([])
    await f.db.destroy()
  })
})

describe('10.78 S-04 current delivered task questions',()=>{
  const delivery=(id:string,ask:string|null='ask')=>({id,title:'Florence wartet auf dich',body:'Stored question',entity_type:'task',entity_id:'task',href:'/tasks?task=task',metadata:ask?{ask_id:ask}: {}})
  it('keeps each delivery once, joins its owner-scoped canonical question, preserves literal paragraphs and stable links',async()=>{
    const f=fixture([])
    mocks.needsYou.mockResolvedValue([delivery('notice'),delivery('legacy',null)])
    mocks.questions.mockResolvedValue([{ask_id:'ask',task_id:'task',task_title:'Actual source task',question:'First line\n\nExact full question?',agent_name:'Florence',is_test:false}])
    const first=await withScope(()=>f.service.compose(scope,now,'Europe/Vienna'))
    const second=await withScope(()=>f.service.compose(scope,now,'Europe/Vienna'))
    expect(mocks.questions).toHaveBeenCalledWith(f.db,{...scope,askIds:['ask']})
    const items=first.today.page.items
    expect(items).toHaveLength(2);expect(new Set(items.map((item:any)=>item.ref)).size).toBe(2)
    expect(items[0]).toMatchObject({id:'notification:notice',ref:'notification:notice',section:'call',title:'Actual source task',href:'/tasks?task=task',kicker:'Florence',paragraphs:['First line','Exact full question?'],actions:[],sources:[]})
    expect(items[0]).not.toHaveProperty('proposal');expect(items[0]).not.toHaveProperty('figures');expect(items[0].gap).toEqual(['First line\n\nExact full question?'])
    expect(items[1]).toMatchObject({ref:'notification:legacy',title:'Florence wartet auf dich',paragraphs:['Stored question']})
    expect(items[1]).not.toHaveProperty('kicker')
    expect(second.today.page.items).toEqual(items)
    expect(first.source_refs).toEqual(['task:task','notification:notice','notification:legacy'])
    await f.db.destroy()
  })
  it('never adds an orphan canonical Ask that has no active delivered notification, or an explicit test question',async()=>{
    const f=fixture([])
    mocks.needsYou.mockResolvedValue([delivery('test')])
    mocks.questions.mockResolvedValue([{ask_id:'ask',task_id:'task',task_title:'TEST 10.78 1250',question:'Test question',is_test:true},{ask_id:'orphan',task_title:'Unsent question',is_test:false}])
    const result=await withScope(()=>f.service.compose(scope,now,'Europe/Vienna'))
    expect(result.today.page.items).toEqual([])
    expect(result.source_refs).toEqual([])
    await f.db.destroy()
  })
})

describe('S07 distinct saved count authorities',()=>{
  it.each([0,1,2,5,8])('keeps native page, bell and attention populations independent (bell=%i)',async count=>{
    mocks.summary.mockResolvedValue({open_integration_issues:[],unread_count:count,new_count:count,test_count:7,active_issue_count:count,toast_pending_count:count})
    mocks.needsYou.mockResolvedValue([{id:'notice',type:'task.needs_you',title:'Actual task question',body:'Stored request',entity_type:'task',entity_id:'task',metadata:{},href:'/tasks?task=task',created_at:now.toISOString()}])
    mocks.attention.mockResolvedValue({items:[
      {id:'sara_info:read',kind:'info',title:'Stored info',reason:'Original reason',href:'/work',metadata:{}},
      {id:'task_question:ask',kind:'task',title:'Actual question',reason:'Stored question?',href:'/tasks?task=task',metadata:{}},
      {id:'sara_info:test',kind:'info',title:'TEST 10.78 info',reason:'Grund: worker_failed',href:'/work',metadata:{is_test:true,notification_id:'test',source_ref:'task:test'}},
    ],source_status:{}})
    mocks.infos.mockResolvedValue([{id:'read',type:'sara.info',title:'Stored info',body:'Original reason',href:'/work',metadata:{},created_at:now.toISOString()},{id:'test',type:'sara.info',title:'TEST 10.78 info',body:'Grund: worker_failed',href:'/work',metadata:{is_test:true,source_ref:'task:test'},created_at:now.toISOString()}])
    const f=fixture([]),built=await withScope(()=>f.service.compose(scope,now,'Europe/Vienna'))
    expect(built.today.page.counts.call).toBe(2)
    expect(built.today.source_counts.page).toMatchObject({as_of:now.toISOString(),counts:{call:2}})
    expect(built.today.source_counts.bell).toMatchObject({unread_count:count,active_issue_count:count,test_count:7})
    expect(built.today.source_counts.attention).toMatchObject({total_count:3,ordinary_count:2,test_count:1,task_question_count:1})
    expect(Number.isFinite(Date.parse(built.today.source_counts.bell.as_of))).toBe(true)
    expect(Number.isFinite(Date.parse(built.today.source_counts.attention.as_of))).toBe(true)
    const saved=fixture([{payload:built,as_of:now,state:'ready',stale_since:null}])
    const result=await withScope(()=>saved.service.read(scope,{locale:'de'}))
    expect(JSON.stringify(result)).not.toContain('TEST');expect(result.test_count).toBe(1)
    expect(result.count_notes?.call).toMatchObject({reason:'different_populations',differs_in_saved_snapshot:count!==2,text:expect.stringContaining('Glocke')})
    const tests=await withScope(()=>saved.service.read(scope,{locale:'de',includeTests:true}))
    expect(tests.test_items?.[0]).toMatchObject({source_type:'sara.info',text:'Grund: worker_failed',display_text:'Grund: Der Hintergrunddienst ist ausgefallen'})
    expect(tests.source_reads).toBe(0);expect(saved.queries).toHaveLength(2)
    await f.db.destroy();await saved.db.destroy()
  })
})


describe('10.78 C admitted result source composition',()=>{
 it('stores source-owned title/link/result and fences once; GET remains saved-only with source_reads zero',async()=>{
  const id='10000000-0000-4000-8000-000000000001',ref=`artifact_revision:${id}`
  const source_refs=[ref,'artifact_instance:10000000-0000-4000-8000-000000000002','asset:10000000-0000-4000-8000-000000000003']
  mocks.results.mockResolvedValue([{id:'receipt',entity_type:'artifact_revision',entity_id:id,title:'Technical receipt '+id,body:'Trace '+id,href:'/work',severity:'success',metadata:{},created_at:now.toISOString()}])
  mocks.resultObjects.mockResolvedValue(new Map([[ref,{ref,title:'Real saved document',href:'/dam?asset=output',status:'ready',result_text:'The source summary',source_refs}]]))
  const f=fixture([]),built=await withScope(()=>f.service.compose(scope,now,'Europe/Vienna'))
  expect(mocks.resultObjects).toHaveBeenCalledTimes(1)
  expect(mocks.resultObjects).toHaveBeenCalledWith(f.db,scope,[ref])
  expect(built.today.page.done).toHaveLength(1)
  expect(built.today.page.done[0]).toMatchObject({title:'Real saved document',href:'/dam?asset=output',result:{status:'ready',text:'The source summary'}})
  expect(built.today.page.done[0]!.source_refs).toEqual(expect.arrayContaining(source_refs))
  expect(built.source_refs).toEqual(expect.arrayContaining(source_refs))
  const saved=fixture([{payload:built,as_of:now,state:'ready',stale_since:null}])
  mocks.resultObjects.mockClear();mocks.results.mockClear()
  const read=await withScope(()=>saved.service.read(scope))
  expect(read.source_reads).toBe(0);expect(read.page.done[0]!.title).toBe('Real saved document')
  expect(mocks.resultObjects).not.toHaveBeenCalled();expect(mocks.results).not.toHaveBeenCalled()
  expect(JSON.stringify(read.page.done.map(row=>({title:row.title,text:row.result.text})))).not.toContain(id)
  await f.db.destroy();await saved.db.destroy()
 })
 it('does not fall back to receipt text for a withdrawn source, and records an omitted technical source summary in the info metadata',async()=>{
  const id='10000000-0000-4000-8000-000000000001',ref=`artifact_revision:${id}`
  mocks.results.mockResolvedValue([{id:'receipt',entity_type:'artifact_revision',entity_id:id,title:'Do not expose receipt',body:'Private',severity:'success',metadata:{},created_at:now.toISOString()}])
  const f=fixture([]),withheld=await withScope(()=>f.service.compose(scope,now,'Europe/Vienna'))
  expect(withheld.today.page.done).toEqual([]);expect(withheld.today.source_counts.result_ready.source_withheld_count).toBe(1)
  mocks.resultObjects.mockResolvedValue(new Map([[ref,{ref,title:'Document',href:'/dam?asset=output',status:'ready',result_text_withheld:'identifier',source_refs:[ref]}]]))
  const admitted=await withScope(()=>f.service.compose(scope,now,'Europe/Vienna'))
  expect(admitted.today.page.done[0]!.result.text).toBeUndefined()
  expect(admitted.today.parts.result_ready.limitations).toContain('RESULT_SUMMARY_CONTAINS_IDENTIFIERS')
  expect(JSON.stringify(admitted.today.page.done)).not.toContain('Do not expose receipt');await f.db.destroy()
 })
 it('inherits the source artifact registry TEST reason before done and TEST counting',async()=>{
  const id='10000000-0000-4000-8000-000000000001',ref=`artifact_revision:${id}`
  mocks.results.mockResolvedValue([{id:'receipt',entity_type:'artifact_revision',entity_id:id,title:'Receipt',severity:'success',metadata:{},created_at:now.toISOString()}])
  mocks.resultObjects.mockResolvedValue(new Map([[ref,{ref,title:'Original artifact title',href:'/dam?asset=output',status:'ready',is_test:true,test_marker_reason:'TEST registry classification',source_refs:[ref]}]]))
  const f=fixture([]),built=await withScope(()=>f.service.compose(scope,now,'Europe/Vienna'))
  expect(built.today.page.done).toEqual([]);expect(built.today.test_counts.result_ready).toBe(1)
  expect(built.test_items).toEqual(expect.arrayContaining([expect.objectContaining({section:'result_ready',title:'Original artifact title',test_marker_reason:'TEST registry classification'})]));await f.db.destroy()
 })

})

describe('10.84 System C saved composer wiring',()=>{
 function carrier(){
  const page=emptyTodayPage(now),ref='notification:one'
  page.items=[{id:ref,ref,section:'prep',title:'Originalquelle',mark:{kind:'icon',source:'note',name:'Quelle'},paragraphs:['Der vollständige gespeicherte Originaltext.'],basis:{kind:'unchecked'},actions:[],sources:[],source_refs:[ref]}]
  const matter={matter_key:'one',editorial_run_id:'00000000-0000-4000-8000-000000000123',section:'prepared',category_label:'Vorbereitet',title:'Vorbereitete Anmeldung',summary:'Die Unterlagen liegen bereit.',why_shown:'Deine Anmeldung steht an.',expected_action:'review',action_text:'Prüfe die Unterlagen.',deadline:null,urgency:'normal',importance:'normal',source_refs:[ref],primary_refs:[ref],source_handles:[1],items:[{handle:1,ref,title:'Originalquelle',href:'/documents/one',kind:'Vorbereitetes Blatt',at:null,source_refs:[ref],role:null}],options:[]}
  const system_c={version:1,input_hash:'hash',editorial_built_at:now.toISOString(),greeting:{text:'Guten Tag, Alex. Die Unterlagen liegen bereit.',source_refs:[ref]},sections:Object.fromEntries(['decision','important','good_to_know','prepared','communication','calendar','tasks'].map(section=>[section,{editorial_built_at:now.toISOString(),input_hash:'hash',matters:section==='prepared'?[matter]:[]}])),calendar_judgments:[],history:[],covered_refs:[ref]}
  return {today:{page,parts:{}},system_c}
 }
 it('returns C through the public Zod response with expected action/details fields and full raw bodies, using saved reads only',async()=>{
  const payload=carrier(),f=fixture([{payload,as_of:now,state:'ready',stale_since:null}])
  const result=await withScope(()=>f.service.read(scope)),card=result.page.items[0]
  expect(result.page.editorial_greeting).toBe(payload.system_c.greeting.text)
  expect(result.page.summary).toEqual([payload.system_c.greeting.text])
  expect(card).toMatchObject({entry_ref:'one',editorial_run_id:'00000000-0000-4000-8000-000000000123',title:'Vorbereitete Anmeldung',expected_text:'Prüfe die Unterlagen.',why_shown:'Deine Anmeldung steht an.',expected_action:'review',action_text:'Prüfe die Unterlagen.',editorial_built_at:now.toISOString()})
  expect(card.source_entries?.[0].paragraphs).toEqual(payload.today.page.items[0].paragraphs)
  expect(result.page.counts?.prep).toBe(1);expect(result.source_reads).toBe(0);expect(f.queries).toHaveLength(1)
  expect(mocks.infos).not.toHaveBeenCalled();await f.db.destroy()
 })
 it('feeds Today the complete saved hint candidates before the legacy Briefing composition',async()=>{
  const hint=(sentence:string)=>({items:[{ref:'lagebild_hint:calendar_change:one',type:'calendar_change',sentence,source_refs:['calendar_event:one']}],test_items:[],source_refs:['calendar_event:one'],limitations:[],enabled:true})
  const f=fixture([{section:'important_mail',as_of:now,state:'ready',payload:{items:[],test_items:[],source_refs:[],limitations:[],saved_hints:hint('Alte Zusammenstellung.'),hint_candidates:hint('Rohkandidat ohne altes Urteil.')}}],true)
  const result=await withScope(()=>f.service.compose(scope,now,'Europe/Vienna'))
  expect(result.today.page.hints?.map((item:any)=>item.sentence)).toEqual(['Rohkandidat ohne altes Urteil.'])
  await f.db.destroy()
 })
 it('falls back to the raw saved page for invalid C and never restores C from a cleared private carrier',async()=>{
  const payload=carrier();payload.system_c.version=2
  const f=fixture([{payload,as_of:now,state:'ready'}])
  expect((await withScope(()=>f.service.read(scope))).page.items[0].title).toBe('Originalquelle');await f.db.destroy()
  const cleared=fixture([{payload:null,as_of:now,state:'pending',system_c:carrier().system_c}])
  const result=await withScope(()=>cleared.service.read(scope))
  expect(result.page.items).toEqual([]);expect(result.page.summary).toEqual([]);expect(result.source_reads).toBe(0);await cleared.db.destroy()
 })
})
