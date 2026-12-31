// What is new in a period on one page: a table that counts every area, then what matters of each. No number stands
// without the read that shows what is behind it.
import { workspaceRecordSourceTitle } from '@sara/contracts'
import { changeWindowNote } from '../../../services/read-adapters/changeWindow'
import type { BoardNews, NewsList, WorkspaceNews } from '../../../services/read-adapters/WorkspaceNews'
import type { CitationHeading } from '../session/knowledgeCitations'
import { object } from '../sdk/returnedPages'
import { literal } from '../start/firstInputMarkdown'
import { recordMoment } from './knowledgePresentation'
import { MAIL_ANSWER } from './mailCoverage'
import { mailLine } from './mailEvidence'
import { readerNote } from './recordMarkdown'
import { searchContent, visibleTitle } from './searchContent'

type Row = Record<string, unknown>
const text = (value: unknown) => typeof value === 'string' ? searchContent(value.replace(/\s+/g, ' ').trim()) : ''
const flat = (value: unknown) => literal(visibleTitle(text(value)))
const several = (count: number, one: string, more = one + 's') => count + ' ' + (count === 1 ? one : more)
const receipts: Record<string, string> = { invoice: 'an invoice', payment_request: 'a request to pay', payment_received: 'a payment receipt', payment_failed: 'a failed payment' }
const ends: Record<string, string> = { accepted: 'accepted', done: 'done', faulty: 'found faulty', cancelled: 'cancelled', replaced: 'replaced', retired: 'retired' }
const waiting: Record<string, string> = { question: 'waits for an answer of the user', answer: 'waits for the user', acceptance: 'waits for the user to accept it', release: 'accepted, waits for his release' }
const areas: Record<string, string> = { mail: 'mail', appointments: 'appointments', task: 'tasks', tasks: 'tasks', knowledge: 'knowledge', chats: 'chats', files: 'files', note: 'notes', notes: 'notes',
  thoughts: 'your thoughts', background_texts: 'your background texts', people: 'contacts and companies' }
const taskChanges = 'current_state changes, stores ["tasks"]'

