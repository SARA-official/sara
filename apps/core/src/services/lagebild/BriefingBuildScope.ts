import type { BriefingSettings } from './BriefingSettingsService'
import type { LagebildPayload } from './types'
import { addDay, calendarDays, collapseTests } from './semantics'

/** Applied snapshot configuration only: never prompt history or runtime credentials. */
export type BriefingBuildScope = Pick<BriefingSettings,
  'version' | 'order' | 'horizon_days' | 'refresh_minutes' | 'sources' | 'test_data' | 'hint_types'> & {sections: BriefingSettings['sections'] & {background?: boolean}}

export function defaultBriefingBuildScope(): BriefingBuildScope {
  return { version: 0, sections: {calendar:true,tasks:true,important_mail:true,weekly_priorities:true,completed:true,hints:true,starters:true,prep:true},
    order:['calendar','tasks','important_mail','weekly_priorities','completed','hints','starters'], horizon_days:7, refresh_minutes:15,
    sources:{calendars:null,mailboxes:null,boards:null},test_data:'collapsed',hint_types:{holiday:true,overlap:true,mail:true,calendar_change:true} }
}

export function briefingBuildScope(settings: BriefingSettings): BriefingBuildScope {
  const {version,sections,order,horizon_days,refresh_minutes,sources,test_data,hint_types} = settings
  return structuredClone({version,sections,order,horizon_days,refresh_minutes,sources,test_data,hint_types})
}

export function storedBriefingScope(payload: LagebildPayload | null | undefined): BriefingBuildScope | null {
  const value = payload?.briefing_scope as BriefingBuildScope | undefined
  return value && Number.isSafeInteger(value.version) && value.sections && value.sources &&
    Number.isInteger(value.horizon_days) && value.horizon_days >= 0 && value.horizon_days <= 31 ? value : null
}

export function emptyBriefingPayload(enabled = false): LagebildPayload {
  return {...collapseTests([]),enabled}
}

export function selectedBriefingSource(id: unknown, selected: readonly string[] | null): boolean {
  return selected === null || typeof id === 'string' && selected.includes(id)
}

export function selectedBriefingTasks(records: Array<Record<string, unknown>>, selected: readonly string[] | null) {
  return records.filter(row => selectedBriefingSource(typeof row.board_ref === 'string' ? row.board_ref.replace(/^board:/,'') : null,selected))
}

/** Reuse the canonical nine-day date semantics in disjoint windows for horizons up to 31. */
export function briefingCalendarDays(event: Parameters<typeof calendarDays>[0], day: string, zone: string, horizon: number) {
  const first = calendarDays(event,day,zone)
  const through = addDay(day,horizon+1)
  const days = [...first.days]
  for (let offset=9;offset<=horizon+1;offset+=9) days.push(...calendarDays(event,addDay(day,offset),zone).days)
  return {...first,days:days.filter(value=>value<=through)}
}

/** Restrict already authorized saved sources before they become context for another section. */
export function scopedBriefingCalendar(payload: LagebildPayload | null, scope: BriefingBuildScope, day: string, zone: string): LagebildPayload {
  if (!scope.sections.calendar || !payload) return emptyBriefingPayload(scope.sections.calendar)
  const allowed = (row: Record<string, any>) => selectedBriefingSource(row.calendar_container_id,scope.sources.calendars)
  const rows = [...payload.items,...payload.test_items].filter(allowed).flatMap(row=>{
    const dates = briefingCalendarDays({is_all_day:!!row.is_all_day,start_date:row.start_date as any,end_date:row.end_date as any,
      start_time:row.start_at as any,end_time:row.end_at as any},day,zone,scope.horizon_days)
    return dates.days.length ? [{...row,days:dates.days,fringe:dates.firstDay===addDay(day,scope.horizon_days+1)}] : []
  })
  const changes = Array.isArray(payload.change_history) ? payload.change_history.filter((change:any)=>allowed(change.baseline) && (!change.current || allowed(change.current))) : []
  return {...payload,...collapseTests(rows,[...payload.limitations]),change_history:changes,
    from_day:day,through_day:addDay(day,scope.horizon_days),fringe_day:addDay(day,scope.horizon_days+1)}
}
