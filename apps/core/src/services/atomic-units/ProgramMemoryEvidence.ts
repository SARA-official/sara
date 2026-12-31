import { recoveredProgramView } from '../../ai-employees/canonical/runtime/recoveredProgramView'
import { hidePositions } from '../../ai-employees/canonical/runtime/returnedEvidence'
import { searchContent } from '../../ai-employees/canonical/runtime/searchContent'
import type { BoundHostRead, HostRead } from '../../ai-employees/canonical/sdk/hostReadEvidence'

export const PROGRAM_SOURCE_REQUIRED = 'RUN_STATEMENT_POLICY:PROGRAM_SOURCE_REQUIRED'

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function hostRead(value: unknown): HostRead | undefined {
  return object(value) && object(value.host) ? value.host as unknown as HostRead : undefined
}

export function hasProgramReadIssue(reads: readonly unknown[]) {
  return reads.some(read => {
    const host = hostRead(read)
    return host?.shape === 'invalid_result_shape' || host?.status === 'denied' ||
      host?.status === 'failed' || host?.status === 'invalid_result_shape'
  })
}

// A mixed program can still establish a fact when one independent host
// original contains precisely that statement, not an assessment or a label.
export function exactProgramOriginal(reads: readonly unknown[], statement: string, quote?: string) {
  if (!quote || statement !== quote) return false
  return reads.some(read => {
    const host = hostRead(read)
    if (!object(read) || host?.status !== 'served' || !Array.isArray(host.page?.items)) return false
    return host.page.items.some(item => {
      if (!object(item)) return false
      if (read.operation === 'knowledge.search') return !item.qualification && item.value === quote
      if (read.operation === 'mail.latest' && object(item.latest_message_detail)) {
        const { records } = item.latest_message_detail
        return Array.isArray(records) && records.some(record => object(record) && record.ref === item.ref &&
          typeof item.ref === 'string' && record.body_truncated === false && record.has_more_body === false &&
          record.speaker_text === quote)
      }
      return read.operation === 'workspace_read' && object(read.workspaceScope) && read.workspaceScope.entity === 'chat' &&
        Array.isArray(item.messages) && item.messages.some(msg => object(msg) && msg.role === 'user' &&
          msg.complete === true && msg.content === quote)
    })
  })
}

// No technical identifiers, raw host pages or duplicated guest data in the
// pass. The original pages stay available for authorized server-side checks.
export function programMemoryView(reads: readonly unknown[], result: string) {
  const sources = reads.flatMap(read => {
    const host = hostRead(read)
    return host && object(read) ? [{ status: host.status, shape: host.shape, rows: read.rows, complete: read.complete }] : []
  })
  const bound = reads.filter((read): read is BoundHostRead => !!hostRead(read) && object(read) &&
    typeof read.operation === 'string' && typeof read.call === 'number')
  if (hasProgramReadIssue(reads)) {
    const usable = bound.filter(read => read.host.status === 'served' && read.host.shape !== 'invalid_result_shape')
    const result = recoveredProgramView(usable, undefined)
    return { reads: sources, original_required: true, ...(result && { result }) }
  }
  // An original result is a guest copy of a page, including its private cursor.
  // Never send that copy. Only a verified host page may supply its Markdown.
  if (bound.some(read => read.host.shape === 'original')) {
    const markdown = bound.length === reads.length && recoveredProgramView(bound, undefined)
    return markdown ? { reads: sources, result: markdown } : { reads: sources, original_required: true }
  }
  return { reads: sources, result: hidePositions(searchContent(result),
    bound.flatMap(read => [read.nextCursor, read.resumeCursor])) }
}
