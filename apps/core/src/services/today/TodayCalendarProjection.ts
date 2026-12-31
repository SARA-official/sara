import type { TodayBriefDayEvent, TodayBriefNextDay } from '@sara/contracts'
import { unknownCalendarEventContext } from '../CalendarEventContext'
import { localDay } from '../lagebild/semantics'
import { projectBriefingSection } from '../lagebild/BriefingProjection'
import type { LagebildPayload } from '../lagebild/types'

type SavedCalendarItem = Record<string, unknown>

export interface TodayCalendarEvent extends TodayBriefDayEvent {
  /** Explicit names used by the Today calendar contract; `start`/`end` remain UI-compatible aliases. */
  start_min: number
  end_min: number
  all_day: boolean
  source_refs: string[]
  end_at?:string
  end_date?:string
  display_count?: number
  calendar_names?: string[]
  source_variants?: NonNullable<TodayBriefDayEvent['source_variants']>
}

export interface TodayCalendarNextDay extends TodayBriefNextDay {
  /** Empty copy is localized by this key; the projection carries no made-up prose. */
  empty: boolean
  date_iso: string
  title_key?: 'calendar.agenda.empty'
  event_refs: string[]
}

export interface TodayCalendarProjectionOptions {
  locale?: string
  /** Saved overlap facts after the existing hint enablement selection; undefined means unknown. */
  savedOverlapHints?: readonly Record<string, unknown>[]
  /** Only an explicitly ready, unlimited source can prove an empty day. */
  calendarState?: 'pending' | 'ready' | 'stale' | 'unavailable'
}

export interface TodayCalendarProjection {
  /** Date of the saved calendar window, not a guessed date from an incomplete payload. */
  dateLabel: string | null
  events: TodayCalendarEvent[]
  nextDays: TodayCalendarNextDay[]
}

const DAY = /^\d{4}-\d{2}-\d{2}$/

function validDay(value: unknown): value is string {
  return typeof value === 'string' && DAY.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`))
}

function instant(value: unknown): number | null {
  const result = value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(result) ? result : null
}

function dateOnly(value: unknown): string | null {
  if (typeof value === 'string' && validDay(value)) return value
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
  }
  return null
}

function dayOffset(day: string, offset: number): string {
  return new Date(Date.parse(`${day}T12:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10)
}

export function localMinute(value: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(value))
  const read = (type: 'hour' | 'minute') => Number(parts.find((part) => part.type === type)?.value)
  return read('hour') * 60 + read('minute')
}

function includedOn(item: SavedCalendarItem, day: string): boolean {
  return Array.isArray(item.days) && item.days.includes(day)
}

function eventRef(item: SavedCalendarItem): string | null {
  if (typeof item.ref === 'string' && item.ref.length > 0) return item.ref
  return eventRefs(item)[0] ?? null
}

function eventRefs(item: SavedCalendarItem): string[] {
  const aliases = Array.isArray(item.source_refs)
    ? item.source_refs.filter((value): value is string => typeof value === 'string' && value.length > 0)
    : []
  return [...new Set([
    ...(typeof item.ref === 'string' && item.ref.length > 0 ? [item.ref] : []),
    ...aliases,
  ])]
}

/** Display grouping only: equal title/start across series copies is not a source identity verdict.
 * Preserve every source alias and variant; canonical identity/sync and write targets stay untouched. */
