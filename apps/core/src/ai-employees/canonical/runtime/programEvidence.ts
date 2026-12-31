// Display already returned pages only. Keep the executable SDK value and its signed
// receipt intact. An arbitrary guest projection is never evidence of a complete read.
import type { CitationHeading } from '../session/knowledgeCitations'
import { isDeepStrictEqual } from 'node:util'
import { workspaceRecordSourceTitle } from '@sara/contracts'
import { changeStore } from '../sdk/chatReads'
import { knowledgeTime } from './knowledgePresentation'
import { searchContent } from './searchContent'
import { literal } from '../start/firstInputMarkdown'

type Row = Record<string, unknown>
const row = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value)
const lines = (value: unknown): value is string[] => Array.isArray(value) && value.every(x => typeof x === 'string')

function knowledgePage(page: Row, items: Row[], source: Row, guest = false, cite?: CitationHeading,
  refs?: readonly (string | null)[], stated = new Set<string>()) {
  if (!lines(source.titles) || !lines(source.limitations) || !row(page.coverage) ||
      page.coverage.shown !== items.length || page.coverage.absence_proven !== false ||
      page.total !== null || source.titles.length !== items.length ||
      Object.keys(page).some(k => !['items', 'complete', 'coverage', 'source', 'total', 'nextCursor'].includes(k)) ||
      Object.keys(source).some(k => !['titles', 'limitations'].includes(k)) ||
      Object.keys(page.coverage).some(k => !['shown', 'has_more', 'absence_proven'].includes(k))) return
  const titles = source.titles
  const body: string[] = []
  const quote = (text: string) => literal(guest ? searchContent(text) : text)
  for (const [index, item] of items.entries()) {
    if (item.title !== titles[index] || typeof item.title !== 'string' || typeof item.value !== 'string' ||
        typeof item.observed_at !== 'string' || typeof item.recorded_at !== 'string' ||
        Object.keys(item).some(k => !['title','value','origin','qualification','observed_at','recorded_at','line'].includes(k)) ||
        (item.origin !== undefined && typeof item.origin !== 'string') ||
        (item.qualification !== undefined && typeof item.qualification !== 'string')) return
    const observed = knowledgeTime(item.observed_at, item.title.startsWith('Observation · '))
    body.push(['### ' + (cite?.(item.title, refs?.[index]) ?? '') + quote(item.title), item.origin && quote(item.origin as string), item.qualification && quote(item.qualification),
      item.title.endsWith(observed) && observed !== 'Time unverified' ? '' : 'Observed ' + quote(item.observed_at),
      item.observed_at === item.recorded_at ? '' : 'Recorded ' + quote(item.recorded_at),
      item.line === 'beginning' && 'Only the beginning. Open the entry with knowledge read_mode detail and its number as record_ref.',
      searchContent(item.value).split('\n').map(line => '> ' + line).join('\n')].filter(Boolean).join('\n'))
  }
  // A settled promise may contain a custom projection. Never bind a guest
  // position, completion claim or source identity to a real read.
  if (guest) return ['Program reports ' + items.length + ' values. Coverage unverified.',
    ...source.limitations.map(text => literal(searchContent(text))), ...body].join('\n\n')
  // A note that covers every read of one program result is stated with the first of them.
  const repeated = source.limitations.filter(note => stated.has(note)).length
  const limitations = source.limitations.filter(note => !stated.has(note))
  limitations.forEach(note => stated.add(note))
  return ['## Knowledge evidence', items.length + ' shown. Total matching facts unknown. Absence unverified.',
    'Measurements describe the source date unless explicitly dated otherwise. Current conditions require current evidence.',
    page.complete ? 'Requested window read.' : 'Partial coverage.',
    page.nextCursor ? 'More available via the same read with nextCursor="previous".'
      : page.coverage.has_more ? 'More reported, no cursor supplied.' : '',
    ...limitations.map(literal), repeated ? 'The notes stated once above apply to this read as well.' : '', ...body, cite?.knowledgeTally?.()].filter(Boolean).join('\n\n')
}

export function reportedKnowledge(page: Row) {
  if (Array.isArray(page.items) && page.items.every(row) && row(page.source))
    return knowledgePage(page, page.items, page.source, true)
}

const brokerPage = (page: Row) => Object.keys(page).every(k => ['status','intent','read_adapter_meta','coverage','freshness','provenance',
    'trust','warnings','local_time_zone','complete','nextCursor','completeness','reason','limitations','receipt',
    'delivery_scope','paging_facts','tool_broker_session_id','record_change_references','items','total','source'].includes(k))

