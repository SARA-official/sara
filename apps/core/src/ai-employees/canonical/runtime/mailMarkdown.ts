// Mail searches, lists, conversations and single messages as numbered text. The sender's words are
// quoted, the facts of the row are said once, and the number of a heading opens and cites the mail.
import { workspaceRecordSourceTitle } from '@sara/contracts'
import type { CitationHeading } from '../session/knowledgeCitations'
import { object } from '../sdk/returnedPages'
import { literal } from '../start/firstInputMarkdown'
import { recordMoment } from './knowledgePresentation'
import { NEWER_SAME_NAME } from '../../../services/retrieval/sameNameSenders'
import { MAIL_ANSWER, senderCounts } from './mailCoverage'
import { senderPage } from './mailEvidence'
import { BY_NUMBER, carrierFields, DATA_ONLY, printer, readerNote, readNotes, readScope, recordFields, recordNumber, READER, type Printer } from './recordMarkdown'
import { text as short } from './agendaMarkdown'
import { LINE_BREAK, quoteLines, searchContent, visibleTitle } from './searchContent'

type Row = Record<string, unknown>
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : []
const rows = (value: unknown): Row[] => list(value).filter(object)
const count = (value: unknown): value is number => typeof value === 'number' && value >= 0
const plain = (value: unknown) => typeof value === 'string' ? searchContent(value.replace(/\s+/g, ' ').trim()) : ''

// Sentences about how the reader works. Each one is either shown by the text itself (cut marks, counts,
// order, attachment names) or says nothing about this mail. Every other sentence stays.
const MECHANICS = ['The canonical direct mail reader was used', 'This read covers imported mail independently', 'Only mailboxes owned by the acting user',
  'Message rows include a stored summary', 'Source-declared attachment presence', 'Folder counts describe mapped',
  'The structured text_search.import_window', 'Every record belongs to the shared candidate union', 'Shared visible-text, word and recipient search',
  'This answer is incomplete unless you read on', 'The mail search index has a backlog', 'Message content is served as cleaned plain text',
  'source_links preserves', 'Reply evidence is confirmed only', 'Subject terms are ANDed', 'Oldest effective date first',
  'Participant cards own', 'Sender identity is matched by exact', 'Only the first authorized newest selected message',
  'Email text is a word search over', 'Compact person-open records store positional values', 'The snippet is a 120-character excerpt', 'Only accessible live messages contribute', 'Date, direction, reply_state and person/noise filters']
const COUNTS = [/^Matched \d+ authorized messages: /, /^\d+ of \d+ visible-document/, /^\d+ records are retained in this native source page/,
  /^\d+ readable messages; \d+ remain/, /^\d+ characters were removed from body_preview/, /^\d+ records on this page are copies of the same message/,
  /^\d+ currently readable workstreams match/]
const SWITCHED_OFF = /^(\d+) of the acting user's own mailbox\(es\) are not connected/, NO_SYNC = /^Mail sync unavailable: (\d+ [^,]*?), no successful mail sync is recorded\.?$/
// The reader's own words for a few limits that do change an answer.
const REWORDED: [RegExp, string][] = [
  [/^Attachment (?:counts and filenames|presence is derived).*$/s, 'Attachments that were deleted or excluded from AI use are neither listed nor counted.'],
  [/^This query ran email\.sender_recency and covered only messages sent BY .*$/s, 'Only mail sent by this person was read, not mail sent to them.'],
  [/^Only currently authorized stored messages in active owned\/granted mailboxes; private, .*$/s, 'Private, deleted, AI-excluded, disconnected or unsynchronized mail is outside this read, and so is its number.'],
  [/^This lists recorded active communication workstreams .*$/s, 'These conversations are recorded as waiting for the user, each with its latest mail. The record can be older than that mail: open it before saying that a reply is due.'],
  [/\s*email_cursor continues the message body only\./, ''],
  [/^Further messages match this predicate beyond the returned window\.\s*(?:Continue with the returned continuation token in email_cursor[^.]*\.)?\s*/, ''],
]
const searched = (meta: Row) => object(meta.predicate_facts) && object(meta.predicate_facts.executed) && object(meta.predicate_facts.executed.text_search)
  ? meta.predicate_facts.executed.text_search : undefined
export const mailNote = (meta: Row) => (stored: string): string => {
  const note = stored.replace(/^Recency metadata read: /, '')
  // Without the measured numbers this sentence is the only word about the backlog.
  if (/^(Search by meaning is not ready yet|The mail search index has a backlog)/.test(note) && !object(meta.index_lag)) return note.replace(/ Measured at .*$/s, '')
  if (note.startsWith('Imported window per mailbox') && searched(meta) || note.startsWith(NEWER_SAME_NAME)) return ''
  // With the mailbox state on the page the gap stands once, with names, in its own line.
  if (object(meta.mailbox_status) && note.startsWith('Mail sync unavailable:')) return ''
  if (MECHANICS.some(start => note.startsWith(start)) || COUNTS.some(shape => shape.test(note)) || SWITCHED_OFF.test(note) || NO_SYNC.test(note)) return ''
  return REWORDED.reduce((text, [shape, words]) => text.replace(shape, words), note)
}

