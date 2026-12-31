import { BRIEFING_HINT_VIEW_VERSION, type LagebildPayload } from '../lagebild/types'
import { projectBriefingSection } from '../lagebild/BriefingProjection'
import { calendarDateOnly, isTestMarker } from '../lagebild/semantics'
import { localDayStart, localMinute, projectTodayCalendarCopies } from './TodayCalendarProjection'

type Row = Record<string, unknown>
export type TodayOverlapReadState = 'pending' | 'ready' | 'stale' | 'unavailable' | 'empty'

export interface TodayOverlapProjectionInput {
  calendar: Row | null | undefined
  savedHints: Row | null | undefined
  calendarState?: Exclude<TodayOverlapReadState, 'empty'>
  hintsState?: Exclude<TodayOverlapReadState, 'empty'>
  includeTests?: boolean
}

export interface TodayOverlapBar {
  row: 0 | 1
  id: string
  ref: string
  source_refs: string[]
  title: string
  start: number
  end: number
  start_min: number
  end_min: number
  all_day: boolean
  old_start_at: string | null
  old_end_at: string | null
  old_start_date: string | null
  old_end_date: string | null
}

export interface TodayOverlapConflict {
  id: string | null
  type: 'overlap'
  sentence: string | null
  source_refs: string[]
  state: Exclude<TodayOverlapReadState, 'empty'>
  date_iso?: string
  from?: number
  to?: number
  overlap?: [number, number]
  duration_minutes?: number
  bars: TodayOverlapBar[]
  choice_keys?: ['move_a', 'move_b', 'keep']
}

export interface TodayOverlapProjection {
  state: TodayOverlapReadState
  conflicts: TodayOverlapConflict[]
  /** Saved hints proved to refer only to copies of one displayed appointment. */
  suppressed_hint_refs?: string[]
}

const DAY = /^\d{4}-\d{2}-\d{2}$/

function object(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === 'string' && item.length > 0))] : []
}

function eventAliases(item: Row): string[] {
  return strings(item.source_refs).concat(typeof item.ref === 'string' ? [item.ref] : []).filter((ref, index, all) => all.indexOf(ref) === index)
}

function instant(value: unknown): number | null {
  const milliseconds = value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(milliseconds) ? milliseconds : null
}

function dateOnly(value: unknown): string | null {
  if (typeof value === 'string' && DAY.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`))) return value
  if (value instanceof Date) return calendarDateOnly(value as Date)
  return null
}

function nextDay(day: string): string {
  return new Date(Date.parse(`${day}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10)
}

interface Bounds {
  start: number
  end: number
  allDay: boolean
  startAt: string | null
  endAt: string | null
  startDate: string | null
  endDate: string | null
}

function sourceBounds(item: Row, timeZone: string): Bounds | null {
  const allDay = item.is_all_day === true
  const startAt = typeof item.start_at === 'string' ? item.start_at : item.start_at instanceof Date ? item.start_at.toISOString() : null
  const endAt = typeof item.end_at === 'string' ? item.end_at : item.end_at instanceof Date ? item.end_at.toISOString() : null
  const startDate = dateOnly(item.start_date)
  const endDate = dateOnly(item.end_date) ?? startDate
  if (allDay) {
    if (!startDate || !endDate || endDate < startDate) return null
    return {
      start: localDayStart(startDate, timeZone),
      end: localDayStart(nextDay(endDate), timeZone),
      allDay,
      startAt,
      endAt,
      startDate,
      endDate,
    }
  }
  const start = instant(item.start_at)
  const end = instant(item.end_at)
  if (start === null || end === null || end <= start) return null
  return { start, end, allDay, startAt, endAt, startDate, endDate }
}

function rawCalendarItems(calendar: Row, includeTests: boolean): Row[] {
  const normalized = {
    ...calendar,
    items: Array.isArray(calendar.items) ? calendar.items : [],
    test_items: Array.isArray(calendar.test_items) ? calendar.test_items.map(item=>({...object(item),is_test:true})) : [],
    collapsed_test_count: typeof calendar.collapsed_test_count === 'number' ? calendar.collapsed_test_count : 0,
    source_refs: Array.isArray(calendar.source_refs) ? calendar.source_refs : [],
    limitations: Array.isArray(calendar.limitations) ? calendar.limitations : [],
  } as LagebildPayload
  const selected = projectBriefingSection('calendar', normalized)
  if (!selected) return []
  const entries = includeTests && selected.test_data_mode !== 'hidden'
    ? [...selected.items, ...selected.test_items]
    : selected.items
  return projectTodayCalendarCopies(entries.filter((item) => item && typeof item === 'object') as Row[])
}

