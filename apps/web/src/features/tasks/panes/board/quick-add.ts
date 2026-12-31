/**
 * The inline quick-add syntax of a board column: `Title @who today|tomorrow|mon… !priority`.
 *
 * Pure and locale-agnostic on purpose: the words are the vocabulary of the two shipped locales
 * (en, de), so a German speaker can type "morgen" or "fr" and an English one "tomorrow" or "fri".
 *
 * Only a trailing run of recognised tokens is taken out of the title. A word in the middle of the
 * sentence ("Call mum tomorrow morning") is part of the title, and so is an unrecognised
 * `!word`; a title is never emptied by parsing (if every token parses, the text stays the title).
 * `@who` is returned as the typed handle: resolving it to a person or agent is the receiver's
 * job, this helper has no directory.
 */

export type QuickAddPriority = 'low' | 'medium' | 'high' | 'urgent'

export interface QuickAddDraft {
  /** The title with the trailing tokens removed. */
  title: string
  /** The typed handle after `@`, unresolved, or null. */
  who: string | null
  /** A calendar date as `YYYY-MM-DD` in the viewer's local calendar, or null. */
  due: string | null
  priority: QuickAddPriority | null
}

const PRIORITIES: Readonly<Record<string, QuickAddPriority>> = {
  urgent: 'urgent',
  dringend: 'urgent',
  high: 'high',
  hoch: 'high',
  medium: 'medium',
  med: 'medium',
  mittel: 'medium',
  low: 'low',
  niedrig: 'low',
}

const DAY_WORDS: Readonly<Record<string, number>> = {
  today: 0,
  heute: 0,
  tomorrow: 1,
  tmrw: 1,
  morgen: 1,
}

/* JS weekday numbers, Sunday = 0. Of the two-letter German forms only "mo" and "fr" are accepted:
   "do", "so", "di", "mi" and "sa" are ordinary words that end titles ("what to do"). */
const WEEKDAYS: Readonly<Record<string, number>> = {
  sun: 0, sunday: 0, sonntag: 0,
  mon: 1, monday: 1, mo: 1, montag: 1,
  tue: 2, tues: 2, tuesday: 2, dienstag: 2,
  wed: 3, wednesday: 3, mittwoch: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4, donnerstag: 4,
  fri: 5, friday: 5, fr: 5, freitag: 5,
  sat: 6, saturday: 6, samstag: 6,
}

function isoDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

function dueFor(word: string, now: Date): string | null {
  const offset = DAY_WORDS[word]
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  if (offset !== undefined) {
    base.setDate(base.getDate() + offset)
    return isoDate(base)
  }
  const weekday = WEEKDAYS[word]
  if (weekday === undefined) return null
  /* The next such weekday after today; typing today's own weekday means next week. */
  const ahead = ((weekday - base.getDay() + 6) % 7) + 1
  base.setDate(base.getDate() + ahead)
  return isoDate(base)
}

export function parseQuickAdd(text: string, now: Date = new Date()): QuickAddDraft {
  const trimmed = text.trim()
  const words = trimmed.split(/\s+/).filter(Boolean)
  let who: string | null = null
  let due: string | null = null
  let priority: QuickAddPriority | null = null
  let end = words.length

  while (end > 0) {
    const word = words[end - 1]!
    const lower = word.toLowerCase()
    if (word.startsWith('@') && word.length > 1 && who === null) {
      who = word.slice(1)
    } else if (word.startsWith('!') && PRIORITIES[lower.slice(1)] && priority === null) {
      priority = PRIORITIES[lower.slice(1)]!
    } else if (due === null && dueFor(lower, now) !== null) {
      due = dueFor(lower, now)
    } else {
      break
    }
    end -= 1
  }

  if (end === 0) return { title: trimmed, who: null, due: null, priority: null }
  return { title: words.slice(0, end).join(' '), who, due, priority }
}

/** True when parsing found anything beyond the title. */
export function hasQuickAddFields(draft: QuickAddDraft): boolean {
  return draft.who !== null || draft.due !== null || draft.priority !== null
}

/** A person or AI employee a quick-add handle can resolve to. */
export interface QuickAddAssignee {
  kind: 'user' | 'agent'
  id: string
  label: string
}

function handleForm(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
}

/**
 * Resolves a typed `@who` handle against the assignee options.
 *
 * A handle resolves only when it names exactly one option: the whole name, or the first word, or
 * the start of the name, compared without case, accents or spaces. An unknown or ambiguous handle
 * resolves to null and the caller keeps it in the title, so it is never dropped.
 */
export function resolveQuickAddAssignee(
  handle: string,
  options: readonly QuickAddAssignee[]
): QuickAddAssignee | null {
  const wanted = handleForm(handle)
  if (!wanted) return null
  const exact = options.filter((option) => handleForm(option.label) === wanted)
  if (exact.length === 1) return exact[0]!
  if (exact.length > 1) return null
  const firstWord = options.filter(
    (option) => handleForm(option.label.trim().split(/\s+/u)[0] ?? '') === wanted
  )
  if (firstWord.length === 1) return firstWord[0]!
  if (firstWord.length > 1) return null
  const prefix = options.filter((option) => handleForm(option.label).startsWith(wanted))
  return prefix.length === 1 ? prefix[0]! : null
}
