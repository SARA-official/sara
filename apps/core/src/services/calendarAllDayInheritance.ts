/**
 * All-day inheritance for Microsoft Graph occurrences. Pure, so both the sync write path and the
 * calendar read path share one rule and it is provable without a database.
 */

/**
 * The sync's choice: the event's own `isAllDay` when Graph sent it, otherwise the series master's.
 * Graph calendarView delta returns occurrences as {id,type,start,end,seriesMasterId} only.
 */
export function resolveMicrosoftIsAllDay(
  isAllDay: unknown,
  masterFallback: { is_all_day?: boolean | null } | null | undefined
): boolean {
  if (typeof isAllDay === 'boolean') return isAllDay
  return Boolean(masterFallback?.is_all_day)
}

/**
 * Microsoft Graph calendarView delta returns recurring occurrences as {id,type,start,end,
 * seriesMasterId} — no `isAllDay`. Rows synced that way hold an all-day occurrence as a timed
 * UTC-midnight-to-midnight range, which every non-UTC viewer sees spanning two days. The series
 * master still says all-day, so the occurrence is read as all-day with the UTC dates it carries
 * (end inclusive, like every stored `end_date`). The sync now inherits the flag for new writes.
 */
export function withInheritedAllDay<
  T extends {
    is_all_day?: boolean | null
    series_master_is_all_day?: boolean | null
    start_time?: Date | string | null
    end_time?: Date | string | null
    start_date?: Date | string | null
    end_date?: Date | string | null
    raw?: unknown
  },
>(row: T): T {
  if (row.is_all_day || row.series_master_is_all_day !== true) return row
  const raw = row.raw && typeof row.raw === 'object' ? (row.raw as Record<string, unknown>) : {}
  if (typeof raw.isAllDay === 'boolean') return row
  if (!row.start_time || !row.end_time) return row
  const start = new Date(row.start_time)
  const end = new Date(row.end_time)
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) return row
  const isUtcMidnight = (date: Date) =>
    date.getUTCHours() === 0 &&
    date.getUTCMinutes() === 0 &&
    date.getUTCSeconds() === 0 &&
    date.getUTCMilliseconds() === 0
  if (!isUtcMidnight(start) || !isUtcMidnight(end)) return row
  const startDate = start.toISOString().slice(0, 10)
  const endDate = new Date(end.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  return {
    ...row,
    is_all_day: true,
    start_time: null,
    end_time: null,
    start_date: startDate,
    end_date: endDate < startDate ? startDate : endDate,
  }
}
