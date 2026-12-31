import { francAll } from 'franc'

export interface MailCalendarDay { weekday: string; date: string; day_offset: number; day?: string }
const ZONE = 'Europe/Vienna' // Product whole-day validity/citation zone, also used by AtomicUnitValidityWindow.
const WEEKDAYS = [
  ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
  ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'],
]
const DAY_NAMES = WEEKDAYS.flat().join('|')
const REFERENCES = new RegExp(`(?<![\\p{L}])(day after tomorrow|übermorgen|tomorrow|yesterday|today|gestern|heute|morgen|${DAY_NAMES})(?![\\p{L}])`, 'giu')
const RECURRING = new RegExp(`\\b(?:every|jeden|jeweils|montags|dienstags|mittwochs|donnerstags|freitags)\\b|(?:${DAY_NAMES})\\s*(?:to|through|bis|and|und|[-–])\\s*(?:${DAY_NAMES})`, 'iu')
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
const GERMAN_MONTHS = ['januar', 'februar', 'märz', 'april', 'mai', 'juni', 'juli', 'august', 'september', 'oktober', 'november', 'dezember']

export function buildEmailMailContext(input: {
  subject: string | null; cleanedBody: string; profileLanguage: string | null;
  observedAt: Date | string; now?: Date
}) {
  // The stored email_message.language heuristic is deliberately not an authority. No source
  // truncation: franc sees the complete cleaned subject/body, with URLs/test boilerplate removed.
  const text = `${input.subject ?? ''} ${input.cleanedBody}`.replace(/https?:\/\/\S+/gu, ' ')
    .replace(/SARA-TEST-MARKER\s*\S+/gu, ' ').replace(/Automated acceptance test message.*?ignore\./gsu, ' ')
    .replace(/\s+/gu, ' ').trim()
  const detected = text.length >= 40 ? francAll(text, { only: ['eng', 'deu'], minLength: 10 })[0]?.[0] : 'und'
  const profile = input.profileLanguage?.trim() || null
  const language = detected === 'eng' ? 'English' : detected === 'deu' ? 'German'
    : profile && /^(de\b|german|deutsch)/iu.test(profile) ? 'German'
      : profile && /^(en\b|english)/iu.test(profile) ? 'English' : profile
  const locale = language === 'German' ? 'de-DE' : 'en-GB'
  const observed = new Date(input.observedAt)
  if (!Number.isFinite(observed.getTime())) throw new Error('EMAIL_SOURCE_OBSERVED_DATE_INVALID')
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(observed)
  const part = (name: string) => parts.find(p => p.type === name)!.value
  const day = `${part('year')}-${part('month')}-${part('day')}`
  const format = (date: Date) => mailTodayLocal(language, date)
  const calendar: MailCalendarDay[] = []
  for (let offset = -7; offset <= 7; offset++) {
    const date = new Date(Date.parse(`${day}T12:00:00Z`) + offset * 86400000)
    calendar.push({ weekday: new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' }).format(date),
      date: date.toISOString().slice(0, 10), day: `${new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' }).format(date)} ${date.toISOString().slice(0, 10)}`, day_offset: offset })
  }
  return { summary_language: language, source_observed_at_local: format(observed), today_local: format(input.now ?? new Date()), calendar }
}

export function mailCalendar(metadata: Readonly<Record<string, unknown>>): readonly MailCalendarDay[] {
  return Array.isArray(metadata.calendar) ? metadata.calendar.filter((day): day is MailCalendarDay =>
    day && typeof day.weekday === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(day.date) && Number.isInteger(day.day_offset)) : []
}

