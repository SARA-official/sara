import { boardNumberFromDraft } from './boardFieldFormatting'
import type { BoardFieldValueInput } from '@sara/contracts'

import type {
  BoardPresentationCellToken,
  BoardPresentationColumn,
  BoardPresentationOption,
  BoardPresentationRow,
} from './boardPresentation'
import {
  type BoardProjectedFieldType,
  isBoardProjectedOptionFieldType,
} from './boardQueryProjectionAdapter'
import { shiftDecimal } from './boardKanbanModel'

export { minorUnitsFromDraft } from './boardFieldFormatting'

/**
 * BRD6 — the pure half of inline cell editing.
 *
 * Editability is never inferred on the client: a cell is editable only when the server said so
 * three times over — the column is `writable` (the server emits only `true`), the row carries its
 * Board membership, and the row carries a token for this very cell (`null` included). Anything
 * missing leaves the cell read-only. The draft conversions below give local format feedback only;
 * the server validates again and its answer wins.
 */

export function isBoardCellEditable(
  row: BoardPresentationRow,
  column: BoardPresentationColumn
): boolean {
  return (
    column.writable === true &&
    column.field !== undefined &&
    column.fieldType !== undefined &&
    // User identity values need the Task roster picker; they must never fall through to a text
    // editor that would let a caller type an arbitrary profile id.
    column.fieldType !== 'user' &&
    typeof row.membershipId === 'string' &&
    row.cellTokens !== undefined &&
    Object.prototype.hasOwnProperty.call(row.cellTokens, column.key) &&
    // An option editor needs the field's options: until the schema read has the field (loading,
    // failed), an option cell stays read-only rather than offering an empty list.
    (!isBoardProjectedOptionFieldType(column.fieldType) || column.options !== undefined)
  )
}

export function boardCellToken(
  row: BoardPresentationRow,
  column: BoardPresentationColumn
): BoardPresentationCellToken | null {
  return row.cellTokens?.[column.key] ?? null
}

/**
 * What an editor holds while the user works: text for inputs, a boolean for a checkbox, an option
 * key (`''` for none) for select/status, and option keys in the order picked for multi_select.
 */
export type BoardCellDraft = string | boolean | readonly string[]

export type BoardCellEditorKind =
  | 'text'
  | 'url'
  | 'email'
  | 'number'
  | 'date'
  | 'datetime-local'
  | 'checkbox'
  /** One option (select/status). */
  | 'option'
  /** Several options, in the order picked (multi_select). */
  | 'options'

export function boardCellEditorKind(fieldType: BoardProjectedFieldType): BoardCellEditorKind {
  switch (fieldType) {
    case 'datetime':
      return 'datetime-local'
    case 'select':
    case 'status':
      return 'option'
    case 'multi_select':
      return 'options'
    case 'user':
      // Kept exhaustive for the projected vocabulary. `isBoardCellEditable` refuses this type.
      return 'text'
    default:
      return fieldType
  }
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

interface WallClock {
  readonly year: number
  readonly month: number
  readonly day: number
  readonly hour: number
  readonly minute: number
  readonly second: number
}

/** The wall-clock reading of an instant in `timeZone`, or `null` for a zone Intl does not know. */
function wallClockIn(epochMs: number, timeZone: string): WallClock | null {
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(new Date(epochMs))
  } catch {
    return null
  }
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((entry) => entry.type === type)?.value ?? Number.NaN)
  return {
    year: part('year'),
    month: part('month'),
    day: part('day'),
    hour: part('hour') % 24,
    minute: part('minute'),
    second: part('second'),
  }
}

function wallClockAsUtc(clock: WallClock): number {
  return Date.UTC(clock.year, clock.month - 1, clock.day, clock.hour, clock.minute, clock.second)
}

/**
 * An ISO instant as the `datetime-local` value in `timeZone` — the zone the cell's renderer formats
 * with — or in the device's zone when none is given.
 */