/** A mail that may answer the question better than the page stands before it. */
const newerSender = (meta: Row) => list(meta.limitations).filter((note): note is string => typeof note === 'string')
  // The page with the opened text names it as a note of its list.
  .map(note => note.replace(/^Recency metadata read: /, '')).filter(note => note.startsWith(NEWER_SAME_NAME)).map(readerNote).join('\n')

const OTHER_ADDRESS = '**Other address, same name.** Not stored at this contact, so it is only possibly the same person.'
/** A mail found under the same name is newer than the rest and stands first. */
const otherFirst = <T extends Row>(all: readonly T[]) => [...all.filter(row => row.same_name_other_address), ...all.filter(row => !row.same_name_other_address)]

const labels: Record<string, string> = { spam: 'spam', drop: 'sorted out by the mail filter', quarantine: 'in quarantine' }
const replies: Record<string, string> = { no_reply_detected: 'no reply found in the stored mails', unknown_insufficient_coverage: 'reply state unknown', not_available: '', unknown: '' }

/** Invisible padding of newsletters is no text. */
const visible = (value: string) => value.replace(/[͏­​‌⁠﻿]/g, '').replace(/[^\S\r\n]+/g, ' ')
  .split(LINE_BREAK).map(line => line.trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim()
const quote = quoteLines

function moments(row: Row, zone: string) {
  const received = recordMoment(row.received_at, zone), sent = recordMoment(row.sent_at, zone)
  const own = row.direction === 'outbound'
  // Minutes between the two are ordinary delivery. A real delay changes who knew what when.
  const late = Math.abs(Date.parse(String(row.received_at)) - Date.parse(String(row.sent_at))) > 10 * 60_000
  return [!own && received && 'received ' + received, (own || !received || late) && sent && 'sent ' + sent,
    !received && !sent && 'time unknown'].filter(Boolean).join(', ')
}

const people = (value: unknown) => list(value).map(who => object(who) ? [plain(who.name), plain(who.email)].filter(Boolean).join(' ') : plain(who)).filter(Boolean).join(', ')

function attachments(row: Row, print: Printer) {
  const files = rows(row.attachments)
  const named = files.map(file => literal(plain(file.filename) || 'unnamed') + ' (' + [short(plain(file.mime_type)), file.is_inline === true && 'inline',
    typeof file.ref === 'string' && print.handle(file.ref), typeof file.asset_ref === 'string' && print.handle(file.asset_ref),
    ...recordFields(file, print, new Set(['ref', 'asset_ref', 'filename', 'mime_type', 'is_inline']))].filter(Boolean).join(', ') + ')')
  const total = count(row.attachment_count) ? row.attachment_count : files.length
  const known: Record<string, string> = { present: 'The sender’s server announced attachments.', absent: '' }
  return [total > 0 && 'Attachments, names only: ' + (named.join(', ') || String(total)) + (total > files.length && files.length ? ' and ' + (total - files.length) + ' more' : ''),
    !total && row.has_attachments === true && 'Has attachments, their names are not stored.',
    !total && row.has_attachments !== true && known[String(row.source_declared_attachment_presence)]].filter(Boolean).join(' ')
}

function correspondence(row: Row, print: Printer) {
  const state = object(row.correspondence) ? row.correspondence : { reply_state: row.reply_state, reply_evidence: row.reply_evidence }
  const { group, bulk_band: band, reply_state: reply, known_person: known, reply_evidence: found, older_than_one_hour: _age, latest_owner_reply_at: answered, ...rest } = state
  const evidence = object(found) ? found : {}
  return [(band === 'bulk' || group === 'bulk') && 'bulk mail', group === 'automated' && 'automated', known === true && 'known contact',
    typeof reply === 'string' && (replies[reply] ?? 'reply state ' + reply.replaceAll('_', ' ')),
    recordMoment(answered, print.zone) && 'you replied ' + recordMoment(answered, print.zone),
    ...recordFields(evidence, print, new Set(['state', 'reason', 'coverage', 'display_state', 'judgment_ref', 'reply_message_ref'])),
    ...recordFields(rest, print)].filter(Boolean).join(' · ')
}

function match(row: Row) {
  const found = object(row.relevance) ? row.relevance : undefined
  if (!found) return ''
  const where = list(found.matched_in).map(plain).filter(Boolean).join(', '), terms = list(found.matched_terms).map(plain).filter(Boolean)
  // Older rows carry a comma on both sides of each match.
  const excerpt = plain(typeof found.match_excerpt === 'string' ? found.match_excerpt.replace(/ ?,([^,\s]+),/g, ' $1') : '').replace(/,+/g, ',')
  const bare = (text: string) => text.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
  const shown = [row.subject, row.preview, [row.from_name, row.from_email_norm].join(' ')].map(value => bare(plain(value)))
  return [(terms.length || where) && 'Match' + (terms.length ? ' ' + terms.map(literal).join(', ') : '') + (where ? ' in ' + where : ''),
    excerpt && where !== 'sender' && !excerpt.includes('{"') && !shown.some(text => text.includes(bare(excerpt)) || bare(excerpt).includes(text) && text.length > 8) && 'found at ' + literal(excerpt)].filter(Boolean).join(' · ')
}

const ROW = new Set(['subject', 'from_name', 'from_email_norm', 'direction', 'message_kind', 'provider_state', 'time_kind', 'thread_ref', 'effective_at', 'effective_at_local',
  'sent_at', 'sent_at_local', 'received_at', 'received_at_local', 'preview', 'preview_of', 'preview_chars', 'preview_cut', 'preview_src', 'preview_reason', 'preview_input_coverage',
  'has_attachments', 'attachments', 'attachment_count', 'attachments_has_more', 'source_declared_attachment_presence', 'attachment_acquisition_status',
  'reply_state', 'reply_evidence', 'correspondence', 'relevance', 'mail_labels', 'same_message_refs', 'meeting_ical_uid', 'latest_message_detail', 'imported_archive'])

/** The one name of mail that came from an imported file and not from a connected mailbox. */
const IMPORTED_ARCHIVE = 'imported archive'

function heading(row: Row, number: string, zone: string, before: string | false | undefined = '') {
  const subject = typeof row.subject === 'string' && row.subject.trim() ? literal(visibleTitle(row.subject.trim())) : 'Mail without a subject'
  const sender = [plain(row.from_name), plain(row.from_email_norm)].filter(Boolean).join(' ')
  return ['### ' + [number, before, subject].filter(Boolean).join(' '),
    [sender && (row.direction === 'outbound' ? 'Sent by the user as ' : 'From ') + literal(sender), moments(row, zone),
      row.imported_archive === true && IMPORTED_ARCHIVE].filter(Boolean).join(' · ')]
}

function facts(row: Row, print: Printer, numbers: Map<unknown, string>) {
  const tags = list(row.mail_labels).map(label => labels[String(label)] ?? plain(label))
  const copies = list(row.same_message_refs).map(ref => numbers.get(ref) ?? (typeof ref === 'string' ? print.handle(ref) : ''))
  const unusual = [row.provider_state !== 'active' && row.provider_state, !['received', 'sent'].includes(String(row.message_kind)) && row.message_kind]
    .filter((value): value is string => typeof value === 'string').map(value => value.replaceAll('_', ' '))
  return [[typeof row.thread_ref === 'string' && print.handle(row.thread_ref) && 'Conversation ' + print.handle(row.thread_ref), correspondence(row, print), ...unusual,
    tags.length && 'label ' + tags.join(', '), copies.length && 'same message as ' + copies.join(', ') + ', stored in another mailbox'].filter(Boolean).join(' · '),
    match(row), attachments(row, print)]
}

/** One row of a list or a search. The quoted text says how much of the mail it is. */
function mailRow(row: Row, number: string, print: Printer, numbers: Map<unknown, string>): string {
  if (row.same_name_other_address) return OTHER_ADDRESS + '\n' + mailRow({ ...row, same_name_other_address: undefined }, number, print, numbers)
  // The newest mail can come opened, with its own reader page inside the row.
  const opened = object(row.latest_message_detail) ? rows(row.latest_message_detail.records).find(detail => detail.ref === row.ref) : undefined
  if (opened) return mailBody({ ...row, ...opened, latest_message_detail: undefined }, number, print, numbers)
  const text = typeof row.preview === 'string' ? visible(row.preview) : ''
  const summary = typeof row.preview_src === 'string' && !['literal_beginning', 'none'].includes(row.preview_src)
  return [...heading(row, number, print.zone), ...facts(row, print, numbers), ...recordFields(row, print, ROW),
    text && (summary ? 'Stored summary' : row.preview_cut === true ? 'Beginning, ' + (row.preview_chars ?? '?') + ' of ' + (row.preview_of ?? '?') + ' characters' : row.preview_cut === false ? 'Whole text' : 'Beginning') + '\n' + quote(text),
    !text && 'No text stored.'].filter(Boolean).join('\n')
}

const DETAIL = new Set([...ROW, 'body_preview', 'body_chars', 'body_total_chars', 'body_source', 'has_more_body', 'body_truncated', 'speaker_text', 'segments', 'source_links',
  'to_addrs', 'in_reply_to', 'references', 'speaker_source_coverage', 'quoted_text_removed', 'quoted_removed_chars', 'quoted_removed_in', 'assessment', 'pipeline_verdict',
  'inline_attachments_excluded_count'])

/** The speaker view as stored: people first, then each speaker, then a closing line about its own state. */
function spoken(body: string, attributed: string, links: Row[]) {
  const start = attributed.search(/^## #\d+ /m)
  const text = (start < 0 ? attributed : attributed.slice(start)).replace(/\n*^STATE: latest in this stored read[^\n]*\s*$/m, '')
  const people = start < 0 ? '' : attributed.slice(0, start).replace(/^PARTICIPANTS:\s*/, '').trim()
  const first = text.replace(/^## #\d+ [^\n]*\n+/, ''), flat = (value: string) => value.replace(/\s+/g, ' ').trim()
  // The latest words usually open the conversation. If they do not, both stay whole.
  const own = body.trim(), rest = own && first.startsWith(own) ? first.slice(own.length) : undefined
  const earlier = flat(first) === flat(own) ? '' : rest !== undefined && /^\s*(?:\n|$)/.test(rest) ? rest : text
  const named = (value: string) => value.replace(/\[?\b(p\d+)\.links\[(\d+)\]\]?/g, (sign, who: string, position: string) => {
    const name = new RegExp('^' + who + ': (.+?)(?: \\([^()]*\\))?$', 'm').exec(people)?.[1]
    const url = links.filter(link => object(link.owner) && (link.owner.name ?? link.owner.email) === name)[Number(position)]?.url
    return typeof url === 'string' ? url : sign
  })
  return { own, earlier: named(unmarked(earlier)).trim(), people }
}
/** Marks of the reader for parts it stores elsewhere. */
const unmarked = (value: string) => value
  // The reader writes the time of a quoted message in front of it.
  .replace(/^(>? ?[^\n[\]]{1,160} \[)(\d{4}-\d\d-\d\dT[\d:.]+Z)(\]:)/gm, (_, before: string, at: string, after: string) => before + (recordMoment(at) ?? at) + after)
  .replace(/^\[Quote headers in this message detail\]\n*/gm, '').replace(/\[Signature (p\d+|unknown)(?:; variants in this message detail)?\]/g, '[signature]')

/** One opened mail with everything the reader delivered of it. */
function mailBody(row: Row, number: string, print: Printer, numbers: Map<unknown, string>) {
  const body = typeof row.body_preview === 'string' ? row.body_preview : '', speakers = typeof row.speaker_text === 'string' ? row.speaker_text : ''
  const cut = row.has_more_body === true || row.body_truncated === true
  const partial = object(row.speaker_source_coverage) && row.speaker_source_coverage.complete === false
  const links = [...new Map(rows(row.source_links).filter(link => typeof link.url === 'string').map(link => [link.url, link])).values()]
  const { own, earlier, people: cards } = spoken(body, speakers, rows(row.source_links))
  // The people are printed only beside earlier messages. A link that stands nowhere else is then listed below.
  const shown = [own, earlier, earlier && cards].join('\n')
  const unseen = links.filter(link => !shown.includes(String(link.url)))
  const verdict = object(row.pipeline_verdict) ? row.pipeline_verdict : undefined
  return [...heading(row, number, print.zone), people(row.to_addrs) && 'To ' + literal(people(row.to_addrs)), ...facts(row, print, numbers),
    object(row.assessment) && prefixed('Stored assessment, not part of the mail: ', recordFields(row.assessment, print, new Set(['status']))),
    verdict && prefixed('Stored classification: ', recordFields(verdict, print, new Set(['decided_stage', 'admission', 'admission_reason',
      ...object(verdict.intent) && verdict.intent.status === 'unknown' ? ['intent'] : []]))),
    ...recordFields(row, print, DETAIL),
    own && (cut ? 'Text, ' + (row.body_chars ?? '?') + ' of ' + (row.body_total_chars ?? '?') + ' characters. For the rest repeat the same read with page next.' : 'Whole text') + '\n' + quote(own),
    earlier && (own ? 'Earlier messages quoted in this mail, written by others or before' : 'Text with its quoted earlier messages') + '\n' + quote(earlier),
    earlier && cards && 'Signatures and people of this mail\n' + quote(cards),
    !own && !earlier && 'No text stored.',
    partial && 'The stored source of the quoted messages is incomplete.',
    unseen.length && 'Links in the mail\n' + unseen.map(link => '- ' + [plain(link.text) !== link.url && literal(plain(link.text) || 'link'), searchContent(String(link.url)),
      object(link.owner) && 'from ' + short(people([link.owner]))].filter(Boolean).join(' ')).join('\n')].filter(Boolean).join('\n')
}
const prefixed = (label: string, fields: string[]) => fields.length && label + fields.join('\n')

type Conversation = { senders: unknown[][]; subjects: unknown[] }
const HEADERS = ['sender', 'subject', 'time', 'in_reply_to', 'references']

/** The conversation reader packs its headers into positions. The table that explains them is on the first message only. */
export function conversationRows(messages: readonly unknown[]): Row[] | undefined {
  if (!messages.every(object)) return
  const context = messages.map(row => row.thread_context).find(object)
  if (!context || !Array.isArray(context.header_columns) || context.header_columns.join() !== HEADERS.join() ||
      !Array.isArray(context.senders) || !Array.isArray(context.subjects)) return
  const { senders, subjects } = context as unknown as Conversation
  const defaults = object(context.message_defaults) ? context.message_defaults : {}
  const decoded: Row[] = []
  for (const message of messages) {
    const head = message.headers
    if (!Array.isArray(head) || !Array.isArray(head[2]) || typeof message.body_text !== 'string') return
    const [effective, sent, received] = (head[2] as unknown[]).map(value => value === '=' ? (head[2] as unknown[])[0] : value)
    const sender = senders[head[0] as number]
    if (!Array.isArray(sender)) return
    decoded.push({ ...defaults, ...message, subject: subjects[head[1] as number], from_email_norm: sender[0], from_name: sender[1], direction: sender[2],
      sent_at: sent, received_at: received ?? effective, reply_to: head[3] })
  }
  return decoded
}

function conversationMarkdown(decoded: Row[], print: Printer, numbers: Map<unknown, string>): string[] {
  const cards = decoded.flatMap(row => rows(row.participants))
  const known = new Set(['ref', 'headers', 'body_text', 'body_source', 'segments', 'participants', 'thread_context', 'reply_to', ...DETAIL])
  // "p2.links[0]" in a text is the first link of that person's card.
  const link = (value: string) => value.replace(/\[?\b(p\d+|unknown)\.links\[(\d+)\]\]?/g, (sign, who: string, position: string) => {
    const url = rows(cards.find(card => card.ref === who)?.links)[Number(position)]?.url
    return typeof url === 'string' ? url : sign
  })
  const texts = decoded.map(row => link(unmarked(String(row.body_text).replace(/^## #\d+ [^\n]*\n+/, '').replace(/\n*^STATE: latest in this stored read[^\n]*\s*$/m, ''))).trimEnd())
  const blocks = decoded.map((row, at) => {
    const position = /^## #(\d+) /.exec(String(row.body_text))?.[1]
    return [...heading(row, numbers.get(row.ref) ?? '', print.zone, position && 'Message ' + position + ' ·'),
      typeof row.reply_to === 'number' && 'Reply to message ' + row.reply_to, ...facts(row, print, numbers).slice(1), ...recordFields(row, print, known),
      quote(texts[at]!), row.has_more_body === true && 'The text is cut here. Open this mail for the rest.',
      object(row.speaker_source_coverage) && row.speaker_source_coverage.complete === false && 'The stored source of this message is incomplete.'].filter(Boolean).join('\n')
  })
  const persons = cards.map(card => {
    const links = rows(card.links).map(item => String(item.url)).filter(url => !texts.some(text => text.includes(url))).map(url => searchContent(url))
    const who = [plain(card.name), plain(card.email), card.role === 'me' ? '(the user)' : ''].filter(Boolean).join(' ')
    return who || links.length ? '- ' + (card.ref === 'unknown' ? 'author unknown' : String(card.ref)) + (who ? ': ' + literal(who) : '') + (links.length ? ' · links ' + links.join(', ') : '') : ''
  }).filter(Boolean)
  return [persons.length ? 'People in this conversation. A text names them by the short sign.\n' + persons.join('\n') : '', ...blocks].filter(Boolean)
}

/** Open conversations of a person arrive as positions in a table, and names as numbers of a list. */
function openThreads(records: Row[], meta: Row): Row[] | undefined {
  const executed = object(meta.predicate_facts) && object(meta.predicate_facts.executed) ? meta.predicate_facts.executed : {}
  const { record_columns: columns, record_dictionaries: lists, rank_group_legend: groups } = executed
  if (!Array.isArray(columns) || !object(lists) || records.some(row => !Array.isArray(row.values) || row.values.length !== columns.length)) return
  return records.map(({ values, rank_group: group, ...row }) => {
    const { effective_at: at, from_email: from_email_norm, snippet, open_model: _model, ...fields } = Object.fromEntries(columns.map((column, index) => {
      const value = (values as unknown[])[index], words = lists[String(column)]
      return [String(column), Array.isArray(words) && typeof value === 'number' ? words[value] : value]
    })) as Row
    return { ...row, ...fields, from_email_norm, preview: snippet, preview_src: 'literal_beginning', [fields.direction === 'outbound' ? 'sent_at' : 'received_at']: at,
      provider_state: 'active', message_kind: 'received', group: object(groups) ? groups[String(group)] ?? group : group }
  })
}

/** Which person a name led to. Without it nobody knows whether another contact shares the name. */
function contacts(meta: Row) {
  const answer = object(meta.answerability) && object(meta.answerability.resolution) ? meta.answerability.resolution : undefined
  if (!answer) return ''
  return (rows(answer.per_selector).length ? rows(answer.per_selector) : [answer]).map(found => {
    const amount = found.matched_person_count, name = list(found.name_tokens).map(plain).join(' ')
    const others = list(found.alternatives).map(item => object(item) ? [plain(item.name ?? item.display_name), people([item]) || plain(item.address)].filter(Boolean).join(' ') : plain(item)).filter(Boolean)
    return [count(amount) && amount + ' matching contact' + (amount === 1 ? '' : 's') + (name ? ' for ' + literal(name) : ''), list(found.addresses).map(plain).filter(Boolean).join(', '),
      found.outcome !== 'unambiguous' && typeof found.outcome === 'string' && 'the name is ' + found.outcome.replaceAll('_', ' ') + ', nobody was chosen',
      others.length && 'others with this name: ' + others.join(', ')].filter(Boolean).join(' · ')
  }).filter(Boolean).join('\n')
}

/** What was searched and what is known to be missing from it. `counted` when the application adds the numbers of this page. */
export function mailState(meta: Row, zone: string, counted = false): string[] {
  const boxes = object(meta.mailbox_status) ? meta.mailbox_status : undefined, index = object(meta.index_lag) ? meta.index_lag : undefined
  const unsynced = list(boxes?.unsynced).filter((name): name is string => typeof name === 'string')
  const settingUp = list(boxes?.setting_up).filter((name): name is string => typeof name === 'string')
  const stalled = rows(boxes?.stalled).map(box => plain(box.name) + ' (last sync ' + plain(box.last_success_vienna) + ' Vienna)')
  const notConnected = rows(boxes?.not_connected).map(box => plain(box.name) + (box.last_mail_vienna ? ' (disconnected, last mail ' + plain(box.last_mail_vienna) + ' Vienna)' : box.last_success_vienna ? ' (no new mail since ' + plain(box.last_success_vienna) + ' Vienna)' : ' (never synced)'))
  const search = searched(meta)
  const notes = [meta.limitations].flat().filter((note): note is string => typeof note === 'string').map(note => note.replace(/^Recency metadata read: /, ''))
  const off = notes.map(note => SWITCHED_OFF.exec(note)?.[1]).find(Boolean), silent = notes.map(note => NO_SYNC.exec(note)?.[1]).find(Boolean)
  const gaps = !boxes ? [silent && silent + ' never completed a sync', off && off + ' own mailbox' + (off === '1' ? ' is' : 'es are') + ' not connected'].filter(Boolean).join(', ') : [count(boxes.sync_unavailable) && boxes.sync_unavailable > 0 && boxes.sync_unavailable + ' of ' + (boxes.active ?? 'an unknown number of') + ' active mailboxes have no working sync' +
      (count(boxes.no_recorded_sync) && boxes.no_recorded_sync ? ', ' + (boxes.no_recorded_sync === boxes.sync_unavailable ? 'none of them ever completed one' : boxes.no_recorded_sync + ' never completed one') : ''),
    count(boxes.inactive) && boxes.inactive > 0 && boxes.inactive + (boxes.inactive === 1 ? ' is' : ' are') + ' not connected: stored mail is read, newer mail is missing' + (notConnected.length ? ' (' + notConnected.join(', ') + ')' : '')].filter(Boolean).join(', ')
  const waiting = index && index.status === 'pending' && count(index.source_count) && index.source_count > 0
  // Whose mail was read, and what no search here can know.
  const scope = notes.some(note => note.startsWith('Only mailboxes owned by the acting user')) && 'Covered is imported mail in the mailboxes this user may read.' +
    (search ? ' Mail and folders outside the import and mailboxes that are not connected stay unknown.' : '')
  return [scope, search && count(search.examined_count) && 'Searched ' + search.examined_count + ' imported mails: ' + rows(search.import_window).map(part => (part.provider === 'mail_import' ? IMPORTED_ARCHIVE : plain(part.provider)) + ' ' + String(part.from).slice(0, 10) + ' to ' +
      String(part.to).slice(0, 10) + ' (' + part.count + ')').join(', ') + '.',
    gaps && 'Mail can be missing: ' + gaps + '.' + (stalled.length ? ' Stopped syncing, newer mail there is not here: ' + stalled.join(', ') + '.' : '') + (settingUp.length ? ' Being set up, the first import still runs: ' + settingUp.map(plain).join(', ') + '.' : '') + (unsynced.length ? ' Never synced: ' + unsynced.map(plain).join(', ') + '.' : '') + ' ' + MAIL_ANSWER.gap,
    counted && MAIL_ANSWER.counted,
    waiting && 'Search by meaning is not ready yet for ' + index.source_count + ' imported mails, the oldest waiting since ' + (recordMoment(index.oldest_pending_at, zone) ?? 'an unknown time') + '. Word search finds them.' + (gaps ? '' : ' ' + MAIL_ANSWER.gap),
    index?.status === 'unavailable' && 'The state of the search index is unknown.'].filter((line): line is string => typeof line === 'string')
}

/** The order that ran, when a search was asked for one. */
const inTime = (meta: Row) => object(meta.predicate_facts) && object(meta.predicate_facts.executed)
  ? ({ newest_first: 'newest first', oldest_first: 'oldest first' } as Record<string, string>)[String(meta.predicate_facts.executed.order_by)] : undefined
const order: Record<string, string> = { 'email.text_search': 'best match first', 'email.ranked_search': 'best match first', 'email.sender_recency': 'newest first',
  'email.mailbox_recency': 'newest first', 'email.participant_recency': 'newest first', 'email.participant_open_threads': 'grouped by what is open', 'email.participant_thread_recency': 'newest first', 'email.contact_sent_recency': 'newest first', 'email.thread_conversation': 'oldest first' }
const names: Record<string, string> = { 'email.text_search': 'Mail search', 'email.ranked_search': 'Mail search', 'email.thread_conversation': 'Mail conversation',
  'email.message_detail': 'Opened mail', 'email.waiting_on_me': 'Mail waiting for the user', 'email.draft_recency': 'Mail drafts' }

/** Several mails or conversations opened in one read, each as if it was opened alone. */
function openedMails(page: Row, cite?: CitationHeading): string | undefined {
  const items = rows(page.records)
  if (!items.length || items.length !== list(page.records).length) return
  const pages = items.map(item => item.page).filter(object)
  if (pages.length !== items.length || pages.some(item => !object(item.read_adapter_meta) || !String(item.read_adapter_meta.query_shape).startsWith('email.'))) return
  const texts = pages.map(item => mailMarkdown({ records: item.records, read_adapter_meta: item.read_adapter_meta, limitations: item.limitations,
    local_time_zone: item.local_time_zone ?? page.local_time_zone, freshness: item.freshness ?? page.freshness }, cite))
  if (texts.some(text => text === undefined)) return
  const notes = [page.limitations, ...list(page.warnings).map(item => object(item) ? item.message : item)].flat().filter((note): note is string => typeof note === 'string')
  const follow = notes.map(note => /^(\d+) of (\d+) references follow: (.*?)\. Read them with/s.exec(note)).find(Boolean)
  const unlisted = notes.map(note => /^(\d+) of (\d+) references remain unlisted/.exec(note)).find(Boolean)
  const print = printer(page, cite)
  // The page has no room for all of them. What is missing is named by the signs that open it.
  const missing = follow ? follow[3]!.split(', ').map(ref => cite?.sign?.(ref) ?? print.handle(ref)).join(', ') : ''
  return [follow || unlisted ? '## ' + pages.length + ' of ' + (follow ?? unlisted)![2] + ' opened, the others did not fit' : '## ' + pages.length + ' opened',
    follow && 'Not opened yet: ' + missing + '. Open them with the same read and only these references.',
    unlisted && unlisted[1] + ' are not opened yet. Repeat the read with fewer references.',
    // The way on is that of one mail, not of the whole list.
    ...texts.map((text, at) => text!.replace(/^## Opened mail\n+/, '').split('\n').filter(line => line !== 'Opened completely.' && (!at || line !== DATA_ONLY && !line.startsWith('The notes stated once above'))).map(line => line.startsWith('>') ? line
      : line.replace(/repeat the same read with page next/i, 'open it alone and then continue with page next')).join('\n').replace(/^\n+/, '').replace(/\n{3,}/g, '\n\n'))].filter(Boolean).join('\n\n')
}

/** Undefined leaves a page to the general view: another record kind, a byte fragment or an unknown encoding. */
export function mailMarkdown(page: Row, cite?: CitationHeading, continued = false): string | undefined {
  const several = openedMails(page, cite)
  if (several) return several
  const meta = page.read_adapter_meta
  const shape = object(meta) && typeof meta.query_shape === 'string' ? meta.query_shape : ''
  if (!object(meta) || !shape.startsWith('email.') || !Array.isArray(page.records)) return
  const records = rows(page.records)
  if (records.length !== page.records.length || records.some(row => typeof row.ref !== 'string' || !row.ref.startsWith('email_message:') || row.content_fragment !== undefined)) return
  const print = printer(page, cite)
  const conversation = shape === 'email.thread_conversation' && records.length ? conversationRows(records) : undefined
  if (shape === 'email.thread_conversation' && records.length && !conversation) return
  // Numbers are issued in display order, before a row can point at a later copy of itself.
  const numbers = new Map<unknown, string>((conversation ?? records).map(row => [row.ref, recordNumber(row, print, cite)]))
  const decoded = shape === 'email.participant_open_threads' ? openThreads(records, meta) : records
  if (!decoded) return
  const blocks = conversation ? conversationMarkdown(conversation, print, numbers)
    : otherFirst(decoded).map(row => (typeof row.body_preview === 'string' ? mailBody : mailRow)(row, numbers.get(row.ref) ?? '', print, numbers))
  // The counts of the search are repeated by each layer. The first line says them once.
  return ['## ' + (names[shape] ?? 'Mail'), newerSender(meta), [readScope(page, records.length, 'matching mails', undefined, continued), records.length > 1 && (inTime(meta) ?? order[shape])].filter(Boolean).join(' · '),
    contacts(meta), readNotes(page, cite, [...mailState(meta, print.zone), ...records.length && cite ? [BY_NUMBER] : []], mailNote(meta)).join('\n'),
    records.length > 0 && DATA_ONLY, ...blocks, ...carrierFields(page, cite), ...carrierFields(meta, cite, new Set([...READER, 'mailbox_status', 'index_lag', 'recency_coverage', 'recency_answerability']))]
    .filter(Boolean).join('\n\n')
}

/** The latest mail of one sender, for the direct tool and for a program. A page whose sender or records are
 * not bound to this read is left to the general view, which names the candidates. */
export function directMailMarkdown(page: Row, payload: Row, cite?: CitationHeading) {
  return latestMailMarkdown(page, { headers: payload.view === 'headers', resumed: payload.page === 'next', direct: true }, cite)
}
export function latestMailMarkdown(page: Row, options: { headers: boolean; resumed: boolean; direct: boolean }, cite?: CitationHeading): string | undefined {
  const view = senderPage(page, options.direct)
  if (!view || options.headers && view.rows.some(row => row.direction !== 'inbound')) return
  if (!options.headers && !object(view.rows[0]!.latest_message_detail)) return
  // Without numbers there is no sign that opens a mail here, and an address is never shown.
  const meta = page.read_adapter_meta as Row, print = { ...printer(page, cite), handle: cite?.handle ?? (() => '') }
  const numbers = new Map<unknown, string>(view.rows.map(row => [row.ref, recordNumber(row, print, cite)]))
  const read = object(page.freshness) ? recordMoment(page.freshness.fetched_at, print.zone) : undefined
  const selection = senderCounts(page, view.rows.length)
  const scope = selection?.lowerBound
    ? { ...page, coverage: { ...object(page.coverage) && page.coverage, lower_bound: true } } : page
  const older = !view.more ? undefined
    : options.direct && !(object(page.paging_facts) && page.paging_facts.more_available === false)
      ? 'for older ones repeat mail_latest with page="next"'
      : !options.direct && page.nextCursor ? 'for older ones repeat with nextCursor="previous"'
        : 'older ones exist, their continuation is not confirmed'
  return ['## ' + (options.resumed ? 'Older visible mail' : 'Latest visible inbound mail'), newerSender(meta),
    [readScope(scope, view.rows.length, 'mails', older, options.resumed),
      !options.resumed && selection && (selection.lowerBound ? 'at least ' : '') + selection.omitted + ' more not shown',
      'newest first', read && 'read ' + read].filter(Boolean).join(' · '),
    contacts(meta), readNotes(page, cite, [...mailState(meta, print.zone, !!selection), ...cite ? [BY_NUMBER] : []], mailNote(meta)).join('\n'),
    DATA_ONLY, options.headers && 'Only the headers were requested. For the text use view="original".',
    ...otherFirst(view.rows).map(row => options.headers ? [row.same_name_other_address && OTHER_ADDRESS, ...heading(row, numbers.get(row.ref) ?? '', print.zone), ...facts({ ...row, attachments: [], attachment_count: 0, has_attachments: false }, print, numbers)].filter(Boolean).join('\n')
      : mailRow(row, numbers.get(row.ref) ?? '', print, numbers))].filter(Boolean).join('\n\n')
}

/** What the user set for the mails SARA writes. The server reads it with the mails sent to one address, beside the page. */
export function writingRules(context: unknown): string {
  if (!object(context)) return ''
  if (context.status === 'unavailable') return 'The rules of the user for writing mails could not be read. Say so if you write a mail now.'
  const rules = [context.instruction, ...Array.isArray(context.rules) ? context.rules : []].filter((rule): rule is string => typeof rule === 'string' && Boolean(rule.trim()))
  // A rule can be the user's own while the instruction is still the default one.
  const own = Array.isArray(context.rules) && context.rules.some(rule => typeof rule === 'string' && Boolean(rule.trim()))
  const origin = context.instruction_origin !== 'product_default' ? 'Rules of the user for writing mails'
    : own ? 'Rules for writing mails, first the default, then those of the user' : 'Default rules for writing mails, the user set none of their own'
  return rules.length ? '## ' + origin + '\nThey apply to every mail you write.\n' + rules.map(quoteLines).join('\n>\n') : 'The user has set no rules for writing mails.'
}
