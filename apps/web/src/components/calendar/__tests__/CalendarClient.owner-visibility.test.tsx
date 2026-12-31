import { screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CalendarClient } from '../CalendarClient'
import { calendarAPI } from '@/lib/api/calendar'
import { at, calendarEvent, renderCalendar, sara } from './render'

const search = new URLSearchParams({ view: 'agenda', date: '2026-09-23' })
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => '/calendar',
  useSearchParams: () => search,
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
    listCalendars: vi.fn(),
    listEvents: vi.fn(async () => [
      calendarEvent({
        id: 'hidden',
        title: 'Disabled appointment',
        start_time: at(23, 9).toISOString(),
        end_time: at(23, 10).toISOString(),
      }),
    ]),
  },
}))
afterEach(() => localStorage.removeItem('calendar.visibility.v2'))
describe('server calendar visibility', () => {
  it('keeps all-disabled calendars hidden despite a browser preference that enables one', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
    localStorage.setItem('calendar.visibility.v2', JSON.stringify({ [sara.id]: true }))
    vi.mocked(calendarAPI.listCalendars).mockResolvedValue([{ ...sara, enabled: false }])
    renderCalendar(<CalendarClient />)
    await waitFor(() => expect(calendarAPI.listCalendars).toHaveBeenCalled())
    await waitFor(() => expect(calendarAPI.listEvents).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: /Disabled appointment/ })).not.toBeInTheDocument()
  })
})
