vi.mock('./TodayAtomicLearningSource',()=>({readTodayAtomicLearnings:async()=>({items:[],receipts:new Map(),subjects:new Map()})}))
vi.mock('./TodaySourceProjection',async importOriginal=>({...await importOriginal<typeof import('./TodaySourceProjection')>(),readTodaySourceLabels:async()=>[]}))
vi.mock('../read-adapters/BackgroundWorkReadAdapter',()=>({readBackgroundDeliveredDocuments:async()=>({status:'complete',records:[]}),readBackgroundSourceObject:async()=>null}))
import {afterEach,beforeEach,describe,it,expect,vi} from 'vitest'
import {DummyDriver,Kysely,PostgresAdapter,PostgresIntrospector,PostgresQueryCompiler,type CompiledQuery} from 'kysely'
const mocks=vi.hoisted(()=>({infos:vi.fn(),summary:vi.fn(),attention:vi.fn(),needsYou:vi.fn()}))
vi.mock('../NotificationService',()=>({NotificationService:class{readTodayResultReady=async()=>[];readOpenSaraInfos=mocks.infos;readStoredSummary=mocks.summary;readOpenTaskNeedsYou=mocks.needsYou}}))
vi.mock('../StartService',()=>({StartService:class{readAttentionSection=mocks.attention}}))
vi.mock('../TaskWaitRecipient',()=>({loadOpenTaskHumanQuestions:vi.fn()}))
vi.mock('../../config/database',async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()),getDatabase:vi.fn()}))
import {TodayBriefComposer} from './TodayBriefComposer'
import {runWithDatabaseTenantContext} from '../DatabaseTenantContext'
const scope={tenantId:'00000000-0000-4000-8000-000000000001',userId:'84485db2-0c69-411a-bb35-39eeb31349f1'}
const at=new Date('2026-11-09T14:00:00Z')
const actor=<T>(work:()=>T)=>runWithDatabaseTenantContext({...scope,tenantRole:'user',isPlatformAdmin:false},work)
function fixture(rows:any[]){
 const queries:CompiledQuery[]=[],driver=new DummyDriver()
 driver.acquireConnection=async()=>({executeQuery:async(query:CompiledQuery)=>{queries.push(query);if(!query.sql.startsWith('select')||!query.sql.includes('"lagebild_section"'))throw Error('unexpected source/write');return{rows}}}) as never
 const db=new Kysely<any>({dialect:{createDriver:()=>driver,createAdapter:()=>new PostgresAdapter(),createIntrospector:d=>new PostgresIntrospector(d),createQueryCompiler:()=>new PostgresQueryCompiler()}})
 return{db,queries,service:new TodayBriefComposer(db)}
}
function sources(signature='same'){
 const a='calendar_event:10000000-0000-4000-8000-000000000001',b='calendar_event:10000000-0000-4000-8000-000000000002'
 const ta='calendar_event:10000000-0000-4000-8000-000000000003',tb='calendar_event:10000000-0000-4000-8000-000000000004'
 const event=(ref:string,title:string,day:string,start:string,end:string,is_test=false)=>({ref,title,source_refs:[ref],start_at:start,end_at:end,days:[day],hint_meaning:'appointment',is_all_day:false,is_test})
 const calendar={from_day:'2026-11-09',through_day:'2026-11-16',time_zone:'Europe/Vienna',hint_source_signature:signature,
  items:[event(a,'Actual A','2026-11-11','2026-11-11T15:00:00Z','2026-11-11T16:00:00Z'),event(b,'Actual B','2026-11-11','2026-11-11T15:40:00Z','2026-11-11T16:20:00Z')],
  test_items:[event(ta,'TEST 10.78 A','2026-11-12','2026-11-12T14:00:00Z','2026-11-12T15:00:00Z',true),event(tb,'TEST 10.78 B','2026-11-12','2026-11-12T14:40:00Z','2026-11-12T15:20:00Z',true)],
  source_refs:[a,b,ta,tb],limitations:[],collapsed_test_count:2}
 const saved_hints={version:2,calendar_signature:'same',composition:{state:'ready'},items:[{ref:'lagebild_hint:overlap:real',type:'overlap',sentence:'Stored actual overlap fact',source_refs:[a,b]}],
  test_items:[{ref:'lagebild_hint:overlap:test',type:'overlap',sentence:'TEST 10.78 overlap',source_refs:[ta,tb],is_test:true}],source_refs:[a,b,ta,tb],limitations:[],collapsed_test_count:1}
 return {a,b,ta,tb,rows:[{section:'calendar',state:'ready',as_of:at,payload:calendar},{section:'important_mail',state:'ready',as_of:at,payload:{items:[],test_items:[],source_refs:[],limitations:[],collapsed_test_count:0,saved_hints}}]}
}
beforeEach(()=>{vi.useFakeTimers();vi.setSystemTime(at);mocks.summary.mockResolvedValue({open_integration_issues:[],unread_count:0,new_count:0,test_count:0,active_issue_count:0,toast_pending_count:0});mocks.attention.mockResolvedValue({items:[],source_status:{}});mocks.infos.mockResolvedValue([]);mocks.needsYou.mockResolvedValue([])})
afterEach(()=>vi.useRealTimers())
describe('S09 overlaps in the saved Today envelope',()=>{
 it('keeps one fact, two complete source bars and original undo values; Test charts are explicit opt-in only',async()=>{
  const input=sources(),f=fixture(input.rows),built=await actor(()=>f.service.compose(scope,at,'Europe/Vienna'))
  expect(built.today.page.items).toHaveLength(1);expect(built.today.page.counts.call).toBe(1)
  expect(built.today.page.hints[0]).toMatchObject({overlap_state:'ready'})
  const chart=built.today.page.items[0].conflicts[0]
  expect(chart).toMatchObject({from:960,to:1040,overlap:[1000,1020],duration_minutes:20,choice_keys:['move_a','move_b','keep']})
  expect(chart.bars).toEqual([{label:'Actual A',start:960,end:1020,row:0},{label:'Actual B',start:1000,end:1040,row:1}])
  expect(chart.events).toEqual([{ref:input.a,event_id:input.a.slice(15),start_at:'2026-11-11T15:00:00Z',end_at:'2026-11-11T16:00:00Z',start_date:null,end_date:null,all_day:false},
   {ref:input.b,event_id:input.b.slice(15),start_at:'2026-11-11T15:40:00Z',end_at:'2026-11-11T16:20:00Z',start_date:null,end_date:null,all_day:false}])
  const saved=fixture([{payload:built,as_of:at,state:'ready'}])
  const ordinary=await actor(()=>saved.service.read(scope,{locale:'en'}))
  expect(JSON.stringify(ordinary)).not.toContain('TEST');expect(ordinary.test_items).toBeUndefined()
  expect(ordinary.page.items[0]?.conflicts?.[0]?.choices).toEqual(['Move A','Move B','Keep as is'])
  const test=await actor(()=>saved.service.read(scope,{locale:'en',includeTests:true}))
  expect(test.test_count).toBe(3)
  const testHint=test.test_items?.find(item=>item.ref==='lagebild_hint:overlap:test')
  expect(testHint).toMatchObject({overlap_state:'ready',conflicts:[expect.objectContaining({duration_minutes:20,choices:['Move A','Move B','Keep as is']})]})
  expect(test.source_reads).toBe(0);expect(saved.queries).toHaveLength(2);await f.db.destroy();await saved.db.destroy()
 })
 it('retains a stale saved hint without bars/actions when the source signature changed',async()=>{
  const input=sources('changed'),f=fixture(input.rows),built=await actor(()=>f.service.compose(scope,at,'Europe/Vienna'))
  expect(built.today.page.hints[0]).toMatchObject({sentence:'Stored actual overlap fact',overlap_state:'stale',conflicts:[]})
  expect(built.today.page.items).toHaveLength(1);expect(built.today.page.items[0].conflicts).toBeUndefined()
  expect(built.today.page.items[0].actions).toEqual([]);await f.db.destroy()
 })
})
