import type { LagebildPayload } from './types'

export function localDay(value: Date | string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value))
}
/** PostgreSQL DATE may be decoded as a local-midnight Date; preserve its local date fields.
 * Same date-only contract as StartService.calendarDateOnly, never convert through UTC. */
export function calendarDateOnly(value: Date | string | null | undefined): string | null {
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return null
    return `${value.getFullYear()}-${String(value.getMonth()+1).padStart(2,'0')}-${String(value.getDate()).padStart(2,'0')}`
  }
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null
}
export function calendarDays(event: {is_all_day?:boolean;start_date?:Date|string|null;end_date?:Date|string|null;start_time?:Date|string|null;end_time?:Date|string|null}, day:string,timeZone:string) {
  const startDate = event.is_all_day ? calendarDateOnly(event.start_date) : null
  const endDate = event.is_all_day ? calendarDateOnly(event.end_date ?? event.start_date) : null
  if (event.is_all_day && (!startDate || !endDate)) throw new Error('LAGEBILD_CALENDAR_DATE_MISSING')
  if (!event.is_all_day && !event.start_time) throw new Error('LAGEBILD_CALENDAR_TIME_MISSING')
  const firstDay = startDate ?? localDay(event.start_time!,timeZone)
  // Timed intervals end exclusively. Stored all-day end_date is already inclusive at ingestion.
  const lastDay = endDate ?? localDay(event.end_time && new Date(event.end_time)>new Date(event.start_time!)
    ? new Date(new Date(event.end_time).getTime()-1) : event.start_time!,timeZone)
  return {startDate,endDate,firstDay,days:Array.from({length:9},(_,index)=>addDay(day,index)).filter(value=>value>=firstDay&&value<=lastDay)}
}
export function addDay(day: string, offset: number): string {
  return new Date(Date.parse(`${day}T12:00:00Z`) + offset * 86400000).toISOString().slice(0, 10)
}
/** Tenant-scoped registry data is loaded in one batch by the read boundary, never globally cached. */
export interface TestMarkerContext {
  objectRef: string
  registry: ReadonlyMap<string, string>
}
/** Explicit title/calendar or an exact object entry; never infer from words or another tenant. */
export function isTestMarker(title: unknown, calendarName?: unknown, marker?: TestMarkerContext): boolean {
  return calendarName === 'SARA-Test' || (typeof title === 'string' && title.startsWith('TEST ')) ||
    (marker !== undefined && marker.registry.has(marker.objectRef))
}
export function collapseTests(items: Array<Record<string, unknown>>, limitations: string[] = []): LagebildPayload {
  const test_items = items.filter(item => item.is_test === true)
  return { items: items.filter(item => item.is_test !== true), test_items,
    collapsed_test_count: test_items.length,
    source_refs: [...new Set(items.flatMap(item => Array.isArray(item.source_refs) ? item.source_refs as string[] : [String(item.ref)]))], limitations }
}
/** A provider UID or a stored positive occurrence judgment is identity authority.
 * Equal title/time only generate candidates in CalendarIdentityService, never a merge here. */
export function deduplicateCalendar(items: Array<Record<string, any>>): Array<Record<string, any>> {
  const unique = new Map<string, Record<string, any>>()
  for (const item of items) {
    const occurrence = item.recurrence_id ?? item.original_start_at ??
      (item.series_master_id ? item.start_date ?? item.start_at : '')
    // Copies may decode the same provider occurrence as a Date, a UTC string or an
    // offset string. Normalize the instant, without converting date-only identities.
    const occurrenceDate = occurrence instanceof Date ? occurrence :
      typeof occurrence === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(occurrence) ? new Date(occurrence) : null
    const occurrenceKey = item.is_all_day && occurrence instanceof Date ? calendarDateOnly(occurrence) :
      occurrenceDate && Number.isFinite(occurrenceDate.getTime()) ? occurrenceDate.toISOString() : occurrence
    const key = item.same_event_group ? `confirmed:${item.same_event_group}` : item.ical_uid ? `${item.ical_uid}:${occurrenceKey}` : item.ref
    const previous = unique.get(key)
    if (previous) {
      const source_refs = [...previous.source_refs,...item.source_refs]
      const variants = previous.source_variants ?? [{ref:previous.ref,start_at:previous.start_at,start_date:previous.start_date}]
      const is_test = previous.is_test && item.is_test
      // A copied event with one moved copy stays one UID. Retain both source times explicitly;
      // the provider's newest modification decides the displayed copy, never a title heuristic.
      const newest = new Date(item.source_updated_at ?? 0).getTime() > new Date(previous.source_updated_at ?? 0).getTime() ? item : previous
      unique.set(key,{...newest,source_refs:[...new Set(source_refs)],is_test,calendar_names:[...new Set([...(previous.calendar_names??[previous.calendar_name]),...(item.calendar_names??[item.calendar_name])].filter(Boolean))],ical_uids:[...new Set([...(previous.ical_uids??[previous.ical_uid]),...(item.ical_uids??[item.ical_uid])].filter(Boolean))],source_variants:[...variants,{ref:item.ref,start_at:item.start_at,start_date:item.start_date}]})
    } else unique.set(key, { ...item, source_refs: [...item.source_refs] })
  }
  return [...unique.values()]
}

/** Read projection only: preserve the complete stored calendar for hint composition.
 * Meaning comes from typed judgments; unknown rows remain visible and inconclusive. */
export function projectCalendarItems(items: Array<Record<string, unknown>>) {
  const rows = items
    .map(item=>({...item,source_refs:Array.isArray(item.source_refs) ? item.source_refs : [String(item.ref)]}))
  const projected = deduplicateCalendar(rows)
  const marker = (item: Record<string, unknown>) => ['holiday','information','calendar_marker'].includes(String(item.hint_meaning))
  return {items:projected.filter(item=>!marker(item)),marker_items:projected.filter(marker)}
}
