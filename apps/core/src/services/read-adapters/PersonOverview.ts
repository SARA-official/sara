// What is open with one person and what is new since the user was last in touch with them, for contact
// read_mode="open_and_new". Every part comes from the reader that owns it, all of them in one step.
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { readLastContact } from '../../db/repositories/personContact'
import { CALENDAR_GAP } from '../processCatalogCalendarSync'
import type { EmailRetrievalGatewayService } from '../retrieval/EmailRetrievalGatewayService'
import type { ContactWorkspaceReadInput } from './ContactReadAdapter'
import { buildReadAdapterResult, type ReadAdapterResult, ReadAdapterRequestError } from './ReadAdapter'
import { contextReaders, limited, type ReadDomain, readSubjectContext, type SubjectContext, text, untilEnd } from './subjectContext'
import type { WorkspaceReadRequest } from './workspaceReadRequest'

type Row = Record<string, unknown>
type Page = ReadAdapterResult<Row>
type Mail = Pick<EmailRetrievalGatewayService, 'resolveEmailIdentities' | 'participantOpenThreads'>
/** `more` entries of the same kind are not listed. `at_least` when the reader itself had more than it returned. */
type OpenPart = { items: Row[]; more: number; at_least?: true }
export type PersonOverview = {
  as_of: string
  /** Everything here was searched with these. */
  addresses: string[]
  /** The later of the user's last mail to the person and the end of their last appointment. */
  last_contact: { at: string; by: 'mail' | 'appointment'; record: Row } | null
  open: { mails?: OpenPart & { /** Not listed, without a reply, but nothing says whether one is expected. */ unclear: number
    /** Without a reply, and none is expected: information, answered another way or past. */ settled?: number
    /** Older mails of the person that were not looked at in the time of this read. */ unchecked?: number }; tasks?: OpenPart; appointments?: OpenPart }
  recent: SubjectContext & { /** New mails that already stand under the open ones. */ under_open: number }
  /** Parts that did not finish, and parts this chat or run may not read, with the reason. */
  failed: string[]
  partial: string[]
  closed: Record<string, string>
  /** What the mail reader left out of this person, such as senders of the same name with an unknown address. */
  mail_notes?: string[]
  /** What the calendar copy is missing. */
  calendar_gaps?: string[]
}

const listed = { mails: 5, appointments: 3 }
const part = (rows: Row[], size: number, atLeast: boolean): OpenPart =>
  ({ items: rows.slice(0, size), more: Math.max(0, rows.length - size), ...(atLeast ? { at_least: true as const } : {}) })