function validDate(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10)
  return date === `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` ? date : null
}
function explicitDates(text: string, year: number): string[] {
  const dates = new Set<string>()
  const add = (y: number, m: number, d: number) => { const date = validDate(y, m, d); if (date) dates.add(date) }
  for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/gu)) add(+m[1], +m[2], +m[3])
  for (const m of text.matchAll(/\b(\d{1,2})\.\s*(\d{1,2})(?:\.\s*(\d{4}|\d{2}))?(?!\d)/gu)) {
    const y = m[3] ? +m[3] + (+m[3] < 100 ? 2000 : 0) : year; add(y, +m[2], +m[1])
  }
  const monthIndex = (name: string) => {
    const lower = name.toLowerCase().replace(/\.$/u, '')
    const i = MONTHS.findIndex((m, i) => m === lower || GERMAN_MONTHS[i] === lower || m.slice(0, 3) === lower || GERMAN_MONTHS[i].slice(0, 3) === lower)
    return i + 1
  }
  for (const m of text.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?\.?\s+([a-zäöü]+)\.?,?\s*(\d{4})?/giu)) {
    const month = monthIndex(m[2]); if (month) add(m[3] ? +m[3] : year, month, +m[1])
  }
  for (const m of text.matchAll(/\b([a-zäöü]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,\s*(\d{4}))?/giu)) {
    const month = monthIndex(m[1]); if (month) add(m[3] ? +m[3] : year, month, +m[2])
  }
  return [...dates]
}
const words = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\d]{5,}/gu) ?? [])

/** Existing span quote when available; otherwise derive the nearest supporting sentence from
 * the cited basis, as in the approved V8 harness. Do not request a new quote/offset model contract. */
export function mailDayEvidence(proposal: { summary: string; source_span?: { quote: string } }, basis: string): string {
  if (proposal.source_span?.quote && basis.includes(proposal.source_span.quote)) return proposal.source_span.quote
  const summary = words(proposal.summary)
  let best = '', score = 0
  for (const sentence of basis.split(/(?<=[.!?])\s+(?=[A-ZÄÖÜ])|\n+|\s{3,}/u)) {
    const tokens = words(sentence)
    const overlap = [...summary].filter(word => tokens.has(word)).length
    const similarity = overlap / Math.max(1, new Set([...summary, ...tokens]).size)
    if (similarity > score) { best = sentence; score = similarity }
  }
  return score >= 0.3 ? best : ''
}

/** Resolves source day words by the supplied calendar, not by the model or today's date. */
export function referencedMailDays(evidence: string, calendar: readonly MailCalendarDay[], summary = ''): readonly MailCalendarDay[] {
  if (!calendar.length || RECURRING.test(evidence)) return []
  const sourceDay = calendar.find(d => d.day_offset === 0)!
  if (!sourceDay) return []
  const year = +sourceDay.date.slice(0, 4)
  const explicit = explicitDates(evidence, year)
  const result = new Map<string, MailCalendarDay>()
  for (const match of evidence.matchAll(REFERENCES)) {
    const word = match[0].toLowerCase()
    if (word === 'morgen' && /guten\s*$/iu.test(evidence.slice(0, match.index))) continue
    const relative: Record<string, number> = { today: 0, heute: 0, tomorrow: 1, morgen: 1, yesterday: -1, gestern: -1, übermorgen: 2, 'day after tomorrow': 2 }
    let day: MailCalendarDay | undefined
    if (relative[word] !== undefined) day = calendar.find(d => d.day_offset === relative[word])
    else {
      const weekday = WEEKDAYS[0].findIndex((name, i) => name.toLowerCase() === word || WEEKDAYS[1][i].toLowerCase() === word)
      const sameWeekday = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay() === weekday
      const candidates = calendar.filter(d => sameWeekday(d.date))
      const sourceDate = explicit.find(sameWeekday)
      if (sourceDate) day = candidates.find(d => d.date === sourceDate) ?? { date: sourceDate, day_offset: 0,
        weekday: WEEKDAYS[sourceDay.weekday === WEEKDAYS[1][new Date(`${sourceDay.date}T12:00:00Z`).getUTCDay()] ? 1 : 0][weekday] }
      if (!day) {
        const before = evidence.slice(Math.max(0, match.index! - 18), match.index)
        const past = /\b(last|past|letzten?|vergangenen?)\s*$/iu.test(before)
        const next = /\b(next|nächsten?)\s*$/iu.test(before)
        day = [...candidates].filter(d => past ? d.day_offset < 0 : next ? d.day_offset > 0 : d.day_offset >= 0)
          .sort((a, b) => Math.abs(a.day_offset) - Math.abs(b.day_offset))[0]
      }
    }
    if (day) result.set(day.date, day)
  }
  for (const match of evidence.matchAll(IN_DAYS)) {
    const count = /^\d+$/u.test(match[1]) ? +match[1] : NUMBER_WORDS[match[1].toLowerCase()]
    const offset = count * (/^w/iu.test(match[2]) ? 7 : 1)
    const date = new Date(Date.parse(`${sourceDay.date}T12:00:00Z`) + offset * 86400000).toISOString().slice(0, 10)
    result.set(date, { date, weekday: weekdayFor(date, calendar), day_offset: offset })
  }
  return [...result.values()]
}

