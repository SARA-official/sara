// Calendar events and tasks as short numbered text, like mail and knowledge. A field without
// a line of its own is still printed, so nothing the reader returned disappears silently.
import { CALENDAR_GAP } from '../../../services/processCatalogCalendarSync'
import type { CitationHeading } from '../session/knowledgeCitations'
import { object } from '../sdk/returnedPages'
import { literal } from '../start/firstInputMarkdown'
import { knowledgeTime } from './knowledgePresentation'
import { once, outOf, readerNote } from './recordMarkdown'
import { eventContext, preparationNotes, preparationOf } from './preparationMarkdown'
import { LINE_BREAK, searchContent, visibleTitle } from './searchContent'
import { taskNote, taskStates } from './taskMarkdown'

type Row = Record<string, unknown>
// The reader needs the join link itself, and the calendar and task pages always carried it whole.
const content = (value: string) => value.split(/(\bhttps?:\/\/[^\s<>"'`]+)/gi)
  .map((part, index) => index % 2 ? part : searchContent(part)).join('')
// Plain words need no quoting. Anything that could read as Markdown is quoted like in every other view.
export const text = (value: unknown) => {
  const clean = typeof value === 'string' ? content(value.trim()) : ''
  return /^[\p{L}\p{N} .,:;@+'’/()_-]*$/u.test(clean) ? clean : literal(clean)
}
const eventShapes = new Set(['calendar.next_n', 'calendar.range_search', 'calendar.event_detail'])
const day = (value: unknown) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : ''

// Local copies, sort weights and refs of the calendar or series. The heading, the local time or
// the calendar name already states what they mean.
const eventMachinery = new Set(['ref', 'title', 'has_meaningful_title', 'time_label', 'weekday_timezone', 'starts_at', 'ends_at',
  'start_weekday', 'end_weekday', 'starts_at_local', 'ends_at_local', 'is_all_day', 'relative_to_now', 'days_from_now',
  'calendar_ref', 'calendar_weight', 'calendar_label', 'series_ref', 'semantic_inherited', 'same_event_group',
  'organizer', 'attendees', 'attendee_count', 'self_response_status', 'description_preview', 'description_truncated',
  'inferred_persons', 'inferred_companies', 'inferred_topics', 'enrichment', 'missing_data_flags', 'ambiguity_flags',
  'attendee_source_state', 'preparation_status', 'detail_required', 'detail_reason', 'safe_to_answer_from_overview',
  'semantic_source', 'display_policy', 'calendar_intent_type', 'series_refresh_state', 'preparation'])
/** What only a change of an event needs: its account at the provider, the technical organizer and the possible changes.
 * An opened event names it. In a list it stood under every entry and was read as if it meant something for the day. */
const listMachinery = new Set([...eventMachinery, 'calendar_decision'])
const ownReminders = (row: Row) => object(row.calendar_decision) && Number(row.calendar_decision.pending_sara_reminders) > 0 &&
  'Reminders by SARA still to come: ' + row.calendar_decision.pending_sara_reminders
const usual: Row = { status: 'confirmed', visibility: 'default', confirmation_state: 'confirmed', availability_semantics: 'unknown',
  calendar_priority_context: 'Calendar priority set by the owner: normal' }
const flagWords: Record<string, string> = {
  // The stale flag is about the server's own derived labels. Every event field shown is current, and
  // the user has no such notes: named here, it became advice to update them.
  missing_description_or_summary: 'No description stored.', prepared_metadata_stale: '',
  attendee_source_empty: 'No attendees stored.',
}
const answers: Record<string, string> = { needsAction: 'not answered yet', none: 'no answer recorded', '': 'no answer recorded' }
const noAnswer = answers['']!
const answerWords = (value: unknown) => typeof value === 'string' ? answers[value] ?? text(value) : answers['']

/** The reader's preparation flags, said once in words. An unknown flag is printed as it is. */
function eventNotes(row: Row) {
  const flags = [row.missing_data_flags, row.ambiguity_flags].flat().filter((flag): flag is string => typeof flag === 'string')
  const marker = row.calendar_intent_type === 'holiday_or_calendar_marker'
  return [marker && 'Marker from a calendar of holidays, observances or weeks, not an appointment.', ...flags.map(flag => flagWords[flag] ?? text(flag)),
    row.attendee_source_state === 'empty' && !flags.includes('attendee_source_empty') && flagWords.attendee_source_empty].filter(Boolean).join(' ')
}

type Handle = (ref: string) => string
function field(key: string, value: unknown, handle: Handle): string {
  if (value == null || value === '' || Array.isArray(value) && !value.length) return ''
  // A related record's handle is what a later read or change selects.
  if (key.endsWith('_ref') && typeof value === 'string') return key.replaceAll('_', ' ') + ' ' + handle(value)
  const shown = Array.isArray(value) ? value.map(item => object(item) ? rest(item, handle) : text(String(item))).join(', ')
    : object(value) ? rest(value, handle) : text(String(value))
  return shown && key.replaceAll('_', ' ') + ' ' + shown
}
// "board SARA entwickeln (Board 1)" says name and handle once instead of two labelled fields.
function rest(row: Row, handle: Handle, known: ReadonlySet<string> = new Set()): string {
  const named = (key: string) => key.endsWith('_ref') && typeof row[key] === 'string' && typeof row[key.slice(0, -4) + '_name'] === 'string'
  return Object.entries(row).flatMap(([key, value]) => {
    if (known.has(key) || key.endsWith('_name') && named(key.slice(0, -5) + '_ref')) return []
    if (!named(key)) return [field(key, value, handle)]
    const kind = key.slice(0, -4)
    return [kind.replaceAll('_', ' ') + ' ' + text(row[kind + '_name']) + ' (' + handle(value as string) + ')']
  }).filter(Boolean).join(' · ')
}

function eventTime(row: Row) {
  if (row.is_all_day === true) return [text(row.start_weekday), day(row.starts_at),
    day(row.ends_at) !== day(row.starts_at) && 'to ' + day(row.ends_at), 'all day'].filter(Boolean).join(' ')
  // The reader's local time names its own zone. State day and zone once if both ends share them.
  const local = (value: unknown) => /^(\S+) (\d{2}:\d{2}) (\(.+\))$/.exec(typeof value === 'string' ? value : '')
  const from = local(row.starts_at_local), to = local(row.ends_at_local)
  const times = !from || !to ? knowledgeTime(String(row.starts_at)) + ' to ' + knowledgeTime(String(row.ends_at))
    : from[1] === to[1] && from[3] === to[3] ? from[1] + ' ' + from[2] + ' to ' + to[2] + ' ' + from[3]
      : from[0] + ' to ' + to[0]
  return text(row.start_weekday) + ' ' + times
}

// A plain meeting needs no word for its kind. A block, a deadline or an offered slot does.
const plainKinds = new Set(['confirmed_meeting', 'holiday_or_calendar_marker', 'unknown'])

type Entry = { row: Row; number: string; calendar: string; copyOf?: string }
const people = (row: Row) => Array.isArray(row.attendees) ? row.attendees.filter(object) : []
const person = (who: Row) => [...new Set([text(who.name), text(who.email)])].filter(Boolean).join(' ')
/** A calendar can answer under a technical address of its own. Its name says more. */
const ownAddress = (who: Row, calendar: string) => /\.calendar\.google\.com$/i.test(String(who.email ?? '')) ? text(who.name) || calendar || 'this calendar' : text(who.email) || text(who.name)
const isOwn = (who: Row) => who.is_self === true || who.is_own_address === true
const answer = (who: Row) => person(who) + ' ' + answerWords(who.response_status) + (who.is_organizer === true ? ' (organizer)' : '')
const unusual = (row: Row) => Object.fromEntries(Object.entries(row).filter(([key, value]) => value !== usual[key]))
const instant = (value: unknown) => Date.parse(String(value))

// A marker without text or people is complete as it is, and a flag without words says nothing here either.
const silent = new Set(['missing_description_or_summary', 'attendee_source_empty', ...Object.keys(flagWords).filter(flag => !flagWords[flag])])
/** Only a bare holiday or week number fits on one line. Anything a person answered or has to read keeps its block. */
const isBareMarker = (row: Row) => row.calendar_intent_type === 'holiday_or_calendar_marker' && row.is_all_day === true &&
  !people(row).length && !row.attendee_count && !object(row.organizer) && !row.self_response_status && row.detail_required !== true &&
  !row.series_ref && !(object(row.enrichment) && row.enrichment.is_recurring === true) &&
  // "Stefanitag" as an inferred person is only the title again.
  ![row.inferred_persons, row.inferred_companies, row.inferred_topics].flat().some(name => typeof name === 'string' && !String(row.title).toLowerCase().includes(name.toLowerCase())) &&
  [row.missing_data_flags, row.ambiguity_flags].flat().every(flag => typeof flag !== 'string' || silent.has(flag))

// Copies of one event can disagree. Only equal ones may share a block, or one of the facts would vanish.
const facts = { time: (row: Row) => JSON.stringify([instant(row.starts_at), instant(row.ends_at), row.is_all_day === true]),
  title: (row: Row) => row.title, status: (row: Row) => row.status ?? null }
const differences = (row: Row, first: Row) => Object.entries(facts).flatMap(([name, read]) => read(row) === read(first) ? [] : [name])

/** One event that several calendars hold with equal time, title and status. Whatever else differs names its entry. */
function eventBlock(entries: Entry[], heading: string, detail: boolean, handle: Handle) {
  const { row, copyOf } = entries[0]!
  const more = detail ? ' The rest was not returned.' : ' Detail has more.'
  const each = (read: (row: Row) => string | false | undefined | null | 0): string[] => {
    const found = entries.map(entry => ({ said: read(entry.row) || '', number: entry.number }))
    if (found.every(item => item.said === found[0]!.said)) return found[0]!.said ? [found[0]!.said] : []
    return found.flatMap(({ said, number }) => said ? ['In ' + number + ': ' + said] : [])
  }
  // The same person can answer differently in two calendars. Both answers stay, each with its entry.
  const others = new Map<string, Map<string, { shown: string; who: string; entries: string[] }>>()
  for (const { row: copy, number } of entries) for (const who of people(copy).filter(who => !isOwn(who))) {
    const key = String(who.email || person(who)).toLowerCase(), said = answerWords(who.response_status) + (who.is_organizer === true)
    const answers = others.get(key) ?? new Map<string, { shown: string; who: string; entries: string[] }>()
    others.set(key, answers)
    answers.set(said, { shown: answer(who), who: person(who) + (who.is_organizer === true ? ' (organizer)' : ''), entries: [...answers.get(said)?.entries ?? [], number] })
  }
  // A calendar without a recorded answer is no second answer. That it was left out is said once.
  let unrecorded = false
  for (const answers of others.values()) if (answers.size > 1)
    for (const key of [...answers.keys()]) if (key.startsWith(noAnswer) && answers.size > 1) { answers.delete(key); unrecorded = true }
  const said = [...others.values()].map(answers => answers.size === 1 ? [...answers.values()][0]!.shown
    : [...answers.values()].map(item => item.shown + ' in ' + item.entries.join(' ')).join(' / '))
  // One line for everything the user answered, per address. Which copy a person looked at does not matter then.
  const own = new Map<string, Map<string, string[]>>()
  for (const { row: copy, number, calendar } of entries) {
    const mine = people(copy).filter(isOwn).map(who => [ownAddress(who, calendar), answerWords(who.response_status) + (who.is_organizer === true ? ' (organizer)' : '')])
    if (!people(copy).some(who => who.is_self === true) && copy.self_response_status) mine.push([calendar || 'this calendar', answerWords(copy.self_response_status)])
    for (const [address, given] of mine as [string, string][]) {
      const answers = own.get(address) ?? new Map<string, string[]>()
      own.set(address, answers.set(given, [...answers.get(given) ?? [], number]))
    }
  }
  for (const answers of own.values()) if (answers.size > 1) answers.delete(noAnswer)
  const given = [...own].flatMap(([address, answers]) => [...answers].map(([said, numbers]) => address + ' ' + said + (entries.length > 1 ? ' in ' + numbers.join(' ') : '')))
  const kinds = new Set([...own.values()].flatMap(answers => [...answers.keys()]).filter(said => said !== noAnswer).map(said => said.replace(' (organizer)', '')))
  const named = JSON.stringify(entries.map(entry => [people(entry.row), entry.row.title]))
  const inferred = [...new Set(entries.flatMap(({ row: copy }) => [copy.inferred_persons, copy.inferred_companies, copy.inferred_topics].flat())
    .filter((name): name is string => typeof name === 'string' && !named.includes(name)))]
  // Separate series can hold one title at one time. Together they are shorter, but nothing says that they are one meeting.
  const stored = [...entries.reduce((groups, entry) => groups.set(entry.row.same_event_group || entry.row.ref, [...groups.get(entry.row.same_event_group || entry.row.ref) ?? [], entry.number]),
    new Map<unknown, string[]>()).values()]
  // Many people read best by what they answered.
  const byAnswer = new Map<string, string[]>()
  for (const answers of others.values()) if (answers.size === 1) for (const [key, item] of answers) {
    const words = key.replace(/(true|false)$/, '')
    byAnswer.set(words, [...byAnswer.get(words) ?? [], item.who])
  }
  const accepted = (words: string) => words === answerWords('accepted') ? 0 : 1
  const grouped = said.length > 3 ? ' ' + [...[...byAnswer].sort(([a], [b]) => accepted(a) - accepted(b)).map(([words, list]) => words + ': ' + list.join(', ')),
    ...[...others.values()].flatMap((answers, index) => answers.size > 1 ? [said[index]!] : [])].join(' · ') : ': ' + said.join(', ')
  return [heading, eventTime(row) + (row.relative_to_now === 'past' ? ' · over' : ''), copyOf,
    [[...new Set(entries.map(entry => entry.calendar).filter(Boolean))].join(', '), ...each(copy => [(copy.series_ref || object(copy.enrichment) && copy.enrichment.is_recurring === true) && 'One date of a recurring series',
      typeof copy.calendar_intent_type === 'string' && !plainKinds.has(copy.calendar_intent_type) &&
        'Kind: ' + text(copy.calendar_intent_type.replaceAll('_', ' '))].filter(Boolean).join(' · '))].filter(Boolean).join(' · '),
    entries.length > 1 && (stored.length === 1 ? 'The same event, stored ' + entries.length + ' times: ' + stored[0]!.join(', ')
      : entries.length + ' entries with this title at this time: ' + stored.map(numbers => numbers.join(' ') + (numbers.length > 1 ? ' (one event)' : '')).join(', ') +
        '. They are stored as separate events, and no calendar says whether they are one meeting.'),
    given.length && 'The user’s own ' + (given.length > 1 ? 'answers' : 'answer') + ': ' + given.join(' · ') +
      (kinds.size > 1 ? '. They differ, and no calendar says which one counts.' : ''),
    ...each(copy => object(copy.organizer) && !people(copy).some(who => who.is_organizer === true) && 'Organizer ' + person(copy.organizer)),
    said.length && 'Others' + grouped + (unrecorded ? '. Entries in which a person has no recorded answer are not named here.' : ''),
    ...each(copy => typeof copy.attendee_count === 'number' && copy.attendee_count > people(copy).length &&
      people(copy).length + ' of ' + copy.attendee_count + ' attendees shown.' + more),
    ...each(copy => typeof copy.description_preview === 'string' && copy.description_preview &&
      (entries.length > 1 ? 'description\n' : '') + '> ' + content(copy.description_preview).split(LINE_BREAK).join('\n> ') +
      (copy.description_truncated === true ? '\nDescription cut.' + more : '')),
    inferred.length && 'Inferred names: ' + inferred.map(text).join(', '),
    ...each(eventNotes),
    ...detail ? [] : each(ownReminders),
    ...each(copy => rest(unusual(copy), handle, detail ? eventMachinery : listMachinery)),
    ...entries.filter(entry => !entry.number.startsWith('[')).map(entry => 'Open: ' + entry.number),
  ].filter(Boolean).join('\n')
}

const dayName = (row: Row) => eventTime(row) + '|' + visibleTitle(row.title as string).toLowerCase()
// How a calendar of holidays marks its days. It says nothing about the day itself.
const markerUsual: Row = { ...usual, visibility: 'public', availability_semantics: 'free' }
/** Holidays, observances and week numbers, one line per day and one name each, with every calendar that holds it.
 * They are no appointments. */
function markerLines(entries: Entry[], handle: Handle) {
  const days = new Map<string, Map<string, Entry[]>>()
  for (const entry of entries) {
    const when = eventTime(entry.row), names = days.get(when) ?? new Map<string, Entry[]>()
    days.set(when, names.set(dayName(entry.row), [...names.get(dayName(entry.row)) ?? [], entry]))
  }
  const facts = (row: Row) => [typeof row.description_preview === 'string' && text(row.description_preview) + (row.description_truncated === true ? ' (cut)' : ''),
    rest(Object.fromEntries(Object.entries(row).filter(([key, value]) => value !== usual[key] && value !== markerUsual[key])), handle, listMachinery)].filter(Boolean)
  return ['### Holidays and calendar markers, no appointments', ...[...days].map(([when, names]) => '- ' + when + ': ' + [...names.values()].map(list =>
    list.map(entry => entry.number).join(' ') + ' ' + literal(visibleTitle(list[0]!.row.title as string)) + ' (' +
      [[...new Set(list.map(entry => entry.calendar).filter(Boolean))].join(', '), ...new Set(list.flatMap(entry => facts(entry.row)))].filter(Boolean).join(' · ') + ')').join(', '))].join('\n')
}

const zoneOffset = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Vienna', timeZoneName: 'shortOffset' })
const offsetAt = (ms: number) => zoneOffset.formatToParts(ms).find(part => part.type === 'timeZoneName')?.value ?? ''
const clock = (ms: number) => knowledgeTime(new Date(ms).toISOString()).slice(0, 16)
/** Two instants as local times. The hour that runs twice in October needs its offset to be readable. */
function span(from: number, to: number) {
  const twice = offsetAt(from) !== offsetAt(to)
  const start = clock(from), end = clock(to)
  return start + (twice ? ' ' + offsetAt(from) : '') + ' to ' + (start.slice(0, 10) === end.slice(0, 10) ? end.slice(11) : end) + (twice ? ' ' + offsetAt(to) : '')
}

/** Computed on instants, for the entries of this page and nothing else. A statement that might be wrong is not made. */
function dayPlan(events: { entries: Entry[]; groups: Set<unknown> }[], more: boolean) {
  const timed = events.map(({ entries, groups }) => ({ name: entries.map(entry => entry.number).join(' '), groups, row: entries[0]!.row,
    from: instant(entries[0]!.row.starts_at), to: instant(entries[0]!.row.ends_at) }))
    .filter(({ row, from, to }) => row.is_all_day !== true && row.status !== 'cancelled' && from < to)
    .sort((a, b) => a.from - b.from || a.to - b.to)
  if (timed.length < 2) return ''
  const lines: string[] = []
  const equal = new Map<string, typeof timed>()
  for (const event of timed) {
    const key = JSON.stringify([event.row.title, event.from, event.to])
    equal.set(key, [...equal.get(key) ?? [], event])
  }
  for (const list of equal.values()) if (list.length > 1) lines.push('- Same title and time, stored as separate series: ' +
    list.map(event => event.name).join(', ') + ' · ' + span(list[0]!.from, list[0]!.to) + '. The calendars do not say whether they are one meeting.')
  const slots = [...equal.values()].map(list => ({ ...list[0]!, name: list.map(event => event.name).join(' ') })).sort((a, b) => a.from - b.from)
  let clash = false
  slots.forEach((event, index) => slots.slice(index + 1).forEach(later => {
    if (later.from >= event.to) return
    clash = true
    lines.push('- Overlap: ' + event.name + ' and ' + later.name + ' · ' + span(later.from, Math.min(event.to, later.to)) +
      ([...event.groups].some(group => later.groups.has(group)) ? '. Two copies of one event that disagree.' : ''))
  }))
  if (!clash) lines.push(lines.length ? '- No other overlap among these entries.' : '- No overlap among these entries.')
  // "Jour Fixe" on Wednesdays and "Jour Fixe (Fr.)" are two series. What stands at one was told of the other.
  const series = slots.filter(({ row }) => row.series_ref || object(row.enrichment) && row.enrichment.is_recurring === true)
  const plain = (row: Row) => visibleTitle(row.title as string).toLowerCase()
  series.forEach((event, index) => series.slice(index + 1).forEach(later => {
    const [short, long] = [plain(event.row), plain(later.row)].sort((a, b) => a.length - b.length)
    if (short === long || !long!.startsWith(short!)) return
    lines.push('- Two different series with similar titles: ' + [event, later].map(({ name, row }) => name + ' ' + literal(visibleTitle(row.title as string)) + ', ' + eventTime(row)).join(' and ') +
      '. Answers, links and people of one do not hold for the other.')
  }))
  let busy = slots[0]!
  for (const event of slots.slice(1)) {
    if (event.from > busy.to && clock(event.from).slice(0, 10) === clock(busy.to).slice(0, 10))
      lines.push('- No entry between ' + busy.name + ' and ' + event.name + ' · ' + span(busy.to, event.from))
    if (event.to > busy.to) busy = event
  }
  return ['### Computed from the entries on this page only',
    (more ? 'More entries follow on the next page. ' : '') + 'Entries of other pages are not included. A declined entry still counts. Cancelled and all-day entries and entries without a duration are left out.',
    ...lines].join('\n')
}

const taskFields = new Set(['ref', 'title', 'status', 'priority', 'display_labels', 'due_date', 'updated_at', 'assignee', 'is_test', 'match'])
/** The own texts of an opened task keep their lines. A short one stands in the line of the other fields. */
const taskTexts = ['blocked_reason', 'next_action', 'description', 'definition_of_done']
const ownLines = (value: unknown): value is string => typeof value === 'string' && (value.length > 200 || LINE_BREAK.test(value.trim()))
function taskBlock(row: Row, heading: string, number: string, handle: Handle) {
  // The reader states these pairs also when they are empty. Absent is not the same as none.
  const none = ['board', 'project', 'initiative', 'hat', 'company', 'person'].filter(key => row[key + '_ref'] === null)
  const found = object(row.match) ? row.match : {}
  // "Nora" also stands in "eines". Such a hit is rarely meant.
  const inside = found.inside_word === true ? ', only inside a longer word' : ''
  return [heading, taskState(row, handle), typeof found.passage === 'string' ? 'Found in the description' + inside + ': ' + literal(content(found.passage))
    : typeof found.in === 'string' && (found.in !== 'title' || inside) && 'Found in the ' + text(found.in) + (found.in === 'title' ? '' : ' name') + inside,
    rest(row, handle, new Set([...taskFields, ...taskTexts.filter(key => ownLines(row[key]))])), none.length && 'No ' + none.join(', '),
    ...taskTexts.filter(key => ownLines(row[key])).map(key => key.replaceAll('_', ' ') + '\n' + content((row[key] as string).trim()).split(LINE_BREAK).map(line => '> ' + line).join('\n')),
    !number.startsWith('[') && 'Open: ' + number].filter(Boolean).join('\n')
}

function taskState(row: Row, handle: Handle) {
  const labels = object(row.display_labels) && object(row.display_labels.de) ? row.display_labels.de : {}
  const due = typeof row.due_date === 'string' ? knowledgeTime(row.due_date) : ''
  const who = object(row.assignee) ? row.assignee : undefined
  return [
    // Stored midnight in Vienna is a date without a time of day.
    due ? 'Due ' + due.replace(' 00:00:00 Vienna', '') : 'No due date',
    'status ' + (text(labels.status) || text(row.status)), 'priority ' + (text(labels.priority) || text(row.priority)),
    // An assignee without a readable name is still a particular person. Keep who it is.
    who ? 'assigned to ' + (text(who.display_name) || (typeof who.ref === 'string' ? handle(who.ref) : 'unknown')) : 'unassigned',
    typeof row.updated_at === 'string' && 'changed ' + knowledgeTime(row.updated_at)].filter(Boolean).join(' · ')
}

const general = ['Calendar records are complete except', 'Inferred persons, companies and topics']
/** Undefined keeps the full record view: only a complete list page of these two readers is rendered. */
export function agendaMarkdown(page: Row, cite?: CitationHeading): string | undefined {
  const { read_adapter_meta: meta, records, coverage } = page
  if (!object(meta) || typeof meta.query_shape !== 'string' || !object(coverage) || !Array.isArray(records) || !records.length) return
  const events = eventShapes.has(meta.query_shape)
  if (!events && !meta.query_shape.startsWith('task.')) return
  const rows = records.filter(object)
  if (rows.length !== records.length || rows.some(row => typeof row.ref !== 'string' || typeof row.title !== 'string' ||
      row.content_fragment !== undefined || events && (typeof row.starts_at !== 'string' || typeof row.ends_at !== 'string'))) return
  // The heading number opens the entry. Without one, a short handle does.
  const handle: Handle = cite?.handle ?? (ref => ref)
  const number = (row: Row) => cite?.(row.title as string, row.ref).trim() || handle(row.ref as string)
  const heading = (row: Row, issued: string) => '### ' + (issued.startsWith('[') ? issued + ' ' : '') + literal(visibleTitle(row.title as string))
  // Two accounts can hold calendars of the same name. Only then does the name need its handle.
  const refs = new Map<unknown, Set<unknown>>()
  if (events) for (const row of rows) refs.set(row.calendar_label, (refs.get(row.calendar_label) ?? new Set()).add(row.calendar_ref))
  const calendar = (row: Row) => row.calendar_label ? 'Calendar ' + text(row.calendar_label) +
    (refs.get(row.calendar_label)!.size > 1 ? ' (' + handle(String(row.calendar_ref)) + ')' : '') : ''
  const tests = events ? [] : rows.filter(row => row.is_test === true)
  const entries: Entry[] = rows.map(row => ({ row, number: tests.includes(row) ? handle(row.ref as string) : number(row), calendar: calendar(row) }))
  const detail = meta.query_shape === 'calendar.event_detail'
  const preparation = events ? preparationOf(page) : undefined
  // The reader writes every local time in the user's zone and names it.
  const zone = rows.map(row => /\(([A-Za-z_+-]+(?:\/[A-Za-z_+-]+)*)\)$/.exec(String(row.starts_at_local ?? ''))?.[1]).find(Boolean) ?? 'Europe/Vienna'
  const bare = events && !detail ? entries.filter(entry => isBareMarker(entry.row)) : []
  // The user's own calendar can hold the same holiday. Without people it is that day, not an appointment.
  const holidays = new Set(bare.map(entry => dayName(entry.row)))
  const markers = bare.length ? entries.filter(entry => bare.includes(entry) || entry.row.is_all_day === true && !people(entry.row).length &&
    !entry.row.attendee_count && !object(entry.row.organizer) && holidays.has(dayName(entry.row))) : bare
  // The reader names one entry for all calendars that hold the same event, also for a moved or renamed copy.
  const blocks: { entries: Entry[]; groups: Set<unknown> }[] = []
  for (const entry of entries) {
    if (tests.includes(entry.row) || markers.includes(entry)) continue
    const group = events && entry.row.same_event_group || entry.row.ref
    const copies = blocks.filter(block => block.groups.has(group))
    const timed = events && entry.row.is_all_day !== true && entry.row.has_meaningful_title !== false && entry.row.display_policy !== 'redacted'
    const equal = (timed ? blocks : copies).find(block => !differences(entry.row, block.entries[0]!.row).length)
    if (equal) { equal.entries.push(entry); equal.groups.add(group); continue }
    const first = copies[0]?.entries[0]
    if (first) entry.copyOf = 'Copy of ' + first.number + ' with another ' + differences(entry.row, first.row).join(', ') + '. The calendars disagree.'
    blocks.push({ entries: [entry], groups: new Set([group]) })
  }
  const shown = blocks.map(({ entries: list }) => {
    const [first] = list
    const title = heading(first!.row, first!.number)
    if (events) return [eventBlock(list, title, detail, handle), ...new Set(list
      // The context of the same title stands in this block already.
      .filter(entry => !(object(entry.row.preparation) && list.some(other => other !== entry && other.row.ref === (entry.row.preparation as Row).same_as)))
      .map(entry => eventContext(entry.row.preparation, preparation, zone, cite, ref => entries.find(other => other.row.ref === ref)?.number ?? handle(ref))))].filter(Boolean).join('\n')
    return taskBlock(first!.row, title, first!.number, handle)
  })
  const { returned_count: returned, examined_count: examined, has_more: more } = coverage
  const total = object(meta.coverage) ? meta.coverage : {}
  const counts = ['urgent_count', 'high_count', 'total_count'].flatMap(key =>
    typeof total[key] === 'number' ? [key.replace('_count', '') + ' ' + total[key]] : [])
  const notes = [meta.limitations, page.limitations].flat().filter((note): note is string => typeof note === 'string')
  // Such a page counts what was left when it began, which is no total.
  const resumed = notes.some(note => note.startsWith('This is a continued page'))
  return ['## ' + (events ? 'Calendar events' : 'Tasks'),
    // A calendar page counts itself and what follows it, so a later page never knows the total.
    [events ? returned + (returned === 1 ? ' entry' : ' entries') + ' on this page' : outOf(rows.length, typeof total.total_count === 'number' ? total.total_count : resumed || more === true && examined === rows.length ? undefined : examined) + ' matching entries on this page',
      resumed && typeof total.total_count !== 'number' && Number(examined) > rows.length && Number(examined) - rows.length + ' more left', ...counts, !events && taskStates(notes),
      more ? (events && typeof examined === 'number' && typeof returned === 'number' && examined > returned ? examined - returned + ' more follow' : 'more available') +
        ', repeat the same read with page next' : 'no further page',
      notes.some(note => note.startsWith(CALENDAR_GAP)) ? 'the stored copy was read, but it has a gap; absence unverified'
        : coverage.negative_claims_allowed === true ? 'the requested window was read completely' : 'absence unverified'].filter(Boolean).join(' · '),
    !events && rows.length > 1 && 'Status on this page: ' + [...rows.reduce((counts, row) => {
      const label = /^status (.*?)$/.exec(taskState(row, handle).split(' · ')[1] ?? '')?.[1] ?? 'unknown'
      return counts.set(label, (counts.get(label) ?? 0) + 1)
    }, new Map<string, number>())].map(([label, count]) => count + ' ' + label).join(', '),
    // What holds for every list of a kind is said with the first one of a turn.
    ...(events ? [...new Set(notes.filter(note => {
      // A detail says itself what was cut.
      if (!general.some(start => note.startsWith(start))) return true
      if (detail || cite?.stated?.has(note)) return false
      cite?.stated?.add(note)
      return true
    }).map(readerNote))]
      : once([...new Set(notes.map(note => taskNote(note, true)).filter(Boolean).map(readerNote)), ...(cite ? ['To open a task, copy its sign into record_ref, for example ' + JSON.stringify(entries[0]!.number) + '.'] : [])], cite)),
    // The sign as it stands: without a heading number it is a word and a number, and "[1]" would name another entry.
    events && cite && !detail && 'To open an entry, copy its sign into record_ref, for example ' + JSON.stringify(entries[0]!.number) + '. A handle such as Board 1 works the same way in its field.',
    ...shown,
    markers.length && markerLines(markers, handle),
    events && !detail && dayPlan(blocks, more === true),
    preparationNotes(preparation, zone, cite),
    tests.length && 'Test data, not the owner’s work: ' + tests.map(row =>
      literal(visibleTitle(row.title as string)) + ' ' + handle(row.ref as string) + ' (' + taskState(row, handle) + ')').join(', '),
  ].filter(Boolean).join('\n\n')
}
