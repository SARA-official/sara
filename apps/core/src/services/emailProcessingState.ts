/**
 * Canonical read model for `email_message.ai_processing_state` and the enrich-step evidence that
 * lives in `email_message.flags`.
 *
 * Thousands of messages are deliberately skipped and nothing downstream said so.
 * The writers are `apps/core/src/heartbeat/executors/emailEnrichExecutor.ts`, which sets
 * `ai_processing_state='skipped'` together with `flags.triage_step_status.skipped_reason` for
 * `sender_policy_deny` and `bulk_band`.
 *
 * Measured on the shared dev database on 2026-08-14, the flag is not always there:
 *
 *   skipped, no `triage_step_status` at all ....... 3,898 rows (511 of them carry
 *                                                   `flags.sender_policy.action='deny'`)
 *   skipped, `triage_step_status` present ......... 511 rows
 *   completed, stale `skipped_reason` in flags .... 2,077 rows
 *
 * So this module (a) never reads a skip reason unless the row is actually skipped, which keeps the
 * 2,077 stale-flag rows honest, and (b) reports `reason_source: 'none'` rather than inventing a
 * reason for the 3,898 legacy rows. "Reason not recorded" is a true statement; "bulk band" would
 * not be.
 */

export type EmailProcessingState = 'pending' | 'processing' | 'completed' | 'failed' | 'skipped'

export type EmailSkipReasonSource = 'triage_step_status' | 'sender_policy' | 'none'

export interface EmailProcessingSummary {
  /** Verbatim column value; `null` when the column is null or holds an unknown value. */
  state: EmailProcessingState | null
  is_skipped: boolean
  /** Machine reason, verbatim from the writer. `null` when nothing was recorded. */
  skip_reason: string | null
  /** Where `skip_reason` came from — `'none'` means the skip predates reason recording. */
  skip_reason_source: EmailSkipReasonSource | null
  /** Display label for `skip_reason`, including the honest label for an unrecorded reason. */
  skip_reason_label: string | null
  /** Longer explanation of what the skip actually means, for a tooltip or detail row. */
  skip_reason_detail: string | null
  step_a_done: boolean | null
  step_b_done: boolean | null
  step_b_fallback_used: boolean | null
  step_b_fallback_reason: string | null
  sender_policy_action: string | null
  sender_policy_source: string | null
  sender_policy_reason: string | null
  status_generated_at: string | null
}

const PROCESSING_STATES: readonly EmailProcessingState[] = [
  'pending',
  'processing',
  'completed',
  'failed',
  'skipped',
]

/**
 * Reasons the product writes today, plus the historic Email Gate production reasons. Anything not
 * listed falls through to a humanised version of the raw token — an unknown reason must still be
 * readable, never swallowed.
 */
const SKIP_REASON_LABELS: Record<string, { label: string; detail: string }> = {
  bulk_band: {
    label: 'Bulk band',
    detail: 'Lane A classified the mailbox context as bulk, so the LLM enrich step was skipped.',
  },
  sender_policy_deny: {
    label: 'Sender policy: deny',
    detail: 'A tenant sender policy denies this sender, so the LLM enrich step was skipped.',
  },
  deleted_message: {
    label: 'Deleted message',
    detail: 'The message was deleted before the gate ran.',
  },
  before_processing_cutoff: {
    label: 'Not processed (before cutoff)',
    detail: 'The message arrived before the background processing cutoff.',
  },
  non_inbound_message: {
    label: 'Not inbound',
    detail: 'Only inbound mail runs through the gate.',
  },
  operator_parked: {
    label: 'Parked by operator',
    detail: 'An operator parked this message out of the processing queue.',
  },
}

/** Shown when the row is skipped but no writer recorded why. */
export const UNRECORDED_SKIP_REASON_LABEL = 'Reason not recorded'
const UNRECORDED_SKIP_REASON_DETAIL =
  'This message was skipped before the pipeline recorded skip reasons. The reason cannot be recovered from the row.'

