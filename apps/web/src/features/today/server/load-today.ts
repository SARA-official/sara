import 'server-only'

import {
  LOCALE_COOKIE_NAME,
  LOCALE_HEADER_NAME,
  TIMEZONE_COOKIE_NAME,
  TIMEZONE_HEADER_NAME,
  isUiLocale,
  isValidTimeZone,
} from '@sara/contracts/src/locale'
import { todayResponseSchema } from '@sara/contracts'

import { readActiveWorkspaceCookie } from '@/lib/active-workspace'
import { getCoreApiBaseUrl } from '@/lib/server-core-api'

import type { TodayBootstrap } from '../model/bootstrap'

const isUuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)

interface SessionResult {
  data: { session: { access_token: string } | null }
  error?: unknown
}

/**
 * The user id the access token names (`sub`). Reading `session.user` from a cookie session makes the
 * Supabase client log its "could be insecure" warning on every render; the token's `sub` is the same
 * value, and `authorizeTodayBootstrap` still compares it with the verified user before any byte is used.
 */
function tokenSubject(token: string): string | null {
  try {
    const payload = token.split('.')[1]
    if (!payload) return null
    const sub = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))?.sub
    return isUuid(sub) ? sub : null
  } catch {
    return null
  }
}

/**
 * One server read of the stored Today page, run beside `getUser` so the HTML carries real data.
 * Core validates the token and membership; `authorizeTodayBootstrap` still checks the verified user
 * before any of this crosses into the response. The workspace cookie is only a routing hint.
 */
export async function preloadToday(input: {
  id: string
  session: Promise<SessionResult>
  cookieHeader: Promise<string> | string
  fetcher?: typeof fetch
  baseUrl?: string
  timeoutMs?: number
}): Promise<TodayBootstrap | null> {
  try {
    const [result, cookies] = await Promise.all([input.session, input.cookieHeader])
    const session = result.data.session
    if (result.error || !session?.access_token) return null
    const userId = tokenSubject(session.access_token)
    if (!userId) return null
    const fetcher = input.fetcher ?? fetch
    const base = input.baseUrl ?? getCoreApiBaseUrl()
    const workspace = readActiveWorkspaceCookie(cookies)
    let tenantId = workspace?.userId === userId ? workspace.tenantId : null
    const headers: Record<string, string> = {
      authorization: `Bearer ${session.access_token}`,
      'X-Request-ID': input.id,
    }
    const readCookie = (name: string) => {
      const part = cookies
        .split(';')
        .map((entry) => entry.trim())
        .find((entry) => entry.startsWith(name + '='))
      try {
        return part ? decodeURIComponent(part.slice(name.length + 1)) : null
      } catch {
        return null
      }
    }
    const locale = readCookie(LOCALE_COOKIE_NAME)
    const zone = readCookie(TIMEZONE_COOKIE_NAME)
    if (isUiLocale(locale)) headers[LOCALE_HEADER_NAME] = locale
    if (isValidTimeZone(zone)) headers[TIMEZONE_HEADER_NAME] = zone!
    const signal = AbortSignal.timeout(input.timeoutMs ?? 2000)
    const scope = (tenant: string | null) => ({ userId, tenantId: tenant })

    if (!tenantId) {
      const response = await fetcher(`${base}/api/tenant/current`, { headers, cache: 'no-store', signal })
      if (response.status === 401 || response.status === 403)
        return { id: input.id, scope: scope(null), fetchedAt: Date.now(), kind: 'forbidden' }
      if (!response.ok) return { id: input.id, scope: scope(null), fetchedAt: Date.now(), kind: 'client' }
      const tenant = await response.json()
      if (!isUuid(tenant?.id)) return { id: input.id, scope: scope(null), fetchedAt: Date.now(), kind: 'client' }
      tenantId = tenant.id
    }
    headers['X-SARA-Tenant-ID'] = tenantId!
    const envelope = { id: input.id, scope: scope(tenantId), fetchedAt: Date.now() }
    const response = await fetcher(`${base}/api/today?include_tests=true`, { headers, cache: 'no-store', signal })
    if (response.status === 401 || response.status === 403) return { ...envelope, kind: 'forbidden' }
    if (!response.ok) return { ...envelope, kind: 'client' }
    const parsed = todayResponseSchema.safeParse(await response.json())
    return parsed.success ? { ...envelope, kind: 'ready', data: parsed.data } : { ...envelope, kind: 'client' }
  } catch {
    return null
  }
}

/** A local session is not identity authority: no prefetched byte is used when its actor differs
 * from the independently verified server user. */
export function authorizeTodayBootstrap(
  candidate: TodayBootstrap | null,
  userId: string,
  id: string
): TodayBootstrap {
  return candidate?.scope.userId === userId
    ? candidate
    : { id, scope: { userId, tenantId: null }, fetchedAt: Date.now(), kind: 'client' }
}
