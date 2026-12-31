import { isWithheldPage } from '../runtime/failureText'

// Derive coverage from the host, including each terminal page. An explicit
// negative from the guest may narrow coverage but can never expand it.
const unresolved = new Set(['error', 'failed', 'partial', 'incomplete', 'denied', 'unknown',
  'rejected', 'unavailable', 'deadline', 'timed_out', 'timeout'])

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function reportsGap(value: unknown): boolean {
  const page = object(value)
  const coverage = object(page.coverage)
  return page.ok === false || page.partial === true || page.incomplete === true || page.complete === false ||
    typeof page.error_code === 'string' || page.error != null || page.complete_for_request === false ||
    coverage.complete === false || coverage.complete_for_request === false || coverage.has_more === true ||
    (Array.isArray(coverage.errors) && coverage.errors.length > 0) ||
    [page.status, page.completeness, page.coverage, coverage.status, coverage.coverage]
      .some(status => typeof status === 'string' && unresolved.has(status))
}

type Read = { complete: boolean; resumeCursor: unknown; nextCursor: unknown }

export function programCoverage(execution: { result?: unknown; incomplete: boolean; reasons?: string[] }, reads: readonly Read[]) {
  if (!Object.hasOwn(execution, 'result') || execution.incomplete !== false || execution.reasons?.length ||
      reportsGap(execution.result)) return false
  // Only a subsequent host call can consume a cursor. An unresolved terminal
  // page or a failed resume keeps the whole program's coverage incomplete.
  const resumed = new Set(reads.flatMap(read => typeof read.resumeCursor === 'string' ? [read.resumeCursor] : []))
  return reads.every(read => typeof read.nextCursor === 'string'
    ? read.nextCursor !== read.resumeCursor && resumed.has(read.nextCursor)
    : read.complete)
}

// A fulfilled JavaScript Promise can wrap an entirely rejected read wave.
// Preserve the failed branches for correction and never report a successful empty search.
export function unservedProgram<T extends Read & { rows: number | null; reason?: string }>(
  execution: { result?: unknown; incomplete: boolean; reads?: unknown[] },
  reads: readonly T[], issued?: WeakMap<T, unknown>) {
  if (!Object.hasOwn(execution, 'result')) return true
  if (!execution.incomplete || !execution.reads?.length) return false
  return !reads.length || reads.every(read => !read.complete && !read.rows &&
    (typeof object(issued?.get(read)).error_code === 'string' || read.reason === 'source_not_authorized' || isWithheldPage(read.reason) || read.reason === 'time_limit' || read.reason === 'error' || read.reason === 'failed' || !read.reason))
}
