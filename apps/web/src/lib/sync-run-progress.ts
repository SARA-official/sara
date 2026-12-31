/**
 * How to render the progress of a `sync_run` without pretending to a precision the run never had.
 *
 * Microsoft mail sync reports `expected_total: 0` because the Graph delta API does
 * not tell us how many messages are coming. The writer in `ExternalSyncService` then falls back to
 * a literal `progress_percent: 100` on success and `99` mid-run, so a mailbox that imported one
 * message rendered as "99%" — a number with no denominator behind it. Measured on the shared dev
 * database on 2026-08-14, every recent Microsoft mail run carries `expected_total: 0, fetched: 1`.
 *
 * The rule this module encodes: a percentage is only honest when a real expected total backs it.
 * Otherwise report the count that actually was measured, and say nothing at all when even that is
 * missing. `null` percent is the signal to a caller that no progress bar should be drawn.
 */

export type SyncProgressMode = 'percent' | 'count' | 'unknown'

export interface SyncRunProgress {
  mode: SyncProgressMode
  /** Only set when `mode === 'percent'`; clamped to 0-100. Never synthesised. */
  percent: number | null
  /** Messages the run reports having handled, when it reports any. */
  processed: number | null
  /** Only set when the provider gave a real total. */
  expectedTotal: number | null
  /** Ready-to-render summary, e.g. "64 of 67 processed", "1 processed", "No progress reported". */
  label: string
  currentFolder: string | null
  currentLabel: string | null
  phase: string | null
}

interface ProgressCounterInput {
  expected_total?: unknown
  fetched?: unknown
  processed?: unknown
  upserted?: unknown
  progress_percent?: unknown
  current_folder?: unknown
  current_label?: unknown
  phase?: unknown
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asCount(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value)
  }
  return null
}

function asText(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)))
}

function formatCount(value: number): string {
  return new Intl.NumberFormat().format(value)
}

/**
 * @param counters the raw `sync_run.counters` bag, or an already-summarised equivalent.
 */
export function resolveSyncRunProgress(counters: unknown): SyncRunProgress {
  const record = asRecord(counters) as ProgressCounterInput
  const expectedTotalRaw = asCount(record.expected_total)
  const processed = asCount(record.fetched) ?? asCount(record.processed)
  const currentFolder = asText(record.current_folder)
  const currentLabel = asText(record.current_label)
  const phase = asText(record.phase)

  // A zero or negative expected total is not a total. This is the whole of item 20.
  const expectedTotal = expectedTotalRaw !== null && expectedTotalRaw > 0 ? expectedTotalRaw : null

  if (expectedTotal !== null) {
    const explicit = asCount(record.progress_percent)
    const derived = processed !== null ? (processed / expectedTotal) * 100 : null
    const percent = clampPercent(explicit && explicit > 0 ? explicit : (derived ?? 0))
    return {
      mode: 'percent',
      percent,
      processed,
      expectedTotal,
      label:
        processed !== null
          ? `${formatCount(processed)} of ${formatCount(expectedTotal)} processed`
          : `${formatCount(expectedTotal)} expected`,
      currentFolder,
      currentLabel,
      phase,
    }
  }

  if (processed !== null) {
    return {
      mode: 'count',
      percent: null,
      processed,
      expectedTotal: null,
      label: `${formatCount(processed)} processed`,
      currentFolder,
      currentLabel,
      phase,
    }
  }

  return {
    mode: 'unknown',
    percent: null,
    processed: null,
    expectedTotal: null,
    label: 'No progress reported',
    currentFolder,
    currentLabel,
    phase,
  }
}
