import { mailComposeNoticeTexts } from './revision'
import { MailComposeError } from './errors'
import { routineLocalTimeToDate } from '../../../../services/workflow/routineSchedule'
import { localDate } from '../../../../services/contacts/attention/rules/workingDays'

/** Calendar data, not model prose, owns every rendered appointment interval and count. */
export const CALENDAR_SLOTS_MARKER = '[[calendar_slots]]'
export const CALENDAR_SLOT_COUNT_MARKER = '[[calendar_slot_count]]'

type AppointmentDeclaration = {
  bodyText: string; choices: unknown; proposalParagraphs: unknown; action?: unknown
}

/** The model declares meaning; Core rejects contradictory output without classifying the ask. */
export function mailAppointmentViolations(input: AppointmentDeclaration): string[] {
  if (input.choices !== undefined && !Array.isArray(input.choices)) return ['appointment_choices_invalid']
  if (input.proposalParagraphs !== undefined && (!Array.isArray(input.proposalParagraphs) ||
    input.proposalParagraphs.some(part => typeof part !== 'string'))) return ['appointment_proposal_paragraphs_invalid']
  const hasSlots = input.bodyText.includes(CALENDAR_SLOTS_MARKER)
  const hasCount = input.bodyText.includes(CALENDAR_SLOT_COUNT_MARKER)
  const hasChoices = Array.isArray(input.choices) && input.choices.length > 0
  const hasProposalParagraphs = Array.isArray(input.proposalParagraphs) && input.proposalParagraphs.length > 0
  const hasProposal = hasSlots || hasCount || hasChoices || hasProposalParagraphs
  if (input.action === undefined) return hasProposal ? ['appointment_action_missing'] : []
  if (!['propose', 'confirm', 'none'].includes(String(input.action))) return ['appointment_action_invalid']
  if (input.action !== 'propose') return hasProposal ? ['appointment_proposal_in_nonproposal_reply'] : []
  if (!hasSlots) return ['appointment_slots_marker_missing']
  if (input.bodyText.split(CALENDAR_SLOTS_MARKER).length !== 2) return ['appointment_slots_marker_must_be_unique']
  if (input.bodyText.split(/\n[\t ]*\n/u).filter(part => part.includes(CALENDAR_SLOTS_MARKER))
    .some(part => part.trim() !== CALENDAR_SLOTS_MARKER)) return ['appointment_slots_marker_must_be_complete_paragraph']
  if (hasCount || (Array.isArray(input.proposalParagraphs) && input.proposalParagraphs
    .some(part => part.trim() !== CALENDAR_SLOTS_MARKER))) return ['appointment_proposal_prose_must_be_core_owned']
  return []
}

