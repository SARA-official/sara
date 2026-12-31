// Cadence options of the Proactive (B) setting; Core validates the same range (15 min to 24 h) and owns the rules.
export const PROACTIVE_INTERVAL_PRESETS = [15, 30, 60, 120, 240] as const
export const PROACTIVE_INTERVAL_MIN_MINUTES = 15
export const PROACTIVE_INTERVAL_MAX_MINUTES = 1440

/** Same read rule as Core: below 15 min reads as 15, a non-option is raised to the next larger option (45 -> 60 min). */
export function normalizeIntervalMinutes(value: number | null): number | null {
  if (value === null) return null
  if (!Number.isFinite(value) || value <= PROACTIVE_INTERVAL_MIN_MINUTES) return PROACTIVE_INTERVAL_MIN_MINUTES
  if (value >= PROACTIVE_INTERVAL_MAX_MINUTES) return PROACTIVE_INTERVAL_MAX_MINUTES
  if (value <= 30) return value <= 15 ? 15 : 30
  return Math.ceil(value / 60) * 60
}
export function isPresetInterval(minutes: number | null): boolean {
  return minutes !== null && (PROACTIVE_INTERVAL_PRESETS as readonly number[]).includes(minutes)
}
/** Whole hours 1..24 only; "", 0, 25 and 1.5 are invalid. */
export function parseCustomHours(text: string): number | null {
  if (!/^\d{1,2}$/.test(text.trim())) return null
  const hours = Number(text)
  return hours >= 1 && hours <= 24 ? hours : null
}