export function labelForSkipReason(reason: string | null): string {
  if (!reason) return UNRECORDED_SKIP_REASON_LABEL
  const known = SKIP_REASON_LABELS[reason]
  if (known) return known.label
  return reason.replace(/[_-]+/g, ' ').replace(/^./, (char) => char.toUpperCase())
}

function detailForSkipReason(reason: string | null, inferred: boolean): string {
  if (!reason) return UNRECORDED_SKIP_REASON_DETAIL
  const known = SKIP_REASON_LABELS[reason]
  const base = known ? known.detail : `Recorded skip reason: ${reason}.`
  return inferred
    ? `${base} Derived from flags.sender_policy because no triage_step_status was recorded.`
    : base
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asText(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function asFlag(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

export function normalizeProcessingState(value: unknown): EmailProcessingState | null {
  return typeof value === 'string' && (PROCESSING_STATES as readonly string[]).includes(value)
    ? (value as EmailProcessingState)
    : null
}

export function summarizeEmailProcessing(input: {
  ai_processing_state?: unknown
  flags?: unknown
}): EmailProcessingSummary {
  const state = normalizeProcessingState(input.ai_processing_state)
  const flags = asRecord(input.flags)
  const stepStatus = asRecord(flags.triage_step_status)
  const senderPolicy = asRecord(flags.sender_policy)
  const isSkipped = state === 'skipped'

  const recordedReason = asText(stepStatus.skipped_reason)
  const senderPolicyAction = asText(senderPolicy.action)

  let skipReason: string | null = null
  let skipReasonSource: EmailSkipReasonSource | null = null
  let inferred = false

  if (isSkipped) {
    if (recordedReason) {
      skipReason = recordedReason
      skipReasonSource = 'triage_step_status'
    } else if (senderPolicyAction === 'deny') {
      skipReason = 'sender_policy_deny'
      skipReasonSource = 'sender_policy'
      inferred = true
    } else {
      skipReasonSource = 'none'
    }
  }

  return {
    state,
    is_skipped: isSkipped,
    skip_reason: skipReason,
    skip_reason_source: skipReasonSource,
    skip_reason_label: isSkipped ? labelForSkipReason(skipReason) : null,
    skip_reason_detail: isSkipped ? detailForSkipReason(skipReason, inferred) : null,
    step_a_done: asFlag(stepStatus.step_a_done),
    step_b_done: asFlag(stepStatus.step_b_done),
    step_b_fallback_used: asFlag(stepStatus.step_b_fallback_used),
    step_b_fallback_reason: asText(stepStatus.step_b_fallback_reason),
    sender_policy_action: senderPolicyAction,
    sender_policy_source: asText(senderPolicy.source),
    sender_policy_reason: asText(senderPolicy.reason),
    status_generated_at: asText(stepStatus.generated_at),
  }
}

export interface EmailProcessingMetrics {
  pending: number
  processing: number
  completed: number
  failed: number
  skipped: number
  unknown_state: number
  /** Skipped rows whose reason was never written — the honest size of the blind spot. */
  skipped_without_reason: number
  skip_reasons: Array<{ reason: string; label: string; count: number }>
}

export function summarizeProcessingMetrics(
  summaries: readonly EmailProcessingSummary[]
): EmailProcessingMetrics {
  const metrics: EmailProcessingMetrics = {
    pending: 0,
    processing: 0,
    completed: 0,
    failed: 0,
    skipped: 0,
    unknown_state: 0,
    skipped_without_reason: 0,
    skip_reasons: [],
  }

  const reasonCounts = new Map<string, number>()
  for (const summary of summaries) {
    if (summary.state === null) metrics.unknown_state += 1
    else metrics[summary.state] += 1

    if (!summary.is_skipped) continue
    if (summary.skip_reason) {
      reasonCounts.set(summary.skip_reason, (reasonCounts.get(summary.skip_reason) ?? 0) + 1)
    } else {
      metrics.skipped_without_reason += 1
    }
  }

  metrics.skip_reasons = [...reasonCounts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([reason, count]) => ({ reason, label: labelForSkipReason(reason), count }))

  return metrics
}
