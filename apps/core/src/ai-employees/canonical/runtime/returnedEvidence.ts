// Display verified, unchanged host pages. Keep the signed receipt, executable
// program and all continuations outside the provider-facing Markdown.
import type { CitationHeading } from '../session/knowledgeCitations'
import { returnedPages, object } from '../sdk/returnedPages'
import { literal } from '../start/firstInputMarkdown'
import { chatMarkdown, transcriptUnavailable } from './chatEvidence'
import { knowledgeDeadline, programEvidence } from './programEvidence'
import { contactMarkdown, listUnavailable } from './returnedRecords'
import { failureText } from './failureText'
import { searchContent } from './searchContent'
import { latestMailMarkdown } from './mailMarkdown'
import { generalMarkdown, shapedMarkdown } from './readPageMarkdown'
import { adjusted, leftOut } from './recordMarkdown'

type Row = Record<string, unknown>

export function returnedEvidence(receipt: Row, pageCalls: unknown, cite?: CitationHeading,
  knowledgeRefs?: ReadonlyMap<number, readonly (string | null)[]>,
  // Set when the caller renders one read of a larger program. Only the blocks are
  // returned, so a single page never states how the whole program or its siblings ended.
  onReadOnly?: (failures: number) => void): string | undefined {
  const render = () => renderPages(receipt, pageCalls, cite, knowledgeRefs, onReadOnly)
  return cite?.project ? cite.project(render) : render()
}

function renderPages(receipt: Row, pageCalls: unknown, cite?: CitationHeading,
  knowledgeRefs?: ReadonlyMap<number, readonly (string | null)[]>,
  onReadOnly?: (failures: number) => void): string | undefined {
  const { reads, result, delivery_coverage: delivery } = receipt
  const interrupted = receipt.error_code === 'incomplete_read' && typeof receipt.message === 'string' &&
    object(result) && result.incomplete === true && object(delivery) && delivery.complete_for_request === false
  if (receipt.operation !== 'code.run' || !Array.isArray(reads) || !reads.every(object) ||
      !object(delivery) || typeof delivery.complete_for_request !== 'boolean' || !object(result) ||
      !Array.isArray(pageCalls) || !pageCalls.every(object) || pageCalls.length !== reads.length ||
      new Set(pageCalls.map(m => m.call)).size !== reads.length ||
      Object.keys(receipt).some(k => !['operation','reads','result','delivery_coverage'].includes(k) &&
        !(interrupted && (k === 'error_code' || k === 'message'))) ||
      Object.keys(result).some(k => !['result','incomplete','reasons'].includes(k)) ||
      (result.reasons !== undefined && (!Array.isArray(result.reasons) ||
        result.reasons.some(reason => reason !== 'incomplete_read')))) return
  const pages = returnedPages(result.result)
  if (!pages?.length || pages.length !== reads.length) return
  const blocks = []
  const stated = new Set<string>()
  let deadlines = 0, failures = 0
  const byCall = new Map(reads.map(read => [read.call, read]))
  const calls = new Map(pageCalls.map(m => [m.label, m.call]))
  for (const { label = null, page } of pages) {
    const read = byCall.get(calls.get(label))
    if (!read) return
    const beforeFailures = failures
    const name = read.operation
    // A data.query row page comes from the same authorized reader. Counts and document projections have their own view.
    const workspace = name === 'workspace_read' || name === 'data.query' && object(page.read_adapter_meta) &&
      !(object(page.requested) && page.requested.select === 'count')
    if (name !== 'mail.latest' && name !== 'knowledge.search' && name !== 'knowledge.changes' && !workspace) return
    let text: string | undefined
    if (typeof page.error_code === 'string' && read.complete === false && read.rows === null &&
        typeof page.message === 'string' && page.message === read.reason && typeof page.corrective_action === 'string') {
      failures++
      const denied = /^(?:DENIED|FORBIDDEN|PERMISSION_DENIED|SOURCE_NOT_AUTHORIZED|SDK_SOURCE_NOT_AUTHORIZED)$/.test(page.error_code)
      text = denied ? 'Read denied. No absence established. Do not repeat this read.'
        : ['Read failed · ' + literal(searchContent(failureText(page.error_code))) + '. Coverage unknown. This is not an empty result.',
          literal(searchContent(page.message.replace(/^\[([A-Z_]+)\] /, (prefix, code: string) => failureText(code) === code ? prefix : ''))), literal(searchContent(page.corrective_action))].join('\n')
    } else {
      if (!Array.isArray(page.items) || read.rows !== page.items.length ||
          (read.reason != null && read.reason !== 'source_incomplete' && read.reason !== 'time_limit') ||
          page.nextCursor !== read.nextCursor || read.complete !== page.complete) return
      const timedOut = read.reason === 'time_limit'
      const refs = typeof read.call === 'number' ? knowledgeRefs?.get(read.call) : undefined
      const evidence = timedOut ? knowledgeDeadline(page, reads) : programEvidence(page, reads, cite, refs, stated)
      let stopped: string | undefined
      if (timedOut) {
        // One read without a text of its own must not turn the whole program into raw fields.
        // Without the scope of the read its continuation belongs to nothing, so then nothing is said.
        if (!evidence && object(read.workspaceScope)) stopped = programPage(page, read, cite)
        if (!evidence && !stopped) return
        deadlines++
      }
      const rows = name === 'data.query' && object(page.coverage) ? { ...page, coverage: {
        ...page.coverage, returned_count: page.coverage.returned_count ?? page.coverage.returned,
        examined_count: page.coverage.examined_count ?? page.coverage.examined, omitted_count: page.coverage.omitted_count ?? page.coverage.omitted,
      } } : page
      text = name === 'mail.latest' ? latestMailMarkdown(page, { headers: !(object(page.items[0]) && page.items[0].latest_message_detail),
        resumed: Boolean(read.resumeCursor), direct: false }, cite)
        : typeof evidence === 'string' ? evidence : workspace
          ? stopped ?? chatMarkdown(rows, true, cite, stated) ?? contactMarkdown(rows, cite) ?? programPage(rows, read, cite) : stopped ?? (name === 'knowledge.changes' ? programPage(page, read, cite) : undefined)
    }
    if (!text && workspace && object(page.read_adapter_meta) &&
        ['chat.thread_recency', 'contact.list'].includes(String(page.read_adapter_meta.query_shape))) {
      failures++
      text = listUnavailable
    }
    if (!text && workspace && object(page.read_adapter_meta) &&
        page.read_adapter_meta.query_shape === 'chat.transcript') {
      // The host binding is intact. Withhold the unverified transcript only,
      // without falling back to a raw envelope or losing its verified neighbours.
      failures++
      text = transcriptUnavailable
    }
    if (!text) return
    const selectors = object(read.workspaceScope) ? read.workspaceScope.selectors : undefined
    const question = object(selectors) && typeof selectors.question === 'string' ? selectors.question : ''
    const scope = [name, name === 'knowledge.changes' && 'Change digest', object(read.workspaceScope) && workspace && read.workspaceScope.entity, read.resumeCursor && 'continued page',
      question && literal(searchContent(question))].filter(Boolean).join(' · ')
    const outcome = failures !== beforeFailures ? 'no verified data' : read.reason === 'time_limit'
      ? 'time limit' : read.rows === 0 ? 'empty page' : read.rows === 1 ? '1 entry returned' : String(read.rows) + ' entries returned'
    blocks.push('## ' + scope + ' · ' + outcome + '\n\n' + text)
  }
  // Never project a failed program as successful or hide an unrelated failure.
  if (interrupted && (!deadlines || deadlines + failures !== reads.length)) return
  const positions = reads.flatMap(read => [read.nextCursor, read.resumeCursor])
  if (onReadOnly) {
    onReadOnly(failures)
    return hidePositions(blocks.join('\n\n'), positions)
  }
  const summary = deadlines || failures
    ? (reads.length - deadlines - failures) + ' returned data. ' + deadlines + ' interrupted by a time limit. ' + failures + ' failed. '
    : reads.length + ' returned data. No read timed out in this program. '
  const rendered = [interrupted ? '# Program failed · incomplete reads' : '# Reads in this program', summary +
    (delivery.complete_for_request && !deadlines && !failures ? 'Requested scope covered.' : 'Coverage is partial. Absence is unverified.'),
    'Dated source reports are evidence about their subject, not receipts for these operations.',
    ...blocks].join('\n\n')
  return hidePositions(rendered, positions)
}

