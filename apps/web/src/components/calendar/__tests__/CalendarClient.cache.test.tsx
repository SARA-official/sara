/**
 * The perceived-speed range cache: a range already in the query cache renders instantly (the
 * network fetch never has to settle first), the adjacent pages prefetch once the current range
 * has data, and creating an event invalidates the cached ranges so the grid catches up.
 */
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { CalendarClient, viewRange } from '../CalendarClient'
import { adjacentAnchorDate, calendarCalendarsQueryKey, calendarEventsQueryKey } from '../calendar-queries'
import { calendarAPI } from '@/lib/api/calendar'
import { parseLocalDateValue } from '@/lib/calendar'
import { calendarEvent, newTestQueryClient, renderCalendar, sara } from './render'

const search = { value: new URLSearchParams({ view: 'month', date: '2026-09-23' }) }
const replace = vi.fn()

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace }),
  usePathname: () => '/calendar',
  useSearchParams: () => search.value,
}))
vi.mock('@/design-system/providers/AppearanceSynchronizer', () => ({
  useAppearancePreferences: () => ({ density: 'comfortable' }),
}))
vi.mock('@/lib/api/calendar', () => ({
  calendarAPI: {
    getSettings: vi.fn(async () => ({
      default_view: 'month',
      week_start_day: 1,
      start_hour: 8,
      end_hour: 24,
      time_format: 'auto',
      show_week_numbers: false,
    })),
    listCalendars: vi.fn(async () => [sara]),
    listEvents: vi.fn(async () => [calendarEvent({ id: 'standup', title: 'Standup' })]),
    createEvent: vi.fn(async (data: Record<string, unknown>) =>
      calendarEvent({ id: 'created', title: String(data.title ?? ''), calendar_id: sara.id })
    ),
  },
}))

const listEvents = vi.mocked(calendarAPI.listEvents)
const createEvent = vi.mocked(calendarAPI.createEvent)

beforeAll(() => {
  // Radix Select (the calendar picker in the create dialog) measures its trigger.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
})

// 2026-09-23, desktop width: month/week/day, no agenda or three-day.
function mountDesktopMonth() {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 })
  search.value = new URLSearchParams({ view: 'month', date: '2026-09-23' })
}

const anchor = () => parseLocalDateValue('2026-09-23')
const monthRange = () => viewRange('month', anchor(), 1)
const identity = { userId: 'anonymous', tenantId: null, workspaceId: null }

describe('CalendarClient range cache', { timeout: 30_000 }, () => {
  it('renders a range already in the cache without waiting on the network', async () => {
    mountDesktopMonth()
    listEvents.mockClear()
    // A network call that never resolves: if the surface needed it to paint, this test would
    // time out instead of finding the seeded event.
    listEvents.mockImplementation(() => new Promise(() => {}))

    const queryClient = newTestQueryClient()
    const range = monthRange()
    queryClient.setQueryData(calendarEventsQueryKey(identity, 'month', range.start, range.end), [
      calendarEvent({ id: 'cached', title: 'Cached Standup' }),
    ])
    queryClient.setQueryData(calendarCalendarsQueryKey(identity), [sara])

    renderCalendar(<CalendarClient />, 'en', queryClient)

    // The mocked fetch above never resolves, so this can only pass by reading the seeded cache.
    await screen.findByRole('button', { name: /Cached Standup/ }, { timeout: 20_000 })
  })

  it('prefetches the previous and next page once the current range resolves', async () => {
    mountDesktopMonth()
    listEvents.mockClear()
    listEvents.mockImplementation(async () => [calendarEvent({ id: 'standup', title: 'Standup' })])

    const queryClient = newTestQueryClient()
    renderCalendar(<CalendarClient />, 'en', queryClient)

    await screen.findByRole('button', { name: /Standup/ }, { timeout: 20_000 })

    const prevRange = viewRange('month', adjacentAnchorDate('month', anchor(), -1), 1)
    const nextRange = viewRange('month', adjacentAnchorDate('month', anchor(), 1), 1)

    await waitFor(() => {
      expect(
        queryClient.getQueryData(
          calendarEventsQueryKey(identity, 'month', prevRange.start, prevRange.end)
        )
      ).toBeDefined()
      expect(
        queryClient.getQueryData(
          calendarEventsQueryKey(identity, 'month', nextRange.start, nextRange.end)
        )
      ).toBeDefined()
    })
  })

  it('invalidates the cached ranges after creating an event, so the grid refetches', async () => {
    mountDesktopMonth()
    listEvents.mockClear()
    createEvent.mockClear()
    listEvents.mockImplementation(async () => [calendarEvent({ id: 'standup', title: 'Standup' })])

    const queryClient = newTestQueryClient()
    renderCalendar(<CalendarClient />, 'en', queryClient)

    await screen.findByRole('button', { name: /Standup/ }, { timeout: 20_000 })
    const callsBeforeCreate = listEvents.mock.calls.length

    fireEvent.click(screen.getByRole('button', { name: 'New event' }))
    fireEvent.change(await screen.findByLabelText('Title (required)'), {
      target: { value: 'Planning' },
    })
    const submit = await screen.findByRole('button', { name: 'Create event' })
    await waitFor(() => expect(submit).not.toBeDisabled())
    fireEvent.click(submit)

    await waitFor(() => expect(createEvent).toHaveBeenCalledTimes(1))
    // Invalidation (not a local patch) is what makes the currently-displayed range refetch.
    await waitFor(() => expect(listEvents.mock.calls.length).toBeGreaterThan(callsBeforeCreate))
  })
})

it.each([[393, 'de', 'Weiter', 'Zurück'], [1440, 'en', 'Next', 'Previous']] as const)(
  'keeps the series agenda reachable across a hidden and an empty page at %i px',
  async (width, locale, next, prior) => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
    const anchor = '11111111-2222-4222-8333-444444444444'
    search.value = new URLSearchParams({ series_event_id: anchor })
    const calls: string[] = []
    const read = vi.fn(async (filters: { series_event_id?: string; cursor?: string }) => {
      expect(filters.series_event_id).toBe(anchor)
      calls.push(filters.cursor ?? 'first')
      if (!filters.cursor) return { events: [calendarEvent({ id: 'hidden', calendar_id: 'disabled' })], next_cursor: 'empty' }
      if (filters.cursor === 'empty') return { events: [], next_cursor: 'last' }
      return { events: [calendarEvent({ id: 'last', title: 'Final moved occurrence' })], next_cursor: null }
    })
    listEvents.mockImplementation(read as unknown as typeof calendarAPI.listEvents)
    renderCalendar(<CalendarClient />, locale)
    fireEvent.click(await screen.findByRole('button', { name: next }))
    await waitFor(() => expect(calls).toContain('empty'))
    fireEvent.click(await screen.findByRole('button', { name: next }))
    await screen.findByText('Final moved occurrence')
    expect(screen.queryByRole('button', { name: next })).toBeNull()
    expect(screen.queryByText('hidden')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: prior }))
    await screen.findByRole('button', { name: next })
    expect(calls).toEqual(['first', 'empty', 'last'])
  }
)