export async function readPersonOverview(db: Kysely<Database>, mail: Mail, input: ContactWorkspaceReadInput, read: ReadDomain, timeoutMs?: number): Promise<Page> {
  const given = [input.name, input.email, input.recordRef].filter(value => value !== undefined)
  if (given.length !== 1) throw new ReadAdapterRequestError('invalid_request',
    'workspace_read contact read_mode=open_and_new names one person: name, email or record_ref (person:<uuid>), exactly one of them.')
  const readers = contextReaders(input, read)
  const { scope, ask, closed, failed, partial } = readers
  const limit = () => {
    const ends = [input.signal, timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs)].filter(signal => signal !== undefined)
    return ends.length ? AbortSignal.any(ends) : undefined
  }
  const timed = <T>(work: (signal?: AbortSignal) => Promise<T>) => { const end = limit(), running = work(end); return end ? untilEnd(running, end) : running }
  const contact = (request: Row) => ask({ domain: 'contact', answer_contract: 'list', ...request } as WorkspaceReadRequest)

  // Who is meant. An address without a contact is a person too, and a name can be known from mail alone.
  const found = input.recordRef ? await contact({ read_mode: 'detail', record_ref: input.recordRef })
    : await contact(input.email ? { read_mode: 'by_email', email: input.email } : { read_mode: 'list', name: input.name })
  let person = found.records.length === 1 && text(found.records[0]!.ref).startsWith('person:') &&
    (input.recordRef || input.email || found.meta.answerability.resolution?.outcome === 'unambiguous') ? found.records[0]! : undefined
  const recorded = (row: Row | undefined) => Array.isArray(row?.emails) ? row.emails.map(text).filter(Boolean) : []
  let addresses = recorded(person)
  const lost: string[] = []
  const settle = async <T>(key: string, work: () => Promise<T>): Promise<T | undefined> => {
    try { return await work() } catch (error) {
      if (input.signal?.aborted) throw error
      lost.push(key)
      return undefined
    }
  }
  // The mail reader knows which addresses belong to a person, from the contact and from trusted links. Where no mail
  // may be read, the contact alone decides.
  if (!closed.mail) {
    const selector = person ? { person_ref: text(person.ref) } : input.email ? { email: input.email } : { name: input.name! }
    const resolve = () => timed(signal => mail.resolveEmailIdentities({ tenantId: scope.tenantId, mailboxScope: { kind: 'owner', userId: scope.userId }, participants: [selector], signal }))
    const who = addresses.length ? await settle('further_addresses', resolve) : await resolve()
    if (who?.outcome === 'ambiguous' && !person) return candidates(input, who.alternatives.map(({ person_ref, email, display_name }) =>
      ({ ...(person_ref ? { ref: person_ref } : {}), display_name, ...(email ? { email } : {}) })), who.alternatives_count)
    if (who?.outcome === 'unambiguous') {
      const ref = who.per_selector[0]?.person_ref
      if (!person) person = ref ? (await contact({ read_mode: 'detail', record_ref: ref })).records[0] : { display_name: input.name ?? input.email }
      addresses = who.addresses
    }
  }
  // Nobody, or several with this name: the contact read already says so and lists them.
  if (!person) return found
  addresses = [...new Set(addresses.map(address => address.trim().toLowerCase()).filter(Boolean))]
  const name = text(person.display_name).trim() || addresses[0]!, ref = text(person.ref)
  const known = addresses.length > 0
  // Only what the person wrote can await the user.
  const participants = [{ ...(ref ? { person_ref: ref } : { email: addresses[0]! }), role: 'sender' as const }]
  const openMails = async () => {
    // A thread without a stored judgment is judged now, newest first, for half of the time. The rest is counted as unclear,
    // so that a first look at a busy person does not lose all of them to the time limit.
    const judgeUntil = timeoutMs === undefined ? undefined : Date.now() + timeoutMs / 2
    const page = await timed(signal => mail.participantOpenThreads({ ...scope, participants, direction: 'inbound', signal, ...(judgeUntil ? { judgeUntil } : {}) }))
    // Groups below 4 await the user, 4 is unclear, above it nothing is due. An unclear mail stands at its place in time:
    // a new one behind older open ones, only as a number, read as if it did not exist.
    const due = page.threads.filter(thread => thread.rank_group <= 4)
      .sort((a, b) => (b.effective_at ?? '').localeCompare(a.effective_at ?? '') || a.rank_group - b.rank_group)
    const rows = due.slice(0, listed.mails).map(thread => ({ ref: thread.ref, subject: thread.subject,
      from_name: thread.from.name, from_email_norm: thread.from.email, received_at: thread.effective_at, preview: thread.snippet, preview_cut: thread.snippet.length >= 120,
      ...(thread.rank_group === 4 ? { unclear: true } : thread.open_judgment ? { open_kind: thread.open_judgment.kind, ...(thread.open_judgment.urgent ? { urgent: true } : {}),
        ...(thread.open_judgment.has_deadline ? { has_deadline: true } : {}) } : {}) }))
    const rest = due.slice(listed.mails), unclear = rest.filter(thread => thread.rank_group === 4).length
    return { items: rows, more: rest.length - unclear, unclear, settled: page.threads.length - due.length,
      ...(page.coverage.has_more ? { at_least: true as const, unchecked: page.coverage.source_total - page.coverage.examined_count } : {}), notes: page.resolution.limitations }
  }
  const appointments = async () => {
    const page = await ask({ domain: 'calendar', read_mode: 'next', answer_contract: 'list', count: 50 }, { participantEmails: addresses, contextAccess: input.contextAccess })
    if (page.meta.read_outcome) throw new Error('PERSON_APPOINTMENTS_UNFINISHED')
    // Copies of one event in several calendars are one appointment.
    const events = [...new Map(page.records.map(row => [row.same_event_group || row.ref, row])).values()]
    return { listed: part(events.map(({ ref, title, starts_at, ends_at, status }) => ({ ref, title, starts_at, ends_at, status })), listed.appointments, page.meta.coverage.has_more),
      gaps: page.meta.limitations.filter(note => note.startsWith(CALENDAR_GAP)) }
  }
  // What came in counts from the last time the user was in touch: his last mail to the person or the last time they met.
  const contacted = async () => {
    const found = known ? await settle('last_contact', () => limited(db, input.signal, timeoutMs, trx => readLastContact(trx, scope, addresses, !closed.mail))) : undefined
    const last = found ? { at: found.at, by: found.by, record: (found.by === 'mail' ? { ref: found.ref, subject: found.title, sent_at: found.at }
      : { ref: found.ref, title: found.title, ends_at: found.at }) as Row } : null
    const context = await readSubjectContext(db, [{ id: ref.slice('person:'.length) || '00000000-0000-0000-0000-000000000000', title: name, person: true, names: [],
      people: addresses.map(address => ({ address, name: null })), since: last?.at ?? new Date(0).toISOString(), known: true }],
    ['Offene Punkte, Zusagen und Neues zu: ' + name], readers, timeoutMs)
    return { last, context: [...context.values()][0]! }
  }
  const [mails, events, { last, context: { open_tasks: open, ...context } }] = await Promise.all([
    closed.mail || !known ? undefined : settle('open_mails', openMails),
    known ? settle('appointments', appointments) : undefined, contacted(),
  ])
  // The search that serves every subject finds the open tasks, too: by the name, and through it by the linked contact.
  const tasks: OpenPart | undefined = open && { ...open, ...(partial.includes('task') ? { at_least: true as const } : {}) }
  const openRefs = new Set(mails?.items.map(row => row.ref))
  const items = context.items.filter(item => !openRefs.has(text(item.record.ref)))
  const overview: PersonOverview = { as_of: new Date().toISOString(), addresses, last_contact: last,
    open: { ...(mails ? { mails: { items: mails.items, more: mails.more, unclear: mails.unclear, settled: mails.settled, ...(mails.at_least ? { at_least: true as const, unchecked: mails.unchecked } : {}) } } : {}), ...(tasks ? { tasks } : {}), ...(events ? { appointments: events.listed } : {}) },
    recent: { ...context, items, under_open: context.items.length - items.length },
    failed: [...new Set([...failed, ...lost])], partial: [...new Set(partial)], closed, ...(mails?.notes.length ? { mail_notes: mails.notes } : {}), ...(events?.gaps.length ? { calendar_gaps: events.gaps } : {}) }
  const shown = [...[mails, tasks, events?.listed].flatMap(list => list?.items ?? []).map(row => text(row.ref)), text(last?.record.ref), ...readers.refs]
  return buildReadAdapterResult({ records: [{ ...person, overview }], sourceRefs: [...new Set([ref, ...shown])].filter(Boolean), examinedCount: 1, hasMore: false,
    ...(overview.failed.length || overview.partial.length || Object.keys(overview.closed).length ||
      overview.calendar_gaps?.length || overview.mail_notes?.length ? { derivedViewCurrent: false } : {}),
    predicateExhausted: !overview.failed.length, negativeClaimsAllowed: false, limitations: [], authority: found.meta.authority, queryShape: 'contact.open_and_new',
    answerContract: input.answerContract, continuation: { supported: false, token: null } })
}

/** Several people carry the name in mail headers or in the contacts. The choice belongs to the user. */
function candidates(input: ContactWorkspaceReadInput, records: Row[], total: number): Page {
  return buildReadAdapterResult({ records, sourceRefs: records.map(row => text(row.ref)).filter(Boolean), examinedCount: total, hasMore: total > records.length,
    predicateExhausted: total <= records.length, negativeClaimsAllowed: false, queryShape: 'contact.list', answerContract: input.answerContract,
    limitations: [`This name matched ${total} people and this read picked none of them. Repeat it with the record_ref or the email of the one that is meant.`],
    authority: { entity: 'person', source_of_truth: 'canonical-contact-read-gateway', tenant_scoped: true, read_path: 'canonical_domain_service' },
    continuation: { supported: false, token: null } })
}
