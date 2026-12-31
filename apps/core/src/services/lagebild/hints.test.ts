import { describe, expect, it, vi } from 'vitest'
import { Kysely, PostgresDialect } from 'kysely'
const context = vi.hoisted(()=>({tenantId:'tenant',userId:'user'}))
vi.mock('../../config/database',async(importOriginal)=>({
  ...await importOriginal<typeof import('../../config/database')>(),
  getDatabase:vi.fn(),
}))
vi.mock('../DatabaseTenantContext',()=>({getDatabaseTenantContext:()=>context,runWithDatabaseTenantContext:vi.fn()}))
vi.mock('../TenantAccessService',()=>({TenantAccessService:vi.fn()}))
vi.mock('../read-adapters/CanonicalTaskReadGateway',()=>({CanonicalTaskReadGateway:vi.fn()}))
vi.mock('../atomic-units/KnowledgePreferenceService',()=>({KnowledgePreferenceService:vi.fn()}))
vi.mock('../EmailGateEmailsService',()=>({EmailGateEmailsService:vi.fn()}))
vi.mock('./HintJudgmentService',()=>({HintJudgmentService:vi.fn(),judgmentHash:vi.fn(),structuralMeaning:vi.fn()}))
vi.mock('../retrieval/EmailRetrievalGatewayService',()=>({EmailRetrievalGatewayService:vi.fn()}))
vi.mock('../retrieval/ContactReadGatewayService',()=>({ContactReadGatewayService:vi.fn()}))
vi.mock('../MailboxReadAccess',()=>({mailboxReadSourcePredicate:vi.fn()}))
vi.mock('../MailIdentityService',async(importOriginal)=>({
  ...await importOriginal<typeof import('../MailIdentityService')>(),
  loadMailSourceIdentities:vi.fn(),mailSourceAccountEmails:vi.fn(),
}))
import { LagebildService } from './LagebildService'
import { allItems, buildHints, calendarChanges, hintPreferences } from './hints'
import { collapseTests, deduplicateCalendar } from './semantics'
import {projectBriefingSection} from './BriefingProjection'
const now = new Date('2026-10-22T12:00:00Z')
const event = (id:string,extra:Record<string,any>={}) => ({ref:`calendar_event:${id}`,source_refs:[`calendar_event:${id}`],title:id,start_at:'2026-10-26T10:00:00Z',end_at:'2026-10-26T11:00:00Z',hint_meaning:'appointment',is_all_day:false,days:['2026-10-26'],blocks_time:true,status:'confirmed',...extra})
const hints = (items:any[],prefs:any={})=>allItems(buildHints(collapseTests(items),collapseTests([]),prefs,now))
describe('fixed Lagebild hints',()=>{
  it('marks a pre-deploy snapshot without stored judgments as incomplete rather than a complete empty finding',()=>{
    const result=buildHints(collapseTests([event('legacy',{hint_meaning:undefined})]),collapseTests([{ref:'email_message:legacy',label:'wahrscheinlich offen'}]),{},now)
    expect(allItems(result)).toHaveLength(0)
    expect(result.limitations.join(' ')).toContain('Terminanzahlen und Überschneidungen sind unvollständig')
    expect(result.limitations.join(' ')).toContain('Mailhinweise sind unvollständig')
  })
  it('reads only valid per-type preferences and preserves defaults for malformed JSON',()=>{
    expect(hintPreferences(null).hint_types).toEqual({})
    expect(hintPreferences({hint_types:{holiday:false,overlap:'false'},holiday_calendars:'invalid',holiday_calendar_selection_complete:5})).toEqual({hint_types:{holiday:false},holiday_calendars:[],holiday_calendar_selection_complete:[]})
  })
  it('uses provider holiday identity or exact account/calendar selection, never titles; toggles only that type',()=>{
    const appointment=event('a')
    const holiday=event('h',{is_all_day:true,provider:'google',provider_calendar_id:['de.austrian#holiday', 'group.v.calendar.google.com'].join('@')})
    expect(hints([holiday,appointment]).filter(h=>h.type==='holiday')).toHaveLength(1)
    expect(hints([event('Nationalfeiertag',{is_all_day:true,blocks_time:false}),appointment]).filter(h=>h.type==='holiday')).toHaveLength(0)
    const ms={...holiday,provider:'microsoft',source_account_id:'owner',provider_calendar_id:'hol'}
    expect(hints([ms,appointment],{holiday_calendars:[{source_account_id:'another',provider_calendar_id:'hol'}]}).filter(h=>h.type==='holiday')).toHaveLength(0)
    expect(hints([ms,appointment],{holiday_calendars:[{source_account_id:'owner',provider_calendar_id:'hol'}]}).filter(h=>h.type==='holiday')).toHaveLength(1)
    const records=[holiday,appointment,event('b')]
    const off=hints(records,{hint_types:{holiday:false}})
    expect(off.some(h=>h.type==='holiday')).toBe(false)
    expect(off.filter(h=>h.type==='overlap')).toHaveLength(1)
  })
  it('counts the same visible day entries as Heute without turning uncertain copies into proven distinct meetings',()=>{
    const calendar=collapseTests([
      event('holiday',{title:'Nationalfeiertag',hint_meaning:'holiday',is_all_day:true}),
      event('jour-a',{title:'Jour Fix',identity_uncertain:true,ical_uid:'uid-a'}),
      event('jour-b',{title:'Jour Fix',identity_uncertain:true,ical_uid:'uid-b'}),
      event('other',{title:'Papa & Lotte',start_at:'2026-10-26T14:00:00Z',end_at:'2026-10-26T15:00:00Z'}),
    ])
    const projected=projectBriefingSection('calendar',calendar)!
    expect(projected.items).toHaveLength(2)
    const result=buildHints(calendar,collapseTests([]),{},now)
    const holiday=result.items.find(item=>item.type==='holiday')!
    expect(holiday.sentence).toContain('trotzdem 2 Einträge in der Terminliste')
    expect(holiday.source_refs).toEqual(expect.arrayContaining(['calendar_event:jour-a','calendar_event:jour-b','calendar_event:other']))
    expect(result.items.some(item=>item.type==='overlap')).toBe(false)
  })
  it('labels tentative overlaps, excludes free/cancelled/fringe and deduplicated copies, keeps tests reachable',()=>{
    const rows=deduplicateCalendar([event('a',{ical_uid:'same'}),event('copy',{ical_uid:'same'}),event('b',{status:'tentative',is_test:true}),event('free',{blocks_time:false}),event('cancelled',{status:'cancelled'}),event('fringe',{fringe:true})])
    const result=buildHints(collapseTests(rows),collapseTests([]),{},now)
    expect(result.items).toHaveLength(0)
    expect(result.test_items).toHaveLength(1)
    expect(result.test_items[0].sentence).toContain('vorläufig')
    expect(result.test_items[0].source_refs).toEqual(['calendar_event:a','calendar_event:copy','calendar_event:b'])
  })
  it('never links by sender participation alone, requires stored relation, and excludes answered mails',()=>{
    const calendar=collapseTests([event('a',{ical_uid:'uid',participants:[{email:'sender@example.org'}]})])
    const mail=(extra:any)=>collapseTests([{ref:'email_message:m',from:'sender@example.org',subject:'a',label:'wahrscheinlich offen',received_at:now.toISOString(),...extra}])
    expect(allItems(buildHints(calendar,mail({}),{},now)).filter(h=>h.type==='mail')).toHaveLength(0)
    expect(allItems(buildHints(calendar,mail({related_event_refs:['calendar_event:a']}),{},now)).filter(h=>h.type==='mail')).toHaveLength(1)
    expect(allItems(buildHints(calendar,mail({related_event_refs:['calendar_event:a'],reply_state:'replied_after_confirmed'}),{},now)).filter(h=>h.type==='mail')).toHaveLength(0)
    expect(allItems(buildHints(calendar,mail({related_event_refs:['calendar_event:a'],label:'answered'}),{},now)).filter(h=>h.type==='mail')).toHaveLength(0)
  })
  it('groups one hint per event by canonical contact, links newest mail, keeps every source and states uncertainty',()=>{
    const calendar=collapseTests([event('Jour Fix')])
    const m=(id:string,extra:any={})=>({ref:`email_message:${id}`,from:'sabine@example.org',person_ref:'person:sabine',from_display_name:'Sabine',label:'wahrscheinlich offen',received_at:`2026-10-22T10:0${id}:00Z`,related_event_refs:['calendar_event:Jour Fix'],...extra})
    const messages=[m('1'),m('2'),m('2'),m('3',{from:'alias@example.org'}),m('4',{from:'max@example.org',person_ref:'person:max',from_display_name:'Max'})]
    const result=allItems(buildHints(calendar,collapseTests(messages),{},now)).filter(h=>h.type==='mail')
    expect(result).toHaveLength(1)
    expect(result[0].sentence).toBe('Jour Fix (Mo 26.10.): 3 Mails von Sabine, 1 Mail von Max; Antwortstatus nicht vollständig prüfbar.')
    expect(result[0].link_ref).toBe('email_message:4')
    expect(result[0].source_refs).toHaveLength(5)
    expect(result[0].sentence).not.toContain('unbeantwortet')
  })
  it('excludes typed markers in any language, counts unknown visible entries without calling them proven meetings',()=>{
    const records=[event('Nationalfeiertag',{hint_meaning:'holiday',is_all_day:true}),event('Week 44 of 2026',{hint_meaning:'information',is_all_day:true}),event('Settimana 44',{hint_meaning:'information',is_all_day:true}),event('Compleanno',{hint_meaning:'information'}),event('unknown',{hint_meaning:'unknown'}),event('Jour Fix')]
    const result=hints(records)
    expect(result).toHaveLength(1)
    // The unknown row remains visible on Heute; count list entries, not proven meetings.
    expect(result[0].sentence).toBe('Mo 26.10.: Nationalfeiertag; trotzdem 2 Einträge in der Terminliste.')
  })
  it('deduplicates identical copied events with different UIDs before overlaps and mail aggregation',()=>{
    const a=event('a',{title:'Jour Fix',ical_uid:'uid-a',source_account_id:'A',same_event_group:'confirmed-copy'}),b=event('b',{title:'Jour Fix',ical_uid:'uid-b',source_account_id:'B',same_event_group:'confirmed-copy'})
    expect(hints([a,b])).toHaveLength(0)
    const result=hints([a,b,event('Besprechung')])
    expect(result).toHaveLength(1)
    expect(result[0].source_refs).toHaveLength(3)
  })
  it('preserves the first move baseline across rebuilds, removes a move back, and expires at 48h',()=>{
    const baseline=event('a'), moved=event('a',{start_at:'2026-10-27T10:00:00Z',end_at:'2026-10-27T11:00:00Z'})
    const changes=calendarChanges(collapseTests([baseline]),[moved],now)
    expect(changes.change_history[0].kind).toBe('moved')
    const previous={...collapseTests([moved]),change_history:changes.change_history}
    const again=calendarChanges(previous,[moved],new Date(now.getTime()+60000))
    expect(again.change_history[0].baseline.start_at).toBe(baseline.start_at)
    expect(again.change_history[0].detected_at).toBe(now.toISOString())
    expect(calendarChanges(previous,[baseline],new Date(now.getTime()+120000)).change_history).toHaveLength(0)
    expect(allItems(buildHints(previous,collapseTests([]),{},new Date(now.getTime()+48*3600000))).filter(h=>h.type==='calendar_change')).toHaveLength(0)
    expect(calendarChanges(previous,[moved],new Date(now.getTime()+48*3600000)).change_history).toHaveLength(0)
  })
  it('compares the current deduplicated display against the prior copy without merging recurring occurrences',()=>{
    const baseline=event('old',{ical_uid:'uid'}), moved=event('new',{ical_uid:'uid',start_at:'2026-10-27T10:00:00Z',source_updated_at:'2026-10-22T11:00:00Z'})
    const current=deduplicateCalendar([baseline,moved,event('next',{ical_uid:'uid',original_start_at:'2026-10-28T10:00:00Z'})])
    expect(current).toHaveLength(2)
    const copied={...baseline,source_refs:[baseline.ref,moved.ref]}
    expect(calendarChanges(collapseTests([copied]),[{...baseline,deleted:true}],now,[{...baseline,ref:moved.ref,source_refs:[moved.ref]}]).change_history).toHaveLength(0)
    const changes=calendarChanges(collapseTests([baseline]),[baseline],now,current)
    expect(changes.change_history).toHaveLength(1)
    expect(changes.change_history[0].current?.ref).toBe('calendar_event:new')
    const previous={...collapseTests(current),change_history:changes.change_history}
    const back=deduplicateCalendar([{...moved,start_at:baseline.start_at},baseline])
    expect(calendarChanges(previous,[baseline,{...moved,start_at:baseline.start_at}],now,back).change_history).toHaveLength(0)
  })
  it('renders a move across the daylight-saving boundary in the stored user time zone',()=>{
    const baseline=event('Notar',{start_at:'2026-10-24T09:00:00Z'}), current=event('Notar',{start_at:'2026-10-26T09:00:00Z'})
    const calendar={...collapseTests([]),time_zone:'Europe/Vienna',change_history:[{baseline,current,kind:'moved',detected_at:now.toISOString()}]}
    expect(allItems(buildHints(calendar,collapseTests([]),{},now))[0].sentence).toBe('Notar: verlegt von Sa 24.10. 11:00 auf Mo 26.10. 10:00.')
  })
  it('requires a scoped tombstone for deletion; horizon expiry, movement outside the window and denied sources differ',()=>{
    const baseline=event('a'), previous=collapseTests([baseline])
    expect(calendarChanges(previous,[baseline],now).change_history).toHaveLength(0)
    const missing=calendarChanges(previous,[],now)
    expect(missing.change_history).toHaveLength(0)
    expect(missing.limitations).not.toHaveLength(0)
    expect(calendarChanges(previous,[{...baseline,deleted:true}],now).change_history[0].kind).toBe('deleted')
    expect(calendarChanges(previous,[{...baseline,start_at:'2027-01-01T10:00:00Z'}],now).change_history[0].kind).toBe('moved')
  })
  it('reports missing sections and undecided Microsoft holiday coverage explicitly',()=>{
    expect(buildHints(null,null,{},now).limitations).toHaveLength(2)
    const calendar=collapseTests([event('ms',{provider:'microsoft',source_account_id:'account'})])
    expect(buildHints(calendar,collapseTests([]),{},now).limitations.join(' ')).toContain('noch nicht ausgewählt')
    expect(buildHints(calendar,collapseTests([]),{holiday_calendar_selection_complete:['account']},now).limitations.join(' ')).not.toContain('noch nicht ausgewählt')
  })
})


