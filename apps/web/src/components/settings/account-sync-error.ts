/**
 * Decide how a per-account sync error is shown on Connections.
 *
 * Owner report 2026-10-01: after a successful Microsoft reconnect the account row still showed an
 * August "Failed to refresh access token ... 401" in red. Core now clears that column on reconnect
 * and on a successful sync, but rows written before that fix — and errors without a timestamp —
 * must not read as a current failure on an account whose credential is healthy again.
 */
export type AccountSyncErrorDisplay = { message: string; tone: 'current' | 'previous' } | null

function readMessage(lastError: unknown): string | null {
  if (typeof lastError === 'string') return lastError.trim() || null
  if (lastError && typeof lastError === 'object' && 'message' in lastError) {
    const message = String((lastError as { message?: unknown }).message ?? '').trim()
    return message || null
  }
  return null
}

function readTime(value: unknown): number | null {
  if (typeof value !== 'string' && !(value instanceof Date)) return null
  const time = new Date(value).getTime()
  return Number.isFinite(time) ? time : null
}

export function describeAccountSyncError(input: {
  lastError: unknown
  lastSyncAt?: string | null
  /** The provider's credential is healthy (no reconnect/attention state) and the account active. */
  credentialHealthy: boolean
}): AccountSyncErrorDisplay {
  const message = readMessage(input.lastError)
  if (!message) return null

  const occurredAt =
    input.lastError && typeof input.lastError === 'object'
      ? readTime((input.lastError as { occurred_at?: unknown }).occurred_at)
      : null
  const lastSyncAt = readTime(input.lastSyncAt)

  if (occurredAt !== null) {
    // A timestamped error is current exactly when no successful sync happened after it.
    return lastSyncAt !== null && lastSyncAt > occurredAt
      ? { message, tone: 'previous' }
      : { message, tone: 'current' }
  }

  // Untimestamped (written before core recorded occurred_at): trust the live credential state.
  return input.credentialHealthy ? { message, tone: 'previous' } : { message, tone: 'current' }
}
