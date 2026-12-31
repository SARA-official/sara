// Context beside calendar events for filters.intent="preparation". Every reader runs once for the
// whole page, whatever the number of events. The found entries are then shared out in memory.
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { type ClosedEvent, readPreparationEvents, type PreparationEvent } from '../../db/repositories/calendarPreparationMail'
import { readKnownPeople } from '../../db/repositories/personContact'
import { fold } from './namedIn'
import type { ReadAdapterResult } from './ReadAdapter'
import type { CalendarWorkspaceReadInput } from './CalendarReadAdapter'
import { type ContextItem, type ContextKind, contextReaders, limited, nameOf, type ReadDomain, readSubjectContext, type SubjectContext, text } from './subjectContext'

export { assign, passage } from './subjectContext'

type Row = Record<string, unknown>
type Page = ReadAdapterResult<Row>
export type PreparationItem = ContextItem
export type EventPreparation = SubjectContext & {
  status: 'searched' | 'not_searched' | 'same_title'
  /** Why it was not searched. */
  reason?: ClosedEvent['closed']
  /** The entries came in after this moment: the end of the last event of the series, or the invitation. */
  since?: string
  after?: 'last' | 'invitation'
  /** Another event of this page with the same title carries the entries. */
  same_as?: string
}
/** `failed` readers did not finish. `partial` readers have more matches than they returned. */
export type PagePreparation = { failed: ContextKind[]; partial: ContextKind[]; due_tasks: Row[]; due_tasks_more: boolean
  /** Test data among the due tasks, only counted. */
  test_tasks: number
  /** What this chat or run may not read, and why. It was not searched. */
  closed?: Partial<Record<ContextKind, string>> }

// Copies and sort values of the calendar reader that no view prints. Without them and without empty
// fields a full page of events and its context stay one stored result.
const unprinted = new Set(['has_meaningful_title', 'time_label', 'weekday_timezone', 'end_weekday', 'days_from_now', 'calendar_weight',
  'semantic_inherited', 'preparation_status', 'detail_reason', 'safe_to_answer_from_overview', 'semantic_source', 'display_policy', 'series_refresh_state'])
const empty = (value: unknown) => value === null || value === undefined || Array.isArray(value) && !value.length
export const leanEvent = (row: Row): Row => Object.fromEntries(Object.entries(row).filter(([key, value]) => !unprinted.has(key) && !empty(value))
  .map(([key, value]) => [key, key === 'attendees' && Array.isArray(value)
    ? value.map(who => who && typeof who === 'object' ? Object.fromEntries(Object.entries(who).filter(([, part]) => !empty(part))) : who) : value]))

const eventId = /^calendar_event:([0-9a-f-]{36})$/i

