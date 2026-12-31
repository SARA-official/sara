import { object } from '../sdk/returnedPages'
import { literal } from '../start/firstInputMarkdown'
import { reportedKnowledge } from './programEvidence'
import { hidePositions } from './returnedEvidence'
import { searchContent } from './searchContent'

type Row = Record<string, unknown>
const quote = (text: unknown) => typeof text === 'string' && text ? literal(searchContent(text)) : ''

// Rejected promises break the one-to-one page binding. Keep the host ledger
// separate from guest values. Their ordering cannot prove correspondence.
export function settledProgramReport(receipt: Row) {
  const { reads, result } = receipt
  if (receipt.operation !== 'code.run' || !object(result) || !Array.isArray(result.result) ||
      !result.result.some(branch => object(branch) && branch.status === 'rejected') ||
      !Array.isArray(reads) || !reads.length || !reads.every(object) ||
      result.incomplete !== true || receipt.error_code || !object(receipt.delivery_coverage) ||
      receipt.delivery_coverage.complete_for_request !== false ||
      Object.keys(result).some(key => !['result','incomplete','reasons'].includes(key)) ||
      (result.reasons !== undefined && (!Array.isArray(result.reasons) ||
        result.reasons.some(reason => reason !== 'incomplete_read')))) return
  const host = ['## Host reads · partial coverage · absence unverified']
  for (const read of reads) {
    if (read.operation !== 'workspace_read' || typeof read.call !== 'number') return
    const scope = object(read.workspaceScope) ? read.workspaceScope : {}
    const selectors = object(scope.selectors) ? scope.selectors : {}
    const issued = read.nextCursor && read.nextCursor !== read.resumeCursor && typeof read.rows === 'number'
    host.push(['- Read ' + read.call, quote(scope.entity), quote(selectors.read_mode), quote(selectors.category),
      quote(selectors.question), typeof read.rows === 'number' ? read.rows + ' returned' : 'No verified page',
      quote(read.reason), issued && 'Repeat identical arguments with outer nextCursor="previous" for more.'].filter(Boolean).join(' · '))
  }
  const positions = reads.flatMap(read => [read.nextCursor, read.resumeCursor])
  const guestPositions = [...positions]
  const guest = []
  for (const branch of result.result) {
    if (!object(branch) || Object.keys(branch).length !== 2) return
    if (branch.status === 'rejected' && object(branch.reason) && Object.keys(branch.reason).length === 1 &&
        typeof branch.reason.code === 'string') {
      guest.push('Rejected ' + quote(branch.reason.code))
      continue
    }
    const value = branch.value
    if (branch.status !== 'fulfilled' || !object(value)) return
    if (value.error_code === 'UPSTREAM_ERROR' && object(value.detected) &&
        object(value.detected.tool_broker_error) && typeof value.corrective_action === 'string') {
      const problem = value.detected.tool_broker_error
      guest.push(['Reported error', quote(value.error_code), quote(value.detected.broker_error_code),
        quote(problem.error_class), quote(value.message), quote(value.what_went_wrong),
        quote(value.corrective_action)].filter(Boolean).join('\n'))
    } else {
      const report = reportedKnowledge(value)
      if (!report) return
      guestPositions.push(value.nextCursor)
      guest.push(report)
    }
  }
  // Guest fields can echo positions, but must never edit the trusted status.
  return [hidePositions(host.join('\n'), positions),
    '## Program output. Only host read receipts establish read status. Projected values are not source originals.',
    hidePositions(guest.join('\n\n'), guestPositions)].join('\n\n')
}
