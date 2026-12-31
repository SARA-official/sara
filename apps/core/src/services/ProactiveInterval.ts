// Pure cadence rules for the Proactive (B) wake interval; no imports so every reader and writer can share them.
export const PROACTIVE_INTERVAL_MIN_MINUTES = 15
export const PROACTIVE_INTERVAL_MAX_MINUTES = 1440
/** Offered options in minutes: 15, 30, then every whole hour up to 24 h (1 h, 2 h, 4 h are the presets). */
const PROACTIVE_INTERVAL_OPTIONS_MINUTES: readonly number[] = [15, 30, ...Array.from({ length: 24 }, (_, i) => (i + 1) * 60)]

/**
 * Read-side normalisation of the stored cadence (null = manual only). Below 15 min reads as 15 min,
 * above 24 h as 24 h; any other value that is not an option (15, 30 or a whole hour) is raised to the
 * next larger option (45 -> 60, 90 -> 120). An unreadable value reads as 15 min, never as "manual".
 */
export function normalizeProactiveIntervalMinutes(value: unknown): number | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'number' || Number.isNaN(value)) return PROACTIVE_INTERVAL_MIN_MINUTES
  if (value <= PROACTIVE_INTERVAL_MIN_MINUTES) return PROACTIVE_INTERVAL_MIN_MINUTES
  if (value >= PROACTIVE_INTERVAL_MAX_MINUTES) return PROACTIVE_INTERVAL_MAX_MINUTES
  return PROACTIVE_INTERVAL_OPTIONS_MINUTES.find(option => option >= value) ?? PROACTIVE_INTERVAL_MAX_MINUTES
}
/**
 * Write-side check: exactly an option (15, 30, whole hours 1..24). Integers 5..14 are still accepted
 * because earlier versions offered 5 min; they are stored as 15. Everything else is invalid.
 */
export function isWritableProactiveIntervalMinutes(value: number): boolean {
  if (!Number.isInteger(value)) return false
  return (value >= 5 && value < PROACTIVE_INTERVAL_MIN_MINUTES) ||
    PROACTIVE_INTERVAL_OPTIONS_MINUTES.includes(value)
}