// Only the host receipt can link an empty deadline page to an outstanding SDK
// operation. A guest value alone cannot prove that "previous" will be usable.
export function knowledgeDeadline(page: Row, reads: unknown) {
  const { read_adapter_meta: meta, source } = page
  if (!row(meta) || !row(source)) return
  const changes = meta.query_shape === 'current_state.deadline_unserved'
  if ((!changes && meta.query_shape !== 'knowledge.deadline_unserved') || !brokerPage(page) ||
      page.status !== 'partial' || page.completeness !== 'partial' || page.reason !== 'time_limit' ||
      page.complete !== false || page.total !== null || !Array.isArray(page.items) || page.items.length ||
      typeof page.nextCursor !== 'string' || !/^pg_[a-f0-9]{32}$/u.test(page.nextCursor) ||
      !Array.isArray(reads) || !reads.every(row)) return
  const matching = reads.filter(r => r.nextCursor === page.nextCursor)
  const read = matching[0]
  if (matching.length !== 1 || !read ||
      (read.operation !== (changes ? 'knowledge.changes' : 'knowledge.search') && read.operation !== 'workspace_read') ||
      read.reason !== 'time_limit' || read.complete !== false || read.rows !== 0 || !row(read.workspaceScope) ||
      !row(read.workspaceScope.selectors) || read.workspaceScope.entity !== read.workspaceScope.selectors.domain ||
      reads.some(r => r.resumeCursor === page.nextCursor || (r !== read && r.operation === read.operation &&
        r.nextCursor && isDeepStrictEqual(r.workspaceScope, read.workspaceScope)))) return
  const { read_outcome: outcome, answerability, continuation } = meta
  const selectors = read.workspaceScope.selectors
  let scope = ''
  if (changes) {
    const { date_range: range, stores } = selectors
    if (selectors.domain !== 'current_state' || selectors.read_mode !== 'changes_digest' ||
        selectors.answer_contract !== 'list' || !row(answerability) || answerability.executed_shape !== meta.query_shape ||
        !row(range) || typeof range.from !== 'string' || typeof range.to !== 'string' ||
        ![range.from, range.to].every(t => /^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})$/u.test(t)) ||
        !(Date.parse(range.from) < Date.parse(range.to)) ||
        (stores !== undefined && (!lines(stores) || !stores.every(s => changeStore.safeParse(s).success)))) return
    scope = 'Window [' + range.from + ', ' + range.to + ').' +
      (lines(stores) && stores.length ? ' Stores: ' + stores.join(', ') + '.' : '')
  } else if (selectors.domain !== 'knowledge' || selectors.read_mode !== 'search' ||
      typeof selectors.question !== 'string' || !selectors.question.trim()) return
  if (!row(outcome) || outcome.status !== 'deadline' || outcome.retryable !== true ||
      (outcome.state !== undefined && (outcome.state !== 'still_running' ||
        outcome.cursor_consumed !== false || outcome.records_delivered_this_page !== 0 ||
        typeof outcome.waited_ms !== 'number' || !Number.isSafeInteger(outcome.waited_ms) || outcome.waited_ms < 0 ||
        !row(answerability) || outcome.directive !== answerability.directive)) ||
      typeof outcome.timeout_ms !== 'number' || !Number.isSafeInteger(outcome.timeout_ms) || outcome.timeout_ms <= 0 ||
      typeof outcome.elapsed_ms !== 'number' || !Number.isSafeInteger(outcome.elapsed_ms) || outcome.elapsed_ms <= 0 ||
      !row(continuation) || continuation.supported !== true || !row(answerability) ||
      answerability.reason_code !== 'read_deadline_exceeded' || answerability.answerability !== 'INSUFFICIENT' ||
      !row(page.coverage) || page.coverage.absence_proven !== false || page.coverage.completeness !== 'unknown' ||
      !row(meta.coverage) || meta.coverage.complete_for_request !== false || meta.coverage.predicate_exhausted !== false ||
      [meta.coverage, page.coverage].some(c => c.status !== 'unknown' || c.has_more !== true || c.returned_count !== 0 ||
        c.examined_count !== 0 || c.negative_claims_allowed !== false)) return
  // Only fold the repeated adapter notices. Preserve unexpected notes and custom projections verbatim.
  const limits = source.limitations
  if (source.reason !== 'time_limit' || Object.keys(source).some(k => !['refs','limitations','reason'].includes(k)) ||
      !lines(source.refs) || source.refs.length || !lines(meta.source_refs) || meta.source_refs.length ||
      !lines(limits) || limits.length !== 4 || limits[0] !== answerability.directive ||
      !limits[0]?.includes('Call the same read with page next') || !limits[1]?.startsWith('If you reply with this read still open') ||
      !limits[2]?.includes("'" + String(meta.query_shape) + "'") || !limits[3]?.startsWith('No authorized result page completed') ||
      !isDeepStrictEqual(limits, meta.limitations) || !isDeepStrictEqual(limits, page.limitations) ||
      !isDeepStrictEqual(page.warnings, limits.map(message => ({ code: 'PARTIAL_RESULT', message })))) return
  return [changes ? '## Change digest interrupted' : '## Knowledge search interrupted', scope,
    outcome.state === 'still_running'
      ? 'Still running on the server. This wait ' + outcome.waited_ms + ' ms (budget ' + outcome.timeout_ms +
        ' ms). Total since the original read began ' + outcome.elapsed_ms + ' ms. The cursor was not consumed.'
      : 'Elapsed ' + outcome.elapsed_ms + ' ms. Time limit ' + outcome.timeout_ms + ' ms for this read alone, not for the program.',
    '0 records delivered. No verified checkpoint. Coverage and total unknown. This cannot prove absence.',
    read.operation === 'workspace_read'
      ? 'Resume sara.workspace_read with the identical read object and outer nextCursor="previous" in this turn. Keep the operation and all selectors unchanged.'
      : changes ? 'Resume sara.knowledge.changes with identical from, to and stores and nextCursor="previous" in this turn. Do not recalculate the end time.'
      : 'Resume sara.knowledge.search with the same question and category and nextCursor="previous" in this turn.',
    'If still incomplete when replying, name the read and what remains unchecked in the user’s language. Tell them they can say “continue”.',
  ].filter(Boolean).join('\n')
}