describe('owner calendar weight in hints',()=>{
  it.each([
    {left:1,right:2,count:0},
    {left:3,right:2,count:1},
    {left:3,right:1,count:0},
    {left:2,right:2,count:1},
  ])('keeps both appointments listed while overlap follows owner weights $left/$right',({left,right,count})=>{
    const calendar=collapseTests([event('left',{calendar_weight:left}),event('right',{calendar_weight:right})])
    const result=buildHints(calendar,collapseTests([]),{},now)
    expect(allItems(result).filter(item=>item.type==='overlap')).toHaveLength(count)
    expect(projectBriefingSection('calendar',calendar)!.items.map(item=>item.ref).sort()).toEqual(['calendar_event:left','calendar_event:right'])
    expect(allItems(calendar)).toHaveLength(2)
  })

  it.each([{weight:1,count:0},{weight:2,count:1},{weight:3,count:1}])('records and shows changes only for eligible current weight $weight',({weight,count})=>{
    const baseline=event('moved',{calendar_weight:2})
    const current=event('moved',{calendar_weight:weight,start_at:'2026-10-27T10:00:00Z',end_at:'2026-10-27T11:00:00Z',days:['2026-10-27']})
    expect(calendarChanges(collapseTests([baseline]),[current],now,[current]).change_history).toHaveLength(count)
    const stored={...collapseTests([current]),change_history:[{baseline,current,kind:'moved',detected_at:now.toISOString()}]}
    expect(allItems(buildHints(stored,collapseTests([]),{},now)).filter(item=>item.type==='calendar_change')).toHaveLength(count)
    expect(allItems(stored)[0].ref).toBe('calendar_event:moved')
  })

  it('suppresses a stored deletion hint when its only remaining baseline belongs to a low calendar',()=>{
    const baseline=event('deleted',{calendar_weight:1})
    const stored={...collapseTests([]),change_history:[{baseline,current:null,kind:'deleted',detected_at:now.toISOString()}]}
    expect(allItems(buildHints(stored,collapseTests([]),{},now)).filter(item=>item.type==='calendar_change')).toHaveLength(0)
  })
})

