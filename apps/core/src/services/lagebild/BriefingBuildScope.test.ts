import {describe,expect,it} from 'vitest'
import {briefingBuildScope,briefingCalendarDays,defaultBriefingBuildScope,emptyBriefingPayload,
  scopedBriefingCalendar,selectedBriefingSource,selectedBriefingTasks} from './BriefingBuildScope'
import {collapseTests} from './semantics'

describe('captured Briefing build scope',()=>{
  it('stores a detached applied summary without prompt history, model or credentials',()=>{
    const settings={...defaultBriefingBuildScope(),prompts:{composition:{text:'private prompt',history:[]}},wording_profile_id:'private-profile'}
    const summary=briefingBuildScope(settings as any)
    settings.sources.calendars=['later-selection']
    expect(summary.sources.calendars).toBeNull()
    expect(summary).not.toHaveProperty('prompts')
    expect(summary).not.toHaveProperty('wording_profile_id')
  })
  it('distinguishes inherited sources, explicit none and selected canonical board references',()=>{
    const records=[{ref:'task:one',board_ref:'board:one'},{ref:'task:two',board_ref:'board:two'},{ref:'task:none',board_ref:null}]
    expect(selectedBriefingTasks(records,null)).toEqual(records)
    expect(selectedBriefingTasks(records,[])).toEqual([])
    expect(selectedBriefingTasks(records,['two'])).toEqual([records[1]])
    expect(selectedBriefingSource(undefined,['one'])).toBe(false)
    expect(emptyBriefingPayload()).toEqual({...collapseTests([]),enabled:false})
  })
  it('extends canonical date semantics to day31 plus fringe and retains exclusive timed ends across DST',()=>{
    const long={is_all_day:true,start_date:'2026-10-25',end_date:'2026-12-01'}
    const result=briefingCalendarDays(long,'2026-10-25','Europe/Vienna',31)
    expect(result.days).toHaveLength(33)
    expect(new Set(result.days).size).toBe(33)
    expect(result.days.at(-1)).toBe('2026-11-26')
    expect(briefingCalendarDays(long,'2026-10-25','Europe/Vienna',0).days).toEqual(['2026-10-25','2026-10-26'])
    expect(briefingCalendarDays({start_time:'2026-10-25T22:00:00Z',end_time:'2026-10-25T23:00:00Z'},'2026-10-25','Europe/Vienna',3).days).toEqual(['2026-10-25'])
  })
  it('filters saved calendar facts and history by selected source before use as model context',()=>{
    const row=(id:string,calendar:string,date:string)=>({ref:`calendar_event:${id}`,source_refs:[`calendar_event:${id}`],calendar_container_id:calendar,
      is_all_day:true,start_date:date,end_date:date,days:[date]})
    const wanted=row('a','selected','2026-10-28'),disabled=row('b','off','2026-10-28'),fringe=row('c','selected','2026-10-29')
    const stored={...collapseTests([wanted,disabled,fringe]),change_history:[{baseline:disabled,kind:'deleted'}]}
    const config={...defaultBriefingBuildScope(),horizon_days:3,sources:{calendars:['selected'],mailboxes:null,boards:null}}
    const projected=scopedBriefingCalendar(stored,config,'2026-10-25','Europe/Vienna')
    expect(projected.items.map(row=>row.ref)).toEqual(['calendar_event:a','calendar_event:c'])
    expect(projected.items[1].fringe).toBe(true)
    expect(projected.source_refs).not.toContain('calendar_event:b')
    expect(projected.change_history).toEqual([])
    expect(stored.items).toHaveLength(3)
    expect(scopedBriefingCalendar(stored,{...config,sections:{...config.sections,calendar:false}},'2026-10-25','Europe/Vienna').items).toEqual([])
  })
})
