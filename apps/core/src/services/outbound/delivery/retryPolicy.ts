/**
 * Retry bounds for outbound delivery. Kept free of provider imports so the heartbeat drain can
 * read them without loading the Gmail/Graph clients.
 */

// Owner decision D6, decided 2026-09-19 (confirmed by the dev orchestrator): confirmed
// pre-acceptance failures are retried automatically at most three times, after 5, 15 and 45
// minutes; `OUTBOUND_MAX_TOTAL_ATTEMPTS` caps one frozen send at ten provider attempts, human
// retries included. Ambiguous acceptance never receives an automatic retry.
export const DEFAULT_OUTBOUND_RETRY_DELAYS_MINUTES = [5, 15, 45] as const

/**
 * Hard ceiling on provider attempts for one frozen send, automatic and human retries together.
 * The automatic policy (`maxAttempts`) stays within it; a human retry may continue up to it.
 */
export const OUTBOUND_MAX_TOTAL_ATTEMPTS = 10

/** Initial human-approved sends stay cancellable before any provider claim. */
export const OUTBOUND_SEND_UNDO_DELAY_MS = 30_000

export interface OutboundRetryPolicy {
  maxAttempts: number
  delaysMinutes: number[]
}

export function resolveOutboundRetryPolicy(
  input: {
    maxAttempts?: number
    retryDelaysMinutes?: number[]
  } = {}
): OutboundRetryPolicy {
  const configuredDelays = input.retryDelaysMinutes || [...DEFAULT_OUTBOUND_RETRY_DELAYS_MINUTES]
  const delaysMinutes = configuredDelays
    .filter((value) => Number.isFinite(value) && value > 0)
    .map((value) => Math.min(24 * 60, Math.floor(value)))
  const safeDelays =
    delaysMinutes.length > 0 ? delaysMinutes : [...DEFAULT_OUTBOUND_RETRY_DELAYS_MINUTES]
  const maxAttempts = Math.max(1, Math.min(20, Math.floor(input.maxAttempts || safeDelays.length)))
  return {
    maxAttempts,
    delaysMinutes: Array.from(
      { length: maxAttempts },
      (_, index) => safeDelays[index] ?? safeDelays[safeDelays.length - 1]!
    ),
  }
}
