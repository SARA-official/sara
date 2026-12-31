// One person on one page: what is open first, then what is new since the user was last in touch, then what is known
// from before. Every part that was not read is named, so that silence never looks like "nothing".
import { workspaceRecordSourceTitle } from '@sara/contracts'
import type { PersonOverview } from '../../../services/read-adapters/PersonOverview'
import { NEWER_SAME_NAME } from '../../../services/retrieval/sameNameSenders'
import type { CitationHeading } from '../session/knowledgeCitations'
import { object } from '../sdk/returnedPages'
import { literal } from '../start/firstInputMarkdown'
import { recordMoment } from './knowledgePresentation'
import { mailLine } from './mailEvidence'
import { contextCounts, itemLine, names, unreadKnowledge } from './preparationMarkdown'
import { readerNote } from './recordMarkdown'
import { searchContent, visibleTitle } from './searchContent'

type Row = Record<string, unknown>
const text = (value: unknown) => typeof value === 'string' ? searchContent(value.trim()) : ''
const parts: Record<string, string> = { ...names, open_mails: 'the mails without a reply', appointments: 'the coming appointments',
  last_contact: 'the last contact', further_addresses: 'further addresses of this person' }

/** What stands behind the listed mails, and how all of it is read. */
function unanswered({ more, unclear, settled = 0, unchecked = 0 }: NonNullable<PersonOverview['open']['mails']>): string {
  const rest = [unclear > 0 && unclear + ' more without a reply, unclear whether one is expected.',
    settled > 0 && settled + (more + unclear > 0 ? ' others' : '') + ' without a reply await none: information, answered another way or past.',
    unchecked > 0 && 'At least ' + unchecked + ' older mails with them were not checked for a reply in the time of this read.'].filter(Boolean)
  return more + unclear + settled + unchecked > 0 ? [...rest, 'Read them with domain email, answer_contract list, this person as participant and reply_state no_reply_detected.'].join(' ') : ''
}

