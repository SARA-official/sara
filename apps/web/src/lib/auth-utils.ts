/**
 * Authentication Utilities for Client Components
 *
 * Provides helper functions for making authenticated API requests
 * using Supabase session tokens.
 */

import { supabase } from './supabase/client'
import type { AuthResponse, Session } from '@supabase/supabase-js'
import { getActiveWorkspaceId } from './active-workspace'
import { LOCALE_HEADER_NAME, TIMEZONE_HEADER_NAME } from '@sara/contracts/src/locale'
import { readLocaleCookie, resolveClientTimezone } from './locale-cookie'

const AUTH_REFRESH_SKEW_SECONDS = 30
let refreshInFlight: Promise<Session | null> | null = null

/** Supplies a session in place of a fresh `getAuthenticatedSession()` call. See `createSessionMemo`. */
export type AuthSessionGetter = () => Promise<Session | null>

export interface AuthHeaderOptions {
  forceRefresh?: boolean
  /**
   * Reuse a session obtained earlier in this same operation instead of asking Supabase again.
   * Ignored when `forceRefresh` is set -- a forced refresh always talks to Supabase directly, so a
   * caller that needs a guaranteed-fresh token is never handed a memoized one.
   */
  session?: AuthSessionGetter
}

/**
 * Builds a getter that performs at most one real `getAuthenticatedSession()` call, however many
 * times it is invoked, and hands every caller the same settled result (including the case where
 * the underlying session had to be refreshed -- that refreshed session is what gets memoized, not
 * the stale one).
 *
 * Scope, by construction: the returned closure holds the only reference to its cached promise.
 * Nothing stores it beyond whatever the caller keeps -- there is no module-level cache here to
 * leak between calls. A caller that keeps the getter for the duration of one operation (one chat
 * send, one form submission) gets memoization scoped to exactly that operation; letting the getter
 * go out of scope when the operation ends is what ends the memo. A later, unrelated operation that
 * calls `createSessionMemo()` again always performs a fresh fetch. The memo can therefore never
 * outlive the operation that created it, never leak into a different operation or a different
 * user's request (a fresh getter never reads another getter's cache), and never turn an expired
 * session into a valid one (it caches exactly what `getAuthenticatedSession` returned, already
 * refreshed if it needed to be -- it does not reinterpret or extend that result).
 */
export function createSessionMemo(): AuthSessionGetter {
  let cached: Promise<Session | null> | null = null
  return () => {
    if (!cached) cached = getAuthenticatedSession()
    return cached
  }
}

function sessionNeedsRefresh(session: Session): boolean {
  return (
    typeof session.expires_at === 'number' &&
    session.expires_at <= Math.floor(Date.now() / 1000) + AUTH_REFRESH_SKEW_SECONDS
  )
}

async function refreshAuthSession(): Promise<Session | null> {
  if (refreshInFlight) return refreshInFlight

  const client = supabase()
  const pending = client.auth
    .refreshSession()
    .then(({ data, error }: AuthResponse) => (error ? null : data.session))
    .catch(() => null)
  refreshInFlight = pending

  try {
    return await pending
  } finally {
    if (refreshInFlight === pending) refreshInFlight = null
  }
}

/** True for the platform's cancellation error, whatever realm or wrapper produced it. */
export function isAbortError(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { name?: unknown }).name === 'AbortError'
  )
}

/**
 * How often a session lookup that lost the auth lock is asked again before the abort is surfaced.
 *
 * Supabase serialises session access behind a browser lock. When the client's own initialisation
 * (or the early bootstrap in `auth-context`) holds it, a concurrent `getSession()` rejects with
 * `AbortError: signal is aborted without reason`. That is contention, not a signed-out reader and
 * not a failed request: the lock frees within milliseconds, so the lookup is simply repeated.
 */
const SESSION_LOCK_ABORT_RETRIES = 3
const SESSION_LOCK_ABORT_BACKOFF_MS = 50

async function getSessionSurvivingLockAbort(client: ReturnType<typeof supabase>) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await client.auth.getSession()
    } catch (error) {
      if (!isAbortError(error) || attempt >= SESSION_LOCK_ABORT_RETRIES) throw error
      await new Promise((resolve) =>
        setTimeout(resolve, SESSION_LOCK_ABORT_BACKOFF_MS * (attempt + 1))
      )
    }
  }
}

export async function getAuthenticatedSession(
  options: AuthHeaderOptions = {}
): Promise<Session | null> {
  if (options.session && !options.forceRefresh) return options.session()

  const client = supabase()
  const { data, error } = await getSessionSurvivingLockAbort(client)
  const session = error ? null : data.session
  if (!session?.access_token) return null

  if (!options.forceRefresh && !sessionNeedsRefresh(session)) return session
  return refreshAuthSession()
}

export async function getAuthenticatedAuthHeaders(
  options: AuthHeaderOptions = {}
): Promise<Record<string, string> | null> {
  const session = await getAuthenticatedSession(options)
  if (!session?.access_token) return null

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${session.access_token}`,
  }
  const activeWorkspaceId = getActiveWorkspaceId(session.user.id)
  if (activeWorkspaceId) headers['X-SARA-Tenant-ID'] = activeWorkspaceId
  const locale = readLocaleCookie()
  if (locale) headers[LOCALE_HEADER_NAME] = locale
  headers[TIMEZONE_HEADER_NAME] = resolveClientTimezone()
  return headers
}

/**
 * Get auth headers for API requests
 *
 * Fetches the current Supabase session and returns headers with
 * the Authorization Bearer token if a session exists.
 *
 * @returns Headers object with Authorization header if session is active
 *
 * @example
 * ```tsx
 * const headers = await getAuthHeaders();
 * const response = await fetch('/api/endpoint', { headers });
 * ```
 */
export async function getAuthHeaders(options: AuthHeaderOptions = {}): Promise<HeadersInit> {
  return (await getAuthenticatedAuthHeaders(options)) ?? { 'Content-Type': 'application/json' }
}

/**
 * Make an authenticated fetch request
 *
 * Convenience wrapper around fetch that automatically adds auth headers.
 *
 * @param url - The URL to fetch
 * @param options - Fetch options (method, body, etc.)
 * @returns Fetch response
 *
 * @example
 * ```tsx
 * const response = await authFetch('/api/user/preferences');
 * const data = await response.json();
 * ```
 */
export async function authFetch(url: string, options: RequestInit = {}): Promise<Response> {
  const headers = new Headers(await getAuthHeaders())

  // getAuthHeaders() includes JSON for legacy callers, but an empty request must
  // not advertise a JSON payload. Fastify correctly rejects that request before
  // the route handler runs. Apply caller headers afterwards so an explicit
  // content type remains authoritative.
  if (options.body == null) {
    headers.delete('Content-Type')
  }

  new Headers(options.headers).forEach((value, key) => {
    headers.set(key, value)
  })

  return fetch(url, {
    ...options,
    headers,
  })
}