export function projectTodayCalendarCopies(items: SavedCalendarItem[],now=new Date()): SavedCalendarItem[] {
  const groups = new Map<string, SavedCalendarItem[]>()
  for (const item of items) {
    const title = typeof item.title === 'string' ? item.title.normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase() : ''
    const start = item.is_all_day === true ? dateOnly(item.start_date) : instant(item.start_at)
    const end = item.is_all_day === true ? dateOnly(item.end_date ?? item.start_date) : instant(item.end_at)
    // Missing title/interval never proves a copy; retain the original record independently.
    const key = item.occurrences ? item.ref as string : title && start !== null && end !== null && end >= start
      ? JSON.stringify([title, item.is_all_day === true, start, item.is_test === true])
      : `unproven:${groups.size}`
    const group = groups.get(key) ?? []
    group.push(item)
    groups.set(key, group)
  }
  return [...groups.values()].flatMap(group => {
    // Earlier identity/display projections may already contain several provider copies.
    // Recover each exact source with its own response and display facts before selecting.
    const leaves=(item:SavedCalendarItem):SavedCalendarItem[]=>{
      const {source_variants,...base}=item
      return Array.isArray(source_variants)&&source_variants.length
        ? source_variants.flatMap(variant=>leaves({...base,...variant,source_refs:[variant.ref]})) : [item]
    }
    const sources=[...new Map(group.flatMap(leaves).map(item=>[item.ref,item])).values()]
    if(sources.length===1)return currentTodayCalendarResponse(sources[0],now)?sources:[]
    const accepted=sources.filter(item=>item.own_response_status==='accepted')
    const byModified=(a:SavedCalendarItem,b:SavedCalendarItem)=>
      (instant(b.source_updated_at)??-Infinity)-(instant(a.source_updated_at)??-Infinity)||String(a.ref).localeCompare(String(b.ref))
    let selected:SavedCalendarItem|undefined
    let selectionState:'last_accepted'|'provider_modified_fallback'|'recent_decline'|'open'|undefined='last_accepted'
    let orderUnknown=false
    if(accepted.length){
      // A recorded real acceptance after cutover outranks undated historical copies.
      const dated=accepted.filter(item=>{const at=instant(item.own_response_changed_at);return at!==null&&at<=now.getTime()})
      if(dated.length){
        const latest=Math.max(...dated.map(item=>instant(item.own_response_changed_at)!))
        const last=dated.filter(item=>instant(item.own_response_changed_at)===latest)
        selected=[...last].sort(byModified)[0]
        if(last.length>1){selectionState='provider_modified_fallback';orderUnknown=true}
      } else if(accepted.length===1)selected=accepted[0]
      else {
        selected=[...accepted].sort(byModified)[0]
        selectionState='provider_modified_fallback';orderUnknown=true
      }
    } else if(sources.some(item=>item.own_response_status==='declined')){
      selectionState='recent_decline'
      selected=sources.filter(item=>item.own_response_status==='declined'&&currentTodayCalendarResponse(item,now))
        .sort((a,b)=>instant(b.own_response_changed_at)!-instant(a.own_response_changed_at)!||byModified(a,b))[0]
    } else {
      selectionState=sources.every(item=>[null,undefined,'unknown','needsAction','needs_action'].includes(item.own_response_status as string|null|undefined))?'open':undefined
      selected=[...sources].sort(byModified)[0]
    }
    if(!selected)return []
    return [{...selected,selected_source_ref:selected.ref,copy_selection_state:selectionState,
      copy_selection_details:{acceptance_order_unknown:orderUnknown,
        provider_modified_at:instant(selected.source_updated_at)===null?null:new Date(instant(selected.source_updated_at)!).toISOString(),
        note:orderUnknown?'Die Annahmereihenfolge ist nicht eindeutig. Angezeigt wird die angenommene Kopie mit der letzten Änderung beim Anbieter.':null},
      display_count:sources.length,source_refs:[...new Set(sources.flatMap(eventRefs))],source_variants:sources,
      calendar_names:[...new Set(sources.flatMap(item=>[...(Array.isArray(item.calendar_names)?item.calendar_names:[]),item.calendar_name])
        .filter((name):name is string=>typeof name==='string'&&name.length>0))],
    }]
  })
}

/** Shape adapter only: the expanded Today range uses exactly the saved-day selection rule. */
export function projectTodayCalendarApiEvents<T extends {id:string;title:string;start_time:Date|string;end_time:Date|string;all_day:boolean}>(events:T[],now=new Date()) {
  const original=new Map(events.map(event=>[`calendar_event:${event.id}`,event]))
  const items=events.filter(event=>(event as Record<string,any>).status!=='cancelled').map(event=>{
    const value=event as T&Record<string,any>
    return {...value,ref:`calendar_event:${event.id}`,source_refs:[`calendar_event:${event.id}`],
      start_at:event.start_time,end_at:event.end_time,is_all_day:event.all_day,
      source_updated_at:value.display?.source_updated_at??value.source_updated_at??null}
  })
  return projectTodayCalendarCopies(items,now).map(item=>{
    const event=original.get(String(item.ref))
    if(!event)throw new Error('TODAY_CALENDAR_SOURCE_ID_MISSING')
    return {...event,selected_source_ref:item.selected_source_ref,copy_selection_state:item.copy_selection_state,
      copy_selection_details:item.copy_selection_details,display_count:item.display_count,
      source_refs:item.source_refs,calendar_names:item.calendar_names,
      source_variants:Array.isArray(item.source_variants)?item.source_variants.map((variant:Record<string,any>)=>({
        ref:variant.ref,source:variant.source,own_response_status:variant.own_response_status,
        own_response_changed_at:variant.own_response_changed_at,
      })):undefined}
  })
}

