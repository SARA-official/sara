// What stands about a subject beside its own record: mails, notes, knowledge and tasks. A calendar event is
// one subject, a person another. Every reader runs once for all subjects of a page, whatever their number,
// and the found entries are then shared out in memory.
import { sql, type Kysely } from 'kysely'
import { readInDatabaseTransaction } from '../../config/database-query-access'
import type { Database } from '../../config/database'
import { TASK_OPEN_STATUSES } from '../../config/workspaceTaskReadLimits'
import { readPreparationMails, type PreparationEvent, type PreparationMail, type PreparationMailbox } from '../../db/repositories/calendarPreparationMail'
import type { ReadAdapterResult } from './ReadAdapter'
import type { WorkspaceReadInput } from './ReadAdapterRegistry'
import { fold, placeOf } from './namedIn'
import { readKnowledgeOrigins, type KnowledgeOrigin } from './knowledgeOrigins'
import { toWorkspaceReadAdapterInput, type WorkspaceReadRequest } from './workspaceReadRequest'

type Row = Record<string, unknown>
type Page = ReadAdapterResult<Row>
export type ReadDomain = (input: WorkspaceReadInput) => Promise<Page>
export type ContextKind = 'mail' | 'note' | 'knowledge' | 'task'
/** What the executor cleared for this chat and run. A part that is not cleared is not read. */
export type ContextAccess = Partial<Record<ContextKind, true | string>>
export type ContextItem = { kind: ContextKind; record: Row }
/** `since` parts what is listed from what is only counted. */
export type Subject = Omit<PreparationEvent, 'after'> & {
  /** What is known for longer counts too: the best hits from before `since` are listed, not only counted. */
  known?: true
  /** Companies of its people. Only open tasks are looked up for them. */
  companies?: string[]
}
export type SubjectContext = {
  /** Newest first. */
  items: ContextItem[]
  /** Entries of the same time that are not listed, and entries from before it. Only counted. */
  more: Partial<Record<ContextKind | 'other_notice' | 'test_knowledge', number>>
  older?: Partial<Record<ContextKind | 'notice', number>>
  notices?: { count: number; newest: Row }
  /** The last mails from before `since`, newest first. Of a person only the last one they wrote. */
  earlier_mails?: Row[]
  /** Open tasks, the most urgent first. Beside an event only those that did not change since then: the changed
   * ones are among the items, also the ones that were closed. Of a person all open ones are here. */
  open_tasks?: { items: Row[]; more: number }
  /** From before `since`: the newest, then what was noted as open. Only for a subject that asks for them. */
  known?: ContextItem[]
  /** Knowledge that says a name of the subject and was not looked at: how many entries, and whether new ones can be among them. */
  unread_knowledge?: { count: number; new: boolean }
}

const shown = { mail: 3, note: 2, knowledge: 3, task: 3, open_task: 5 }
const isOpen = (task: Row) => (TASK_OPEN_STATUSES as readonly string[]).includes(text(task.status))
export const nameOf = (person: { name: string | null }) => (person.name ?? '').split('|')[0]!.trim()
export const text = (value: unknown) => typeof value === 'string' ? value : ''
// Knowledge states its instants as PostgreSQL prints them.
const moment = (value: unknown) => Number.isFinite(Date.parse(text(value))) ? new Date(text(value)).toISOString() : value

/** What names an event in a text: its title, a company the title names, or the full name of a person. */
const termsOf = (event: Subject) => [event.title, ...event.names, ...event.people.flatMap(person => [nameOf(person), ...person.known_as ?? []]).filter(name => /\S\s+\S/.test(name))]
const taskTermsOf = (event: Subject) => [...termsOf(event), ...event.companies ?? []]
type Found<T> = { entry: T; term: string }
/** Shares entries out to events by what names the event, and keeps the order of the reader. The term says which passage is meant. */
export function assign<T>(events: readonly Subject[], entries: readonly T[], read: (entry: T, term: string) => string, terms = termsOf): Map<string, Found<T>[]> {
  return new Map(events.map(event => [event.id, entries.flatMap(entry => {
    const term = terms(event).find(term => placeOf(read(entry, term), term) >= 0)
    return term === undefined ? [] : [{ entry, term }]
  })]))
}

