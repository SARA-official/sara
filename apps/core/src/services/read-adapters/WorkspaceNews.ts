// Everything that is new in a period, on one page: current_state read_mode="changes_digest" without stores. Every area counts all
// it has and lists what matters most. What is only counted keeps its number and the read that shows it.
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { readCalendarSyncGaps } from '../calendarSyncGaps'
import { countTasksClosedToAi } from '../../db/repositories/objectRef'
import { type CalendarNewsRow, type MailNewsRow, type NewsScope, readCalendarNews, readPeopleNews, readTaskNews, type TaskNewsRow } from '../../db/repositories/workspaceNews'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import type { ChatNewsRow, ChatReadGatewayService } from '../retrieval/ChatReadGatewayService'
import type { EmailRetrievalGatewayService, MailboxGap } from '../retrieval/EmailRetrievalGatewayService'
import { loadOpenTaskHumanQuestions } from '../TaskWaitRecipient'
import type { CurrentStateWorkspaceReadInput } from './CurrentStateReadAdapter'
import type { DocumentWorkspaceReadInput } from './DocumentReadAdapter'
import type { KnowledgeAtomicReadGateway } from './KnowledgeAtomicReadGateway'
import { readKnowledgeOrigins, type KnowledgeOrigin } from './knowledgeOrigins'
import { changeWindow, changeWindowNote, type ChangeTiming } from './changeWindow'
import { buildReadAdapterResult, type ReadAdapterResult } from './ReadAdapter'
import { contextReaders, limited, passage, type ReadDomain, text, untilEnd } from './subjectContext'
import { notReadyIn } from './WorkspaceDocumentReadGateway'
import type { WorkspaceReadRequest } from './workspaceReadRequest'

type Row = Record<string, unknown>
type Page = ReadAdapterResult<Row>
export type NewsInput = Extract<CurrentStateWorkspaceReadInput, { readMode: 'changes_digest' }>
/** `total` entries exist, the first ones are listed. */
export type NewsList = { items: Row[]; total: number }
export type BoardNews = NewsList & { name: string | null; fresh: number; changed: number; closed: Record<string, number>; /** Still open and not listed, by priority. */ open_more: Record<string, number>
  proposals: number; fresh_proposals: number }
export type WorkspaceNews = {
  window: { from: string; to: string }
  as_of: string
  timing?: ChangeTiming
  mail?: { received: number; sent: number; own: NewsList; /** Bulk and automatic mail, one entry for each sender with their newest mail. */ bulk: NewsList & { mails: number }; mailboxes: number; gaps: MailboxGap[] }
  appointments?: NewsList & { fresh: number; gaps?: string[] }
  tasks?: { total: number; boards: BoardNews[]; development: number; test: number; closed_to_ai: number }
  knowledge?: NewsList & { test: number; /** Among the newest ones: no longer in force, so their words are not shown. */ withdrawn: number; /** Named by the count, but their sources could not be read. */ unchecked: number }
  chats?: NewsList & { test: number }
  files?: NewsList & { /** Not processed yet, so in no list by default. */ unready: number; at_least?: true }
  notes?: NewsList; thoughts?: NewsList; background_texts?: number
  people?: NewsList
  /** Areas that did not finish, and areas this chat or run may not read, with the reason. */
  failed: string[]
  closed: Record<string, string>
}

/** Decided by the owner on 2026-12-25: five tasks of each board, the rest as a number. */
const TASKS_OF_A_BOARD = 5
/** The exact reader opens at most this many entries at once. */
const KNOWLEDGE_ENTRIES = 25
const iso = (value: unknown) => value == null ? null : new Date(value as string).toISOString()

const mailRow = (row: MailNewsRow): Row => ({ ref: 'email_message:' + row.id, subject: row.subject, from_name: row.from_name, from_email_norm: row.from_email_norm, received_at: iso(row.at),
  preview: row.preview || null, preview_cut: row.preview_cut, ...(row.weighty ? { important: true } : {}), ...(row.fraud ? { fraud: true } : {}), ...(row.bulk ? { bulk: true } : {}), ...(row.receipt ? { receipt: row.receipt } : {}), ...(row.pdf ? { pdf: true } : {}) })

function mailNews(rows: MailNewsRow[]) {
  // A receipt says something to the user, also when a machine sent it. What the mail filter sorted out never stands alone.
  const alone = (row: MailNewsRow) => !row.filtered && (!row.bulk || row.receipt !== null || row.pdf || row.weighty)
  const own = rows.filter(alone).map(mailRow), rest = rows.filter(row => !alone(row)), senders = new Map<string, MailNewsRow[]>()
  for (const row of rest) senders.set(row.from_email_norm ?? row.from_name ?? '', [...senders.get(row.from_email_norm ?? row.from_name ?? '') ?? [], row])
  const bulk = [...senders.values()].map(mails => ({ ...mailRow(mails[0]!), preview: null, mails: mails.length }))
  return { received: rows.length, own: { items: own, total: own.length }, bulk: { items: bulk, total: bulk.length, mails: rest.length } }
}

