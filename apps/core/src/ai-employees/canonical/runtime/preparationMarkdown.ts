// The context the calendar reader found for an event, one line per entry: when, who, what about.
import { workspaceRecordSourceTitle } from '@sara/contracts'
import type { CitationHeading } from '../session/knowledgeCitations'
import { object } from '../sdk/returnedPages'
import { literal } from '../start/firstInputMarkdown'
import { recordMoment, SARA_NOTE } from './knowledgePresentation'
import { mailLine } from './mailEvidence'
import { noteLine } from './noteMarkdown'
import { searchContent, visibleTitle } from './searchContent'

type Row = Record<string, unknown>
const list = (value: unknown): Row[] => Array.isArray(value) ? value.filter(object) : []
const text = (value: unknown) => typeof value === 'string' ? value : ''
const opened = (row: Row, cite?: CitationHeading) =>
  cite?.(workspaceRecordSourceTitle(row), row.ref).trim() || (cite?.handle ? cite.handle(text(row.ref)) : text(row.ref))
const flat = (value: unknown) => searchContent(text(value)).replace(/\s+/g, ' ').trim()

function taskLine(row: Row, zone: string, cite?: CitationHeading): string {
  const labels = object(row.display_labels) && object(row.display_labels.de) ? row.display_labels.de : {}
  const due = recordMoment(row.due_date, zone)?.replace(' 00:00 Vienna', '')
  return [opened(row, cite) + ' ' + literal(visibleTitle(text(row.title))), due && 'due ' + due,
    'priority ' + (text(labels.priority) || text(row.priority)), 'status ' + (text(labels.status) || text(row.status))].filter(Boolean).join(' · ')
}
export function itemLine(kind: unknown, record: Row, zone: string, cite?: CitationHeading): string {
  if (kind === 'mail') return 'Mail ' + mailLine(record, zone, cite)
  if (kind === 'note') return 'Note ' + noteLine(record, cite)
  if (kind === 'task') return 'Task ' + taskLine(record, zone, cite)
  const observed = recordMoment(record.observed_at, zone)
  // A unit without a title of its own is named by its time, which the line states anyway.
  const title = text(record.title).startsWith('Knowledge entry · ') ? '' : literal(visibleTitle(text(record.title)))
  return ['Knowledge ' + [opened(record, cite), title].filter(Boolean).join(' '), record.kind === 'chat_note' && SARA_NOTE, record.noted_open === true && 'noted as open then', observed && 'as of ' + observed,
    flat(record.value) && flat(record.value) !== text(record.title) && 'text ' + literal(flat(record.value))].filter(Boolean).join(' · ')
}
const plural: Record<string, [string, string]> = { mail: ['mail', 'mails'], note: ['note', 'notes'], knowledge: ['knowledge entry', 'knowledge entries'],
  task: ['task', 'tasks'], notice: ['calendar mail', 'calendar mails'], test_knowledge: ['knowledge entry from a test chat', 'knowledge entries from test chats'], other_notice: ['calendar mail about other events', 'calendar mails about other events'] }

export const names: Record<string, string> = { mail: 'mail', note: 'notes', task: 'tasks', knowledge: 'the shared knowledge search' }
/** Entries behind the page of a name. They are a number with a way to read them, and never pass for nothing. */
export function unreadKnowledge(value: unknown): string {
  if (!object(value) || typeof value.count !== 'number') return ''
  return (value.count === 1 ? '1 more knowledge entry says' : value.count + ' more knowledge entries say') + ' a name searched here and ' + (value.count === 1 ? 'was' : 'were') + ' not checked, ' +
    (value.new ? 'new ones can be among them' : 'all of them older') + '. Read them with domain=knowledge, read_mode=search and the name with the topic as question.'
}
const reasons: Record<string, string> = { private: 'the event or a copy of it is private', no_ai: 'the event is closed to AI', cancelled: 'the event is cancelled',
  all_day: 'it is an all-day entry without people', untitled: 'it has no title' }
const closedIn = (page: unknown): Row => object(page) && object(page.closed) ? page.closed : {}
const kindsIn = (page: unknown, key: 'failed' | 'partial') => object(page) && Array.isArray(page[key]) ? [...new Set(page[key].map(String))] : []

export const contextCounts = (value: unknown, partial: readonly string[]) => object(value) ? Object.entries(value).flatMap(([kind, count]) => typeof count === 'number' && count > 0 && plural[kind]
  ? [(partial.includes(kind) ? 'at least ' : '') + count + ' ' + plural[kind]![count === 1 ? 0 : 1]] : []).join(', ') : ''

/** A long window is read in several source pages. What one of them could not finish holds for the whole answer. */
export function preparationOf(page: Row): Row | undefined {
  const found = [...list(page.page_metadata), page].map(part => object(part.read_adapter_meta) ? part.read_adapter_meta.preparation : undefined).filter(object)
  return found.length ? { ...found.at(-1), failed: found.flatMap(part => kindsIn(part, 'failed')), partial: found.flatMap(part => kindsIn(part, 'partial')) } : undefined
}

