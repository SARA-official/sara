'use client'

/**
 * The one read the Today page performs. The server preload seeds the cache (`initialData`), so the
 * first paint already carries real data; a second visit is served from the React Query cache under
 * the key user + tenant. Failures are not drawn here: the screen shows empty lists and the state
 * only inside the (i).
 */

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useSyncExternalStore, useCallback, useEffect, useState } from 'react'

import { todayResponseSchema, type TodayResponse, type TodayBriefSectionKey } from '@sara/contracts'

import { ACTIVE_WORKSPACE_CHANGE_EVENT, getActiveWorkspaceId } from '@/lib/active-workspace'
import { recordStartVisit } from '@/lib/api/start'
import { getToday, getTodayPage, requestTodayOverview } from '@/lib/api/today'
import { useAuth } from '@/lib/supabase/auth-context'

import type { TodayBootstrap } from '../model/bootstrap'

export const TODAY_STALE_TIME_MS = 60_000
const REFRESH_FIRST_GAP_MS = 3_000
export const todayQueryKey = (userId: string, tenantId: string | null) => ['today', userId, tenantId] as const

/** N9: last time this tab told Core about a Today visit. Core also ignores visits under 30 minutes apart. */
const VISIT_PING_GAP_MS = 30 * 60 * 1000
let lastVisitPingAt = 0

/**
 * The last real answer, kept per user and workspace so a first paint without server data (no preload,
 * slow read) shows the last real page instead of an invented empty day. It is display only: reads and
 * page reads always run against the live answer, never against this copy.
 */
const LAST_PAGE_KEY = (userId: string, tenantId: string | null) => `sara.today.last.v1.${userId}.${tenantId ?? 'none'}`
const LAST_PAGE_MAX_CHARS = 2_500_000

function readLastPage(userId: string, tenantId: string | null): TodayResponse | null {
  try {
    const raw = window.localStorage.getItem(LAST_PAGE_KEY(userId, tenantId))
    if (!raw) return null
    const parsed = todayResponseSchema.safeParse(JSON.parse(raw))
    return parsed.success && (!parsed.data.deferred || !!parsed.data.pagination) ? parsed.data : null
  } catch {
    return null
  }
}

function writeLastPage(userId: string, tenantId: string | null, data: TodayResponse): void {
  try {
    const raw = JSON.stringify({ ...data, refreshing: undefined })
    if (raw.length <= LAST_PAGE_MAX_CHARS) window.localStorage.setItem(LAST_PAGE_KEY(userId, tenantId), raw)
  } catch {
    /* Storage full or blocked: the copy is a convenience only. */
  }
}