function calendarContext(item: SavedCalendarItem) {
  const fallback=unknownCalendarEventContext({
    provider:typeof item.provider==='string'?item.provider:null,
    account_id:typeof item.source_account_id==='string'?item.source_account_id:null,
    calendar_id:typeof item.calendar_container_id==='string'?item.calendar_container_id:null,
    calendar_name:typeof item.calendar_name==='string'?item.calendar_name:null,
    provider_calendar_id:typeof item.provider_calendar_id==='string'?item.provider_calendar_id:null,
  })
  return {source:item.source && typeof item.source==='object'?item.source as TodayBriefDayEvent['source']:fallback.source,
    own_response_status:item.own_response_status===undefined?fallback.own_response_status:item.own_response_status as TodayBriefDayEvent['own_response_status'],
    own_response_changed_at:typeof item.own_response_changed_at==='string'?item.own_response_changed_at:null}
}

function dayItems(items: SavedCalendarItem[], day: string): SavedCalendarItem[] {
  return items.filter((item) => includedOn(item, day))
}

/**
 * Project an already-saved calendar payload. The builder's `days` membership and date window are
 * the authority; this function never reads calendar tables or extends the saved coverage window.
 * The payload's `from_day`, `through_day`, and `time_zone` are produced together by Lagebild.
 */
/** Unknown response dates do not establish a current decline; the full calendar retains them. */
export function currentTodayCalendarResponse(item:SavedCalendarItem,now:Date):boolean {
  if(item.own_response_status!=='declined')return true
  const changed=instant(item.own_response_changed_at)
  return changed!==null&&changed<=now.getTime()&&changed>=now.getTime()-14*86400000
}