// This projection is specific to one unambiguously resolved, complete original.
// An attachment, ambiguous selection or partial body retains its full reader contract.
function latestMail(page: Row, items: Row[], source: Row, cite?: CitationHeading) {
  if (!brokerPage(page)) return
  const meta = page.read_adapter_meta
  const mail = items[0]
  if (!row(meta) || meta.query_shape !== 'email.sender_recency' || items.length !== 1 || !mail ||
      !row(meta.answerability) || !row(meta.answerability.resolution) ||
      meta.answerability.resolution.outcome !== 'unambiguous' || !lines(source.refs) ||
      typeof mail.ref !== 'string' || !mail.ref.startsWith('email_message:') || !source.refs.includes(mail.ref) ||
      !row(mail.latest_message_detail) || !row(page.coverage) || typeof page.local_time_zone !== 'string') return
  const { records, read_adapter_meta: detail } = mail.latest_message_detail
  if (!Array.isArray(records) || records.length !== 1 || !row(records[0]) || records[0].ref !== mail.ref ||
      !row(detail) || !row(detail.coverage) || detail.coverage.complete_for_request !== true ||
      detail.coverage.has_more !== false || !row(detail.continuation) || detail.continuation.token ||
      !lines(detail.limitations) || !lines(page.limitations) || !lines(source.limitations)) return
  const message = records[0]
  if (message.body_truncated !== false || message.has_more_body !== false || typeof message.body_preview !== 'string' ||
      !Number.isSafeInteger(message.body_chars) || message.body_chars !== Array.from(message.body_preview).length ||
      message.body_chars !== message.body_total_chars || !Array.isArray(message.attachments) ||
      message.attachments.length || message.attachments_has_more || mail.has_attachments || mail.attachments_has_more) return
  let title: string
  try { title = workspaceRecordSourceTitle(mail, 'de', page.local_time_zone) }
  catch { return }
  // The reader repeats the same warnings on several transport layers.
  const limits = new Set([...page.limitations, ...source.limitations, ...detail.limitations])
  const warnings = Array.isArray(page.warnings) ? page.warnings.filter(w =>
    !row(w) || typeof w.message !== 'string' || !limits.has(w.message)) : page.warnings
  const { ref: _ref, message_id: _id, thread_ref: _thread, view_hash: _view, message_id_header: _header,
    references: _references, in_reply_to: _inReplyTo, segments, source_links, ...original } = message
  const clean = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(clean)
    if (!row(value)) return value
    return Object.fromEntries(Object.entries(value).filter(([key]) =>
      !['id','person_ref','contact_ref','text_hash','orig_message_id','reply_to_segment','judgment_ref'].includes(key) &&
      !key.endsWith('_ref')).map(([key, v]) => [key, clean(v)]))
  }
  return {
    evidence: '## Latest imported mail\n### ' + (cite?.(title, mail.ref) ?? '') + literal(title) + '\nSender recency alone cannot establish whether anyone replied. Other matching messages have separate coverage.',
    original: clean(original), links: clean(source_links),
    // Speaker text retains quotation boundaries. Keep all segments when that rendition is absent.
    ...(!message.speaker_text ? { segments: clean(segments) } : {}),
    correspondence: clean(mail.correspondence), overall: clean(meta.answerability),
    selection: { coverage: meta.recency_coverage, answerability: clean(meta.recency_answerability) },
    trust: page.trust, warnings: clean(warnings),
    coverage: page.coverage, complete: page.complete, status: page.status, reason: page.reason,
    shown: items.length, total: page.total, freshness: page.freshness, index: meta.index_lag,
    local_time_zone: page.local_time_zone,
    mailboxes: clean(meta.mailbox_status),
    body: { coverage: detail.coverage, answerability: detail.answerability },
    limitations: [...limits],
    olderMessages: page.nextCursor ? 'Available via the same read with nextCursor="previous". The body is already read.' : undefined,
  }
}

export function programEvidence(value: Row, reads?: unknown, cite?: CitationHeading, refs?: readonly (string | null)[],
  stated?: Set<string>) {
  if (typeof value.complete !== 'boolean' || !Array.isArray(value.items) || !value.items.every(row) ||
      !row(value.source) || !(value.nextCursor === null || typeof value.nextCursor === 'string')) return
  return knowledgeDeadline(value, reads) ?? knowledgePage(value, value.items, value.source, false, cite, refs, stated) ??
    latestMail(value, value.items, value.source, cite)
}