const NUMBER_WORDS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, einem: 1, einer: 1, zwei: 2, drei: 3, vier: 4 }
const IN_DAYS = /(?<![\p{L}])in\s+(\d+|a|an|one|two|three|four|einem|einer|zwei|drei|vier)\s+(days?|weeks?|tag(?:en)?|wochen?)(?![\p{L}])/giu
const ISO = /(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/gu
function weekdayFor(date: string, calendar: readonly MailCalendarDay[]) {
  const source = calendar.find(d => d.day_offset === 0)
  const german = source && WEEKDAYS[1].includes(source.weekday)
  return WEEKDAYS[german ? 1 : 0][new Date(`${date}T12:00:00Z`).getUTCDay()]
}
const dayText = (day: MailCalendarDay) => `${day.weekday} ${day.date}`
function normalizeSummaryDates(text: string, calendar: readonly MailCalendarDay[]) {
  const format = (y: number, m: number, d: number, fallback: string) => {
    const date = validDate(y, m, d)
    return date ? `${weekdayFor(date, calendar)} ${date}` : fallback
  }
  // Canonicalize an existing weekday together with its date before inserting absent weekdays.
  let result = text.replace(new RegExp(`(?<![\\p{L}])(?:${DAY_NAMES}),?\\s+(\\d{4})-(\\d{2})-(\\d{2})(?!\\d)`, 'giu'),
    (all, y, m, d) => format(+y, +m, +d, all))
  result = result.replace(ISO, (all, y, m, d, index) => {
    if (new RegExp(`(?:${DAY_NAMES}) $`, 'u').test(result.slice(0, index))) return all
    return format(+y, +m, +d, all)
  })
  const months = [...MONTHS, ...GERMAN_MONTHS].join('|')
  const month = (name: string) => 1 + MONTHS.findIndex((m, i) => m === name.toLowerCase() || GERMAN_MONTHS[i] === name.toLowerCase())
  result = result.replace(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\.?\\s+(?:of\\s+)?(${months})\\.?,?\\s+(\\d{4})\\b`, 'giu'),
    (all, d, m, y) => format(+y, month(m), +d, all))
  result = result.replace(new RegExp(`\\b(${months})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, 'giu'),
    (all, m, d, y) => format(+y, month(m), +d, all))
  return result.replace(/\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/gu, (all, d, m, y) => format(+y, +m, +d, all))
}