export function useToday(bootstrap?: TodayBootstrap) {
  const queryClient = useQueryClient()
  const { user, loading, session } = useAuth()
  const userId = user?.id ?? (loading ? (bootstrap?.scope.userId ?? null) : null)
  const subscribe = useCallback((notify: () => void) => {
    window.addEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, notify)
    window.addEventListener('storage', notify)
    return () => {
      window.removeEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, notify)
      window.removeEventListener('storage', notify)
    }
  }, [])
  const tenantId = useSyncExternalStore(
    subscribe,
    () => (userId ? getActiveWorkspaceId(userId) : null),
    () => (bootstrap?.scope.userId === userId ? bootstrap.scope.tenantId : null)
  ) ?? (bootstrap?.scope.userId === userId ? bootstrap.scope.tenantId : null)
  const seeded =
    !!userId && bootstrap?.kind === 'ready' && bootstrap.scope.userId === userId && bootstrap.scope.tenantId === tenantId
  const query = useQuery({
    queryKey: todayQueryKey(userId ?? 'pending', tenantId),
    queryFn: ({ signal }) => getToday({ signal, scope: { userId: userId!, tenantId }, session }),
    enabled: !!user && !loading,
    initialData: seeded && bootstrap?.kind === 'ready' ? bootstrap.data : undefined,
    initialDataUpdatedAt: seeded && bootstrap ? bootstrap.fetchedAt : undefined,
    staleTime: seeded ? TODAY_STALE_TIME_MS : 0,
    refetchOnWindowFocus: false,
  })
  const key = todayQueryKey(userId ?? 'pending', tenantId)
  const live = query.data ?? null
  const prepareOverview = async () => {
    if (!userId) throw new Error('Today scope unavailable')
    await requestTodayOverview({ userId, tenantId })
    await queryClient.invalidateQueries({ queryKey: key })
  }
  // While Core rebuilds what is on screen, the page asks for it until the new stand is there. The
  // gaps grow with the time it takes, and a page nobody looks at does not ask.
  const refreshing = !!live?.refreshing || live?.editorial_status === 'preparing'
  useEffect(() => {
    if (!refreshing || !user) return undefined
    const abort = new AbortController(), since = Date.now()
    let timer: ReturnType<typeof setTimeout>
    const again = () => { timer = setTimeout(ask, Math.max(REFRESH_FIRST_GAP_MS, (Date.now() - since) / 2)) }
    const ask = async () => {
      if (document.visibilityState === 'visible') try {
        const next = await getToday({ signal: abort.signal, scope: { userId: userId!, tenantId }, session })
        if (abort.signal.aborted) return
        // The same edition only got a newer stand: rows somebody already loaded stay open.
        queryClient.setQueryData<TodayResponse>(key, shown => shown?.pagination && shown.pagination.edition === next.pagination?.edition &&
          !(shown.editorial_status === 'preparing' && next.editorial_status !== 'preparing')
          ? { ...next, page: { ...next.page, items: shown.page.items, atHand: { ...next.page.atHand, recent: shown.page.atHand.recent }, work: shown.page.work, learned: shown.page.learned } }
          : next)
      } catch { /* The saved stand stays on screen; the next turn asks again. */ }
      if (!abort.signal.aborted) again()
    }
    again()
    return () => { abort.abort(); clearTimeout(timer) }
  }, [refreshing, user, userId, tenantId, session, queryClient, key[0], key[1], key[2]])
  const [last, setLast] = useState<TodayResponse | null>(null)
  useEffect(() => {
    setLast(userId ? readLastPage(userId, tenantId) : null)
  }, [userId, tenantId])
  useEffect(() => {
    if (!live || !userId) return undefined
    const timer = setTimeout(() => writeLastPage(userId, tenantId, live), 1_500)
    return () => clearTimeout(timer)
  }, [live, userId, tenantId])
  // Shown while no live answer exists yet; page reads use only the live one.
  const data = live ?? last

  // N9: record the visit once the first data is on screen (so this open still showed the PREVIOUS
  // visit). Fire-and-forget, no UI; at most once per 30 min per tab, only while visible.
  const hasData = live !== null
  useEffect(() => {
    if (!hasData || !user || typeof document === 'undefined') return undefined
    const ping = () => {
      if (document.visibilityState !== 'visible') return
      const now = Date.now()
      if (now - lastVisitPingAt < VISIT_PING_GAP_MS) return
      lastVisitPingAt = now
      recordStartVisit().catch(() => undefined)
    }
    ping()
    document.addEventListener('visibilitychange', ping)
    return () => document.removeEventListener('visibilitychange', ping)
  }, [hasData, user])
  const pending: ReadonlySet<string> = new Set()
  const loadMore = useCallback(async (part: 'items' | 'recent' | 'work' | 'learned', section?: TodayBriefSectionKey) => {
    if (!userId) throw new Error('Today scope unavailable')
    const current = queryClient.getQueryData<TodayResponse>(key)
    if (!current?.pagination) throw new Error('Today page unavailable')
    const edition = current.pagination.edition
    const rows = part === 'items' ? current.page.items.filter(item => item.section === section) : part === 'recent' ? current.page.atHand.recent : current.page[part]
    const offset = rows.length
    const page = await getTodayPage({ part, section, offset, edition, after: rows.at(-1)?.id, scope: { userId, tenantId }, session })
    queryClient.setQueryData<TodayResponse>(key, previous => {
      if (!previous?.pagination || previous.pagination.edition !== edition) return previous
      const base = page.edition_changed ? page.initial! : previous
      if (!base.pagination || base.pagination.edition !== page.edition) return previous
      if (part === 'items' && page.items) {
        const old = base.page.items.filter(item => item.section === section)
        if (old.length !== page.offset) return previous
        return { ...base, page: { ...base.page, items: [...base.page.items, ...page.items] } }
      }
      if (part === 'recent' && page.recent) {
        if (base.page.atHand.recent.length !== page.offset) return previous
        return { ...base, page: { ...base.page, atHand: { ...base.page.atHand, recent: [...base.page.atHand.recent, ...page.recent] } } }
      }
      if ((part === 'work' || part === 'learned') && page[part]) {
        const rows = page[part]!
        if (base.page[part].length !== page.offset) return previous
        return { ...base, page: { ...base.page, [part]: [...base.page[part], ...rows] } }
      }
      return previous
    })
  }, [queryClient, userId, tenantId, session, key[0], key[1], key[2]])

  return { data, failed: query.isError, pending, loadMore, prepareOverview }
}
