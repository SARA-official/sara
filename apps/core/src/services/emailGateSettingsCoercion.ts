/**
 * Shared coercion for stored email-gate lane settings (Lane A, B, C and D).
 *
 * Lane settings are persisted as free-form JSON in `user_settings.value`, so `normalizeSettings`
 * is the only thing standing between a stale, hand-edited or hostile stored value and the scoring
 * pipeline. The naive `clamp(Number(x ?? default), min, max)` / `Boolean(x ?? default)` pair that
 * every lane used before had two failure modes:
 *
 *  - `Number('abc')` is `NaN`, `Math.min(max, Math.max(min, NaN))` is `NaN`, and `??` only catches
 *    null/undefined — so one junk stored weight silently turned every downstream score into `NaN`.
 *  - `Boolean('false')` is `true` — so a stored string `'false'` *enabled* the flag, including the
 *    Lane A blocking guards and the AI takeover switch.
 *
 * Both helpers therefore fall back to the caller-supplied default whenever the stored value does
 * not carry an unambiguous meaning, and never return `NaN`.
 */

const TRUE_STRINGS = new Set(['true', '1', 'yes', 'on'])
const FALSE_STRINGS = new Set(['false', '0', 'no', 'off', ''])

function clampRange(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/**
 * Parse an arbitrary stored value into a number, or `null` when it carries no numeric meaning.
 *
 * `±Infinity` is deliberately *kept*: it is an unambiguous "beyond every bound" and the caller
 * clamps it onto the nearest bound. Only genuinely unparseable input (including the empty string,
 * which `Number` maps to `0`) becomes `null`.
 */
function parseNumeric(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isNaN(value) ? null : value
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length === 0) return null
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/**
 * Coerce a stored settings value into a number inside `[min, max]`.
 *
 * A finite number or a finite numeric string is clamped into range; `±Infinity` clamps onto the
 * matching bound. Anything else — `'abc'`, `''`, `NaN`, objects, arrays, booleans, null, undefined
 * — yields `fallback`, itself clamped so a stale default can never escape the range either.
 *
 * For every finite `fallback` the result is a finite number, so no caller can be poisoned by `NaN`.
 */
export function coerceNumber(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = parseNumeric(value)
  return clampRange(parsed === null ? fallback : parsed, min, max)
}

/**
 * Coerce a stored settings value into a boolean.
 *
 * Real booleans pass through. Strings are trimmed and lowercased and only the unambiguous forms
 * are honoured: `'true' | '1' | 'yes' | 'on'` are true, `'false' | '0' | 'no' | 'off' | ''` are
 * false, and any other string yields `fallback`. A finite number is `value !== 0`. Everything else
 * — `NaN`, `±Infinity`, objects, arrays, null, undefined — yields `fallback`.
 */
export function coerceBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value
  if (value === null || value === undefined) return fallback
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (TRUE_STRINGS.has(normalized)) return true
    if (FALSE_STRINGS.has(normalized)) return false
    return fallback
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value !== 0 : fallback
  }
  return fallback
}