const appointmentRow = (row: CalendarNewsRow): Row => ({ ref: 'calendar_event:' + row.id, ...(row.closed ? { is_private: true } : { title: row.title, calendar: row.calendar }), starts_at: row.is_all_day ? null : iso(row.start),
  ...(row.is_all_day ? { day: row.day } : {}), status: row.status, fresh: row.fresh, changed_at: iso(row.changed_at), dates: row.dates })

const urgency = ['urgent', 'high', 'medium', 'low']
function boardNews(rows: TaskNewsRow[], questions: ReadonlyMap<string, string>): BoardNews[] {
  const boards = new Map<string | null, TaskNewsRow[]>()
  for (const row of rows) boards.set(row.place, [...boards.get(row.place) ?? [], row])
  const count = (of: TaskNewsRow[], key: (row: TaskNewsRow) => string) => of.reduce<Record<string, number>>((all, row) => ({ ...all, [key(row)]: (all[key(row)] ?? 0) + 1 }), {})
  return [...boards].map(([name, all]) => {
    const tasks = all.filter(row => !row.proposal), proposals = all.filter(row => row.proposal)
    const waits = (row: TaskNewsRow) => questions.has(row.id) ? 'question' : row.waits
    // What waits for the user comes first, then what is still open, by priority and by the last change.
    const sorted = [...tasks].sort((a, b) => Number(!waits(a)) - Number(!waits(b)) || Number(a.closed) - Number(b.closed) || urgency.indexOf(a.priority) - urgency.indexOf(b.priority))
    const listed = sorted.slice(0, TASKS_OF_A_BOARD), rest = sorted.slice(TASKS_OF_A_BOARD)
    return { name, total: tasks.length, fresh: tasks.filter(row => row.fresh && !row.closed).length, changed: tasks.filter(row => !row.fresh && !row.closed).length,
      closed: count(tasks.filter(row => row.closed), row => row.outcome ?? row.status), open_more: count(rest.filter(row => !row.closed), row => row.priority),
      proposals: proposals.length, fresh_proposals: proposals.filter(row => row.fresh).length,
      items: listed.map(row => ({ ref: 'task:' + row.id, title: row.title, number: row.number, state: row.closed ? row.outcome ?? row.status : row.fresh ? 'new' : 'changed', priority: row.priority,
        due_date: iso(row.due_date), changed_at: iso(row.changed_at), ...(waits(row) ? { waits: waits(row) } : {}), ...(questions.has(row.id) ? { question: questions.get(row.id) } : {}) })) }
  }).sort((a, b) => b.total + b.proposals - a.total - a.proposals)
}

const valueText = (value: unknown): string => typeof value === 'string' ? value : value && typeof value === 'object' && 'value' in value ? valueText(value.value) : value == null ? '' : JSON.stringify(value)
const sourceWords: Record<string, string> = { email: 'mail', chat: 'chat', document: 'file', note: 'note', calendar: 'appointment', task: 'task' }