export function projectSavedCalendar(
  payload: Record<string, unknown> | null | undefined,
  now: Date,
  options: TodayCalendarProjectionOptions = {},
): TodayCalendarProjection {
  const timeZone = typeof payload?.time_zone === 'string' ? payload.time_zone : null
  const fromDay = validDay(payload?.from_day) ? payload.from_day : null
  const throughDay = validDay(payload?.through_day) ? payload.through_day : null
  if (!timeZone || !fromDay || !throughDay || throughDay < fromDay) {
    return { dateLabel: null, events: [], nextDays: [] }
  }

  const rawItems = Array.isArray(payload?.items) ? payload.items : []
  const rawTestItems = Array.isArray(payload?.test_items) ? payload.test_items.map(item=>({...item,is_test:true})) : []
  const completePayload = {
    ...payload,
    items: projectTodayCalendarCopies(rawItems,now),
    test_items: rawTestItems,
    collapsed_test_count: typeof payload?.collapsed_test_count === 'number' ? payload.collapsed_test_count : rawTestItems.length,
    source_refs: Array.isArray(payload?.source_refs) ? payload.source_refs : [],
    limitations: Array.isArray(payload?.limitations) ? payload.limitations : [],
  } as LagebildPayload
  // Use the same canonical selection/grouping/marker treatment as the Briefing read surface.
  // Only its user-facing, non-test `items` enter Today; test_items remain reachable elsewhere.
  const selected = projectBriefingSection('calendar', completePayload)
  const items = (selected?.items ?? []).filter((item) => item && typeof item === 'object' && currentTodayCalendarResponse(item as SavedCalendarItem,now)) as SavedCalendarItem[]
  const locale = options.locale ?? 'en'
  const projectEventsForDay = (date:string) => dayItems(items, date).flatMap((item): TodayCalendarEvent[] => {
    const id = eventRef(item)
    if (!id) throw new Error('TODAY_CALENDAR_SOURCE_ID_MISSING')
    const allDay = item.is_all_day === true
    let startMin = 0
    let endMin = 1440
    let done = false

    if (!allDay) {
      const startAt = instant(item.start_at)
      const endAt = instant(item.end_at)
      if (startAt === null || endAt === null || endAt <= startAt) throw new Error('TODAY_CALENDAR_SOURCE_TIME_INCOMPLETE')
      const startDay = localDay(new Date(startAt), timeZone)
      const endDay = localDay(new Date(endAt), timeZone)
      startMin = startDay < date ? 0 : localMinute(startAt, timeZone)
      endMin = endDay > date ? 1440 : localMinute(endAt, timeZone)
      done = endAt < now.getTime()
    } else {
      const endDate = dateOnly(item.end_date) ?? dateOnly(item.start_date)
      done = !!endDate && localDayStart(dayOffset(endDate, 1), timeZone) < now.getTime()
    }

    const label = typeof item.title === 'string' ? item.title : ''
    const variants = Array.isArray(item.source_variants) ? item.source_variants : []
    const displayCount = typeof item.display_count === 'number' ? item.display_count : variants.length
    const copyDetails = displayCount > 1 ? {
      display_count: displayCount,
      calendar_names: (Array.isArray(item.calendar_names) ? item.calendar_names : []).filter((name): name is string => typeof name === 'string'),
      source_variants: variants.flatMap((variant: Record<string, unknown>) => typeof variant.ref === 'string' ? [{
        ref: variant.ref,
        ...(typeof variant.calendar_name === 'string' ? {calendar_name: variant.calendar_name} : {}),
        ...(typeof variant.status === 'string' ? {status: variant.status} : {}),
        ...calendarContext(variant),
      }] : []),
    } : {}
    return [{
      id,
      label,
      ...(item.occurrences ? {occurrences: item.occurrences as TodayBriefDayEvent['occurrences']} : {}),
      ...(typeof item.location==='string'?{location:item.location}:{}),
      ...(typeof item.selected_source_ref==='string'?{selected_source_ref:item.selected_source_ref,copy_selection_state:item.copy_selection_state as 'last_accepted'|'provider_modified_fallback'|'recent_decline'|'open',copy_selection_details:item.copy_selection_details as TodayBriefDayEvent['copy_selection_details']}:{}),
      ...calendarContext(item),
      start: startMin,
      end: endMin,
      start_min: startMin,
      end_min: endMin,
      all_day: allDay,
      done,
      ...(!allDay && instant(item.end_at)!==null?{end_at:item.end_at instanceof Date?item.end_at.toISOString():String(item.end_at)}:{}),
      ...(allDay && (dateOnly(item.end_date)??dateOnly(item.start_date))?{end_date:(dateOnly(item.end_date)??dateOnly(item.start_date))!}:{}),
      source_refs: eventRefs(item),
      ...copyDetails,
    }]
  })

  const events = projectEventsForDay(fromDay)

  // S-08 requests the following seven dates. If the stored calendar horizon is shorter, expose
  // only its proven range; absent source coverage is not represented as an empty day.
  const nextDays: TodayCalendarNextDay[] = []
  const canClaimEmpty = options.calendarState === 'ready' && completePayload.limitations.length === 0
  for (let offset = 1; offset <= 7; offset += 1) {
    const date = dayOffset(fromDay, offset)
    if (date > throughDay) break
    const selected = dayItems(items, date)
    const refs = [...new Set(selected.flatMap(eventRefs))]
    const labels = selected
      .map((item) => typeof item.title === 'string' ? item.title : '')
      .filter((title) => title.length > 0)
    const empty = selected.length === 0
    if (empty && !canClaimEmpty) continue
    const overlap = savedOverlapForDay(options.savedOverlapHints, selected)
    nextDays.push({
      weekday: new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' }).format(new Date(`${date}T12:00:00Z`)),
      date: new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(`${date}T12:00:00Z`)),
      date_iso: date,
      title: empty ? '' : labels.join(' · '),
      ...(empty ? { title_key: 'calendar.agenda.empty' as const } : {}),
      ...(overlap === undefined ? {} : { overlap }),
      empty,
      event_refs: refs,
      events: projectEventsForDay(date),
    })
  }

  return { dateLabel: fromDay, events, nextDays }
}

function savedOverlapForDay(
  hints: readonly Record<string, unknown>[] | undefined,
  items: SavedCalendarItem[],
): boolean | undefined {
  if (hints === undefined) return undefined
  return hints.some((hint) => {
    if (hint.type !== 'overlap' || !Array.isArray(hint.source_refs)) return false
    const sourceRefs = [...new Set(hint.source_refs.filter((ref): ref is string => typeof ref === 'string'))]
    if (sourceRefs.length < 2) return false
    // Multiple aliases of one display group do not make it overlap with itself.
    return items.filter(item => item.own_response_status!=='declined' && eventRefs(item).some(ref => sourceRefs.includes(ref))).length >= 2
  })
}

/** Convert a local date's midnight to an instant without assuming a fixed UTC offset or 24h day. */
export function localDayStart(day: string, timeZone: string): number {
  const [year, month, date] = day.split('-').map(Number)
  const target = Date.UTC(year, month - 1, date)
  let candidate = target
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = formatter.formatToParts(new Date(candidate))
    const get = (type: string) => Number(parts.find((part) => part.type === type)?.value)
    const represented = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'))
    const adjustment = target - represented
    candidate += adjustment
    if (adjustment === 0) break
  }
  return candidate
}