export function eventContext(value: unknown, page: unknown, zone: string, cite: CitationHeading | undefined, numberOf: (ref: string) => string): string {
  if (!object(value)) return ''
  const failed = kindsIn(page, 'failed'), partial = kindsIn(page, 'partial')
  if (value.status === 'same_title') return 'Context: listed at ' + numberOf(text(value.same_as)) + ', which has the same title.'
  if (value.status === 'not_searched')
    return 'Context: not searched, because ' + (reasons[text(value.reason)] ?? 'it could not be read again') + '.'
  const lines = list(value.items).filter(item => object(item.record)).map(item => '- ' + itemLine(item.kind, item.record as Row, zone, cite))
  const unread = object(value.unread_knowledge) ? value.unread_knowledge : undefined
  const searched = ['mail', 'note', 'task', 'knowledge'].filter(kind => !failed.includes(kind) && !closedIn(page)[kind] && !(kind === 'knowledge' && unread?.new)).map(kind => names[kind])
  const day = recordMoment(value.since, zone)?.replace(/ \d{2}:\d{2} .*$/, '') ?? 'unknown'
  const since = value.after === 'last' ? 'Since the last one on ' + day : 'Since the invitation on ' + day
  const notices = object(value.notices) && object(value.notices.newest) ? value.notices : undefined
  const earlier = list(value.earlier_mails).map(row => '- ' + mailLine(row, zone, cite))
  const open = object(value.open_tasks) ? list(value.open_tasks.items) : [], further = object(value.open_tasks) ? Number(value.open_tasks.more) : 0
  const changed = list(value.items).some(item => item.kind === 'task' && object(item.record) && !['done', 'cancelled'].includes(text(item.record.status)))
  const more = contextCounts(value.more, partial), older = contextCounts(value.older, partial)
  return [
    notices && 'Calendar mail about it since ' + day + (notices.count === 1 ? '' : ', the newest of ' + notices.count) + ': ' + mailLine(notices.newest as Row, zone, cite),
    lines.length ? since + ':' : searched.length > 0 && since + ' nothing from or with the people or about the topic in ' + searched.join(', ') + '.',
    ...lines, more && '- Not listed: ' + more + '.',
    earlier.length > 0 && 'The last mails before that:', ...earlier,
    open.length > 0 && (changed ? 'Other open' : 'Open') + ' tasks that name it, its people or their company:', ...open.map(row => '- ' + taskLine(row, zone, cite)),
    further > 0 && '- ' + (partial.includes('task') ? 'at least ' : '') + further + ' more. Read them with domain=task, read_mode=open_enumeration and the name in task_filters.query.',
    object(value.open_tasks) && !open.length && !changed && (partial.includes('task')
      ? 'More open tasks match the events of this page than were read, and none of the read ones belongs here.' : 'No ' + (list(value.items).some(item => item.kind === 'task') ? 'other ' : '') + 'open task names it, its people or their company.'),
    older && 'Older, not listed: ' + older + '. If the user wants the history, a search for the title or a person finds them.', unreadKnowledge(unread)].filter(Boolean).join('\n')
}

export function preparationNotes(value: unknown, zone: string, cite?: CitationHeading): string {
  if (!object(value)) return ''
  const due = list(value.due_tasks)
  const failed = kindsIn(value, 'failed')
  return [(due.length || !failed.includes('task') && !closedIn(value).task) && '### Tasks due in this time' + (due.length ? '' : ': none'),
    due.map(row => '- ' + taskLine(row, zone, cite)).join('\n'),
    typeof value.test_tasks === 'number' && value.test_tasks > 0 && value.test_tasks + ' due test ' + (value.test_tasks === 1 ? 'task is' : 'tasks are') + ' not listed.',
    value.due_tasks_more === true && 'More tasks are due in this time. Read them with domain=task, read_mode=due_scan and the same window.',
    'Every number in brackets belongs to one list: mails, notes, tasks and knowledge under an event open and are cited by it like the events. What stands under an event was found by its people, its title or a company in the title, open tasks also by the company of its people. Whether it matters is yours to judge. ' +
      (failed.includes('knowledge') || closedIn(value).knowledge ? '' : 'The knowledge search has already run for all these events together, so do not search for their titles, people or topics again. It shows the newest matches. The only exceptions: entries that an event above counts as not checked, and one definite fact that the answer needs and that is missing here. ') +
      'Private events, events closed to AI, cancelled ones and all-day entries without people are not searched.',
    ...Object.entries(closedIn(value)).map(([kind, reason]) => 'Not searched here: ' + (names[kind] ?? kind) + '. Reason: ' + text(reason).replace(/\.$/, '') + '.'),
    failed.length && 'Not finished: ' + failed.map(kind => names[kind] ?? kind).join(', ') + '. What is missing there is unknown. Search it separately if the answer needs it.',
  ].filter(Boolean).join('\n')
}