describe('Lagebild hint source scope',()=>{
  it('denies mismatched user or tenant before reading stored hints or preferences',async()=>{
    const db={selectFrom:vi.fn()}
    const service=new LagebildService(db as any)
    await expect(service.read({tenantId:'other',userId:'user'})).rejects.toThrow('LAGEBILD_USER_CONTEXT_REQUIRED')
    await expect(service.read({tenantId:'tenant',userId:'other'})).rejects.toThrow('LAGEBILD_USER_CONTEXT_REQUIRED')
    expect(db.selectFrom).not.toHaveBeenCalled()
  })
  it('binds prior/source reads to the exact owner and keeps privacy-denied absence distinct from deletion',async()=>{
    const captured:Array<{text:string;params:any[]}>=[]
    const pool={on(){},async end(){},async connect(){return {release(){},async query(text:string,params:any[]){
      captured.push({text,params})
      return {rows:text.includes('"lagebild_section"')?[{payload:collapseTests([event('11111111-1111-4111-8111-111111111111')])}]:[]}
    }}}}
    const db=new Kysely<any>({dialect:new PostgresDialect({pool:pool as any})})
    try {
      const service=new LagebildService(db)
      const result=await (service as any).calendar({tenantId:'tenant',userId:'user'},'2026-10-22','Europe/Vienna',now)
      expect(result.change_history).toEqual([])
      expect(result.limitations.join(' ')).toContain('nicht mehr freigegeben')
      expect(captured).toHaveLength(3)
      for (const query of captured) {expect(query.params).toContain('tenant');expect(query.params).toContain('user')}
      expect(captured[2].text).toContain('ce.user_id=')
      expect(captured[2].text).toContain('ce.tenant_id=')
      expect(captured[2].text).toContain('ref.no_ai_usage OR ref.deleted_at IS NOT NULL')
      expect(captured[2].text).not.toContain('ce.start_time >=')
    } finally {await db.destroy()}
  })
})
