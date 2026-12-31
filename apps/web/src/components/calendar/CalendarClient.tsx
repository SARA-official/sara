'use client'

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  addDays,
  endOfDay,
  endOfMonth,
  endOfWeek,
  format,
  isSameDay,
  startOfDay,
  startOfMonth,
  startOfWeek,
} from 'date-fns'
import { Alert, Button, FloatingAction, Skeleton, toast } from '@/design-system'
import { TestDataDisclosure } from '@/components/shared/TestMarkerInfo'
import { useAppearancePreferences } from '@/design-system/providers/AppearanceSynchronizer'
import { getAuthHeaders } from '@/lib/auth-utils'
import { getApiBaseUrl } from '@/lib/api-config'
import {
  calendarAPI,
  type CalendarDefinition,
  type CalendarEvent,
  type CalendarSettings,
  type CreateEventData,
} from '@/lib/api/calendar'
import { getCalendarMap, parseLocalDateValue } from '@/lib/calendar'
import { formatRange, type TimeRange } from '@/lib/calendar/grid-math'
import { discardPersistedCalendarRanges, persistVerifiedQuery } from '@/lib/persisted-query-cache'
import { cn } from '@/lib/utils'
import styles from './calendar-panels.module.css'
import { AgendaList } from './AgendaList'
import {
  adjacentAnchorDate,
  CALENDAR_EVENTS_GC_MS,
  CALENDAR_EVENTS_STALE_MS,
  calendarCalendarsQueryKey,
  calendarEventsQueryKey,
  calendarEventsQueryKeyPrefix,
  calendarReadScope,
  calendarSettingsQueryKey,
  fetchCalendarEventsRange,
  prefetchCalendarEventsRange,
  useCalendarCacheIdentity,
} from './calendar-queries'
import { CalendarHeader, type CalendarSurfaceView } from './CalendarHeader'
import { CalendarSettingsSheet } from './CalendarSettingsSheet'
import { EventDetailPanel, EventDetailView } from './EventDetailView'
import { EventFormDialog } from './EventFormDialog'
import { MonthGrid } from './MonthGrid'
import { TimeGrid } from './TimeGrid'
import { useCalendarFormat, useNow, useTrackpadPaging } from './use-calendar-format'

const VISIBILITY_STORAGE_KEY = 'calendar.visibility.v2'
const DESKTOP_VIEWS: CalendarSurfaceView[] = ['month', 'week', 'day']
const COMPACT_VIEWS: CalendarSurfaceView[] = ['agenda', 'day', '3day', 'month']
const HOUR_MS = 3_600_000
const DEFAULT_SETTINGS: CalendarSettings = {
  default_view: 'month',
  week_start_day: 1,
  start_hour: 8,
  end_hour: 24,
  time_format: 'auto',
  show_week_numbers: false,
}

type WeekStart = 0 | 1 | 2 | 3 | 4 | 5 | 6

/** Map a requested view onto one this viewport offers (desktop has no agenda or three-day). */
export function normalizeView(
  value: string | null,
  compact: boolean,
  phone: boolean,
  fallback: CalendarSettings['default_view'] | null = null
): CalendarSurfaceView {
  const requested = value || fallback || (phone ? 'agenda' : compact ? 'day' : 'month')
  if (requested === 'agenda') return compact ? 'agenda' : 'day'
  if (requested === '3day') return compact ? '3day' : 'week'
  if (requested === 'week') return compact ? '3day' : 'week'
  return requested === 'day' ? 'day' : 'month'
}

/** The day columns a view shows and the range it fetches. */
export function viewRange(view: CalendarSurfaceView, anchor: Date, weekStartDay: number) {
  const weekStartsOn = (((weekStartDay % 7) + 7) % 7) as WeekStart
  const day = startOfDay(anchor)
  const span = (start: Date, count: number) =>
    Array.from({ length: count }, (_, index) => addDays(start, index))
  if (view === 'week') {
    const start = startOfWeek(day, { weekStartsOn })
    return { days: span(start, 7), start, end: endOfWeek(day, { weekStartsOn }) }
  }
  if (view === 'month') {
    const start = startOfWeek(startOfMonth(day), { weekStartsOn })
    return { days: [] as Date[], start, end: endOfWeek(endOfMonth(day), { weekStartsOn }) }
  }
  if (view === 'agenda') {
    const start = addDays(day, -14)
    return { days: span(start, 29), start, end: endOfDay(addDays(day, 14)) }
  }
  const count = view === '3day' ? 3 : 1
  // The day view also reads tomorrow, for its side panel.
  return { days: span(day, count), start: day, end: endOfDay(addDays(day, count === 1 ? 1 : 2)) }
}

