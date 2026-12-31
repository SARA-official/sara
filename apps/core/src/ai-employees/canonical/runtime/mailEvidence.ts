import type { CitationHeading } from '../session/knowledgeCitations'
import { workspaceRecordSourceTitle } from '@sara/contracts'
import { object } from '../sdk/returnedPages'
import { literal } from '../start/firstInputMarkdown'
import { searchContent, visibleTitle } from './searchContent'
import { recordMoment } from './knowledgePresentation'

type Row = Record<string, unknown>

// Broker timestamps are instants. The minute-only display labels lose the difference
// between dispatch and arrival. Never use an ingestion timestamp as either one.
function mailTime(value: unknown, zone: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)$/.test(value) ||
      !Number.isFinite(Date.parse(value))) return 'unknown'
  if (typeof zone !== 'string') return value
  try {
    const local = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date(value))
    return local + ' (' + zone + ')'
  } catch { return value }
}

export function mailTimes(received: unknown, sent: unknown, zone: unknown) {
  return 'Received ' + mailTime(received, zone) + ' · Sent ' + mailTime(sent, zone)
}

const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 'unknown'
const hasMailboxGap = (status: unknown) => object(status) && (status.inactive !== 0 || status.sync_unavailable !== 0)

function mailboxScope(status: unknown) {
  if (!object(status)) return 'Mailbox counts and sync status unknown.'
  return count(status.active) + ' mailboxes authorized for this selection, ' + count(status.inactive) +
    ' of them not connected (stored mail read, newer mail missing). Of the mailboxes, sync unavailable for ' + count(status.sync_unavailable) +
    ', including ' + count(status.no_recorded_sync) + ' without recorded successful sync. ' +
    'Imported messages remain eligible. The number fully synchronized or opened for content is unknown.'
}

function indexProgress(index: unknown, zone: unknown) {
  if (!object(index)) return ''
  const measured = 'Index measured ' + mailTime(index.measured_at, zone) + '. '
  if (index.status === 'unavailable') return measured + 'Index progress unknown.'
  if (index.status === 'no_pending_jobs') return measured + 'No pending jobs. Index completeness unverified.'
  const scope = index.scope === 'authorized_mailboxes' ? 'authorized mailboxes' :
    index.scope === 'selected_messages' ? 'selected messages' : 'unknown scope'
  return measured + count(index.pending_job_count) + ' pending jobs (indexing ' + count(index.pending_index_job_count) +
    ', preparation ' + count(index.pending_preparation_job_count) + ') for ' + count(index.source_count) +
    ' readable messages in ' + scope + '. Oldest pending job queued at ' + mailTime(index.oldest_pending_at, zone) +
    '. Counts describe processing, not relevance. Progress may be reused for 30 seconds.'
}

// Share the same counts and clocks between both transports and subsequent revalidated turns.
export function mailObservation(read: { fetchedAt: unknown; coverage: Row; mailboxes: unknown; index: unknown;
    opened: number | null }, zone: unknown) {
  const { coverage, opened } = read
  return ['Read ' + mailTime(read.fetchedAt, zone) + '. Messages shown ' + count(coverage.returned_count) +
    ', examined ' + count(coverage.examined_count) + ', omitted ' + count(coverage.omitted_count) +
    '. Message bodies opened on this page ' + count(opened) + '. Examined counts matching records, not bodies.',
    coverage.lower_bound === true && 'The reported match total is a lower bound.',
    mailboxScope(read.mailboxes), indexProgress(read.index, zone)].filter(Boolean).join(' ')
}