/** The same text as for a direct read. Only the way to the next page is another one inside a program. */
function programPage(page: Row, read: Row, cite?: CitationHeading) {
  const { items, ...rest } = page
  const selectors = object(read.workspaceScope) && object(read.workspaceScope.selectors) ? read.workspaceScope.selectors : {}
  if (!object(page.read_adapter_meta) || ['chat.thread_recency', 'contact.list'].includes(String(page.read_adapter_meta.query_shape))) return
  const native = { ...rest, records: items }
  const text = shapedMarkdown(native, cite) ?? generalMarkdown(native, native, read.resumeCursor ? { ...selectors, page: 'next' } : selectors, cite)
  return text && [text, leftOut(page.not_selected), adjusted(page.argument_repairs)].filter(Boolean).join('\n\n').split('\n').map(line => line.startsWith('>') ? line
    : line.replace(/repeat the (?:same|identical) read with page next/gi, 'repeat identical arguments with outer nextCursor="previous"')).join('\n')
}

// An untrusted question or even a mail can echo an earlier continuation.
export function hidePositions(rendered: string, positions: unknown[]) {
  // "previous" is the public selector, never a secret position.
  const tokens = positions.filter((token): token is string =>
    typeof token === 'string' && token.length > 0 && token !== 'previous').sort((a, b) => b.length - a.length)
  let safe = rendered.replace(/\bpg_[a-f0-9]{32}\b/gi, '[continuation]')
  for (const token of tokens) safe = safe.replaceAll(token, '[continuation]')
  return safe
}