export function personMarkdown(page: Row, cite?: CitationHeading): string | undefined {
  const { read_adapter_meta: meta, records } = page
  if (!object(meta) || meta.query_shape !== 'contact.open_and_new' || !Array.isArray(records) || records.length !== 1) return
  const [person] = records as Row[]
  if (!object(person) || !object(person.overview)) return
  const { as_of: asOf, addresses, last_contact: last, open, recent, failed, partial, closed, mail_notes: notes, calendar_gaps: gaps } = person.overview as unknown as PersonOverview
  const zone = typeof page.local_time_zone === 'string' ? page.local_time_zone : 'Europe/Vienna'
  const at = (value: unknown) => recordMoment(value, zone) ?? text(value)
  const number = (row: Row) => row.ref ? cite?.(workspaceRecordSourceTitle(row, 'de', zone), row.ref).trim() || (cite?.handle ? cite.handle(String(row.ref)) : '') : ''
  const title = (row: Row) => literal(visibleTitle(text(row.subject ?? row.title)))
  const emails = [...new Set([addresses, person.email].flat().map(text).filter(Boolean))]
  const listOf = (title: string, part: { items: Row[]; more: number; at_least?: true } | undefined, line: (row: Row) => string, none: string) =>
    part && [part.items.length ? '**' + title + '**' : none, ...part.items.map(row => '- ' + line(row)),
      part.more > 0 && '- ' + (part.at_least ? 'at least ' : '') + part.more + ' more.'].filter(Boolean).join('\n')
  const since = last ? 'since ' + at(last.at) : ''
  const lines = recent.items.map(item => '- ' + itemLine(item.kind, item.record, zone, cite))
  const unread = new Set([...failed, ...Object.keys(closed)])
  const searched = ['mail', 'note', 'task', 'knowledge'].filter(kind => !unread.has(kind) && !(kind === 'knowledge' && recent.unread_knowledge?.new)).map(kind => names[kind])
  const more = contextCounts(recent.more, partial), older = contextCounts(recent.older, partial)
  return [
    '## ' + [number(person), literal(visibleTitle(text(person.display_name) || emails[0] || 'Unknown person'))].filter(Boolean).join(' '),
    [emails.join(', '), [person.company, ...(Array.isArray(person.companies) ? person.companies.map(row => object(row) && row.name) : [])].map(text).filter(Boolean).join(', '), !person.ref && 'known from mail only, no contact'].filter(Boolean).join(' · '),
    notes?.filter(note => note.startsWith(NEWER_SAME_NAME)).map(readerNote).join('\n'),
    'As of ' + at(asOf) + '. ' + (last ? 'The user was last in touch with them on ' + at(last.at) + (last.by === 'mail' ? ' by a mail of his own' : ' in an appointment') +
      (text(last.record.subject ?? last.record.title) ? ': ' + [number(last.record), title(last.record)].filter(Boolean).join(' ') : '') + '. Calls and other channels are not recorded here, and private events are not searched for people.'
      : failed.includes('last_contact') ? 'When the user was last in touch with them could not be read, so everything counts as new.'
      : 'No mail of the user to them and no past appointment with them was found, so everything counts as new.'),
    notes?.filter(note => !note.startsWith(NEWER_SAME_NAME)).map(readerNote).join('\n'),
    gaps?.map(readerNote).join('\n'),
    '### Open',
    listOf('Mails without a reply that await the user or may, newest first', open.mails, row => [mailLine(row, zone, cite),
      [row.unclear === true && 'unclear whether a reply is expected', row.urgent === true && 'urgent', row.has_deadline === true && 'names a deadline', text(row.open_kind)].filter(Boolean).join(', ')].filter(Boolean).join(' · '),
      'No mail without a reply seems to await the user.'),
    open.mails && unanswered(open.mails),
    listOf('Open tasks linked to them or naming them', open.tasks, row => itemLine('task', row, zone, cite), 'No open task is linked to them or names them.'),
    listOf('Coming appointments with them', open.appointments, row => [[number(row), title(row)].filter(Boolean).join(' '),
      at(row.starts_at), row.status !== 'confirmed' && text(row.status)].filter(Boolean).join(' · ').trim(), 'No coming appointment with them.'),
    open.appointments && 'Private events are never found by people. The calendar shows their time.',
    '### New' + (since && ' ' + since),
    lines.length ? lines.join('\n') : recent.under_open ? '' : searched.length > 0 && 'Nothing new from, with or about them in ' + searched.join(', ') + '.',
    recent.notices && 'Calendar mail: ' + recent.notices.count + ', the newest: ' + mailLine(recent.notices.newest, zone, cite),
    recent.under_open > 0 && recent.under_open + (recent.under_open === 1 ? ' new mail stands' : ' new mails stand') + ' under Open.',
    more && 'Also new, not listed: ' + more + '.',
    recent.earlier_mails?.length && 'Their last mail before that: ' + mailLine(recent.earlier_mails[0]!, zone, cite),
    recent.known?.length && '### Known from before: the newest, then what was noted as open\n' + recent.known.map(item => '- ' + itemLine(item.kind, item.record, zone, cite)).join('\n'),
    older && 'Older, not listed: ' + older + '.',
    unreadKnowledge(recent.unread_knowledge),
    Object.entries(closed).map(([kind, reason]) => 'Not searched here: ' + (names[kind] ?? kind) + '. Reason: ' + text(reason).replace(/\.$/, '') + '.').join('\n'),
    failed.length > 0 && 'Not finished: ' + failed.map(kind => parts[kind] ?? kind).join(', ') + '. What is missing there is unknown. Say so, and read it separately if the answer needs it.',
    cite && 'Every number in brackets opens its entry: pass it as record_ref to the domain of the entry. Mails, notes, tasks and knowledge were found by the address or the full name.',
  ].filter(Boolean).join('\n\n')
}