/** One model retry; repair only source-supported dates, never invent a sender or a statement. */
export function checkMailDaySummary(input: {
  summary: string; evidence: string; calendar: readonly MailCalendarDay[]; repair: boolean; requireMailDate?: boolean; senderName?: string | null
}) {
  if (!input.calendar.length) return { summary: input.summary, retryRequired: false }
  const days = referencedMailDays(input.evidence, input.calendar)
  const sourceDay = input.calendar.find(d => d.day_offset === 0)
  const missing = (text: string) => days.filter(day => !text.includes(dayText(day)))
  const stripped = input.summary.replace(new RegExp(`(?:${DAY_NAMES}) \\d{4}-\\d{2}-\\d{2}`, 'gu'), '')
  const bare = days.length > 0 && (REFERENCES.test(stripped.replace(/guten morgen/giu, '')) || IN_DAYS.test(stripped))
  REFERENCES.lastIndex = IN_DAYS.lastIndex = 0
  const retryRequired = missing(input.summary).length > 0 || normalizeSummaryDates(input.summary, input.calendar) !== input.summary || bare ||
    !!(input.requireMailDate && sourceDay && !input.summary.includes(dayText(sourceDay)))
  if (!input.repair) return { summary: input.summary, retryRequired }
  let summary = input.summary
  if (days.length === 1) {
    const day = days[0]
    const dates = explicitDates(summary, +day.date.slice(0, 4))
    // The mail-date prefix is provenance, never the day being corrected.
    const eventDates = dates.filter(date => date !== sourceDay?.date)
    if (eventDates.length === 1 && eventDates[0] !== day.date) summary = summary.replaceAll(eventDates[0], day.date)
    summary = summary.replace(IN_DAYS, dayText(day)).replace(REFERENCES, (word, ...args) => {
      const offset = args.at(-2) as number
      if (/^morgen$/iu.test(word) && /guten\s*$/iu.test(summary.slice(0, offset))) return word
      if (/^ \d{4}-\d{2}-\d{2}/u.test(summary.slice(offset + word.length))) return word
      return dayText(day)
    })
  } else if (days.length > 1) {
    // Resolve each expression separately when a sentence contains more than one event day.
    summary = summary.replace(IN_DAYS, expression => {
      const [day] = referencedMailDays(expression, input.calendar)
      return day ? dayText(day) : expression
    }).replace(new RegExp(`(?:(?:next|last|past|nächsten?|letzten?|vergangenen?)\\s+)?${REFERENCES.source}`, 'giu'), (word, ...args) => {
      const offset = args.at(-2) as number
      if (/^ \d{4}-\d{2}-\d{2}/u.test(summary.slice(offset + word.length))) return word
      const [day] = referencedMailDays(word, input.calendar)
      return day ? dayText(day) : word
    })
  }
  summary = normalizeSummaryDates(summary, input.calendar)
  const append = missing(summary)
  if (append.length) summary += ` (${append.map(dayText).join('; ')})`
  // Communication provenance is known input, not a new extracted statement. After the one
  // retry, retain the full content and prepend only its supplied author and source-mail day.
  if (input.requireMailDate && sourceDay && input.senderName && !summary.includes(dayText(sourceDay))) {
    const german = WEEKDAYS[1].includes(sourceDay.weekday)
    summary = `${input.senderName} ${german ? 'schrieb am' : 'wrote on'} ${dayText(sourceDay)}: ${summary}`
  }
  return { summary, retryRequired: false }
}

export function mailTodayLocal(language: unknown, now = new Date()): string {
  const parts = new Intl.DateTimeFormat(language === 'German' || language === 'de' ? 'de-DE' : 'en-GB', {
    timeZone: ZONE, weekday: 'long', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now)
  const part = (type: string) => parts.find(p => p.type === type)!.value
  return `${part('weekday')} ${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}`
}

/** The real payload keeps the current clock. Only paid-replay identity excludes this volatile
 * annotation: every source/calendar/language field and schema/day repair instruction still binds. */
export function mailRequestIdentityText(text: string): string {
  const split = text.indexOf('\n\n')
  const body = split < 0 ? text : text.slice(0, split)
  try {
    const parsed = JSON.parse(body)
    const payload = parsed.source ?? parsed
    if (payload.source_family !== 'email_message' || !Object.hasOwn(payload, 'today_local')) return text
    delete payload.today_local
    return JSON.stringify(parsed) + (split < 0 ? '' : text.slice(split))
  } catch { return text }
}