export async function prepareCalendarPage(
  db: Kysely<Database>, page: Page, input: CalendarWorkspaceReadInput, read: ReadDomain, timeoutMs?: number,
): Promise<Page> {
  if (input.filters?.intent !== 'preparation' || (input.readMode !== 'range' && input.readMode !== 'next') || !page.records.length) return page
  const scope = { tenantId: input.tenantId, userId: input.userId }
  const idOf = (row: Row) => eventId.exec(text(row.ref))?.[1]?.toLowerCase()
  // Copies of one event share their context. The first entry of the group carries it.
  const groups = new Map<unknown, Row[]>()
  for (const row of page.records) if (idOf(row)) groups.set(row.same_event_group || row.ref, [...groups.get(row.same_event_group || row.ref) ?? [], row])
  const own = new Set(page.records.flatMap(row => Array.isArray(row.attendees) ? row.attendees as Row[] : [])
    .filter(who => who.is_own_address === true).map(who => text(who.email).trim().toLowerCase()))
  type Open = PreparationEvent & { companies: string[] }
  let allowed: (Open | ClosedEvent)[]
  try {
    allowed = await limited(db, input.signal, timeoutMs, async trx => {
      const stored = await readPreparationEvents(trx, scope, [...groups.values()].map(rows => rows.map(row => idOf(row)!)), own)
      // The calendar often holds only the address of a person. Tasks and notes name them.
      const known = await readKnownPeople(trx, scope, [...new Set(stored.flatMap(event => 'closed' in event ? [] : event.people.map(person => person.address)))])
      return stored.map(event => 'closed' in event ? event : { ...event, people: event.people.map(person => ({ ...person, known_as: known.get(person.address)?.names ?? [] })),
        companies: [...new Set(event.people.flatMap(person => known.get(person.address)?.companies ?? []))] })
    })
  } catch (error) {
    if (input.signal?.aborted) throw error
    // The events were read. Without this check no search may start, so the context is missing and the page says so.
    const preparation: PagePreparation = { failed: ['mail', 'note', 'knowledge', 'task'], partial: [], due_tasks: [], due_tasks_more: false, test_tasks: 0 }
    return { ...page, records: page.records.map(leanEvent), meta: { ...page.meta, preparation } as Page['meta'] }
  }
  const eventOf = new Map([...groups.values()].map((rows, index) => [rows[0]!, allowed[index]]))
  const candidates = allowed.filter((event): event is Open => !('closed' in event))
  // Separate series with one title ask the same question once.
  const byTitle = new Map<string, Open>()
  for (const event of candidates) {
    const known = byTitle.get(fold(event.title))
    if (!known) byTitle.set(fold(event.title), { ...event, people: [...event.people] })
    else {
      for (const person of event.people) if (!known.people.some(item => item.address === person.address)) known.people.push(person)
      known.companies = [...new Set([...known.companies, ...event.companies])]
    }
  }
  const events = [...byTitle.values()]
  const readers = contextReaders(input, read)
  const starts = page.records.map(row => text(row.starts_at)).filter(Boolean).sort()
  const window = input.timeRange ?? { start: starts[0]!, end: starts.at(-1)! }
  // Events that are only known by their title get a question of their own, so that they take nothing from the ones with people.
  const questions = [events.filter(event => event.people.length), events.filter(event => !event.people.length)].filter(part => part.length).map(part =>
    'Offene Punkte und Vorbereitung zu: ' + part.map(event =>
      [event.title, ...(event.people.length < 4 ? event.people.map(person => nameOf(person) || person.known_as?.[0]) : [])].filter(Boolean).join(', ')).join('; '))
  const [found, tasks] = await Promise.all([
    readSubjectContext(db, events, questions, readers, timeoutMs),
    // This form of the task read also leaves out what AI may not use. The plain list does not check that yet.
    readers.closed.task ? undefined : readers.settle('task', readers.ask({ domain: 'task', read_mode: 'due_scan', answer_contract: 'list', count: 50,
      due_range: { direction: 'window', from: window.start, to: window.end } }, { sourceDisclosure: true }).then(result => readers.served('task', result, false)), undefined),
  ])
  const contexts = new Map(events.map(event => [fold(event.title),
    { status: 'searched', since: event.since, after: event.after, ...found.get(event.id)! } satisfies EventPreparation]))
  const carriers = new Map<string, Row>()
  for (const [row, event] of eventOf) if (event && !('closed' in event) && !carriers.has(fold(event.title))) carriers.set(fold(event.title), row)
  const records = page.records.map(row => {
    const lean = leanEvent(row)
    // A holiday or another day without people is no appointment that could be prepared.
    if (!eventOf.has(row) || row.is_all_day === true && !row.attendee_count) return lean
    const event = eventOf.get(row)!
    if ('closed' in event) return { ...lean, preparation: { status: 'not_searched', reason: event.closed, items: [], more: {} } satisfies EventPreparation }
    const carrier = carriers.get(fold(event.title))!
    if (carrier !== row) return { ...lean, preparation: { status: 'same_title', same_as: text(carrier.ref), items: [], more: {} } satisfies EventPreparation }
    return { ...lean, preparation: contexts.get(fold(event.title))! }
  })
  const due = (tasks?.records ?? []).filter(row => row.is_test !== true)
  for (const row of due) readers.keep('task', row)
  const { failed, partial, closed, refs } = readers
  const preparation: PagePreparation = { failed, partial, due_tasks: due, test_tasks: (tasks?.records.length ?? 0) - due.length, due_tasks_more: tasks?.meta.coverage.has_more === true,
    ...(Object.keys(closed).length ? { closed } : {}) }
  return { ...page, records, meta: { ...page.meta, source_refs: [...new Set([...page.meta.source_refs, ...refs])].filter(Boolean), preparation } as Page['meta'] }
}