const sentenceEnd = /[.!?;](?=\s)|\n/g
/** The part of a text around a position. It starts and ends with a sentence if one is near, otherwise with a word. */
export function passage(body: string, at: number, size: number): { text: string; cut: boolean } {
  const text = body.replace(/\s+/g, ' ').trim()
  if (text.length <= size) return { text, cut: false }
  const near = Math.max(0, Math.min(at, text.length - 1) - Math.floor(size / 2))
  let from = 0
  if (near > 0) {
    const sentences = [...text.slice(near, at).matchAll(sentenceEnd)]
    from = sentences.length ? near + sentences[0]!.index! + 1 : text.indexOf(' ', near)
    if (from < 0 || from > at) from = near
  }
  while (text[from] === ' ') from++
  if (text.length - from <= size) return { text: (from ? '… ' : '') + text.slice(from), cut: true }
  const window = text.slice(from, from + size)
  const last = [...window.matchAll(sentenceEnd)].at(-1)?.index ?? -1
  // The whole match has to stay in the passage, and a very short rest is no passage.
  const whole = last >= Math.max(size / 2, at - from + 1)
  return { text: (from ? '… ' : '') + (whole ? window.slice(0, last + 1) : window.slice(0, Math.max(1, window.lastIndexOf(' ')))) + ' …', cut: true }
}

/** The two statements that no adapter runs for us get what an adapter has: a read only transaction, a time limit
 * that also ends the statement in the database, and an end when the user stops. */
export async function limited<T>(db: Kysely<Database>, signal: AbortSignal | undefined, timeoutMs: number | undefined, work: (trx: Kysely<Database>) => Promise<T>): Promise<T> {
  signal?.throwIfAborted()
  const limit = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs)
  const end = signal && limit ? AbortSignal.any([signal, limit]) : signal ?? limit
  const running = readInDatabaseTransaction(db, async (trx, owned) => {
    if (owned && timeoutMs !== undefined) await sql`SELECT set_config('statement_timeout', ${String(timeoutMs)}, true)`.execute(trx)
    end?.throwIfAborted()
    return work(trx)
  }, 'read committed')
  return end ? untilEnd(running, end) : running
}

/** Waits for work that ends by itself, but no longer than the signal allows. */
export async function untilEnd<T>(running: Promise<T>, end: AbortSignal): Promise<T> {
  end.throwIfAborted()
  let stop: (() => void) | undefined
  try {
    return await Promise.race([running, new Promise<never>((_, reject) => { stop = () => reject(end.reason); end.addEventListener('abort', stop, { once: true }) })])
  } finally { if (stop) end.removeEventListener('abort', stop); running.catch(() => undefined) }
}

/** The readers of one page with their barriers. What failed, was incomplete or was not cleared is collected here. */
export function contextReaders(input: { tenantId: string; userId: string; signal?: AbortSignal; contextAccess?: ContextAccess }, read: ReadDomain) {
  const scope = { tenantId: input.tenantId, userId: input.userId }
  // Each part is the direct read of its domain: the same request, the same mapping, the same reader and its barriers.
  const ask = (workspace: WorkspaceReadRequest, server: object = {}) =>
    read({ ...toWorkspaceReadAdapterInput({ workspace, ...scope, signal: input.signal }), ...server } as WorkspaceReadInput)
  const closed: Partial<Record<ContextKind, string>> = {}
  for (const kind of ['mail', 'note', 'knowledge', 'task'] as const) {
    const access = input.contextAccess?.[kind]
    if (access !== true) closed[kind] = access ?? 'not cleared for this read'
  }
  const failed: ContextKind[] = []
  const partial: ContextKind[] = []
  const settle = async <T>(kind: ContextKind, work: Promise<T>, empty: T): Promise<T> => {
    try { return await work } catch (error) {
      if (input.signal?.aborted) throw error
      failed.push(kind)
      return empty
    }
  }
  const served = (kind: ContextKind, result: Page, counted = true) => {
    if (['deadline', 'timed_out'].includes(result.meta.read_outcome?.status ?? '')) failed.push(kind)
    else if (counted && (result.meta.coverage.has_more || result.meta.knowledge_view?.coverage === 'partial')) partial.push(kind)
    return result
  }
  const refs = new Set<string>()
  const keep = (kind: ContextKind, record: Row): ContextItem => { refs.add(text(record.ref)); return { kind, record } }
  return { scope, signal: input.signal, ask, closed, failed, partial, settle, served, refs, keep }
}

