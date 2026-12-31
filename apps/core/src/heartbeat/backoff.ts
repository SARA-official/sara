/**
 * Heartbeat Retry Backoff
 *
 * Config-driven retry backoff calculations.
 * Exports config utilities for executors to use.
 *
 * Spec: docs/heartbeat-dev-v1/04-executors-idempotency-retries.md
 */

import type { RetrySchedule } from './types'
import { getRetryDelay, isPermanentError, calculateNextRetryAt } from './config'

/**
 * Backoff calculation result.
 */
export interface BackoffResult {
  shouldRetry: boolean
  isPermanentError: boolean
  delaySeconds: number | null
  nextRetryAt: Date | null
}

/**
 * Calculate backoff for a retry attempt.
 *
 * @param attempt - Current attempt number (1-indexed)
 * @param schedule - Retry schedule from config
 * @param maxAttempts - Maximum allowed attempts
 * @returns BackoffResult with retry decision and timing
 */
export function calculateBackoff(
  attempt: number,
  schedule: RetrySchedule,
  maxAttempts: number
): BackoffResult {
  const permanentError = isPermanentError(attempt, maxAttempts)
  const delaySeconds = getRetryDelay(attempt, schedule, maxAttempts)
  const nextRetryAt = calculateNextRetryAt(attempt, schedule, maxAttempts)

  return {
    shouldRetry: !permanentError,
    isPermanentError: permanentError,
    delaySeconds,
    nextRetryAt,
  }
}

/**
 * Get human-readable backoff description.
 */
export function describeBackoff(result: BackoffResult): string {
  if (result.isPermanentError) {
    return 'Permanent error - max attempts exceeded'
  }

  if (result.delaySeconds === 0) {
    return 'Immediate retry'
  }

  if (result.delaySeconds === null) {
    return 'No retry scheduled'
  }

  const minutes = Math.floor(result.delaySeconds / 60)
  const seconds = result.delaySeconds % 60

  if (minutes > 0) {
    return `Retry in ${minutes}m ${seconds}s`
  }

  return `Retry in ${seconds}s`
}

// Re-export config utilities for convenience
export { getRetryDelay, isPermanentError, calculateNextRetryAt }

// Provider outages: wait 60 s, then double per consecutive failure up to a visible cap
// (runtime setting CONNECTOR_TRANSIENT_RETRY_CAP_MS, default 10 min, 1 min..1 h). The failure
// count is integration_account.processing_attempts; the first success resets it.
export const CONNECTOR_TRANSIENT_RETRY_BASE_SECONDS = 60
export const CONNECTOR_TRANSIENT_RETRY_CAP_DEFAULT_MS = 10 * 60 * 1000

export function resolveConnectorTransientRetryCapMs(raw: string | undefined = process.env.CONNECTOR_TRANSIENT_RETRY_CAP_MS): number {
  const value = raw === undefined || raw.trim() === '' ? NaN : Number(raw)
  return Number.isInteger(value) && value >= 60_000 && value <= 3_600_000 ? value : CONNECTOR_TRANSIENT_RETRY_CAP_DEFAULT_MS
}

export function isTransientProviderSyncError(error: Error): boolean {
  const message = error.message
  if (/OAUTH_RECONNECT_REQUIRED|invalid_grant|invalid_client|unauthori[sz]ed|authentication|refresh[_ ]token|consent_required|interaction_required/i.test(message)) return false
  return /timed?\s*out|timeout|HTTP[ :]+(?:408|429|5\d\d)|status(?:Code)?[ :=]+(?:408|429|5\d\d)|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|fetch failed|MICROSOFT_GRAPH_TRANSIENT_HTTP/i.test(message)
}

export function transientProviderNextRetryAt(attempt: number, now = Date.now(), capMs = resolveConnectorTransientRetryCapMs()): Date {
  const doubled = CONNECTOR_TRANSIENT_RETRY_BASE_SECONDS * 1000 * 2 ** Math.min(Math.max(0, attempt - 1), 20)
  return new Date(now + Math.min(doubled, capMs))
}
