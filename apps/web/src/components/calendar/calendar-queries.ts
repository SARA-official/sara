'use client'

/**
 * The calendar's react-query wiring: query keys, fetchers and a prefetch helper for the
 * perceived-speed range cache. Kept separate from `CalendarClient` so the key shape, the
 * stale/gc budget and the prefetch call are each one obvious place to change, and so a test can
 * assert on them without rendering the whole surface.
 *
 * The active user, tenant and workspace scope the event ranges and their display settings.
 */
import { useContext, useMemo, useSyncExternalStore } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import { addDays } from 'date-fns'
import { ACTIVE_WORKSPACE_CHANGE_EVENT, getActiveWorkspaceId } from '@/lib/active-workspace'
import { calendarAPI, type CalendarEvent, type CalendarPage } from '@/lib/api/calendar'
import { moveAnchorDate } from '@/lib/calendar'
import { calendarEventRowsMatchScope, type PersistedQueryScope } from '@/lib/persisted-query-cache'
import { AuthContext, getTenantId } from '@/lib/supabase/auth-context'
import type { CalendarSurfaceView } from './CalendarHeader'

/** A cached range is fresh for a minute, then revalidates quietly in the background. */
export const CALENDAR_EVENTS_STALE_MS = 60_000
/** A range stays in cache for ten minutes after nothing observes it, so paging back into it a
 * short while later is still instant. */
export const CALENDAR_EVENTS_GC_MS = 10 * 60_000

type CalendarCacheIdentity = {
  userId: string
  tenantId: string | null
  workspaceId: string | null
}

function subscribeToWorkspace(onChange: () => void) {
  window.addEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, onChange)
  window.addEventListener('storage', onChange)
  return () => {
    window.removeEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, onChange)
    window.removeEventListener('storage', onChange)
  }
}

export function useCalendarCacheIdentity() {
  const auth = useContext(AuthContext)
  const userId = auth?.user?.id ?? 'anonymous'
  const activeWorkspaceId = useSyncExternalStore(
    subscribeToWorkspace, () => getActiveWorkspaceId(userId), () => null,
  )
  let tenantId: string | null = null
  try { tenantId = getTenantId(auth?.user ?? null) } catch { /* No persistent scope without tenant metadata. */ }
  const workspaceId = activeWorkspaceId ?? tenantId
  const identity = useMemo(() => ({ userId, tenantId, workspaceId }), [userId, tenantId, workspaceId])
  return { identity, activeWorkspaceId, canLoad: !auth || Boolean(!auth.loading && auth.user) }
}

export function calendarReadScope({ userId, tenantId, workspaceId }: CalendarCacheIdentity): PersistedQueryScope | undefined {
  if (tenantId && workspaceId) return { userId, tenantId, workspaceId }
}

/** Every events query for one user, regardless of view or range -- the prefix invalidation
 * reaches for after a create/update/delete. */
export function calendarEventsQueryKeyPrefix(identity: CalendarCacheIdentity) {
  return ['calendar-events', identity, 'range'] as const
}

export function calendarEventsQueryKey(
  identity: CalendarCacheIdentity,
  view: CalendarSurfaceView,
  start: Date,
  end: Date
) {
  return [...calendarEventsQueryKeyPrefix(identity), view, start.toISOString(), end.toISOString()] as const
}

export function calendarCalendarsQueryKey(identity: CalendarCacheIdentity) {
  return ['calendar-events', identity, 'calendars'] as const
}

export function calendarSettingsQueryKey(identity: CalendarCacheIdentity) {
  return ['calendar-events', identity, 'settings'] as const
}

export async function fetchCalendarEventsRange(identity: CalendarCacheIdentity, start: Date, end: Date,
  series?: string | null, cursor?: string): Promise<CalendarEvent[] | CalendarPage> {
  const scope = calendarReadScope(identity)
  const filters = series ? { series_event_id: series } : { start_date: start.toISOString(), end_date: end.toISOString() }
  const page = await calendarAPI.listEvents({ ...filters, page_size: 128, cursor }, scope)
  const events = Array.isArray(page) ? page : page.events
  if (scope && !calendarEventRowsMatchScope(events, scope)) throw new Error('Calendar response scope changed')
  // Only a complete regular range can enter the existing persisted range cache.
  return Array.isArray(page) || (!series && !cursor && !page.next_cursor) ? events : page
}

/** Warms the cache for a range that is not on screen yet -- a no-op when it is already fresh. */
export function prefetchCalendarEventsRange(
  queryClient: QueryClient,
  identity: CalendarCacheIdentity,
  view: CalendarSurfaceView,
  start: Date,
  end: Date
) {
  return queryClient.prefetchQuery({
    queryKey: calendarEventsQueryKey(identity, view, start, end),
    queryFn: () => fetchCalendarEventsRange(identity, start, end),
    staleTime: CALENDAR_EVENTS_STALE_MS,
  })
}

/** The anchor date one page of `view` away -- the same step `CalendarClient`'s `shift` takes, so
 * a prefetched range is exactly the range paging lands on. */
export function adjacentAnchorDate(
  view: CalendarSurfaceView,
  anchorDate: Date,
  direction: -1 | 1
): Date {
  if (view === 'agenda') return addDays(anchorDate, direction * 7)
  if (view === '3day') return addDays(anchorDate, direction * 3)
  return moveAnchorDate(view, anchorDate, direction)
}