/** What all readers find is shared out to the subjects, by their names. In the chat the knowledge is looked up by these
 * names. Elsewhere each question is one knowledge search. */
export async function readSubjectContext(db: Kysely<Database>, events: readonly Subject[], questions: readonly string[],
  readers: ReturnType<typeof contextReaders>, timeoutMs?: number): Promise<Map<string, SubjectContext>> {
  const { scope, signal, ask, closed, partial, settle, served, keep } = readers
  const earliest = events.map(event => event.since).sort()[0]
  const noteTerms = [...new Set(events.flatMap(termsOf))]
  const [mail, notes, searches, open] = await Promise.all([
    closed.mail ? new Map<string, PreparationMailbox>()
      : settle('mail', limited(db, signal, timeoutMs, trx => readPreparationMails(trx, scope, events, shown.mail)), new Map<string, PreparationMailbox>()),
    events.length && !closed.note ? settle('note', ask({ domain: 'note', read_mode: 'search', answer_contract: 'list', count: 100, query: events[0]!.title },
      { anyOf: noteTerms }).then(result => served('note', result)), undefined) : undefined,
    events.length && !closed.knowledge ? Promise.all(questions.map(question => settle('knowledge', ask({ domain: 'knowledge', read_mode: 'search', answer_contract: 'research', count: 25, question }, { anyOf: noteTerms })
      .then(result => served('knowledge', result, !result.meta.knowledge_view?.named)), undefined))) : [],
    events.length && !closed.task ? settle('task', ask({ domain: 'task', read_mode: 'open_enumeration', answer_contract: 'list', count: 100 },
      { sourceDisclosure: true, closedSince: earliest, anyOf: [...new Set(events.flatMap(taskTermsOf))] }).then(result => served('task', result)), undefined) : undefined,
  ])
  const units = [...new Map(searches.flatMap(found => found?.records ?? []).map(row => [row.ref, row])).values()]
  const passages = (row: Row) => (row.matched_terms ?? {}) as Record<string, string>
  const found = {
    note: assign(events, notes?.records ?? [], (row, term) => text(row.title) + '\n' + text(passages(row)[term])),
    knowledge: assign(events, units, row => text(row.title) + '\n' + text(row.value)),
    task: assign(events, (open?.records ?? []).filter(row => row.is_test !== true), row => text(row.naming_text), taskTermsOf),
  }
  // Every name has a page of its own, the newest first. What is behind it is counted, and said to be new if it can be.
  const pages = new Map(searches.flatMap(found => found?.meta.knowledge_view?.named ?? []).map(page => [page.name, page]))
  const noted = new Set([...pages.values()].flatMap(page => page.open))
  const unread = new Map(events.map(event => {
    const own = [...new Set(termsOf(event))].flatMap(name => pages.get(name) ?? [])
    return [event.id, { count: own.reduce((sum, page) => sum + page.total - page.ids.length, 0),
      new: own.some(page => page.reaches !== null && Date.parse(page.reaches) > Date.parse(event.since)) }]
  }))
  if ([...unread.values()].some(rest => rest.new)) partial.push('knowledge')
  // The search names no origin. Without one an entry cannot be shown truthfully, so a failed check counts as an unfinished search.
  const unitId = (row: Row) => text(row.ref).slice('atomic_unit:'.length).toLowerCase()
  const wanted = [...found.knowledge.values()].flat().map(({ entry }) => unitId(entry))
  const origins: Map<string, KnowledgeOrigin> = wanted.length
    ? await settle('knowledge', limited(db, signal, timeoutMs, trx => readKnowledgeOrigins(trx, scope, wanted)), new Map<string, KnowledgeOrigin>()) : new Map()
  const testKnowledge = new Map([...found.knowledge].map(([id, entries]) => [id, entries.filter(({ entry }) => origins.get(unitId(entry))?.test).length]))
  for (const [id, entries] of found.knowledge) found.knowledge.set(id, entries.filter(({ entry }) => origins.get(unitId(entry))?.test === false))
  const time = { note: 'updated_at', knowledge: 'observed_at', task: 'updated_at' } as const
  const around = (body: string, term: string) => passage(body, Math.max(0, placeOf(body.replace(/\s+/g, ' ').trim(), term)), 240)
  // One line per entry needs the passage that is meant, not the whole record. The entry itself opens by its number.
  const short = {
    mail: (row: PreparationMail): Row => { const { text: preview, cut } = passage(row.preview ?? '', 0, 160)
      return { ref: 'email_message:' + row.id, subject: row.subject, from_name: row.from_name, from_email_norm: row.from_email_norm,
        received_at: new Date(row.at).toISOString(), preview: preview || null, preview_cut: cut || row.preview_cut } },
    note: ({ entry: row, term }: Found<Row>): Row => ({ ref: row.ref, title: row.title, updated_at: row.updated_at,
      source_excerpt: around(passages(row)[term] ?? text(row.source_excerpt), term).text, source_excerpt_is_full_body: false }),
    knowledge: ({ entry: row, term }: Found<Row>): Row => { const { text: value, cut } = around(text(row.value), term)
      return { ref: row.ref, title: row.title, observed_at: moment(row.observed_at), value, value_cut: cut,
        ...(noted.has(unitId(row)) ? { noted_open: true } : {}), ...(origins.get(unitId(row))?.saraNote ? { kind: 'chat_note' } : {}) } },
    task: ({ entry: { naming_text: _, ...row } }: Found<Row>): Row => row,
  }
  return new Map(events.map(event => {
    const box = mail.get(event.id)
    const items = (box?.mails ?? []).map(row => keep('mail', short.mail(row)))
    const known: ContextItem[] = []
    const earlier = (box?.before ?? []).map(({ preview: _, ...row }) => keep('mail', short.mail({ ...row, preview: null, preview_cut: false })).record)
    let tasks: SubjectContext['open_tasks']
    const more: SubjectContext['more'] = { mail: (box?.total ?? 0) - items.length, other_notice: box?.other_notices ?? 0,
      test_knowledge: testKnowledge.get(event.id) ?? 0 }
    const older: SubjectContext['older'] = { mail: (box?.older ?? 0) - earlier.length, notice: box?.older_notices ?? 0 }
    for (const kind of ['note', 'knowledge', 'task'] as const) {
      const all = found[kind].get(event.id) ?? []
      const at = ({ entry }: Found<Row>) => Date.parse(text(entry[time[kind]])) || 0
      const fresh = all.filter(item => at(item) > Date.parse(event.since) && !(kind === 'task' && event.person && isOpen(item.entry))).sort((a, b) => at(b) - at(a))
      items.push(...fresh.slice(0, shown[kind]).map(item => keep(kind, short[kind](item))))
      more[kind] = Math.max(0, fresh.length - shown[kind])
      if (kind === 'task') {
        const rest = all.filter(item => !fresh.includes(item) && isOpen(item.entry))
        if (open) tasks = { items: rest.slice(0, shown.open_task).map(item => keep(kind, short.task(item)).record), more: Math.max(0, rest.length - shown.open_task) }
      } else older[kind] = all.length - fresh.length
      if (kind !== 'knowledge' || !event.known) continue
      const before = all.filter(item => !fresh.includes(item)).sort((a, b) => at(b) - at(a)), newest = before.slice(0, shown.knowledge)
      const openBefore = before.filter(item => !newest.includes(item) && noted.has(unitId(item.entry))).slice(0, shown.knowledge)
      known.push(...[...newest, ...openBefore].map(item => keep(kind, short.knowledge(item))))
      older.knowledge = all.length - fresh.length - known.length
    }
    return [event.id, { items, more, older,
      ...(box?.notice ? { notices: { count: box.notices, newest: keep('mail', short.mail(box.notice)).record } } : {}),
      ...(earlier.length ? { earlier_mails: earlier } : {}), ...(tasks ? { open_tasks: tasks } : {}), ...(event.known ? { known } : {}),
      ...(unread.get(event.id)!.count ? { unread_knowledge: unread.get(event.id)! } : {}) }]
  }))
}
