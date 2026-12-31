import { todayDeferredResponseSchema, todayResponseSchema, type TodayDeferredResponse, type TodayResponse } from '@sara/contracts'

import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders, getAuthenticatedSession } from '../auth-utils'
import type { Session } from '@supabase/supabase-js'

export class TodayApiRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message)
  }
}

/** Reads the stored Today page and its collapsed test inventory. `signal` is the query's own; an aborted read is cancelled, not failed. */
export async function getToday(options: {
  signal?: AbortSignal
  scope: { userId: string; tenantId: string | null }
  session?: Session | null
}): Promise<TodayResponse> {
  const cached = options.session
  const session =
    cached?.access_token && cached.expires_at && cached.expires_at > Date.now() / 1000 + 60
      ? cached
      : await getAuthenticatedSession()
  if (!session?.access_token || session.user.id !== options.scope.userId)
    throw new DOMException('Today scope changed', 'AbortError')
  const headers = new Headers(await getAuthHeaders({ session: async () => session }))
  if (options.scope.tenantId) headers.set('X-SARA-Tenant-ID', options.scope.tenantId)
  else headers.delete('X-SARA-Tenant-ID')
  const response = await fetch(`${getApiBaseUrl()}/api/today?include_tests=true`, { headers, signal: options.signal })
  if (!response.ok) throw new TodayApiRequestError(`Failed to fetch Today: ${response.statusText}`, response.status)
  return todayResponseSchema.parse(await response.json())
}

/**
 * Reads one deferred part of the Today answer from its advertised href, with the same authentication,
 * tenant and scope as the initial read. A changed snapshot answers 409 `TODAY_SNAPSHOT_CHANGED`.
 */
export async function getTodayPart(options: {
  href: string
  signal?: AbortSignal
  scope: { userId: string; tenantId: string | null }
  session?: Session | null
}): Promise<TodayDeferredResponse> {
  const cached = options.session
  const session =
    cached?.access_token && cached.expires_at && cached.expires_at > Date.now() / 1000 + 60
      ? cached
      : await getAuthenticatedSession()
  if (!session?.access_token || session.user.id !== options.scope.userId)
    throw new DOMException('Today scope changed', 'AbortError')
  const headers = new Headers(await getAuthHeaders({ session: async () => session }))
  if (options.scope.tenantId) headers.set('X-SARA-Tenant-ID', options.scope.tenantId)
  else headers.delete('X-SARA-Tenant-ID')
  // Only a path on the API itself is followed; the href is data from the server, never a free URL.
  if (!options.href.startsWith('/api/today/')) throw new TodayApiRequestError('Unexpected Today part link', 400)
  const response = await fetch(`${getApiBaseUrl()}${options.href}`, { headers, signal: options.signal })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    const code = typeof body?.error?.code === 'string' ? body.error.code : typeof body?.code === 'string' ? body.code : undefined
    throw new TodayApiRequestError(`Failed to fetch Today part: ${response.statusText}`, response.status, code)
  }
  return todayDeferredResponseSchema.parse(await response.json())
}

/** Read the next requested page within the authenticated Today scope. */
export async function getTodayPage(options: {
  part: 'items' | 'recent' | 'work' | 'learned'
  section?: import('@sara/contracts').TodayBriefSectionKey
  offset: number
  edition: string | null
  after?: string
  scope: { userId: string; tenantId: string | null }
  session?: Session | null
}) {
  const cached = options.session
  const session = cached?.access_token && cached.expires_at && cached.expires_at > Date.now() / 1000 + 60
    ? cached : await getAuthenticatedSession()
  if (!session?.access_token || session.user.id !== options.scope.userId)
    throw new DOMException('Today scope changed', 'AbortError')
  const headers = new Headers(await getAuthHeaders({ session: async () => session }))
  if (options.scope.tenantId) headers.set('X-SARA-Tenant-ID', options.scope.tenantId)
  else headers.delete('X-SARA-Tenant-ID')
  const query = new URLSearchParams({ include_tests: 'true', part: options.part, offset: String(options.offset), edition: options.edition ?? '' })
  if (options.section) query.set('section', options.section)
  if (options.after) query.set('after', options.after)
  const response = await fetch(`${getApiBaseUrl()}/api/today/parts?${query}`, { headers })
  if (!response.ok) throw new TodayApiRequestError(`Failed to fetch Today page: ${response.statusText}`, response.status)
  const { z } = await import('zod')
  const { todayBriefItemSchema, todayBriefRecentSchema, todayBriefWorkSchema, todayBriefLearnedSchema } = await import('@sara/contracts')
  const result = z.object({ part: z.enum(['items', 'recent', 'work', 'learned']), section: z.string().optional(), offset: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(), edition: z.string().nullable(), edition_changed: z.boolean(),
    value: z.array(z.unknown()), initial: todayResponseSchema.optional() }).parse(await response.json())
  if (result.part !== options.part || result.section !== options.section || (result.edition_changed && !result.initial))
    throw new Error('Unexpected Today page')
  return { ...result, items: result.part === 'items' ? z.array(todayBriefItemSchema).parse(result.value) : undefined,
    recent: result.part === 'recent' ? z.array(todayBriefRecentSchema).parse(result.value) : undefined,
    work: result.part === 'work' ? z.array(todayBriefWorkSchema).parse(result.value) : undefined,
    learned: result.part === 'learned' ? z.array(todayBriefLearnedSchema).parse(result.value) : undefined }
}

/** Only an explicit click requests an edition, in the same scope as the displayed page. */
export async function requestTodayOverview(scope: { userId: string; tenantId: string | null }) {
  const session = await getAuthenticatedSession()
  if (!session?.access_token || session.user.id !== scope.userId)
    throw new DOMException('Today scope changed', 'AbortError')
  const headers = new Headers(await getAuthHeaders({ session: async () => session }))
  if (scope.tenantId) headers.set('X-SARA-Tenant-ID', scope.tenantId)
  else headers.delete('X-SARA-Tenant-ID')
  headers.set('Content-Type', 'application/json')
  const response = await fetch(`${getApiBaseUrl()}/api/today/editorial/run`, { method: 'POST', headers, body: '{}' })
  if (!response.ok || !(await response.json()).queued)
    throw new TodayApiRequestError('Failed to request Today overview', response.status)
}
