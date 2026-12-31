/** Stored transport only. No title inference, classifications, sorting or source reads. */
export type TodayRow = Record<string, unknown>
export interface TodaySection {
  key: string
  asOf: string | null
  state: string
  items: TodayRow[]
  tests: TodayRow[]
  markers?: TodayRow[]
  limitations: string[]
  fromDay: string | null
  throughDay: string | null
  timeZone: string
}
export interface TodayLagebild {
  horizonDays?: number | null
  sections: TodaySection[]
  hints: TodaySection
  hintTypes: Record<string, boolean>
}
const record = (v: unknown): TodayRow =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as TodayRow) : {}
const text = (v: unknown) => (typeof v === 'string' ? v : null)
const rows = (v: unknown) =>
  Array.isArray(v)
    ? (v.filter((x) => x && typeof x === 'object' && !Array.isArray(x)) as TodayRow[])
    : []
function zone(value: unknown): string {
  const candidate = text(value) ?? 'Europe/Vienna'
  try {
    new Intl.DateTimeFormat('en', { timeZone: candidate })
    return candidate
  } catch {
    return 'Europe/Vienna'
  }
}
function day(value: unknown): string | null {
  const candidate = text(value)
  if (!candidate || !/^\d{4}-\d{2}-\d{2}$/.test(candidate)) return null
  const n = Date.parse(candidate + 'T12:00:00Z')
  return Number.isFinite(n) && new Date(n).toISOString().slice(0, 10) === candidate
    ? candidate
    : null
}
function section(value: unknown): TodaySection {
  const s = record(value),
    d = record(s.data)
  return {
    key: text(s.section) ?? '',
    asOf: text(s.as_of),
    state: text(s.state) ?? 'pending',
    items: rows(d.items),
    tests: rows(d.test_items),
    markers: rows(d.marker_items),
    limitations: Array.isArray(d.limitations)
      ? d.limitations.filter((x): x is string => typeof x === 'string')
      : [],
    fromDay: day(d.from_day),
    throughDay: day(d.through_day),
    timeZone: zone(d.time_zone),
  }
}
export function toTodayLagebild(value: unknown): TodayLagebild | null {
  if (!value || typeof value !== 'object') return null
  const root = record(value),
    ss = rows(root.sections).map(section),
    calendar = ss.find((s) => s.key === 'calendar'),
    mail = ss.find((s) => s.key === 'important_mail')
  const stamps = [calendar?.asOf, mail?.asOf].filter((v): v is string => !!v).sort()
  return {
    horizonDays: typeof root.horizon_days === 'number' && Number.isSafeInteger(root.horizon_days) && root.horizon_days >= 0 ? root.horizon_days : null,
    sections: ss,
    hints: section({
      section: 'hints',
      as_of: Object.prototype.hasOwnProperty.call(record(root.hints),'as_of') ? text(record(root.hints).as_of) : stamps[0] ?? null,
      state: text(record(root.hints).state) ?? (calendar?.state === 'ready' && mail?.state === 'ready' ? 'ready' : 'stale'),
      data: root.hints,
    }),
    hintTypes: Object.fromEntries(
      ['holiday', 'overlap', 'mail', 'calendar_change'].map((k) => [
        k,
        record(root.hint_types)[k] !== false,
      ])
    ),
  }
}
export function toTodayStamps(
  value: unknown
): Record<string, { asOf: string | null; state: string }> {
  return Object.fromEntries(
    Object.entries(record(value)).map(([k, v]) => [
      k,
      { asOf: text(record(v).as_of), state: text(record(v).state) ?? 'pending' },
    ])
  )
}
/** A route exists only for an explicitly typed native object reference. */
export function todaySourceHref(ref: unknown): string | null {
  if (typeof ref !== 'string') return null
  const m = /^(task|email_message):([0-9a-f-]{36})$/i.exec(ref)
  if (!m) return null
  const routes: Record<string, string> = { task: '/tasks/', email_message: '/emails?message=' }
  return routes[m[1]] + encodeURIComponent(m[2])
}