export async function readWorkspaceNews(db: Kysely<Database>, readers: { mail: Pick<EmailRetrievalGatewayService, 'periodNews'>; chat: Pick<ChatReadGatewayService, 'periodNews'>
  knowledge: Pick<KnowledgeAtomicReadGateway, 'read'> }, input: NewsInput, read: ReadDomain, timeoutMs?: number): Promise<Page> {
  const { ask, closed } = contextReaders(input, read)
  const scope: NewsScope = { tenantId: input.tenantId, userId: input.userId, ...input.dateRange }
  const user = { tenantId: input.tenantId, userId: input.userId }
  const date_range = input.dateRange, as_of = new Date().toISOString(), failed: string[] = []
  const settle = async <T>(area: string, work: () => Promise<T>): Promise<T | undefined> => {
    try { return await work() } catch (error) {
      if (input.signal?.aborted) throw error
      failed.push(area)
      return undefined
    }
  }
  const query = <T>(work: (trx: Kysely<Database>) => Promise<T>) => limited(db, input.signal, timeoutMs, work)
  const timed = <T>(work: (signal?: AbortSignal) => Promise<T>) => {
    const ends = [input.signal, timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs)].filter(signal => signal !== undefined)
    const end = ends.length ? AbortSignal.any(ends) : undefined
    return end ? untilEnd(work(end), end) : work()
  }
  /** A small store through its own list of changes: the first entries and the number of all. */
  const store = async (name: 'notes' | 'topics' | 'background_texts', count: number): Promise<NewsList> => {
    const page = await ask({ domain: 'current_state', read_mode: 'changes', answer_contract: 'list', stores: [name], date_range, count } as WorkspaceReadRequest)
    const state = (page.meta as unknown as { stores?: Record<string, { status?: string; reason_code?: string; total_count?: number | null }> }).stores?.[name]
    if (state?.status !== 'available' || typeof state.total_count !== 'number') throw new Error(state?.reason_code ?? 'NEWS_STORE_UNFINISHED')
    return { total: state.total_count, items: page.records.map(row => ({ ref: text((row.read as Row).record_ref), title: row.title, changed_at: row.changed_at })) }
  }
  const ownThoughts = () => store('topics', 25).catch(error => {
    if ((error as Error).message !== 'CHANGE_TOPICS_PRIVATE') throw error
    return void Object.assign(closed, { thoughts: 'they are private, and others can read this chat' })
  })
  const knowledge = async () => {
    const window = await timed(signal => readers.knowledge.read({ ...user, section: 'recent_changes', signal, recentChanges: { ...date_range, exclusiveEnd: true, census: true } }))
    const ids = window?.changesPage?.window_ids
    if (!ids) throw new Error('NEWS_KNOWLEDGE_UNCOUNTED')
    const origins: Map<string, KnowledgeOrigin> = ids.length ? await query(trx => readKnowledgeOrigins(trx, user, ids)) : new Map()
    const real = ids.filter(id => !origins.get(id)?.test), wanted = real.slice(0, KNOWLEDGE_ENTRIES)
    const page = wanted.length ? await timed(signal => readers.knowledge.read({ ...user, section: 'recent_changes', signal, recentChanges: { unitRefs: wanted.map(id => 'atomic_unit:' + id) } })) : undefined
    const records = page?.records ?? [], valid = records.filter(record => record.status === 'active')
    const items = valid.map((record): Row => {
      const ref = text(record.ref), origin = origins.get(ref.slice('atomic_unit:'.length))
      const { text: value, cut } = passage(valueText(record.value), 0, 240)
      const from = [...new Set((Array.isArray(record.sources) ? record.sources as Row[] : []).map(source => sourceWords[text(source.domain)]).filter(Boolean))]
      return { ref, observed_at: iso(record.observed_at), stored_at: iso(record.recorded_at), value, value_cut: cut, ...(from.length ? { from } : {}), ...(origin?.guest ? { guest: origin.guest } : {}) }
    })
    return { items, total: real.length, test: ids.length - real.length, withdrawn: records.length - valid.length, unchecked: wanted.length - records.length }
  }
  const tasks = () => query(async trx => {
    const rows = await readTaskNews(trx, scope), open = rows.filter(row => !row.closed && !row.proposal && !row.development && !row.test).map(row => row.id)
    const [asked, closedToAi] = [await loadOpenTaskHumanQuestions(trx, { ...user, taskIds: open }), await countTasksClosedToAi(trx, input.tenantId)]
    return { total: rows.length, boards: boardNews(rows.filter(row => !row.development && !row.test), new Map(asked.map(item => [item.task_id, item.question]))),
      development: rows.filter(row => row.development).length, test: rows.filter(row => row.test && !row.development).length, closed_to_ai: closedToAi }
  })
  const chats = async () => {
    const actor = getDatabaseTenantContext()?.canonicalAgentOperation
    const rows = await query(trx => readers.chat.periodNews(trx, { ...scope, ...(actor?.tenantId === input.tenantId && actor.threadId ? { askingThreadId: actor.threadId } : {}) }))
    const real = rows.filter(row => !row.test)
    return { items: real.map(({ test: _test, ...row }: ChatNewsRow): Row => row), total: real.length, test: rows.length - real.length }
  }
  const files = async () => {
    const page = await ask({ domain: 'document', read_mode: 'enumeration', answer_contract: 'list', document_projection: 'filename_inventory', inventory_page_size: 100, count: 100, date_range } as WorkspaceReadRequest,
      input.mailboxAccess ? { mailboxAccess: input.mailboxAccess } : {})
    if (page.meta.read_outcome) throw new Error('NEWS_FILES_UNFINISHED')
    const unready = notReadyIn(page.meta.limitations), counted = unready !== undefined || !page.meta.coverage.has_more
    return { items: page.records.map(row => ({ ref: row.ref, title: row.original_filename ?? row.title, created_at: row.created_at, ...(row.parent_mails ? { from_mail: true } : {}) })),
      total: counted ? Math.max(page.meta.coverage.examined_count, page.records.length) : page.records.length, unready: unready ?? 0, ...(counted ? {} : { at_least: true as const }) }
  }
  const [mail, appointments, calendarGaps, taskNews, knowledgeNews, chatNews, fileNews, notes, thoughts, backgroundTexts, people] = await Promise.all([
    closed.mail ? undefined : settle('mail', () => query(trx => readers.mail.periodNews(trx, scope))),
    settle('appointments', () => query(trx => readCalendarNews(trx, scope))),
    settle('calendar sync', () => query(trx => readCalendarSyncGaps(trx, user, {
      range: { start: date_range.from, end: date_range.to }, omitAccountNames: Boolean(closed.mail),
    }))),
    closed.task ? undefined : settle('tasks', tasks),
    closed.knowledge ? undefined : settle('knowledge', knowledge), settle('chats', chats), settle('files', files),
    closed.note ? undefined : settle('notes', () => store('notes', 25)), settle('thoughts', ownThoughts), settle('background_texts', () => store('background_texts', 1)),
    settle('people', () => query(trx => readPeopleNews(trx, scope))),
  ])
  const all = { ...(mail ? mailNews(mail.received) : {}) }
  // A single overview may exhaust its page while a whole area is still missing.
  // All area reads start after as_of. It is the conservative shared boundary, not a calendar event filter.
  const timing = changeWindow(date_range, as_of)
  const incomplete = !timing.cut || !!timing.pending || !!knowledgeNews?.withdrawn || !!knowledgeNews?.unchecked || failed.length > 0 || Object.keys(closed).length > 0 ||
    !calendarGaps || calendarGaps.length > 0 || Boolean(mail?.gaps.length) || Boolean(fileNews?.at_least)

  /** `size` entries of every list. The numbers stay whole. */
  const build = (size: number): Page => {
    const cut = <T extends NewsList>(list: T): T => ({ ...list, items: list.items.slice(0, size) })
    const news: WorkspaceNews = { window: date_range, as_of, timing,
      ...(mail ? { mail: { received: mail.received.length, sent: mail.sent, own: cut(all.own!), bulk: cut(all.bulk!), mailboxes: mail.mailboxes, gaps: mail.gaps } } : {}),
      ...(appointments ? { appointments: cut({ items: appointments.map(appointmentRow), total: appointments.length, fresh: appointments.filter(row => row.fresh).length,
        ...(calendarGaps?.length ? { gaps: calendarGaps } : {}) }) } : {}),
      ...(taskNews ? { tasks: taskNews } : {}), ...(knowledgeNews ? { knowledge: cut(knowledgeNews) } : {}), ...(chatNews ? { chats: cut(chatNews) } : {}), ...(fileNews ? { files: cut(fileNews) } : {}),
      ...(notes ? { notes: cut(notes) } : {}), ...(thoughts ? { thoughts: cut(thoughts) } : {}), ...(backgroundTexts ? { background_texts: backgroundTexts.total } : {}),
      ...(people ? { people: cut({ items: people.map(row => ({ ref: row.ref, title: row.name, company: row.company, created_at: iso(row.at) })), total: people.length }) } : {}),
      failed: [...new Set(failed)], closed }
    const lists = [news.mail?.own, news.mail?.bulk, news.appointments, ...news.tasks?.boards ?? [], news.knowledge, news.chats, news.files, news.notes, news.people]
    const refs = [...new Set(lists.flatMap(list => list?.items ?? []).map(row => text(row.ref)).filter(Boolean))]
    return buildReadAdapterResult({ records: [{ news }], sourceRefs: refs, examinedCount: refs.length, hasMore: false, predicateExhausted: !failed.length && !!timing.cut && !timing.pending, negativeClaimsAllowed: false, limitations: [changeWindowNote(date_range, timing)],
      ...(incomplete ? { derivedViewCurrent: false } : {}),
      authority: { entity: 'current_state', source_of_truth: 'workspace_domain_readers', tenant_scoped: true, read_path: 'canonical_domain_service' }, queryShape: 'current_state.news',
      answerContract: input.answerContract, continuation: { supported: false, token: null } })
  }
  // As many entries of every list as the response holds.
  const longest = Math.max(1, all.own?.total ?? 0, all.bulk?.total ?? 0, appointments?.length ?? 0, KNOWLEDGE_ENTRIES, chatNews?.total ?? 0, fileNews?.items.length ?? 0, people?.length ?? 0)
  const fits = (size: number) => !input.resultFits || input.resultFits(build(size))
  if (fits(longest)) return build(longest)
  let low = 1, high = longest - 1
  while (low < high) { const middle = Math.ceil((low + high) / 2); if (fits(middle)) low = middle; else high = middle - 1 }
  return build(low)
}