function savedConflictRows(savedHints: Row, includeTests: boolean): Row[] {
  const current = Array.isArray(savedHints.items) ? savedHints.items : []
  const tests = includeTests && Array.isArray(savedHints.test_items) ? savedHints.test_items : []
  return [...current, ...tests].filter((row): row is Row => {
    if (!row || typeof row !== 'object' || row.type !== 'overlap') return false
    if (!includeTests && (row.is_test === true || isTestMarker(row.sentence))) return false
    return true
  })
}

function snapshotState(input: TodayOverlapProjectionInput): TodayOverlapReadState {
  if (!input.savedHints) return input.hintsState === 'unavailable' ? 'unavailable' : 'pending'
  if (!input.calendar) return input.calendarState === 'pending' ? 'pending' : 'unavailable'
  if (input.savedHints.enabled === false) return 'empty'
  const composition = object(input.savedHints.composition)
  if (composition.state === 'unavailable') return 'unavailable'
  if (input.calendarState !== 'ready') return input.calendarState ?? 'pending'
  if (input.hintsState !== 'ready') return input.hintsState ?? 'pending'
  if (input.savedHints.version !== BRIEFING_HINT_VIEW_VERSION) return 'stale'
  const signature = input.calendar.hint_source_signature
  if (typeof signature !== 'string' || !signature || input.savedHints.calendar_signature !== signature) return 'stale'
  return 'ready'
}

function minuteBounds(bounds: Bounds, day: string, timeZone: string): { start: number; end: number; startAt: number; endAt: number } | null {
  const dayStart = localDayStart(day, timeZone)
  const dayEnd = localDayStart(nextDay(day), timeZone)
  const start = Math.max(bounds.start, dayStart)
  const end = Math.min(bounds.end, dayEnd)
  if (end <= start) return null
  return {
    start: start <= dayStart ? 0 : localMinute(start, timeZone),
    end: end >= dayEnd ? 1440 : localMinute(end, timeZone),
    startAt: start,
    endAt: end,
  }
}

function projectBars(
  hint: Row,
  entries: Row[],
  timeZone: string,
  calendar: Row,
): Array<Pick<TodayOverlapConflict, 'date_iso' | 'from' | 'to' | 'overlap' | 'duration_minutes' | 'bars' | 'state'>> | null {
  const sourceRefs = strings(hint.source_refs).filter((ref) => ref.startsWith('calendar_event:'))
  const refs = new Set(sourceRefs)
  if (refs.size < 2) return null
  const matched = entries.flatMap((entry) => {
    const matchingRefs = eventAliases(entry).filter((ref) => refs.has(ref))
    if (!matchingRefs.length) return []
    return [{ entry, order: Math.min(...matchingRefs.map((ref) => sourceRefs.indexOf(ref))) }]
  }).sort((left, right) => left.order - right.order).map(({ entry }) => entry)
  if (matched.length !== 2) return null
  const ids = matched.map((entry) => typeof entry.ref === 'string' ? entry.ref : eventAliases(entry)[0])
  if (!ids[0] || !ids[1] || ids[0] === ids[1]) return null
  const bounds = matched.map((entry) => sourceBounds(entry, timeZone))
  if (!bounds[0] || !bounds[1]) return null
  const fromDay = dateOnly(calendar.from_day)
  const throughDay = dateOnly(calendar.through_day)
  if (!fromDay || !throughDay || throughDay < fromDay) return null
  const sharedDays = strings(matched[0]!.days)
    .filter((day) => DAY.test(day) && day >= fromDay && day <= throughDay && strings(matched[1]!.days).includes(day))
    .sort()
  if (!sharedDays.length) return null
  const output: Array<Pick<TodayOverlapConflict, 'date_iso' | 'from' | 'to' | 'overlap' | 'duration_minutes' | 'bars' | 'state'>> = []
  for (const date of sharedDays) {
    const dayStart = localDayStart(date, timeZone)
    const dayEnd = localDayStart(nextDay(date), timeZone)
    const overlapStart = Math.max(bounds[0]!.start, bounds[1]!.start, dayStart)
    const overlapEnd = Math.min(bounds[0]!.end, bounds[1]!.end, dayEnd)
    if (overlapEnd <= overlapStart) continue
    const overlapRange = minuteBounds({
      start: overlapStart, end: overlapEnd, allDay: false,
      startAt: null, endAt: null, startDate: null, endDate: null,
    }, date, timeZone)
    const barRanges = matched.map((_, index) => minuteBounds(bounds[index]!, date, timeZone))
    if (!overlapRange || !barRanges[0] || !barRanges[1]) continue
    // A repeated wall-clock hour can make a positive elapsed interval appear reversed.
    // Keep the saved fact, but do not offer a chart/action with misleading local bars.
    if (overlapRange.end <= overlapRange.start || barRanges.some((range) => !range || range.end <= range.start)) {
      output.push({ date_iso: date, state: 'unavailable', bars: [] })
      continue
    }
    const bars: TodayOverlapBar[] = matched.map((entry, index) => {
      const range = barRanges[index]!
      const eventBounds = bounds[index]!
      const ref = ids[index]!
      return {
        row: index as 0 | 1,
        id: ref,
        ref,
        source_refs: eventAliases(entry),
        title: typeof entry.title === 'string' ? entry.title : '',
        start: range.start,
        end: range.end,
        start_min: range.start,
        end_min: range.end,
        all_day: eventBounds.allDay,
        old_start_at: eventBounds.startAt,
        old_end_at: eventBounds.endAt,
        old_start_date: eventBounds.startDate,
        old_end_date: eventBounds.endDate,
      }
    })
    output.push({
      date_iso: date,
      from: Math.min(...barRanges.map((range) => range!.start)),
      to: Math.max(...barRanges.map((range) => range!.end)),
      overlap: [overlapRange.start, overlapRange.end],
      duration_minutes: (overlapRange.endAt - overlapRange.startAt) / 60_000,
      bars,
      state: 'ready',
    })
  }
  return output.length ? output : null
}

