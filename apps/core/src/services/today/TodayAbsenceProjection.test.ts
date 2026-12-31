import assert from 'node:assert/strict'
import {describe,it} from 'vitest'
import {projectTodayAbsence,todayDeadlineExpired,refreshTodayAbsence} from './TodayAbsenceProjection'

const now=new Date('2026-11-09T12:00:00Z'),timeZone='Europe/Vienna'
const page=()=>({items:[],atHand:{tasks:{items:[]},recent:[],priorities:[]},work:[],learned:[],done:[],background_history:[]}) as any

describe('10.78 C no expiry and absence',()=>{
  it('classifies every item without dropping old, future or unknown times; all day entries remain expandable',()=>{
    const p=page()
    p.items=Array.from({length:12},(_,i)=>({id:'info-'+i,ref:'notification:'+i,title:'Existing info '+i,section:'know',time_at:'2026-11-04T12:00:00Z'}))
    p.work=[{id:'run:old',line:'Old still-open work',since:'2026-01-01T10:00:00Z'}]
    p.atHand.tasks.items=[{ref:'task:open',title:'Open task',created_at:'2026-10-03T12:00:00Z',due_at:'2026-11-05'}]
    p.atHand.recent=[{id:'note:unknown',title:'No fabricated date',when:''}]
    const actual=projectTodayAbsence({page:p,calendar:[{ref:'calendar_event:future',title:'Future event',start_at:'2026-12-01T12:00:00Z'}],now,timeZone,lastVisitAt:'2026-11-02T12:00:00Z',complete:true})
    assert.equal(actual.show,true);assert.equal(actual.days_since,7);assert.equal(actual.entry_count,16)
    assert.equal(actual.days.reduce((sum,day)=>sum+day.entries.length,0)+actual.other_entries.length,16)
    const day=actual.days.find(day=>day.day==='2026-11-04')!;assert.equal(day.entries.length,12);assert.equal(day.counts.know,12);assert.equal(day.top_refs.length,3)
    assert.equal(actual.other_entries.length,3);assert.ok(actual.other_entries.some(item=>item.at===null))
    assert.equal(actual.days.find(day=>day.day==='2026-11-05')!.entries[0]!.deadline_expired,true)
  })
  it('does not turn a missing real visit into yesterday; equality is not since-visit',()=>{
    const p=page();p.items=[{ref:'info',title:'Existing',section:'know',time_at:'2026-11-09T12:00:00Z'}]
    const absent=projectTodayAbsence({page:p,calendar:[],now,timeZone,lastVisitAt:null,complete:false,limitations:['source_unknown']})
    assert.equal(absent.show,false);assert.equal(absent.days_since,null);assert.equal(absent.other_entries.length,1);assert.equal(absent.complete,false)
    const equal=projectTodayAbsence({page:p,calendar:[],now,timeZone,lastVisitAt:now.toISOString(),complete:true})
    assert.equal(equal.since_count,0);assert.equal(equal.entry_count,1)
  })
  it('marks date-only deadlines after their local day, preserving every expired row',()=>{
    assert.equal(todayDeadlineExpired('2026-11-09',now,timeZone),false)
    assert.equal(todayDeadlineExpired('2026-11-08',now,timeZone),true)
    assert.equal(todayDeadlineExpired('2026-11-09T11:00:00Z',now,timeZone),true)
  })
  it('uses exact section/object identity rather than titles and excludes explicit TEST inventory',()=>{
    const p=page();p.items=[{ref:'task:a',title:'Same',section:'done',time_at:now.toISOString()},{ref:'task:b',title:'Same',section:'done',time_at:now.toISOString()},{ref:'test',title:'TEST 10.78 2300',section:'know'}]
    p.done=[{ref:'receipt',object_ref:'task:a',title:'Same',at:now.toISOString(),source_refs:['notification:receipt']}]
    const actual=projectTodayAbsence({page:p,calendar:[],now,timeZone,lastVisitAt:'2026-11-01T00:00:00Z',complete:true})
    assert.equal(actual.entry_count,2);assert.equal(actual.days[0]!.counts.done,2);assert.ok(actual.days[0]!.entries.find(row=>row.ref==='task:a')!.source_refs.includes('notification:receipt'))
  })
  it('refreshes a passed deadline and elapsed absence using saved facts, without losing inventory',()=>{
    const p=page();p.atHand.tasks.items=[{ref:'task:deadline',title:'Actual deadline',created_at:'2026-10-01T00:00:00Z',due_at:'2026-11-08T18:00:00Z'}]
    const saved=projectTodayAbsence({page:p,calendar:[],now:new Date('2026-11-08T12:00:00Z'),timeZone,lastVisitAt:'2026-11-07T18:00:00Z',complete:true})
    assert.equal(saved.show,false);assert.equal(saved.since_count,0)
    const refreshed=refreshTodayAbsence(saved,now,timeZone)
    assert.equal(refreshed.show,true);assert.equal(refreshed.entry_count,saved.entry_count);assert.equal(refreshed.since_count,1)
    assert.equal(refreshed.days[0]!.entries[0]!.deadline_expired,true)
    assert.equal(saved.other_entries[0]!.deadline_expired,false)
  })

  it('keeps an all-day source date in the user calendar day, including west of UTC',()=>{
    const actual=projectTodayAbsence({page:page(),calendar:[{ref:'calendar_event:day',title:'Actual all-day date',start_date:'2026-11-04'}],now,timeZone:'America/Los_Angeles',lastVisitAt:'2026-11-01T00:00:00Z',complete:true})
    assert.equal(actual.days[0]!.day,'2026-11-04');assert.equal(actual.days[0]!.entries[0]!.at,'2026-11-04')
  })

})