export function workspaceNewsMarkdown(page: Row, cite?: CitationHeading): string | undefined {
  const { read_adapter_meta: meta, records } = page
  if (!object(meta) || meta.query_shape !== 'current_state.news' || !Array.isArray(records) || !object(records[0]) || !object(records[0].news)) return
  const news = records[0].news as unknown as WorkspaceNews
  const zone = typeof page.local_time_zone === 'string' ? page.local_time_zone : 'Europe/Vienna'
  const at = (value: unknown) => recordMoment(value, zone) ?? text(value)
  const number = (row: Row) => cite?.(workspaceRecordSourceTitle(row, 'de', zone), row.ref).trim() || (cite?.handle ? cite.handle(String(row.ref)) : '')
  const lead = (row: Row, title: unknown) => [number(row), flat(title)].filter(Boolean).join(' ')
  const left = (list: NewsList) => list.total - list.items.length
  const table: string[] = []
  const area = (name: string, all: number | string, listed: number, counted: (string | false)[] = []) => {
    const rest = counted.filter(Boolean)
    table.push('| ' + [name, all, listed, rest.join('; ') || '0'].join(' | ') + ' |')
  }
  const { mail, appointments, tasks, knowledge, chats, files, notes, thoughts, background_texts: written, people } = news
  if (mail) {
    const listed = mail.own.items.length, bulk = mail.bulk.items.length, unlisted = left(mail.own) + mail.bulk.mails - bulk
    area('mail received', mail.received, listed + bulk, [unlisted > 0 && unlisted + ': email list, direction inbound'])
    if (mail.sent) area('mail the user sent', mail.sent, 0, [mail.sent + ': email list, direction outbound'])
  }
  if (appointments) area('appointments', appointments.total, appointments.items.length, [left(appointments) > 0 && left(appointments) + ': this read for a shorter period'])
  if (tasks) {
    const listed = tasks.boards.reduce((sum, board) => sum + board.items.length, 0), proposals = tasks.boards.reduce((sum, board) => sum + board.proposals, 0)
    const rest = tasks.total - listed - proposals - tasks.development - tasks.test
    area('tasks', tasks.total, listed, [rest > 0 && rest + ' on the boards below', proposals > 0 && several(proposals, 'proposal') + ' nobody has accepted yet', tasks.test > 0 && several(tasks.test, 'test task'),
      rest + proposals + tasks.test > 0 && 'all of these: ' + taskChanges, tasks.development > 0 && several(tasks.development, 'development commitment') + ': task recent_activity, task_filters {"category":"dev"}'])
  }
  if (knowledge) area('knowledge', knowledge.total + knowledge.test, knowledge.items.length, [left(knowledge) - knowledge.unchecked - knowledge.withdrawn > 0 && String(left(knowledge) - knowledge.unchecked - knowledge.withdrawn),
    knowledge.withdrawn > 0 && knowledge.withdrawn + ' withdrawn or replaced', knowledge.unchecked > 0 && knowledge.unchecked + ' whose source could not be read',
    knowledge.test > 0 && knowledge.test + ' from test chats', left(knowledge) + knowledge.test > 0 && 'all of these: current_state changes, stores ["knowledge"]'])
  if (chats) area('chats', chats.total + chats.test, chats.items.length, [left(chats) > 0 && String(left(chats)), chats.test > 0 && several(chats.test, 'test chat'), left(chats) + chats.test > 0 && 'all of these: chat thread_recency, include_archived true'])
  if (files) area('files', (files.at_least ? 'at least ' : '') + (files.total + files.unready), files.items.length, [left(files) > 0 && left(files) + ': document enumeration', files.at_least === true && 'more than counted here: document enumeration',
    files.unready > 0 && files.unready + ' not processed yet: document enumeration, document_filters {"status":"all"}'])
  if (notes) area('notes', notes.total, notes.items.length, [left(notes) > 0 && left(notes) + ': current_state changes, stores ["notes"]'])
  if (thoughts) area('your own thoughts', thoughts.total, thoughts.items.length, [left(thoughts) > 0 && left(thoughts) + ': my_background_work topics'])
  if (written !== undefined) area('texts you wrote in the background', written, 0, [written > 0 && written + ': my_background_work messages'])
  if (people) area('contacts and companies added', people.total, people.items.length, [left(people) > 0 && left(people) + ': this read for a shorter period'])

  const mailText = (row: Row) => [mailLine(row, zone, cite), row.important === true && 'judged important', typeof row.receipt === 'string' && (receipts[row.receipt] ?? 'about a payment'), row.pdf === true && 'with a PDF', row.fraud === true && 'judged as fraud or phishing',
    row.bulk === true && 'bulk or automatic'].filter(Boolean).join(' · ')
  // The same address can be connected twice. It is named once, with its number.
  const named = (names: string[]) => [...new Set(names)].map(name => name + (names.filter(other => other === name).length > 1 ? ', ' + names.filter(other => other === name).length + ' times' : '')).join('; ')
  const gaps = (state: string) => named((mail?.gaps ?? []).filter(gap => gap.state === state).map(gap => (gap.name ? literal(gap.name) : 'one ' + gap.provider + ' mailbox without a name') + (gap.last_mail_vienna ? ' (disconnected, last mail ' + gap.last_mail_vienna + ' Vienna)' : gap.last_success_vienna ? ' (last sync ' + gap.last_success_vienna + ' Vienna)' : state === 'no_sync' ? ' (never synced)' : '')))
  const missing = [gaps('no_sync') && 'no working sync for ' + gaps('no_sync'), gaps('error') && 'not connected, newer mail is missing: ' + gaps('error')].filter(Boolean).join('; ')
  const mailPart = mail && ['### Mail: ' + mail.received + ' received' + (mail.received ? ', ' + mail.own.total + ' to the user himself or with a receipt, ' + mail.bulk.mails + ' bulk, automatic or sorted out by the mail filter' : ''),
    ...mail.own.items.map(row => '- ' + mailText(row)),
    mail.bulk.items.length > 0 && '- Bulk, automatic or sorted out, the newest of each sender: ' + mail.bulk.items.map(row => [text(row.from_name) || text(row.from_email_norm) || 'Unknown sender', Number(row.mails) > 1 && '(' + row.mails + ' mails)',
      number(row), flat(text(row.subject) || 'Mail without a subject'), row.fraud === true && 'judged as fraud or phishing'].filter(Boolean).join(' ')).join(' · ') + '.',
    missing ? '- Mail can be missing: ' + missing + '. ' + MAIL_ANSWER.gap : mail.mailboxes === 0 && '- No active mailbox, so no mail could be read.'].filter(Boolean).join('\n')

  const appointmentPart = appointments && ['### Appointments: ' + appointments.fresh + ' new, ' + (appointments.total - appointments.fresh) + ' changed',
    ...appointments.items.map(row => '- ' + [row.is_private === true ? [number(row), 'Private event'].filter(Boolean).join(' ') : lead(row, row.title), row.starts_at ? at(row.starts_at) : text(row.day) + ' all day',
      Number(row.dates) > 1 && 'the nearest of ' + row.dates + ' dates', (row.fresh === true ? 'new, entered ' : 'changed ') + at(row.changed_at), text(row.status) !== 'confirmed' && text(row.status), text(row.calendar) && 'calendar ' + flat(row.calendar)].filter(Boolean).join(' · ')),
    '- An appointment that was cancelled or deleted is no longer stored for reading. Such changes are not counted here.'].join('\n')

  const board = (entry: BoardNews) => {
    const closed = Object.entries(entry.closed), sum = closed.reduce((all, [, count]) => all + count, 0), open = Object.entries(entry.open_more), more = open.reduce((all, [, count]) => all + count, 0)
    const rest = left(entry) - more
    return ['**' + (entry.name ? 'Board ' + flat(entry.name) : 'Tasks without a board') + '**: ' + [entry.fresh + ' new', entry.changed + ' changed', sum > 0 && sum + ' closed (' + closed.map(([how, count]) => count + ' ' + (ends[how] ?? how)).join(', ') + ')',
      entry.proposals > 0 && several(entry.proposals, 'proposal') + ' changed, ' + entry.fresh_proposals + ' of them new'].filter(Boolean).join(', '),
    ...entry.items.map(row => '- ' + [[number(row), text(row.number), flat(row.title)].filter(Boolean).join(' '), typeof row.waits === 'string' && waiting[row.waits], ends[String(row.state)] ?? text(row.state), 'priority ' + text(row.priority),
      typeof row.due_date === 'string' && 'due ' + at(row.due_date).replace(' 00:00 Vienna', ''), text(row.question) && 'question ' + literal(text(row.question))].filter(Boolean).join(' · ')),
    left(entry) > 0 && '- Not listed: ' + [more > 0 && more + ' open (' + open.map(([priority, count]) => count + ' ' + priority).join(', ') + ')', rest > 0 && rest + ' closed'].filter(Boolean).join(', ') + '.'].filter(Boolean).join('\n')
  }
  const taskPart = tasks && (tasks.total > 0 || tasks.closed_to_ai > 0) && ['### Tasks', ...tasks.boards.map(board), tasks.boards.some(entry => entry.proposals > 0) && 'A proposal is no open work.',
    tasks.closed_to_ai > 0 && several(tasks.closed_to_ai, 'task') + ' of this workspace, open or done, ' + (tasks.closed_to_ai === 1 ? 'is' : 'are') + ' closed to AI and in no number here. Tell the user this number.'].filter(Boolean).join('\n')

  const knowledgePart = knowledge && knowledge.total + knowledge.test > 0 && ['### Knowledge: ' + knowledge.total + ' new or changed' + (knowledge.test ? ', and ' + knowledge.test + ' from test chats' : ''),
    ...knowledge.items.map(row => '- ' + [[number(row), at(row.observed_at)].filter(Boolean).join(' '), literal(text(row.value)) + (row.value_cut === true ? ' (beginning only)' : ''),
      Array.isArray(row.from) && 'from a ' + row.from.join(' and a '), text(row.guest) && 'said by the guest ' + text(row.guest), at(row.observed_at).slice(0, -13) !== at(row.stored_at).slice(0, -13) && 'stored ' + at(row.stored_at)].filter(Boolean).join(' · ')),
    knowledge.test > 0 && '- What comes from test chats are test questions of SARA’s own checks, nothing the user said.'].filter(Boolean).join('\n')

  const titled = (title: string, list: NewsList | undefined, line: (row: Row) => string) => list && list.items.length > 0 && ['### ' + title, ...list.items.map(row => '- ' + line(row))].join('\n')
  const unread = [...Object.entries(news.closed).map(([kind, reason]) => 'Not read here: ' + (areas[kind] ?? kind) + '. Reason: ' + text(reason).replace(/\.$/, '') + '.'),
    news.failed.length > 0 && 'Not finished: ' + news.failed.map(kind => areas[kind] ?? kind).join(', ') + '. What is new there is unknown. Say so, and read it separately if the answer needs it.'].filter(Boolean).join('\n')
  return [
    '## What is new, ' + at(news.window.from) + ' to ' + at(news.window.to),
    changeWindowNote(news.window, news.timing),
    'Counts apply to visible records in the available copies. Use the indicated reads for unlisted entries and keep the same date_range where supported.',
    ...(appointments?.gaps ?? []).map(readerNote),
    unread,
    '| area | new or changed | listed here | only counted |\n|---|---:|---:|---|\n' + table.join('\n'),
    [Date.parse(news.as_of) - Date.parse(news.window.to) > 60_000 && 'Tasks, chats, notes and appointments count by their last change. What changed again after the end of this period is not in these numbers.',
      cite && 'Every number in brackets opens its entry: pass it as record_ref to the domain of its area.'].filter(Boolean).join('\n'),
    mailPart, appointmentPart, taskPart, knowledgePart,
    titled('Chats', chats, row => [lead(row, row.title ?? 'Chat without a title'), (row.fresh === true ? 'started ' : 'went on ') + at(row.fresh === true ? row.created_at : row.updated_at)].join(' · ')),
    titled('Files', files, row => [lead(row, row.title), row.created_at && 'stored ' + at(row.created_at), row.from_mail === true && 'from a mail'].filter(Boolean).join(' · ')),
    titled('Notes', notes, row => lead(row, row.title) + ' · changed ' + at(row.changed_at)),
    titled('Your own thoughts', thoughts, row => text(row.ref) + ' ' + flat(row.title) + ' · last progress ' + at(row.changed_at)),
    titled('Contacts and companies added', people, row => lead(row, row.title) + ' · ' + (row.company === true ? 'company' : 'contact') + ', added ' + at(row.created_at)),
    '### Development of SARA\nNot read here. What is new there is one page of its own: current_state changes_digest with stores ["development"] and the same period.',
  ].filter(Boolean).join('\n\n')
}
