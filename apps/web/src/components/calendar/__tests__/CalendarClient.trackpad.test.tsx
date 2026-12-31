/**
 * A two-finger horizontal swipe pages every view by that view's own step: month by a month,
 * week by a week, three days by three, day by a day, agenda by a week.
 */
import { screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { CalendarClient } from '../CalendarClient'
import { calendarEvent, renderCalendar, sara } from './render'

const search = { value: new URLSearchParams() }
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
  },
}))

function swipe(target: Element, deltaX: number) {
  for (let index = 0; index < 4; index += 1) {
    target.dispatchEvent(new WheelEvent('wheel', { deltaX, bubbles: true, cancelable: true }))
  }
}

const cases: Array<[string, number, number, string]> = [
  ['month', 1280, 40, '2026-10-23'],
  ['week', 1280, 40, '2026-09-30'],
  ['day', 1280, -40, '2026-09-22'],
  ['3day', 360, 40, '2026-09-26'],
  ['agenda', 360, -40, '2026-09-16'],
]

describe('CalendarClient trackpad paging', { timeout: 45_000 }, () => {
  it.each(cases)('pages the %s view', async (view, width, deltaX, expected) => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
    search.value = new URLSearchParams({ view, date: '2026-09-23' })
    replace.mockClear()
    const { container } = renderCalendar(<CalendarClient />)
    await screen.findAllByRole('button', { name: /Standup/ }, { timeout: 20_000 })
    swipe(container.querySelector('.calendar-grid-card') as Element, deltaX)
    await waitFor(() =>
      expect(replace).toHaveBeenLastCalledWith(expect.stringContaining(`date=${expected}`), {
        scroll: false,
      })
    )
  })
})
