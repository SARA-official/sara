vi.mock('./TodayAtomicLearningSource',()=>({readTodayAtomicLearnings:async()=>({items:[],receipts:new Map(),subjects:new Map()})}))
vi.mock('./TodaySourceProjection',async importOriginal=>({...await importOriginal<typeof import('./TodaySourceProjection')>(),readTodaySourceLabels:async()=>[]}))
vi.mock('../read-adapters/BackgroundWorkReadAdapter',()=>({readBackgroundDeliveredDocuments:async()=>({status:'complete',records:[]}),readBackgroundSourceObject:async()=>null}))
import {afterEach,beforeEach,describe,it,expect,vi} from 'vitest'
import {DummyDriver,Kysely,PostgresAdapter,PostgresIntrospector,PostgresQueryCompiler,type CompiledQuery} from 'kysely'
const mocks=vi.hoisted(()=>({contexts:vi.fn(),infos:vi.fn(),summary:vi.fn(),attention:vi.fn(),needsYou:vi.fn()}))
vi.mock('../CalendarEventContext',async importOriginal=>({...await importOriginal<typeof import('../CalendarEventContext')>(),readCalendarEventContexts:mocks.contexts}))
vi.mock('../NotificationService',()=>({NotificationService:class{readTodayResultReady=async()=>[];readOpenSaraInfos=mocks.infos;readStoredSummary=mocks.summary;readOpenTaskNeedsYou=mocks.needsYou}}))
vi.mock('../StartService',()=>({StartService:class{readAttentionSection=mocks.attention}}))
vi.mock('../TaskWaitRecipient',()=>({loadOpenTaskHumanQuestions:vi.fn()}))
vi.mock('../../config/database',()=>({getDatabase:vi.fn()}))
import {TodayBriefComposer} from './TodayBriefComposer'
import {runWithDatabaseTenantContext} from '../DatabaseTenantContext'
import {projectBriefingSection} from '../lagebild/BriefingProjection'
const scope={tenantId:'00000000-0000-4000-8000-000000000001',userId:'84485db2-0c69-411a-bb35-39eeb31349f1'}
const at=new Date('2026-11-09T14:00:00Z')
const actor=<T>(work:()=>T)=>runWithDatabaseTenantContext({...scope,tenantRole:'user',isPlatformAdmin:false},work)
function fixture(rows:any[]){
 const queries:CompiledQuery[]=[],driver=new DummyDriver()
 driver.acquireConnection=async()=>({executeQuery:async(query:CompiledQuery)=>{queries.push(query);if(query.sql.includes('public.test_object_marker')||query.sql.includes('user_preferences'))return{rows:[]};if(!query.sql.startsWith('select')||!query.sql.includes('"lagebild_section"'))throw Error('unexpected source/write');return{rows}}}) as never
 const db=new Kysely<any>({dialect:{createDriver:()=>driver,createAdapter:()=>new PostgresAdapter(),createIntrospector:d=>new PostgresIntrospector(d),createQueryCompiler:()=>new PostgresQueryCompiler()}})
 return{db,queries,service:new TodayBriefComposer(db)}
}
function calendar(){return{
 from_day:'2026-11-09',through_day:'2026-11-16',time_zone:'Europe/Vienna',hint_source_signature:'calendar',
 items:[{ref:'calendar_event:today',title:'Actual appointment',start_at:'2026-11-09T15:00:00Z',end_at:'2026-11-09T16:00:00Z',is_all_day:false,days:['2026-11-09']},
 {ref:'calendar_event:tomorrow',title:'Original tomorrow title',start_at:'2026-11-10T08:00:00Z',end_at:'2026-11-10T09:00:00Z',is_all_day:false,days:['2026-11-10']},
 {ref:'calendar_event:marker',title:'Actual calendar marker',hint_meaning:'holiday',is_all_day:true,start_date:'2026-11-09',end_date:'2026-11-09',days:['2026-11-09']}],
 test_items:[{ref:'calendar_event:test',title:'TEST 10.78 calendar',is_test:true,start_at:'2026-11-09T15:00:00Z',end_at:'2026-11-09T16:00:00Z',days:['2026-11-09']}],
 source_refs:['calendar_event:today','calendar_event:tomorrow','calendar_event:marker','calendar_event:test'],collapsed_test_count:1,limitations:['Stored source coverage fact'],
}}
beforeEach(()=>{mocks.contexts.mockResolvedValue(new Map());vi.useFakeTimers();vi.setSystemTime(at);mocks.summary.mockResolvedValue({open_integration_issues:[],unread_count:0,new_count:0,test_count:0,active_issue_count:0,toast_pending_count:0});mocks.attention.mockResolvedValue({items:[],source_status:{}});mocks.infos.mockResolvedValue([]);mocks.needsYou.mockResolvedValue([])})
afterEach(()=>vi.useRealTimers())
describe('S08 calendar through the one saved Today carrier',()=>{
 it('matches Legacy source counts, retains minutes/coverage/refs, localizes saved dates and updates done without sources',async()=>{
  const source=calendar(),f=fixture([{section:'calendar',as_of:at,state:'ready',stale_since:null,payload:source}])
  const built=await actor(()=>f.service.compose(scope,at,'Europe/Vienna'))
  const day=built.today.page.day,legacy=projectBriefingSection('calendar',source)!
  expect(day.events.length).toBe(legacy.items.filter((x:any)=>x.days.includes('2026-11-09')).length)
  expect(day.events).toEqual([expect.objectContaining({id:'calendar_event:today',label:'Actual appointment',start_min:960,end_min:1020,start:960,end:1020,all_day:false,done:false,end_at:'2026-11-09T16:00:00Z'})])
  expect(day.coverage).toMatchObject({from_day:'2026-11-09',through_day:'2026-11-16',available_next_days:7,complete_next_day_range:false})
  expect(day.nextDays[0]).toMatchObject({date_iso:'2026-11-10',title:'Original tomorrow title',empty:false})
  expect(day.nextDays).toHaveLength(1);expect(day.nextDays.some((value:any)=>value.empty)).toBe(false)
  expect(day.nextDays[0]).not.toHaveProperty('overlap')
  expect(built.source_refs).toEqual(expect.arrayContaining(source.source_refs));expect(f.queries.filter(q=>q.sql.includes('"lagebild_section"'))).toHaveLength(1);expect(f.queries.filter(q=>q.sql.includes('public.test_object_marker')).every(q=>q.parameters.includes(scope.tenantId))).toBe(true)
  const saved=fixture([{section:'today',payload:built,as_of:at,state:'ready',stale_since:null}])
  vi.setSystemTime(new Date('2026-11-09T16:01:00Z'))
  const result=await actor(()=>saved.service.read(scope,{locale:'de'}))
  expect(result.page.day.events[0]?.done).toBe(true)
  expect(result.page.day.nextDays[0]?.weekday).toMatch(/^Di/)
  expect(result.parts.calendar?.limitations).toEqual(['Stored source coverage fact'])
  expect(result.source_reads).toBe(0);expect(saved.queries.filter(q=>q.sql.includes('"lagebild_section"'))).toHaveLength(1);expect(saved.queries.filter(q=>q.sql.includes('public.test_object_marker')).every(q=>q.parameters.includes(scope.tenantId))).toBe(true)
  expect(JSON.stringify(result)).not.toContain('TEST');expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(100000)
  await f.db.destroy();await saved.db.destroy()
 })
 it('hydrates saved Today and next-day event provenance immediately with the authenticated owner scope',async()=>{
  const todayId='20000000-0000-4000-8000-000000000001',tomorrowId='20000000-0000-4000-8000-000000000002'
  const payload=calendar();payload.items[0]!.ref=`calendar_event:${todayId}`;payload.items[1]!.ref=`calendar_event:${tomorrowId}`
  const source={provider:'google',account_id:'account',account_label:'Owner',account_email:'owner@example.test',calendar_id:'calendar',calendar_name:'Work',provider_calendar_id:'provider-calendar'}
  mocks.contexts.mockResolvedValue(new Map([[todayId,{source,own_response_status:'needsAction'}],[tomorrowId,{source,own_response_status:'declined',own_response_changed_at:at.toISOString()}]]))
  const f=fixture([{section:'calendar',as_of:at,state:'ready',stale_since:null,payload}])
  const built=await actor(()=>f.service.compose(scope,at,'Europe/Vienna'))
  expect(mocks.contexts).toHaveBeenCalledWith(f.db,scope,[todayId,tomorrowId])
  expect(built.today.page.day.events[0]).toMatchObject({source,own_response_status:'needsAction'})
  expect(built.today.page.day.nextDays[0]?.events?.[0]).toMatchObject({source,own_response_status:'declined',own_response_changed_at:at.toISOString()})
  const saved=fixture([{section:'today',payload:built,as_of:at,state:'ready',stale_since:null}])
  mocks.contexts.mockResolvedValue(new Map([[todayId,{source,own_response_status:'accepted'}],[tomorrowId,{source,own_response_status:'declined',own_response_changed_at:at.toISOString()}]]))
  const read=await actor(()=>saved.service.read(scope))
  expect(read.page.day.events[0]).toMatchObject({source,own_response_status:'accepted'})
  expect(read.page.day.nextDays[0]?.events?.[0]).toMatchObject({source,own_response_status:'declined',own_response_changed_at:at.toISOString()})
  expect(read.source_reads).toBe(0)
  await f.db.destroy();await saved.db.destroy()
 })
 it('marks missing saved date coverage unavailable instead of presenting seven empty dates',async()=>{
  const f=fixture([{section:'calendar',as_of:at,state:'ready',payload:{items:[]}}])
  const built=await actor(()=>f.service.compose(scope,at,'Europe/Vienna'))
  expect(built.today.parts.calendar.state).toBe('unavailable')
  expect(built.today.page.day.nextDays).toEqual([]);expect(built.today.page.day).not.toHaveProperty('coverage')
  await f.db.destroy()
 })
 it('does not silently drop a selected source appointment with incomplete times',async()=>{
  const source=calendar();source.items[0]!.end_at=null as any
  const f=fixture([{section:'calendar',as_of:at,state:'ready',payload:source}])
  await expect(actor(()=>f.service.compose(scope,at,'Europe/Vienna'))).rejects.toThrow('TODAY_CALENDAR_SOURCE_TIME_INCOMPLETE')
  await f.db.destroy()
 })
})