function useViewportWidth() {
  const [width, setWidth] = useState<number | null>(null)
  useEffect(() => {
    const update = () => setWidth(window.innerWidth)
    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])
  return width
}

export function CalendarClient() {
  const t = useTranslations('calendar')
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const width = useViewportWidth()
  const compact = width !== null && width <= 768
  const phone = width !== null && width <= 480
  const now = useNow()
  const { density } = useAppearancePreferences()

  const [chosenView, setView] = useState<CalendarSurfaceView | null>(null)
  const [anchorDate, setAnchorDate] = useState(() => parseLocalDateValue(searchParams.get('date')))
  const [visibility, setVisibility] = useState<Record<string, boolean> | null>(null)
  const [selectedEvent, setSelectedEvent] = useState<CalendarEvent | null>(null)
  const [detailOpen, setDetailOpen] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [createDraft, setCreateDraft] = useState<Partial<CreateEventData> | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [isSavingSettings, setIsSavingSettings] = useState(false)
  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const queryClient = useQueryClient()
  const { identity, activeWorkspaceId: workspaceId, canLoad } = useCalendarCacheIdentity()
  const { userId } = identity
  const readScope = calendarReadScope(identity)
  const settingsKey = calendarSettingsQueryKey(identity)
  const settingsQuery = useQuery({
    queryKey: settingsKey,
    queryFn: () => calendarAPI.getSettings(readScope),
    enabled: canLoad,
    staleTime: 0,
    retry: false,
  })
  const settings = settingsQuery.data ?? DEFAULT_SETTINGS
  const text = useCalendarFormat(settings.time_format)
  const ready = canLoad && (settingsQuery.data !== undefined || settingsQuery.isError) && width !== null
  const view = chosenView ?? normalizeView(searchParams.get('view'), compact, phone, settings.default_view)
  const series = searchParams.get('series_event_id')
  const linkedEventId = searchParams.get('event')
  const openedLink = useRef<string | null>(null)
  const [linkWaited, setLinkWaited] = useState(false)
  const detailId = detailOpen && selectedEvent ? selectedEvent.id : linkedEventId
  const linkedEvent = useQuery({
    queryKey: ['calendar-linked-event', userId, workspaceId, detailId],
    queryFn: async () => {
      const event = await calendarAPI.getEvent(detailId!)
      if (workspaceId && event.tenant_id !== workspaceId) throw new Error('Calendar workspace changed')
      return event
    },
    enabled: Boolean(detailId && userId !== 'anonymous'), retry: 2,
  })
  useEffect(() => {
    setLinkWaited(false)
    openedLink.current = null
    if (!linkedEventId) return
    setDetailOpen(false)
    setSelectedEvent(null)
    const timer = window.setTimeout(() => setLinkWaited(true), 5000)
    return () => window.clearTimeout(timer)
  }, [linkedEventId, userId, workspaceId])

  // Bell links open the existing detail surface; the API retains workspace/user authorization.
  useEffect(() => {
    if (!linkedEventId || linkedEvent.data?.id !== linkedEventId || openedLink.current === `${userId}:${workspaceId}:${linkedEventId}`) return
    openedLink.current = `${userId}:${workspaceId}:${linkedEventId}`
    setSelectedEvent(linkedEvent.data)
    setDetailOpen(true)
  }, [linkedEvent.data, linkedEventId, userId, workspaceId])

  useEffect(() => {
    if (settingsQuery.isError) toast({ title: t('toast.settingsUnavailable'), variant: 'destructive' })
  }, [settingsQuery.isError, t])

  // URL -> state, once settings and the viewport are known.
  useEffect(() => {
    if (!ready) return
    const nextDate = parseLocalDateValue(searchParams.get('date'))
    setAnchorDate((current) => (isSameDay(current, nextDate) ? current : nextDate))
    setView(normalizeView(searchParams.get('view'), compact, phone, settings.default_view))
  }, [compact, phone, ready, searchParams, settings.default_view])

  // State -> URL.
  useEffect(() => {
    if (!ready) return
    const params = new URLSearchParams(searchParams.toString())
    const date = format(anchorDate, 'yyyy-MM-dd')
    if (params.get('view') === view && params.get('date') === date) return
    params.set('view', view)
    params.set('date', date)
    router.replace(`${pathname}?${params.toString()}`, { scroll: false })
  }, [anchorDate, pathname, ready, router, searchParams, view])

  useEffect(() => {
    try {
      const parsed = JSON.parse(localStorage.getItem(VISIBILITY_STORAGE_KEY) || '{}')
      setVisibility(
        Object.fromEntries(
          Object.entries(parsed).filter(([, value]) => typeof value === 'boolean')
        ) as Record<string, boolean>
      )
    } catch {
      setVisibility({})
    }
  }, [])

  useEffect(() => {
    if (!visibility) return
    try {
      localStorage.setItem(VISIBILITY_STORAGE_KEY, JSON.stringify(visibility))
    } catch {
      // Storage can be unavailable; visibility then lasts for this session only.
    }
  }, [visibility])

  const range = useMemo(
    () => viewRange(view, anchorDate, settings.week_start_day),
    [anchorDate, settings.week_start_day, view]
  )

  // Stale-while-revalidate within this identity: paging back to a range already seen
  // this session shows it instantly (via cache) and revalidates quietly in the background.
  // Keep the outgoing range on screen while the new one loads within the same identity.
  const rangeKey = calendarEventsQueryKey(identity, view, range.start, range.end)
  const pageScope = JSON.stringify([rangeKey, series])
  const [paging, setPaging] = useState<{ scope: string; cursors: string[] }>({ scope: '', cursors: [] })
  const cursors = paging.scope === pageScope ? paging.cursors : []
  const cursor = cursors.at(-1)
  const eventsKey = series || cursor ? [...rangeKey, series, cursor] : rangeKey
  const eventsQuery = useQuery({
    queryKey: eventsKey,
    queryFn: () => fetchCalendarEventsRange(identity, range.start, range.end, series, cursor),
    enabled: ready,
    staleTime: CALENDAR_EVENTS_STALE_MS,
    gcTime: CALENDAR_EVENTS_GC_MS,
    placeholderData: (previous, query) => {
      if (series || cursor || !Array.isArray(previous) || query?.queryKey.length !== rangeKey.length) return undefined
      const previousIdentity = query?.queryKey[1] as typeof identity | undefined
      return previousIdentity?.userId === identity.userId && previousIdentity.tenantId === identity.tenantId &&
        previousIdentity.workspaceId === identity.workspaceId ? previous : undefined
    },
  })
  const calendarsQuery = useQuery({
    queryKey: calendarCalendarsQueryKey(identity),
    queryFn: () => calendarAPI.listCalendars(undefined, readScope),
    enabled: canLoad,
    staleTime: CALENDAR_EVENTS_STALE_MS * 5,
    gcTime: CALENDAR_EVENTS_GC_MS,
  })
  const page = eventsQuery.data
  const events = Array.isArray(page) ? page : page?.events ?? []
  const nextCursor = Array.isArray(page) ? null : page?.next_cursor
  const calendars = useMemo(() => (calendarsQuery.data ?? []).filter(calendar => calendar.enabled ?? calendar.visible_by_default), [calendarsQuery.data])
  const isLoading = eventsQuery.isFetching || calendarsQuery.isFetching
  const error = eventsQuery.isError || calendarsQuery.isError

  // Re-reads both queries: a manual refresh, and coming back to the tab instead of showing a
  // stale calendar.
  const refresh = useCallback(
    () =>
      Promise.all([
        discardPersistedCalendarRanges(queryClient),
        queryClient.invalidateQueries({ queryKey: calendarEventsQueryKeyPrefix(identity) }),
        queryClient.invalidateQueries({ queryKey: calendarCalendarsQueryKey(identity) }),
      ]),
    [queryClient, identity]
  )

  const refreshAfterEventWrite = async () => {
    // Cancel old in-flight prefetches before a fresh answer can be written back to disk.
    await queryClient.cancelQueries({ queryKey: calendarEventsQueryKeyPrefix(identity) })
    await refresh()
  }

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [refresh])

  // Prefetch the previous and next page of the current view once the current range has data, so
  // paging feels instant in both directions from the first load onward.
  useEffect(() => {
    if (!ready || series || cursor || !eventsQuery.data) return
    const prev = viewRange(view, adjacentAnchorDate(view, anchorDate, -1), settings.week_start_day)
    const next = viewRange(view, adjacentAnchorDate(view, anchorDate, 1), settings.week_start_day)
    void prefetchCalendarEventsRange(queryClient, identity, view, prev.start, prev.end)
    void prefetchCalendarEventsRange(queryClient, identity, view, next.start, next.end)
  }, [ready, series, cursor, eventsQuery.data, view, anchorDate, settings.week_start_day, queryClient, identity])

  // Hover or focus on the prev/next buttons warms that page before the click even lands.
  const prefetchAdjacentRange = useCallback(
    (direction: -1 | 1) => {
      if (!ready || series) return
      const target = viewRange(
        view,
        adjacentAnchorDate(view, anchorDate, direction),
        settings.week_start_day
      )
      void prefetchCalendarEventsRange(queryClient, identity, view, target.start, target.end)
    },
    [ready, series, view, anchorDate, settings.week_start_day, queryClient, identity]
  )

  const calendarsById = useMemo(() => getCalendarMap(calendars), [calendars])
  const visibleCalendarIds = useMemo(() => {
    const ids = new Set(
      calendars
        .filter((calendar) => visibility && (calendar.enabled ?? calendar.visible_by_default) && (visibility[calendar.id] ?? true))
        .map((calendar) => calendar.id)
    )
    return ids
  }, [calendars, visibility])
  const taskLabels = useTranslations('tasks')
  const scopedEvents = useMemo(
    () =>
      events.filter((event) => visibleCalendarIds.has(event.calendar_id || '')),
    [events, visibleCalendarIds]
  )
  const testEvents = scopedEvents.filter((event) => event.is_test === true)
  const visibleEvents = scopedEvents.filter((event) => event.is_test !== true)

  const shift = useCallback(
    (direction: -1 | 1) => setAnchorDate((current) => adjacentAnchorDate(view, current, direction)),
    [view]
  )

  // A two-finger horizontal swipe pages every view, the side panel and agenda included.
  useTrackpadPaging(surfaceRef, series ? () => {} : shift)

  const openEvent = (event: CalendarEvent) => {
    setSelectedEvent(event)
    setDetailOpen(true)
  }

  const editEvent = (event: CalendarEvent) => {
    setSelectedEvent(event)
    setEditOpen(true)
  }

  const openCreate = (draft: Partial<CreateEventData> = {}) => {
    const start = new Date()
    start.setMinutes(Math.ceil(start.getMinutes() / 15) * 15, 0, 0)
    const writable = calendars.filter((calendar) => calendar.writable)
    const calendarId =
      draft.calendar_id ||
      writable.find((c) => c.is_default && visibleCalendarIds.has(c.id))?.id ||
      writable.find((c) => visibleCalendarIds.has(c.id))?.id ||
      writable[0]?.id ||
      calendars[0]?.id ||
      ''
    setCreateDraft({
      title: '',
      start_time: start.toISOString(),
      end_time: new Date(start.getTime() + HOUR_MS).toISOString(),
      all_day: false,
      ...draft,
      calendar_id: calendarId,
    })
  }

  const createFromGrid = (slot: TimeRange, allDay = false) =>
    openCreate({
      start_time: slot.start.toISOString(),
      end_time: slot.end.toISOString(),
      all_day: allDay,
    })

  const createOnDay = (day: Date) => {
    const start = new Date(day)
    start.setHours(settings.start_hour, 0, 0, 0)
    createFromGrid({ start, end: new Date(start.getTime() + HOUR_MS) })
  }

  const fail = (err: unknown, fallback: string) =>
    toast({
      title: t('toast.errorTitle'),
      description: (err as Error | undefined)?.message || fallback,
      variant: 'destructive',
    })

  // Move and resize land immediately; the server's answer then replaces the optimistic copy.
  const changeEventTime = async (event: CalendarEvent, next: TimeRange) => {
    const changes = { start_time: next.start.toISOString(), end_time: next.end.toISOString() }
    queryClient.setQueryData<typeof page>(eventsKey, current => {
      if (!current) return current
      const updated = (Array.isArray(current) ? current : current.events).map(item =>
        item.id === event.id ? { ...item, ...changes } : item)
      return Array.isArray(current) ? updated : { ...current, events: updated }
    })
    try {
      await calendarAPI.updateEvent(event.id, changes)
      toast({ title: t('toast.updated', { title: text.title(event) }) })
    } catch (err) {
      fail(err, t('toast.updateFailed'))
    } finally {
      await refreshAfterEventWrite()
    }
  }

  const deleteEvent = async (eventId: string) => {
    try {
      await calendarAPI.deleteEvent(eventId)
      setDetailOpen(false)
      await refreshAfterEventWrite()
      toast({ title: t('toast.deleted') })
    } catch (err) {
      fail(err, t('toast.deleteFailed'))
    }
  }

  const createEvent = async (data: CreateEventData) => {
    try {
      const created = await calendarAPI.createEvent(data)
      await refreshAfterEventWrite()
      toast({ title: t('toast.created', { title: text.title(created) }) })
      setCreateDraft(null)
    } catch (err) {
      fail(err, t('toast.createFailed'))
      throw err
    }
  }

  const updateEvent = async (eventId: string, changes: Record<string, unknown>) => {
    try {
      const body = Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== null))
      const updated = await calendarAPI.updateEvent(eventId, body)
      await refreshAfterEventWrite()
      toast({ title: t('toast.updated', { title: text.title(updated) }) })
      setEditOpen(false)
    } catch (err) {
      fail(err, t('toast.updateFailed'))
    }
  }

  const saveSettings = async (next: CalendarSettings) => {
    setIsSavingSettings(true)
    try {
      const updated = await calendarAPI.updateSettings(next, readScope)
      queryClient.setQueryData(settingsKey, updated)
      persistVerifiedQuery(queryClient, settingsKey, updated)
      setSettingsOpen(false)
      toast({ title: t('toast.settingsSaved') })
    } catch (err) {
      fail(err, t('toast.settingsFailed'))
    } finally {
      setIsSavingSettings(false)
    }
  }

  const setDefaultCalendar = async (calendarId: string) => {
    try {
      const headers = await getAuthHeaders()
      const url = `${getApiBaseUrl()}/api/user/preferences`
      const response = await fetch(url, { method: 'GET', headers, cache: 'no-store' })
      if (!response.ok) throw new Error(t('toast.defaultFailed'))
      const payload = await response.json()
      const additional =
        payload?.data?.additional_preferences &&
        typeof payload.data.additional_preferences === 'object'
          ? payload.data.additional_preferences
          : {}
      const calendarPrefs =
        additional.calendar && typeof additional.calendar === 'object' ? additional.calendar : {}
      const patch = await fetch(url, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          additional_preferences: {
            ...additional,
            calendar: { ...calendarPrefs, defaultCalendarId: calendarId },
          },
        }),
      })
      if (!patch.ok) throw new Error(t('toast.defaultFailed'))
      queryClient.setQueryData<CalendarDefinition[]>(calendarCalendarsQueryKey(identity), (current) =>
        (current ?? []).map((c) => ({ ...c, is_default: c.id === calendarId }))
      )
      setVisibility((current) => ({ ...current, [calendarId]: true }))
      toast({ title: t('toast.defaultUpdated') })
    } catch (err) {
      fail(err, t('toast.defaultFailed'))
    }
  }

  const toggleVisibility = (calendarId: string, nextVisible: boolean) => {
    setVisibility((current) => ({ ...current, [calendarId]: nextVisible }))
  }

  // Desktop: a date opens its day. Compact: the first tap selects, the second opens the day.
  const selectMonthDate = (date: Date) => {
    if (!compact || isSameDay(date, anchorDate)) setView('day')
    setAnchorDate(date)
  }

  const openDay = (day: Date) => {
    setAnchorDate(day)
    setView('day')
  }

  const title = useMemo(() => {
    if (view === 'month') return text.date(anchorDate, { month: 'long', year: 'numeric' })
    if ((view === 'week' || view === '3day') && range.days.length > 0) {
      const formatter = new Intl.DateTimeFormat(text.locale, {
        day: 'numeric',
        month: 'short',
        year: compact ? undefined : 'numeric',
      })
      return formatRange(formatter, range.days[0], range.days[range.days.length - 1])
    }
    return text.date(
      anchorDate,
      compact
        ? { weekday: 'short', day: 'numeric', month: 'short' }
        : { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }
    )
  }, [anchorDate, compact, range.days, text, view])

  const detailEvent = selectedEvent && linkedEvent.data?.id === selectedEvent.id ? linkedEvent.data : selectedEvent
  const selectedCalendar = selectedEvent
    ? calendarsById.get(selectedEvent.calendar_id || '') || null
    : null
  const daySplit = !series && !compact && view === 'day'
  const agendaProps = {
    partial: !!(cursor || nextCursor),
    events: visibleEvents,
    calendarsById,
    now,
    focusDate: anchorDate,
    timeFormat: settings.time_format,
    onEventClick: openEvent,
  }
  const today = startOfDay(anchorDate)

  let surface: ReactNode = null
  if (ready && series) {
    const dates = [...new Set(visibleEvents.map(event => startOfDay(event.start_date
      ? parseLocalDateValue(event.start_date) : new Date(event.start_time)).getTime()))].sort((a, b) => a - b).map(ms => new Date(ms))
    surface = <AgendaList key={cursor ?? series} {...agendaProps} days={dates} focusDate={dates[0] ?? anchorDate} />
  } else if (ready && view === 'agenda') {
    surface = <AgendaList {...agendaProps} days={range.days} />
  } else if (ready && view === 'month') {
    surface = (
      <div className={cn('cal-month-stage', compact && 'cal-month-stage-compact')}>
        <MonthGrid
          anchorDate={anchorDate}
          events={visibleEvents}
          calendarsById={calendarsById}
          now={now}
          weekStartDay={settings.week_start_day}
          timeFormat={settings.time_format}
          showWeekNumbers={settings.show_week_numbers}
          compact={compact}
          selectedDate={compact ? anchorDate : undefined}
          onSelectDate={selectMonthDate}
          onEventClick={openEvent}
          onCreate={createOnDay}
          onShift={shift}
        />
        {compact ? <AgendaList {...agendaProps} days={[today]} showEmptyDays /> : null}
      </div>
    )
  } else if (ready) {
    surface = (
      <div className={cn('cal-time-stage', daySplit && 'cal-time-stage-split')}>
        <TimeGrid
          days={range.days}
          events={visibleEvents}
          calendarsById={calendarsById}
          now={now}
          startHour={settings.start_hour}
          endHour={settings.end_hour}
          timeFormat={settings.time_format}
          showWeekNumbers={settings.show_week_numbers}
          compact={compact}
          density={density}
          onEventClick={openEvent}
          onCreate={createFromGrid}
          onEventChange={changeEventTime}
          onDayClick={view === 'day' ? undefined : openDay}
          onShift={shift}
        />
        {daySplit ? (
          <aside className="cal-side-panel">
            {detailOpen && detailEvent ? (
              <EventDetailPanel
                event={detailEvent}
                calendar={selectedCalendar}
                onClose={() => setDetailOpen(false)}
                onEdit={editEvent}
                onDelete={deleteEvent}
              />
            ) : (
              <AgendaList {...agendaProps} days={[today, addDays(today, 1)]} showEmptyDays />
            )}
          </aside>
        ) : null}
      </div>
    )
  }

  if (!surface) {
    surface = (
      <div className={styles.loading} aria-hidden="true">
        {Array.from({ length: 6 }, (_, index) => (
          <Skeleton key={index} size="lg" />
        ))}
      </div>
    )
  }

  return (
    <section className="calendar-panel">
      {linkedEventId && linkWaited && linkedEvent.isError ? (
        <Alert density="compact" icon="status.info" description={t('toast.linkedEventUnavailable')} />
      ) : null}
      {series ? (
        <div>
          <Button size="sm" variant="secondary" onClick={() => {
            const params = new URLSearchParams(searchParams.toString())
            params.delete('series_event_id')
            router.replace(pathname + '?' + params)
          }}>{t('nav.allCalendars')}</Button>
          {' '}{t('nav.seriesPage', { count: scopedEvents.length })}
          {events.length > scopedEvents.length && !calendarsQuery.isPending && visibility ? (
            <p>{t('nav.excludedCalendars', { count: events.length - scopedEvents.length })}</p>
          ) : null}
        </div>
      ) : <CalendarHeader
        view={view}
        views={compact ? COMPACT_VIEWS : DESKTOP_VIEWS}
        title={title}
        anchorDate={anchorDate}
        compact={compact}
        calendars={calendars}
        visibleCalendarIds={visibleCalendarIds}
        onShift={shift}
        onPrefetchPrevious={() => prefetchAdjacentRange(-1)}
        onPrefetchNext={() => prefetchAdjacentRange(1)}
        onToday={() => setAnchorDate(new Date())}
        onViewChange={setView}
        onJumpToDate={setAnchorDate}
        onCreate={() => openCreate()}
        onOpenSettings={() => setSettingsOpen(true)}
        onRefresh={() => void refresh()}
        onToggleCalendarVisibility={toggleVisibility}
        onSetDefaultCalendar={setDefaultCalendar}
      />}
      {cursor || nextCursor ? (
        <div aria-live="polite">
          {t('nav.partialPage', { page: cursors.length + 1, count: events.length })}
          {cursor ? <Button size="sm" variant="ghost" onClick={() => setPaging({ scope: pageScope, cursors: cursors.slice(0, -1) })}>
            {t('nav.previous')}
          </Button> : null}
          {nextCursor ? <Button size="sm" variant="secondary" onClick={() => setPaging({ scope: pageScope, cursors: [...cursors, nextCursor] })}>
            {t('nav.next')}
          </Button> : null}
        </div>
      ) : null}

      <div className="calendar-grid-stage" aria-busy={isLoading}>
        <div ref={surfaceRef} className="calendar-grid-card">
          {surface}
        </div>
        {error ? (
          <div className={styles.errorSlot} data-calendar-error>
            <Alert tone="danger" density="compact" icon="status.error">
              <div className={styles.errorContent}>
                {t('toast.loadFailed')}
                <Button size="sm" variant="neutral" onClick={() => {
                  if (cursor && eventsQuery.isError) setPaging({ scope: pageScope, cursors: [] })
                  void refresh()
                }}>
                  {t(cursor && eventsQuery.isError ? 'nav.firstPage' : 'nav.retry')}
                </Button>
              </div>
            </Alert>
          </div>
        ) : null}
      </div>

      {testEvents.length ? (
        <TestDataDisclosure label={taskLabels('testData.page', { count: testEvents.length })} reasons={testEvents.map((event) => event.test_marker_reason)}>
          <ul>{testEvents.map((event) => <li key={event.id}><Button size="sm" variant="ghost" onClick={() => openEvent(event)}>{event.title}</Button></li>)}</ul>
        </TestDataDisclosure>
      ) : null}

      {compact ? (
        <div data-calendar-create>
          <FloatingAction
            icon="action.create"
            label={t('nav.new')}
            onClick={() => openCreate()}
          />
        </div>
      ) : null}

      {detailEvent && !daySplit ? (
        <EventDetailView
          open={detailOpen}
          event={detailEvent}
          calendar={selectedCalendar}
          onClose={() => setDetailOpen(false)}
          onEdit={editEvent}
          onDelete={deleteEvent}
        />
      ) : null}

      {selectedEvent ? (
        <EventFormDialog
          mode="edit"
          open={editOpen}
          initial={selectedEvent}
          calendars={calendars}
          onClose={() => setEditOpen(false)}
          onSubmit={(data) => updateEvent(selectedEvent.id, { ...data })}
          onDelete={() => deleteEvent(selectedEvent.id)}
        />
      ) : null}

      <EventFormDialog
        mode="create"
        open={createDraft !== null}
        initial={createDraft}
        calendars={calendars}
        defaultCalendarId={calendars.find((c) => c.is_default)?.id || calendars[0]?.id || null}
        defaultDate={anchorDate}
        onClose={() => setCreateDraft(null)}
        onSubmit={createEvent}
      />

      <CalendarSettingsSheet
        mobile={width !== null && width < 768}
        open={settingsOpen}
        settings={settings}
        isSaving={isSavingSettings}
        onOpenChange={setSettingsOpen}
        onSave={saveSettings}
      />
    </section>
  )
}