/** One mail in one line, for a list that is about something else. A field the row does not have is left out. */
export function mailLine(row: Row, zone: string, cite?: CitationHeading): string {
  const text = (value: unknown) => typeof value === 'string' ? searchContent(value.replace(/\s+/g, ' ').trim()) : ''
  const number = cite?.(workspaceRecordSourceTitle(row, 'de', zone), row.ref).trim() ||
    (typeof row.ref === 'string' && cite?.handle ? cite.handle(row.ref) : '')
  const sender = [...new Set([text(row.from_name), text(row.from_email_norm)])].filter(Boolean).join(' ')
  const received = recordMoment(row.received_at, zone), sent = recordMoment(row.sent_at, zone)
  const beginning = text(row.preview)
  return [(number && number + ' ') + (typeof row.subject === 'string' && row.subject.trim() ? literal(visibleTitle(row.subject.trim())) : 'Mail without a subject'),
    sender && 'from ' + literal(sender), received ? 'received ' + received : sent && 'sent ' + sent,
    beginning && 'text ' + literal(beginning) + (row.preview_cut === false ? '' : ' (beginning only)')].filter(Boolean).join(' · ')
}

function validSenderMeta(meta: unknown): meta is Row & { source_refs: string[]; limitations: string[]; answerability: Row } {
  return object(meta) && meta.query_shape === 'email.sender_recency' && object(meta.answerability) &&
    object(meta.answerability.resolution) && meta.answerability.resolution.outcome === 'unambiguous' &&
    meta.answerability.answerability !== 'INSUFFICIENT' && Array.isArray(meta.source_refs) &&
    Array.isArray(meta.limitations)
}

// A combined receipt has the last page's adapter metadata. Each record must
// match its own source page as well as the combined provenance.
export function senderPage(page: Row, direct: boolean) {
  const { read_adapter_meta: meta, coverage, freshness, local_time_zone: zone } = page
  const rows = direct ? page.records : page.items
  if (!Array.isArray(rows) || !rows.length || !rows.every(object) || !validSenderMeta(meta) ||
      !object(coverage) || (coverage.returned_count ?? rows.length) !== rows.length || !object(freshness) ||
      typeof zone !== 'string' || typeof freshness.fetched_at !== 'string' || !Array.isArray(page.warnings) ||
      (page.status != null && page.status !== 'success' && page.status !== 'partial')) return
  const pages = Array.isArray(page.page_metadata) && page.page_metadata.length
    ? page.page_metadata : [{ record_count: rows.length, read_adapter_meta: meta }]
  const provenance = object(page.provenance) ? page.provenance.source_refs : undefined
  if ((pages.length > 1 || page.provenance !== undefined) && !Array.isArray(provenance)) return
  let index = 0
  for (const source of pages) {
    const local = source?.read_adapter_meta
    if (!validSenderMeta(local) || !Number.isSafeInteger(source.record_count) || source.record_count < 0 ||
        source.record_count > rows.length - index) return
    for (let i = 0; i < source.record_count; i++) {
      const row = rows[index++]!
      const opened = object(row.latest_message_detail) ? row.latest_message_detail.records : undefined
      if (typeof row.ref !== 'string' || !row.ref.startsWith('email_message:') ||
          (row.latest_message_detail && !(Array.isArray(opened) && opened.length === 1 && object(opened[0]) && opened[0].ref === row.ref)) ||
          !local.source_refs.includes(row.ref) || (Array.isArray(provenance) && !provenance.includes(row.ref))) return
    }
  }
  if (index !== rows.length) return
  return { rows, zone, more: coverage.has_more === true }
}

// Validate the full result without formatting the excerpts for each consumer.
export function senderListView(page: Row, request: Row) {
  if (request.domain !== 'email' || request.read_mode !== 'list' || request.answer_contract !== 'list' ||
      request.order_by !== 'newest_first' || request.include_latest_body || !object(page.provenance)) return
  const view = senderPage(page, true)
  const paths = page.mail_detail_paths
  if (!view || view.rows.some(row => row.latest_message_detail) || !Array.isArray(paths) || paths.length !== view.rows.length ||
      !paths.every(label => typeof label === 'string' && /^Mail [1-9]\d*$/.test(label))) return
  return { ...view, paths }
}

