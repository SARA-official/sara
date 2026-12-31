import { isWorkday, type HolidayProfile } from './workflow/workdayCalendar'
import { routineLocalTimeToDate } from './workflow/routineSchedule'
import { normalizeProactiveIntervalMinutes } from './ProactiveInterval'

export type ProactiveSchedule = (
  | { mode: 'interval'; interval_minutes: 15 | 30 | 60; daily_at?: string }
  | { mode: 'daily'; daily_at: string; interval_minutes?: 15 | 30 | 60 }
) & {
  working_hours_only: boolean
  morning_pass_at?: string | null
}
export interface ProactiveScheduleProfile extends HolidayProfile {
  working_hours?: { days?: number[]; from?: string; to?: string }
}
export interface ProactiveScheduleSettings {
  interval_minutes: number | null
  schedule?: ProactiveSchedule
}

const clockPattern = /^([01]\d|2[0-3]):[0-5]\d$/
function minutes(clock: string): number {
  if (!clockPattern.test(clock)) throw new Error('PROACTIVE_SCHEDULE_CLOCK_INVALID')
  const [hour, minute] = clock.split(':').map(Number)
  return hour! * 60 + minute!
}
const clock = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`
function local(date: Date, timeZone: string): { date: string; minute: number } {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date)
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]))
  return { date: `${values.year}-${values.month}-${values.day}`, minute: Number(values.hour) * 60 + Number(values.minute) }
}
function nextDate(date: string): string {
  const day = new Date(`${date}T12:00:00Z`)
  day.setUTCDate(day.getUTCDate() + 1)
  return day.toISOString().slice(0, 10)
}
function workingWindow(profile: ProactiveScheduleProfile): { from: number; to: number } {
  const from = minutes(profile.working_hours?.from || '07:00')
  const to = minutes(profile.working_hours?.to || '19:00')
  if (from >= to) throw new Error('PROACTIVE_SCHEDULE_WORKING_HOURS_INVALID')
  return { from, to }
}

/** A stale due timestamp never authorizes a wake outside the user's explicit calendar window. */
export function proactiveScheduleAllowsNow(
  settings: ProactiveScheduleSettings, now: Date, profile: ProactiveScheduleProfile = {},
  timeZone = profile.timezone || 'Europe/Vienna'
): boolean {
  const schedule = settings.schedule
  if (!schedule || schedule.working_hours_only === false) return true
  if (schedule.working_hours_only !== true) throw new Error('PROACTIVE_SCHEDULE_INVALID')
  if (!Number.isFinite(now.getTime())) throw new Error('PROACTIVE_SCHEDULE_AFTER_INVALID')
  const current = local(now, timeZone), { from, to } = workingWindow(profile)
  if (!isWorkday(current.date, { ...profile, timezone: timeZone })) return false
  if (current.minute >= from && current.minute < to) return true
  if (!schedule.morning_pass_at) return false
  minutes(schedule.morning_pass_at)
  const morning = routineLocalTimeToDate(current.date, schedule.morning_pass_at, timeZone)
  // Keep the existing routine helper's DST meaning: the gap advances the selected clock,
  // and the repeated hour uses only its first occurrence. The caller's settled floor dedupes it.
  return now.getTime() >= morning.getTime() && now.getTime() < morning.getTime() + 60_000
}

/**
 * Strictly after `after`. Absent schedule is byte-for-byte legacy elapsed interval semantics.
 * Explicit working-hour intervals use the selected day's [from,to) wall-clock grid; a selected
 * morning pass is separate and occurs once per workday. No schedule/default is persisted here.
 */
export function nextProactiveWake(
  settings: ProactiveScheduleSettings, after: Date, profile: ProactiveScheduleProfile = {},
  timeZone = profile.timezone || 'Europe/Vienna'
): Date | null {
  if (!Number.isFinite(after.getTime())) throw new Error('PROACTIVE_SCHEDULE_AFTER_INVALID')
  const schedule = settings.schedule
  if (!schedule) {
    const interval = normalizeProactiveIntervalMinutes(settings.interval_minutes)
    if (interval === null) return null
    return new Date(after.getTime() + interval * 60_000)
  }
  if (!['interval', 'daily'].includes(schedule.mode) ||
    (schedule.mode === 'interval' && ![15, 30, 60].includes(schedule.interval_minutes)) ||
    typeof schedule.working_hours_only !== 'boolean') throw new Error('PROACTIVE_SCHEDULE_INVALID')
  if (schedule.mode === 'daily' && !schedule.daily_at) throw new Error('PROACTIVE_SCHEDULE_DAILY_TIME_REQUIRED')
  if (schedule.daily_at) minutes(schedule.daily_at)
  if (schedule.morning_pass_at) minutes(schedule.morning_pass_at)
  const current = local(after, timeZone)
  const scopedProfile = { ...profile, timezone: timeZone }
  const days = profile.working_hours?.days
  const hasWorkdays = !days || days.some(day => Number.isInteger(day) && day >= 0 && day <= 6)
  // The 07–19 fallback belongs only to a newly explicit working-hours schedule. Legacy and
  // explicit round-the-clock intervals never read it and retain their existing cadence.
  const { from, to } = schedule.working_hours_only ? workingWindow(profile) : { from: 0, to: 1440 }
  if (schedule.mode === 'daily' && schedule.working_hours_only &&
    (minutes(schedule.daily_at!) < from || minutes(schedule.daily_at!) >= to))
    throw new Error('PROACTIVE_SCHEDULE_DAILY_TIME_OUTSIDE_WORKING_HOURS')
  if (schedule.working_hours_only && !hasWorkdays) return null

  const regularInterval = schedule.mode === 'interval' && !schedule.working_hours_only
    ? new Date(after.getTime() + schedule.interval_minutes * 60_000) : null
  if (regularInterval && !schedule.morning_pass_at) return regularInterval

  let date = current.date
  for (;;) {
    let best: Date | null = regularInterval
    const offer = (candidate: Date) => {
      if (candidate.getTime() > after.getTime() && (!best || candidate.getTime() < best.getTime())) best = candidate
    }
    const workday = (schedule.working_hours_only || Boolean(schedule.morning_pass_at)) && hasWorkdays && isWorkday(date, scopedProfile)
    if (schedule.morning_pass_at && workday)
      offer(routineLocalTimeToDate(date, schedule.morning_pass_at, timeZone))
    if (schedule.mode === 'daily' && (!schedule.working_hours_only || workday)) {
      const candidate = routineLocalTimeToDate(date, schedule.daily_at!, timeZone)
      const actual = local(candidate, timeZone)
      if (!schedule.working_hours_only || (actual.date === date && actual.minute >= from && actual.minute < to)) offer(candidate)
    } else if (schedule.mode === 'interval' && schedule.working_hours_only && workday) {
      for (let minute = from; minute < to; minute += schedule.interval_minutes) {
        const candidate = routineLocalTimeToDate(date, clock(minute), timeZone)
        const actual = local(candidate, timeZone)
        if (actual.date === date && actual.minute >= from && actual.minute < to) offer(candidate)
      }
    }
    // A selected morning just after midnight can precede the elapsed interval on the next date.
    if (best && (!regularInterval || local(best, timeZone).date <= date)) return best
    // This is a civil-date recurrence, never +24h. An empty set of working days returned above;
    // ordinary holiday gaps remain reachable without an arbitrary search-window cutoff.
    date = nextDate(date)
  }
}
