/**
 * Whole-day validity window compilation, shared by the email and chat Atomic Unit compilers.
 *
 * Extracted unchanged from `EmailAtomicUnitSemanticCompiler` (ledger note
 * au-timebound-validity-20260902) so the chat materializer applies the identical owner-ruled
 * semantics instead of a parallel implementation (the "chat validity-window
 * parity" follow-up of #762).
 */

/** The extractor-facing wire shape: resolved whole calendar days, never guessed. */
export const WHOLE_DAY_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

/**
 * Whole-day validity window from the extractor's resolved dates (ledger note
 * au-timebound-validity-20260902): `from` opens the day, `until` closes it, so "am Montag" stays
 * valid through Monday and lapses afterwards. Days are Europe/Vienna calendar days — the product
 * timezone the citation formatter and the wiki grounding dates already use — so the rendered
 * validity date is the day the sender meant. A window the schema accepted but that does not
 * resolve to real instants is dropped while the statement is kept: the fact is never withheld
 * over a malformed date, and composition still handles the relative phrase via the
 * source-date rule.
 */
export function compileWholeDayValidityWindow(window: {
  readonly valid_from?: string
  readonly valid_until?: string
}): {
  valid_time?: { from?: string; until?: string }
} {
  const from = window.valid_from ? viennaMidnightMs(window.valid_from) : null
  const untilStart = window.valid_until ? viennaMidnightMs(nextDate(window.valid_until)) : null
  const until = untilStart === null ? null : untilStart - 1
  const interval = {
    ...(from !== null ? { from: new Date(from).toISOString() } : {}),
    ...(until !== null ? { until: new Date(until).toISOString() } : {}),
  }
  if (!interval.from && !interval.until) return {}
  if (interval.from && interval.until && interval.from > interval.until) return {}
  return { valid_time: interval }
}

/** The UTC instant of Europe/Vienna midnight opening the given calendar date, or null. */
function viennaMidnightMs(date: string): number | null {
  const guess = Date.parse(`${date}T00:00:00.000Z`)
  if (!Number.isFinite(guess)) return null
  let instant = guess - viennaOffsetMs(guess)
  instant = guess - viennaOffsetMs(instant)
  return instant
}

function viennaOffsetMs(utcMs: number): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Vienna',
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs))
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((entry) => entry.type === type)?.value ?? '0')
  const wall = Date.UTC(
    part('year'),
    part('month') - 1,
    part('day'),
    part('hour') % 24,
    part('minute'),
    part('second')
  )
  return wall - Math.floor(utcMs / 1_000) * 1_000
}

function nextDate(date: string): string {
  const parsed = Date.parse(`${date}T00:00:00.000Z`)
  if (!Number.isFinite(parsed)) return date
  return new Date(parsed + 24 * 60 * 60 * 1_000).toISOString().slice(0, 10)
}
