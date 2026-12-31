/**
 * Contacts import limit vs. provider sync cursor.
 *
 * A contacts import with a numeric limit stops before the provider hands out its final sync
 * token / delta link (Google returns `nextSyncToken` only on the last page; Microsoft returns
 * `@odata.deltaLink` only on the last page). Two failure modes followed from that:
 *
 * 1. No token was stored, so every heartbeat tick (60 s) re-ran the contacts import as a full
 *    listing, refetched and re-upserted the same `limit` contacts, and kept a `sync_run` open for
 *    most of each minute — the imports page showed "Importing" permanently (measured on Demo
 *    2026-10-01: a heartbeat contacts run with fetched=500 upserted=500 every minute).
 * 2. Where a token *was* reached despite the limit, persisting it would hide every contact past
 *    the limit from all later delta runs.
 *
 * The rule here: a run that was cut short by the limit never advances the cursor. It records
 * `limitReached` together with the limit it hit, and a periodic (heartbeat) run skips the product
 * while that marker stands and no token exists. A manual or connect-time run still executes, and
 * a changed limit (or `all`) runs again and, once it reaches the end, stores the real token.
 */

export interface ContactsLimitCursorState {
  limitReached: boolean
  limit: number | null
}

function readLimitState(cursor: Record<string, any> | null | undefined): ContactsLimitCursorState {
  const raw = cursor || {}
  const limit = Number(raw.limit)
  return {
    limitReached: raw.limitReached === true,
    limit: Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : null,
  }
}

/**
 * True when a heartbeat must not re-run a limited contacts import: the previous run already hit
 * this same limit and there is no provider token to run a delta from.
 */
export function shouldSkipLimitedContactsHeartbeat(input: {
  trigger?: string | null
  cursor: Record<string, any> | null | undefined
  tokenKey: 'syncToken' | 'deltaLink'
  limit?: number | null
}): boolean {
  if (input.trigger !== 'heartbeat') return false
  if (!input.limit) return false
  const cursor = input.cursor || {}
  const token = cursor[input.tokenKey]
  if (typeof token === 'string' && token.length > 0) return false
  const state = readLimitState(cursor)
  return state.limitReached && state.limit === Math.floor(input.limit)
}

/**
 * The contacts cursor to persist after a run. A truncated run keeps the previous token (never the
 * one reached while truncating) and records the limit marker; a complete run stores the newest
 * token and clears the marker.
 */
export function buildContactsCursorAfterRun(input: {
  tokenKey: 'syncToken' | 'deltaLink'
  truncatedByLimit: boolean
  limit?: number | null
  currentToken?: string | null
  nextToken?: string | null
}): Record<string, any> {
  if (input.truncatedByLimit) {
    return {
      [input.tokenKey]: input.currentToken || null,
      limitReached: true,
      limit: input.limit ? Math.floor(input.limit) : null,
    }
  }
  return {
    [input.tokenKey]: input.nextToken || input.currentToken || null,
  }
}
