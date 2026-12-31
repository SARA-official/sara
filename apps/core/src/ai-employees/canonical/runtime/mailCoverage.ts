// A sender page counts matching messages. Neither mailbox syncs nor opened bodies enter this count.
import { isDeepStrictEqual } from 'node:util'
import type { BoundHostRead } from '../sdk/hostReadEvidence'
import { object } from '../sdk/returnedPages'

type Row = Record<string, unknown>
export type MailCoverage = {
  shown: number
  examined: number
  omitted: number
  lowerBound: boolean
  canContinue: boolean
  /** Exactly one mail was asked for, the older ones are no gap for the reader. */
  single?: boolean
}
export type MailObservation = { selectors: Row; counts?: MailCoverage }

/** What an answer says about mail coverage, in one place. The application lists the full facts under the
 * answer, so the text carries a gap only when it matters for this answer. */
export const MAIL_ANSWER = { gap: 'The application shows such gaps under the answer. Say nothing about them in the answer or its details unless one concerns this very question, such as a mailbox that stopped syncing when the question is about new or latest mail; then one sentence of your own.',
  counted: 'The application shows under the answer how many mails matched, how many are not shown and the way to them. Do not repeat these numbers in the text.' }

const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0

export function senderCounts(page: Row, shown: number) {
  const meta = page.read_adapter_meta
  if (!object(meta) || meta.query_shape !== 'email.sender_recency') return
  const coverage = { ...object(page.coverage) && page.coverage, ...object(meta.coverage) && meta.coverage }
  if (coverage.has_more !== true || coverage.status === 'failed' || !shown ||
      (coverage.returned_count !== undefined && coverage.returned_count !== shown)) return
  // Mails not checked for a reply yet are no known matches. The page itself says how many there can be at most.
  if (coverage.upper_bound === true) return
  const examined = coverage.examined_count ?? coverage.total_count
  if (!count(examined) || examined <= shown) return
  const omitted = coverage.omitted_count ?? examined - shown
  if (!count(omitted) || omitted !== examined - shown) return
  const lowerBound = coverage.lower_bound === true || Array.isArray(meta.limitations) &&
    meta.limitations.some(line => typeof line === 'string' && line.includes('the reported match total is a floor'))
  return { shown, examined, omitted, lowerBound }
}

function observation(request: unknown, page: Row, rows: unknown, canContinue: boolean): MailObservation[] {
  if (!object(request) || request.domain !== 'email' || !Array.isArray(rows) ||
      !object(page.read_adapter_meta) || page.read_adapter_meta.query_shape !== 'email.sender_recency' ||
      page.error_code || page.status === 'error' || page.status === 'failed') return []
  const { page: _page, status_message: _progress, ...selectors } = request
  const counts = senderCounts(page, rows.length)
  return [{ selectors, ...(counts && { counts: { ...counts, canContinue, ...(request.count === 1 ? { single: true } : {}) } }) }]
}

export function directMailCoverage(request: Row, envelope: Row) {
  if (envelope.error_code || envelope.status === 'error' || envelope.status === 'failed') return []
  const page = object(envelope.result) ? envelope.result : envelope
  const facts = envelope.paging_facts ?? page.paging_facts
  return observation(request, page, page.records, object(facts) && facts.more_available === true)
}

export function programMailCoverage(reads: readonly BoundHostRead[]) {
  return reads.flatMap(read => {
    const { page, status } = read.host
    if (!page || (status !== 'served' && status !== 'empty') ||
        (read.operation !== 'mail.latest' && read.operation !== 'workspace_read')) return []
    return observation(read.workspaceScope?.selectors, page, page.items,
      typeof read.nextCursor === 'string' && !!read.nextCursor)
  })
}

// The count on a resumed read starts at that page. A completed page retires the older notice.
// Never sum overlapping reads, even when their page sizes happen to match.
export function latestMailCounts(observations: readonly MailObservation[]) {
  const latest: MailObservation[] = []
  for (const observation of observations) {
    const index = latest.findIndex(item => isDeepStrictEqual(item.selectors, observation.selectors))
    if (index < 0) latest.push(observation)
    else latest[index] = observation
  }
  return latest.flatMap(item => item.counts ?? [])
}
