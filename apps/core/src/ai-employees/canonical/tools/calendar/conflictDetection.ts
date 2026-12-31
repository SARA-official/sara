export type CalendarConflictSeverity = 'overlap' | 'chain_overlap'

export interface CalendarConflict {
  refs: string[]
  time_label: string
  severity: CalendarConflictSeverity
  description: string
}

interface CalendarConflictEvent {
  ref?: unknown
  starts_at?: unknown
  ends_at?: unknown
  start?: unknown
  end?: unknown
  is_all_day?: unknown
}

interface CalendarInterval {
  ref: string
  start: Date
  end: Date
}

function readDate(value: unknown): Date | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function minutesBetween(start: Date, end: Date): number {
  return Math.max(0, Math.round((end.getTime() - start.getTime()) / 60_000))
}

function formatRange(start: Date, end: Date): string {
  return `${start.toISOString()}..${end.toISOString()}`
}

function normalizeIntervals(events: CalendarConflictEvent[]): CalendarInterval[] {
  return events
    .map((event) => {
      if (event.is_all_day === true) return null
      if (typeof event.ref !== 'string' || !event.ref.trim()) return null
      const start = readDate(event.starts_at) ?? readDate(event.start)
      const end = readDate(event.ends_at) ?? readDate(event.end)
      if (!start || !end || end <= start) return null
      return { ref: event.ref, start, end }
    })
    .filter((interval): interval is CalendarInterval => Boolean(interval))
    .sort((a, b) => a.start.getTime() - b.start.getTime() || a.end.getTime() - b.end.getTime())
}

function buildPairConflicts(intervals: CalendarInterval[]): CalendarConflict[] {
  const conflicts: CalendarConflict[] = []

  for (let i = 0; i < intervals.length; i += 1) {
    const left = intervals[i]
    for (let j = i + 1; j < intervals.length; j += 1) {
      const right = intervals[j]
      if (right.start >= left.end) break

      const overlapStart = left.start > right.start ? left.start : right.start
      const overlapEnd = left.end < right.end ? left.end : right.end
      const overlapMinutes = minutesBetween(overlapStart, overlapEnd)
      if (overlapMinutes <= 0) continue

      const rangeStart = left.start < right.start ? left.start : right.start
      const rangeEnd = left.end > right.end ? left.end : right.end
      conflicts.push({
        refs: [left.ref, right.ref],
        time_label: formatRange(rangeStart, rangeEnd),
        severity: 'overlap',
        description: `2 events overlap by ${overlapMinutes} minutes`,
      })
    }
  }

  return conflicts
}

function buildChainConflicts(intervals: CalendarInterval[]): CalendarConflict[] {
  const conflicts: CalendarConflict[] = []
  let chain: CalendarInterval[] = []
  let chainEnd: Date | null = null
  let hasOverlap = false

  const flush = () => {
    if (chain.length >= 3 && hasOverlap) {
      conflicts.push({
        refs: chain.map((event) => event.ref),
        time_label: formatRange(chain[0].start, chainEnd ?? chain[chain.length - 1].end),
        severity: 'chain_overlap',
        description: `${chain.length} events form an overlapping or touching chain`,
      })
    }
    chain = []
    chainEnd = null
    hasOverlap = false
  }

  for (const interval of intervals) {
    if (chain.length === 0 || !chainEnd) {
      chain = [interval]
      chainEnd = interval.end
      hasOverlap = false
      continue
    }

    if (interval.start <= chainEnd) {
      if (interval.start < chainEnd) hasOverlap = true
      chain.push(interval)
      if (interval.end > chainEnd) chainEnd = interval.end
      continue
    }

    flush()
    chain = [interval]
    chainEnd = interval.end
  }

  flush()
  return conflicts
}

export function detectCalendarConflicts(events: unknown[]): CalendarConflict[] {
  const intervals = normalizeIntervals(events as CalendarConflictEvent[])
  if (intervals.length < 2) return []

  return [...buildPairConflicts(intervals), ...buildChainConflicts(intervals)]
}