export type CalendarSlot = { index: number; start: string; end: string; timezone: string }
function calendarLocale(language: string | null | undefined): string {
  try { return Intl.getCanonicalLocales(language || 'de')[0] || 'de' } catch { return 'en' }
}
function formatCalendarSlot(slot: CalendarSlot, locale: string): string {
  const date = new Intl.DateTimeFormat(locale, { timeZone: slot.timezone,
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })
  const time = new Intl.DateTimeFormat(locale, { timeZone: slot.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  return `${date.format(new Date(slot.start))}, ${time.format(new Date(slot.start))}-${time.format(new Date(slot.end))} (${slot.timezone})`
}

/** Read only the exact Core-rendered date/time carrier, never appointment meaning in prose. */
function renderedSlotStart(line: string, locale: string): number | null {
  const match = /^(.+), ((?:[01]\d|2[0-3]):[0-5]\d)-((?:[01]\d|2[0-3]):[0-5]\d) \(([^()\r\n]+)\)$/u.exec(line)
  if (!match) return null
  const [, label, from, to, timezone] = match
  const years = [...label.matchAll(/(?<!\d)\d{4}(?!\d)/gu)]
  if (years.length !== 1) return null
  try {
    const date = new Intl.DateTimeFormat(locale, { timeZone: timezone,
      weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })
    const time = new Intl.DateTimeFormat(locale, { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    const year = Number(years[0][0])
    // Invert the formatter by exact dates, without interpreting localized month/weekday words.
    for (let day = Date.UTC(year, 0, 0, 12); day <= Date.UTC(year + 1, 0, 1, 12); day += 86_400_000) {
      if (date.format(new Date(day)) !== label) continue
      const civil = localDate(new Date(day), timezone)
      const start = routineLocalTimeToDate(civil, from, timezone)
      const endDay = to > from ? civil : new Date(Date.parse(`${civil}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)
      const end = routineLocalTimeToDate(endDay, to, timezone)
      if (formatCalendarSlot({ index: 0, start: start.toISOString(), end: end.toISOString(), timezone }, locale) !== line) return null
      const [y, m, d] = civil.split('-').map(Number), [hour, minute] = from.split(':').map(Number)
      const target = Date.UTC(y, m - 1, d, hour, minute)
      const numeric = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, year: 'numeric', month: '2-digit',
        day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      let latest = start.getTime()
      // The rendered line omits UTC offsets; retain a repeated DST minute until both occurrences are past.
      for (let hours = -36; hours <= 36; hours += 6) {
        const probe = target + hours * 3_600_000
        const parts = Object.fromEntries(numeric.formatToParts(new Date(probe)).map(part => [part.type, Number(part.value)]))
        const offset = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute) - probe
        const candidate = target - offset
        if (date.format(new Date(candidate)) === label && time.format(new Date(candidate)) === from) latest = Math.max(latest, candidate)
      }
      return latest
    }
  } catch { /* Unrecognized carriers remain untouched; never guess a date from prose. */ }
  return null
}

/** Remove elapsed Core options and incomplete Core-owned blocks; preserve other text. */
export function removePastCoreAppointmentSlots(input: { bodyText: string; language: string | null; now?: Date }): {
  bodyText: string; removedCount: number; changed: boolean; notice: string | null
} {
  const locale = calendarLocale(input.language), now = (input.now ?? new Date()).getTime()
  const notices = mailComposeNoticeTexts(input.language)
  const lines = input.bodyText.split('\n'), removed = new Set<number>()
  const rendered = lines.map(line => renderedSlotStart(line.replace(/\r$/u, ''), locale))
  rendered.forEach((start, index) => {
    // A rendered minute carries no seconds; do not remove an option that could still start later in that minute.
    if (start !== null && start + 60_000 <= now) removed.add(index)
  })
  const pastCount = removed.size
  let withheldIncompleteBlock = false
  for (let index = 0; index < lines.length; index++) {
    const header = lines[index].replace(/\r$/u, '')
    const title = [notices.appointmentOption, notices.appointmentOptions]
      .find(value => header.startsWith(`${value} (`) && header.endsWith('):'))
    if (!title) continue
    const countText = header.slice(title.length + 2, -2)
    const declaredCount = Number(countText)
    if (!Number.isSafeInteger(declaredCount) || declaredCount < 0 || String(declaredCount) !== countText) continue
    let end = index + 1
    while (end < lines.length && rendered[end] !== null) end++
    const rows = Array.from({ length: end - index - 1 }, (_, offset) => index + offset + 1)
    const kept = rows.filter(row => !removed.has(row))
    const days = new Set(kept.map(row => {
      const timezone = /\(([^()\r\n]+)\)$/u.exec(lines[row].replace(/\r$/u, ''))?.[1]
      return timezone ? localDate(new Date(rendered[row]!), timezone) : null
    }).filter(Boolean))
    if (kept.length !== 3 || days.size !== 3) {
      // Without a refreshed eligibility list, never preserve a partial or empty Core block.
      withheldIncompleteBlock = true
      removed.add(index)
      rows.forEach(row => removed.add(row))
    } else if (rows.some(row => removed.has(row))) {
      lines[index] = `${notices.appointmentOptions} (3):${lines[index].endsWith('\r') ? '\r' : ''}`
    }
  }
  if (!removed.size) return { bodyText: input.bodyText, removedCount: 0, changed: false, notice: null }
  const removedCount = [...removed].filter(index => rendered[index] !== null).length
  const messages: string[] = []
  if (pastCount) messages.push(pastCount === 1 ? notices.pastAppointmentRemoved
    : notices.pastAppointmentsRemoved.replace('{count}', String(pastCount)))
  if (withheldIncompleteBlock) messages.push(notices.appointmentsPreservedBlockWithheld)
  return { bodyText: lines.filter((_, index) => !removed.has(index)).join('\n'), removedCount, changed: true,
    notice: messages.join(' ') || null }
}
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {}
const slots = (value: unknown): CalendarSlot[] => {
  const read = object(value)
  if (read.coverage_complete !== true || !Array.isArray(read.slots)) return []
  return read.slots.flatMap(item => {
    const row = object(item)
    return Number.isSafeInteger(row.index) && typeof row.start === 'string' && typeof row.end === 'string' &&
      typeof row.timezone === 'string' && Number.isFinite(Date.parse(row.start)) && Date.parse(row.end) > Date.parse(row.start)
      ? [row as CalendarSlot] : []
  })
}

const slotLocalDay = (slot: CalendarSlot) => localDate(new Date(slot.start), slot.timezone)

/** Mechanical pre-writer admission; Jev supplies the exact eligible original-slot indices. */
export function eligibleSlotCalendar<T extends object>(calendar: T, allowedIndices?: readonly number[], now: Date = new Date()) {
  const allowed = allowedIndices === undefined ? null : new Set(allowedIndices)
  const eligibleSlots = slots(calendar).filter(slot => Date.parse(slot.start) > now.getTime() &&
    (!allowed || allowed.has(slot.index)))
  const distinctDays = new Set(eligibleSlots.map(slotLocalDay)).size
  const coverageComplete = object(calendar).coverage_complete === true
  const canPropose = coverageComplete && distinctDays >= 3
  return { eligibleSlots, distinctDays, canPropose,
    calendar: { ...calendar, slots: canPropose ? eligibleSlots : [], proposal_eligibility: {
      marker_allowed: canPropose, coverage_complete: coverageComplete,
      eligible_slot_count: coverageComplete ? eligibleSlots.length : null, eligible_distinct_days: coverageComplete ? distinctDays : null,
      full_eligible_slots: coverageComplete ? eligibleSlots : null,
      reason: !coverageComplete ? 'calendar_coverage_unknown' : canPropose ? 'three_distinct_verified_days' : 'fewer_than_three_distinct_verified_days',
    } },
  }
}

// Private writer contract: numeric time prose is never an admitted appointment.
// It must be represented by a supplied slot index and rendered by Core below.
export const hasUnverifiedClock = (text: string): boolean =>
  /\p{Decimal_Number}{1,2}[:：]\p{Decimal_Number}{2}|\b(?:[01]?\d|2[0-3])\s*(?:Uhr|a\.?m\.?|p\.?m\.?)\b/iu.test(text)

export async function finalizeMailAppointments<T extends object>(input: AppointmentDeclaration & {
  weekdays: { status: 'restricted' | 'unrestricted' | 'unknown'; days: number[]; evidence: unknown[]; errors: string[] }; calendar: T; refresh: () => Promise<T>; language: string | null;
  /** Indices are bound to the pre-writer calendar, never the refreshed calendar's numbering. */
  eligibleIndices?: readonly number[]
}): Promise<{ bodyText: string; calendar: T; notices: string[]; audit: Record<string, unknown> }> {
  const violations = mailAppointmentViolations(input)
  if (violations.length) throw new MailComposeError('MAIL_COMPOSE_INVALID_OUTPUT',
    `The appointment declaration contradicts the reply: ${violations.join(', ')}. Nothing was saved or sent.`)
  const action = input.action ?? 'none'
  if (action !== 'propose') return { bodyText: input.bodyText, calendar: input.calendar,
    notices: [], audit: { checked: false, action } }
  const rawChoices = Array.isArray(input.choices) ? input.choices : []
  const hasMarker = input.bodyText.includes(CALENDAR_SLOTS_MARKER)
  const paragraphs = input.bodyText.split(/\n[\t ]*\n/u)
  // The model owns proposal meaning; Core binds its declaration to exact body paragraphs.
  // An unrelated numeric sync/status hint is not an appointment merely because it has a clock.
  const proposalParagraphs = Array.isArray(input.proposalParagraphs)
    ? input.proposalParagraphs.filter((part): part is string => typeof part === 'string') : []
  const isProposal = (part: string) => part.includes(CALENDAR_SLOTS_MARKER) || proposalParagraphs.includes(part)
  const removed = paragraphs.filter(part => isProposal(part) && hasUnverifiedClock(part))
  const unmatchedProposalParagraphs = proposalParagraphs.filter(part => !paragraphs.includes(part))
  const malformed = (input.choices !== undefined && !Array.isArray(input.choices)) ||
    (input.proposalParagraphs !== undefined && (!Array.isArray(input.proposalParagraphs) ||
      input.proposalParagraphs.some(part => typeof part !== 'string')))
  const initial = new Map(slots(input.calendar).map(slot => [slot.index, slot]))
  const calendar = await input.refresh()
  const now = Date.now()
  const current = slots(calendar).filter(slot => Date.parse(slot.start) > now)
  const weekday = (slot: CalendarSlot) => {
    const day = new Intl.DateTimeFormat('en-US', { timeZone: slot.timezone, weekday: 'long' }).format(new Date(slot.start))
    return ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].indexOf(day)
  }
  const prewriterEligible = input.eligibleIndices === undefined ? null : new Set(input.eligibleIndices)
  const eligibilityKnown = object(calendar).coverage_complete === true &&
    (prewriterEligible !== null || input.weekdays.status !== 'unknown')
  const allowedWeekday = (slot: CalendarSlot) => prewriterEligible !== null
    ? prewriterEligible.has(slot.index)
    : input.weekdays.status === 'unrestricted' ||
      (input.weekdays.status === 'restricted' && input.weekdays.days.includes(weekday(slot)))
  const stillFree = (slot: CalendarSlot) => Date.parse(slot.start) > now && current.some(free =>
    free.timezone === slot.timezone && Date.parse(free.start) <= Date.parse(slot.start) &&
    Date.parse(slot.end) <= Date.parse(free.end))
  const weekdayExcluded: unknown[] = []
  // Pre-writer semantic eligibility remains bound to its exact original intervals. A refresh may
  // withdraw one, but may not substitute an interval whose recipient constraints were not judged.
  const eligible = prewriterEligible === null ? current.filter(allowedWeekday)
    : [...initial.values()].filter(slot => allowedWeekday(slot) && stillFree(slot))
  const selected: CalendarSlot[] = []
  const rejected: unknown[] = []
  const seen = new Set<number>()
  for (const choice of rawChoices) {
    const slot = typeof choice === 'number' && Number.isSafeInteger(choice) ? initial.get(choice) : undefined
    if (!slot || !stillFree(slot)) { rejected.push(choice); continue }
    if (!allowedWeekday(slot)) { weekdayExcluded.push(choice); continue }
    if (!seen.has(slot.index)) { seen.add(slot.index); selected.push(slot) }
  }
  const validatedSelection = [...selected]
  const localDay = slotLocalDay
  const shownDays = new Set<string>()
  const displayed = selected.filter(slot => {
    const date = localDay(slot)
    if (shownDays.size >= 3 || shownDays.has(date)) return false
    shownDays.add(date)
    return true
  })
  selected.splice(0, selected.length, ...displayed)
  const eligibleDays = new Set(eligible.map(localDay)).size
  // An incomplete proposal block is withheld explicitly, never shown as a lone option.
  const target = eligibleDays >= 3 ? 3 : 0
  if (!target) { selected.splice(0); shownDays.clear() }
  const refilled: CalendarSlot[] = []
  for (const slot of [...eligible].sort((left, right) => Date.parse(left.start) - Date.parse(right.start) ||
    Date.parse(left.end) - Date.parse(right.end))) {
    if (selected.length >= target) break
    const day = localDay(slot)
    if (shownDays.has(day)) continue
    shownDays.add(day)
    selected.push(slot)
    refilled.push(slot)
  }
  selected.sort((left, right) => Date.parse(left.start) - Date.parse(right.start) ||
    Date.parse(left.end) - Date.parse(right.end))
  if (refilled.length > 0) console.info('[mail.compose.appointments_refilled]', {
    added_count: refilled.length, target, shown_count: selected.length, eligible_count: eligible.length,
  })
  const notices = mailComposeNoticeTexts(input.language)
  const locale = calendarLocale(input.language)
  const countTitle = notices.appointmentOptions
  const block = selected.length ? `${countTitle} (${selected.length}):\n` +
    selected.map(slot => formatCalendarSlot(slot, locale)).join('\n') : ''
  // The marker is the entire proposal block: intro, count and intervals are inserted atomically.
  const body = paragraphs.flatMap(part => {
    if (part.trim() === CALENDAR_SLOTS_MARKER) return block ? [block] : []
    if (isProposal(part)) return []
    return [part]
  }).join('\n\n')
  const noticeParagraphs: string[] = []
  const appendNotice = (paragraph: string) => {
    noticeParagraphs.push(paragraph)
  }
  const corrected = rejected.length > 0 || removed.length > 0 || malformed || unmatchedProposalParagraphs.length > 0 || (hasMarker && !block)
  if (corrected) appendNotice(notices.appointmentsCorrected)
  if (!eligibilityKnown) appendNotice(object(calendar).coverage_complete === true
    ? notices.weekdaysUnknown : notices.appointmentsEligibilityUnknown)
  else if (prewriterEligible === null && input.weekdays.status === 'restricted' && eligible.length === 0) appendNotice(notices.weekdaysUnavailable)
  else if (weekdayExcluded.length) appendNotice(notices.weekdaysExcluded)
  if (eligibilityKnown && eligibleDays < 3) appendNotice(notices.appointmentsInsufficientDays)
  if (selected.length) {
    const read = object(calendar)
    const stale = Array.isArray(read.accounts) ? read.accounts.map(object).filter(account => account.stale === true) : []
    let availabilityNotice: string = notices.storedCalendar
    for (const account of stale) {
      const accountName = typeof account.account === 'string' ? account.account : String(account.provider ?? '')
      const at = typeof account.last_success_at === 'string' ? account.last_success_at : null
      const stamp = at ? new Intl.DateTimeFormat(locale, { timeZone: selected[0].timezone,
        dateStyle: 'medium', timeStyle: 'long' }).format(new Date(at)) : notices.unknownSync
      availabilityNotice += notices.staleAccount.replace('{account}', () => accountName).replace('{stamp}', () => stamp)
    }
    appendNotice(availabilityNotice)
  }
  return { bodyText: body.trim(), calendar, notices: noticeParagraphs, audit: { checked: true, action, selected, rejected, recipient_weekday_excluded: weekdayExcluded,
    core_rendered: { origin: 'core.finalizeMailAppointments', slot_block: block, notice_paragraphs: noticeParagraphs,
      admitted_slots: selected, original_writer_choices: [...rawChoices],
      original_writer_choices_scope: 'Indices in the originally admitted writer calendar; historical model choices, not authority for rendered slots.' },
    recipient_weekday_constraint: input.weekdays,
    prewriter_eligible_indices: input.eligibleIndices ?? null, eligibility_source: prewriterEligible === null ? 'writer_weekday_declaration' : 'prewriter_native_slot_judgment',
    eligible_slot_count: eligibilityKnown ? eligible.length : null,
    display: { shown: selected.length, available: eligibilityKnown ? eligible.length : null, limit: 3,
      eligibility_status: eligibilityKnown ? 'known' : 'unknown',
      stored_free_slot_count: current.length,
      distinct_days: shownDays.size, eligible_distinct_days: eligibleDays, withheld_incomplete_block: eligibleDays < 3, truncated: eligibilityKnown ? selected.length < eligible.length : null,
      cap_applied: displayed.length < validatedSelection.length,
      message: eligibilityKnown
        ? notices.appointmentsShown.replace('{shown}', String(selected.length)).replace('{available}', String(eligible.length))
        : notices.appointmentsEligibilityUnknown,
      full_eligible_slots: eligibilityKnown ? eligible : null, validated_selection: validatedSelection },
    removed_unverified_time_paragraphs: removed, unmatched_proposal_paragraphs: unmatchedProposalParagraphs, visible_correction_note: corrected,
    working_hours_status: object(object(calendar).working_hours).status ?? null,
    refill: { fired: refilled.length > 0, added_count: refilled.length, target, slots: refilled },
    basis: 'complete stored calendars; stale accounts remain disclosed' } }
}
