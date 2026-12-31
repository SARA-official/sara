import type { TodayBriefItem } from '@sara/contracts'
import { normalizeTodayTimestamp } from './TodayDisplayText'

/** Compare stored instants by actual time. A date-only deadline is not a source instant. */
export function earliestTodayCardDate(...values: unknown[]): string | null {
  let earliest = Infinity
  for (const value of values) {
    const stamp = typeof value === 'string' ? normalizeTodayTimestamp(value) : ''
    const instant = value instanceof Date ? value.getTime()
      : /T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(stamp) ? Date.parse(stamp) : NaN
    if (Number.isFinite(instant)) earliest = Math.min(earliest, instant)
  }
  return Number.isFinite(earliest) ? new Date(earliest).toISOString() : null
}

/** Legacy time slots are creation or placement evidence only for these known entry types. */
export function todayItemCardDate(item: TodayBriefItem): string | null {
  const sourceTime = item.entry_kind === 'sara_info' || item.entry_kind === 'task_question'
    || item.entry_kind === 'mail' || item.id.startsWith('prepared:') || item.section === 'done'
    ? item.time_at : undefined
  return earliestTodayCardDate(item.card_date_at, sourceTime, ...(item.source_entries ?? []).map(todayItemCardDate))
}