function isoToWallClock(value: string, timeZone: string | undefined): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const clock = timeZone ? wallClockIn(date.getTime(), timeZone) : null
  if (clock) {
    return `${clock.year}-${pad(clock.month)}-${pad(clock.day)}T${pad(clock.hour)}:${pad(
      clock.minute
    )}`
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`
}

const WALL_CLOCK = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/

/**
 * A `datetime-local` value read as wall-clock time in `timeZone`, as epoch milliseconds, or `NaN`.
 * Without a zone (or with one Intl does not know) it is read in the device's zone.
 */
function wallClockToEpoch(text: string, timeZone: string | undefined): number {
  const match = WALL_CLOCK.exec(text)
  if (!timeZone || !match || wallClockIn(0, timeZone) === null) return new Date(text).getTime()
  const clock: WallClock = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second: Number(match[6] ?? 0),
  }
  const asUtc = wallClockAsUtc(clock)
  const check = new Date(asUtc)
  if (
    Number.isNaN(asUtc) ||
    clock.hour > 23 ||
    clock.minute > 59 ||
    clock.second > 59 ||
    check.getUTCFullYear() !== clock.year ||
    check.getUTCMonth() !== clock.month - 1 ||
    check.getUTCDate() !== clock.day
  ) {
    return Number.NaN
  }
  // The zone's offset at a guess, then again at the corrected instant (a DST edge moves it).
  const offsetAt = (epochMs: number) => {
    const seen = wallClockIn(epochMs, timeZone)
    return seen ? wallClockAsUtc(seen) - epochMs : 0
  }
  const first = asUtc - offsetAt(asUtc)
  return asUtc - offsetAt(first)
}

/**
 * The editor's starting draft for a displayed value. A `datetime` draft is wall-clock time in
 * `timeZone` (the renderer's zone), or in the device's zone when none is given.
 */
export function boardCellDraftFromValue(
  fieldType: BoardProjectedFieldType,
  value: unknown,
  timeZone?: string,
  numericUnit?: { readonly kind: 'minor_units'; readonly scale: number },
  locale?: string
): BoardCellDraft {
  if (fieldType === 'checkbox') return value === true
  if (fieldType === 'multi_select') {
    return Array.isArray(value) ? value.filter((key): key is string => typeof key === 'string') : []
  }
  if (value === null || value === undefined) return ''
  if (fieldType === 'datetime' && typeof value === 'string') return isoToWallClock(value, timeZone)
  if (fieldType === 'date' && typeof value === 'string') return value.slice(0, 10)
  if (fieldType === 'number' && typeof value === 'number') {
    const text = numericUnit ? shiftDecimal(String(value), numericUnit.scale) : String(value)
    return locale && new Intl.NumberFormat(locale).format(1.1).includes(',') ? text.replace('.', ',') : text
  }
  return typeof value === 'string' || typeof value === 'number' ? String(value) : ''
}

export type BoardCellDraftInvalidReason =
  | 'number'
  | 'url'
  | 'email'
  | 'date'
  | 'datetime'
  /** The field requires a value and the draft has none. */
  | 'required'
  /** The draft keeps an archived option, which the write path refuses: remove it first. */
  | 'archived'

export type BoardCellDraftResult =
  | {
      readonly ok: true
      /** The write body's `value`; `null` clears the cell. */
      readonly input: BoardFieldValueInput | null
      /** What the cell shows while the write is in flight. */
      readonly display: string | number | boolean | readonly string[] | null
    }
  | { readonly ok: false; readonly reason: BoardCellDraftInvalidReason }

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const DATE = /^\d{4}-\d{2}-\d{2}$/

export interface BoardCellDraftContext {
  /** The field's options (archived included), for option-backed fields. */
  readonly options?: readonly BoardPresentationOption[]
  readonly required?: boolean
  /**
   * The zone a `datetime` draft is read in — the one `boardCellDraftFromValue` wrote it in (the
   * renderer's zone). Absent: the device's zone.
   */
  readonly timeZone?: string
  readonly numericUnit?: { readonly kind: 'minor_units'; readonly scale: number }
  readonly fieldConfig?: Record<string, unknown>
  readonly locale?: string
}

/** Turn a draft into the write vocabulary, or say why it cannot be sent. */
export function boardCellValueFromDraft(
  fieldType: BoardProjectedFieldType,
  draft: BoardCellDraft,
  context: BoardCellDraftContext = {}
): BoardCellDraftResult {
  if (fieldType === 'multi_select') {
    const keys = Array.isArray(draft) ? [...new Set(draft as readonly string[])] : []
    if (keys.length === 0) {
      return context.required
        ? { ok: false, reason: 'required' }
        : { ok: true, input: null, display: null }
    }
    // The write path accepts only live options (`loadOption` refuses an archived key).
    if (keys.some((key) => context.options?.find((option) => option.key === key)?.archived)) {
      return { ok: false, reason: 'archived' }
    }
    return { ok: true, input: { option_keys: keys }, display: keys }
  }
  if (fieldType === 'select' || fieldType === 'status') {
    const key = typeof draft === 'string' ? draft : ''
    if (key === '') {
      return context.required
        ? { ok: false, reason: 'required' }
        : { ok: true, input: null, display: null }
    }
    if (context.options?.find((option) => option.key === key)?.archived) {
      return { ok: false, reason: 'archived' }
    }
    return { ok: true, input: { option_key: key }, display: key }
  }
  if (fieldType === 'checkbox') {
    const checked = draft === true
    return { ok: true, input: { boolean: checked }, display: checked }
  }
  const text = typeof draft === 'string' ? draft.trim() : ''
  if (text === '') {
    // Clearing a required field is refused here, as the write path would refuse it.
    return context.required
      ? { ok: false, reason: 'required' }
      : { ok: true, input: null, display: null }
  }
  switch (fieldType) {
    case 'number': {
      const parsed = boardNumberFromDraft(text, context.locale, context.fieldConfig, context.numericUnit?.scale)
      return parsed !== null && Number.isFinite(parsed)
        ? { ok: true, input: { number: parsed }, display: parsed }
        : { ok: false, reason: 'number' }
    }
    case 'url': {
      try {
        const url = new URL(text)
        return url.protocol === 'http:' || url.protocol === 'https:'
          ? { ok: true, input: { text }, display: text }
          : { ok: false, reason: 'url' }
      } catch {
        return { ok: false, reason: 'url' }
      }
    }
    case 'email':
      return EMAIL.test(text)
        ? { ok: true, input: { text }, display: text }
        : { ok: false, reason: 'email' }
    case 'date':
      return DATE.test(text) && !Number.isNaN(new Date(`${text}T00:00:00Z`).getTime())
        ? { ok: true, input: { date: text }, display: text }
        : { ok: false, reason: 'date' }
    case 'datetime': {
      const epochMs = wallClockToEpoch(text, context.timeZone)
      if (Number.isNaN(epochMs)) return { ok: false, reason: 'datetime' }
      const iso = new Date(epochMs).toISOString()
      return { ok: true, input: { datetime: iso }, display: iso }
    }
    default:
      return { ok: true, input: { text }, display: text }
  }
}

/**
 * Whether two drafts are the same draft — compared as drafts, never parsed: a date-time draft is a
 * wall-clock string in the editor's zone, and reading it in the device's zone could make two
 * different drafts one instant (a DST gap). Multi-select keys compare in pick order.
 */
export function sameBoardCellDraft(left: BoardCellDraft, right: BoardCellDraft): boolean {
  if (Array.isArray(left) || Array.isArray(right)) {
    const a: readonly unknown[] = Array.isArray(left) ? left : []
    const b: readonly unknown[] = Array.isArray(right) ? right : []
    return (
      Array.isArray(left) === Array.isArray(right) &&
      a.length === b.length &&
      a.every((key, index) => key === b[index])
    )
  }
  return left === right
}

/** Whether a committed draft would leave the displayed value as it is (instants by time). */
export function sameBoardCellValue(
  fieldType: BoardProjectedFieldType,
  left: unknown,
  right: unknown
): boolean {
  if (fieldType === 'datetime' && typeof left === 'string' && typeof right === 'string') {
    return new Date(left).getTime() === new Date(right).getTime()
  }
  if (fieldType === 'date' && typeof left === 'string' && typeof right === 'string') {
    return left.slice(0, 10) === right.slice(0, 10)
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    const a: readonly unknown[] = Array.isArray(left) ? left : []
    const b: readonly unknown[] = Array.isArray(right) ? right : []
    return a.length === b.length && a.every((key, index) => key === b[index])
  }
  return (left ?? null) === (right ?? null)
}