/**
 * Decorate saved overlap hints with canonical saved calendar rows. The hint is the overlap
 * authority; this projection only resolves its two source events and clips their known intervals.
 */
export function projectSavedTodayOverlaps(input: TodayOverlapProjectionInput): TodayOverlapProjection {
  const state = snapshotState(input)
  if (!input.savedHints) return { state, conflicts: [] }
  if (input.savedHints.enabled === false) return { state: 'empty', conflicts: [] }
  const hints = savedConflictRows(input.savedHints, input.includeTests === true)
  const entries = input.calendar ? rawCalendarItems(input.calendar, input.includeTests === true) : []
  const timeZone = typeof input.calendar?.time_zone === 'string' ? input.calendar.time_zone : null
  const canDecorate = state === 'ready' && !!timeZone
  const suppressed_hint_refs: string[] = []
  const conflicts: TodayOverlapConflict[] = hints.flatMap((hint) => {
    const sourceRefs = strings(hint.source_refs)
    const id = typeof hint.ref === 'string' ? hint.ref : null
    const calendarRefs = sourceRefs.filter(ref => ref.startsWith('calendar_event:'))
    // Suppress only a positive copy match covering every hint source. Missing sources retain the fact.
    if (id && canDecorate && calendarRefs.length >= 2 && calendarRefs.length === sourceRefs.length && entries.some(entry =>
      ((typeof entry.display_count === 'number' && entry.display_count > 1) || (Array.isArray(entry.source_variants) && entry.source_variants.length > 1)) &&
      calendarRefs.every(ref => eventAliases(entry).includes(ref)))) {
      if (id) suppressed_hint_refs.push(id)
      return []
    }
    if (!canDecorate || !timeZone) {
      return [{
        id,
        type: 'overlap',
        sentence: typeof hint.sentence === 'string' ? hint.sentence : null,
        source_refs: sourceRefs,
        state: state === 'ready' ? 'unavailable' : state === 'empty' ? 'unavailable' : state,
        bars: [],
      }]
    }
    const projections = projectBars(hint, entries, timeZone, input.calendar!)
    if (!projections) {
      return [{
        id,
        type: 'overlap',
        sentence: typeof hint.sentence === 'string' ? hint.sentence : null,
        source_refs: sourceRefs,
        state: 'unavailable',
        bars: [],
      }]
    }
    return projections.map((projection) => ({
      id,
      type: 'overlap',
      sentence: typeof hint.sentence === 'string' ? hint.sentence : null,
      source_refs: sourceRefs,
      ...projection,
      ...(projection.state === 'ready' ? { choice_keys: ['move_a', 'move_b', 'keep'] as ['move_a', 'move_b', 'keep'] } : {}),
    }))
  })
  const finalState: TodayOverlapReadState = state !== 'ready'
    ? state
    : conflicts.some((conflict) => conflict.state === 'stale')
      ? 'stale'
      : conflicts.some((conflict) => conflict.state === 'unavailable')
        ? 'unavailable'
        : conflicts.length ? 'ready' : 'empty'
  return { state: finalState, conflicts, ...(suppressed_hint_refs.length ? {suppressed_hint_refs} : {}) }
}
