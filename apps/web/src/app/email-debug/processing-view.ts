/**
 * Route-local presentation logic for `ai_processing_state` on `/emails`.
 *
 * The enrich step marks mail `skipped` and records why in
 * `flags.triage_step_status.skipped_reason`, and until now nothing downstream said so. Core derives
 * the facts (`EmailWorkspaceProcessing`); this module decides how they read.
 */
import {
  UNRECORDED_SKIP_REASON_FILTER,
  type EmailProcessingState,
  type EmailWorkspaceProcessing,
  type EmailWorkspaceResponse,
} from '@/lib/api/email-gate-emails'

export type ProcessingTone = 'skipped' | 'failed' | 'pending' | 'complete' | 'unknown'

const STATE_LABELS: Record<EmailProcessingState, string> = {
  pending: 'Pending',
  processing: 'Processing',
  completed: 'Enriched',
  failed: 'Failed',
  skipped: 'Skipped',
}

export function processingStateLabel(state: EmailProcessingState | null): string {
  return state ? STATE_LABELS[state] : 'Unknown'
}

export function processingTone(state: EmailProcessingState | null): ProcessingTone {
  if (state === 'skipped') return 'skipped'
  if (state === 'failed') return 'failed'
  if (state === 'pending' || state === 'processing') return 'pending'
  if (state === 'completed') return 'complete'
  return 'unknown'
}

/**
 * One line for a table cell or card badge. A skipped row always says why — or says plainly that
 * the reason was never recorded, which is the honest answer for the ~3,900 legacy rows that carry
 * no `triage_step_status` at all.
 */
export function describeProcessing(processing: EmailWorkspaceProcessing | null | undefined): {
  label: string
  detail: string | null
  tone: ProcessingTone
} {
  if (!processing) {
    return { label: 'Unknown', detail: null, tone: 'unknown' }
  }

  const tone = processingTone(processing.state)
  const label = processingStateLabel(processing.state)

  if (processing.is_skipped) {
    return {
      label,
      detail: processing.skip_reason_label ?? 'Reason not recorded',
      tone,
    }
  }

  if (processing.step_b_fallback_used) {
    // Closed service-owned reason codes only. Complete original diagnostics remain in
    // the message's existing technical detail; never rewrite source mail content.
    const reasons: Record<string, string> = {
      ai_step_disabled: 'KI-Einordnung ausgeschaltet',
      no_model_configured: 'Für die KI-Einordnung ist kein Modell gewählt',
      'AI Step B returned fallback output.': 'KI-Einordnung mit Ersatz-Ergebnis',
    }
    return {
      label,
      detail: reasons[processing.step_b_fallback_reason ?? ''] ??
        'KI-Einordnung mit Ersatz-Ergebnis; technische Angaben im Detail',
      tone,
    }
  }

  if (processing.state === 'completed' && processing.step_b_done === false) {
    return { label, detail: 'KI-Einordnung nicht ausgeführt', tone }
  }

  return { label, detail: null, tone }
}

export interface FilterOption {
  value: string
  label: string
}

export const PROCESSING_STATE_OPTIONS: readonly FilterOption[] = [
  { value: '', label: 'All' },
  { value: 'skipped', label: 'Skipped' },
  { value: 'failed', label: 'Failed' },
  { value: 'pending', label: 'Pending' },
  { value: 'processing', label: 'Processing' },
  { value: 'completed', label: 'Enriched' },
]

/**
 * Skip reasons are open-ended — the writers can add one at any time — so the option list is built
 * from what the current result set actually contains rather than from a hardcoded vocabulary.
 * Unrecorded skips get their own option so the blind spot stays inspectable.
 */
export function buildSkipReasonOptions(
  metrics: EmailWorkspaceResponse['metrics'] | null | undefined,
  selected?: string | null
): FilterOption[] {
  const options: FilterOption[] = [{ value: '', label: 'All' }]

  if (metrics?.processing) {
    for (const entry of metrics.processing.skip_reasons ?? []) {
      options.push({ value: entry.reason, label: `${entry.label} (${entry.count})` })
    }
    if (metrics.processing.skipped_without_reason > 0) {
      options.push({
        value: UNRECORDED_SKIP_REASON_FILTER,
        label: `Reason not recorded (${metrics.processing.skipped_without_reason})`,
      })
    }
  }

  // The metrics describe the *filtered* result set, so once a reason is selected it is usually the
  // only one left. Keep the active selection in the list, or the control would silently display a
  // different reason than the one being filtered on.
  if (selected && !options.some((option) => option.value === selected)) {
    options.push({
      value: selected,
      label:
        selected === UNRECORDED_SKIP_REASON_FILTER
          ? 'Reason not recorded (0)'
          : `${labelForReasonToken(selected)} (0)`,
    })
  }

  return options
}

function labelForReasonToken(reason: string): string {
  return reason.replace(/[_-]+/g, ' ').replace(/^./, (char) => char.toUpperCase())
}

/**
 * The one-line summary above the list. Zeroes are omitted, but a non-zero skip count is never
 * omitted — that is the number this whole change exists to show.
 */
export function summarizeProcessingMetrics(
  metrics: EmailWorkspaceResponse['metrics'] | null | undefined
): string | null {
  const processing = metrics?.processing
  if (!processing) return null

  const parts: string[] = []
  if (processing.skipped > 0) parts.push(`${processing.skipped} skipped`)
  if (processing.failed > 0) parts.push(`${processing.failed} failed`)
  if (processing.pending > 0) parts.push(`${processing.pending} pending`)
  if (processing.processing > 0) parts.push(`${processing.processing} in flight`)
  if (parts.length === 0) return null

  const suffix =
    processing.skipped_without_reason > 0
      ? ` (${processing.skipped_without_reason} skipped without a recorded reason)`
      : ''
  return `${parts.join(' · ')}${suffix}`
}
