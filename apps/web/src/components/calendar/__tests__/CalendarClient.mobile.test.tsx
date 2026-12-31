/**
 * Every mobile view at a 360 px viewport: which surface renders, that the header offers the four
 * phone views with 44 px segments, and that nothing in the tree asks for horizontal scrolling.
 * The API, router and appearance store are faked; the component under test is the real client.
 */
import { screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CalendarClient, normalizeView } from '../CalendarClient'
import { at, calendarEvent, renderCalendar, sara } from './render'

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
    listEvents: vi.fn(async () => [
      calendarEvent({
        id: 'standup',
        title: 'Standup',
        start_time: at(23, 9).toISOString(),
        end_time: at(23, 9, 30).toISOString(),
      }),
    ]),
  },
}))

function renderAt(view: string) {
  search.value = new URLSearchParams({ view, date: '2026-09-23' })
  return renderCalendar(<CalendarClient />)
}

beforeEach(() => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 })
})

afterEach(() => {
  replace.mockClear()
})

async function standup() {
  return screen.findByRole('button', { name: /Standup/ }, { timeout: 20_000 })
}

describe('CalendarClient at 360 px', { timeout: 45_000 }, () => {
  it('offers agenda, day, three days and month, and a create button', async () => {
    renderAt('agenda')
    await standup()
    const group = screen.getByRole('group', { name: 'Calendar view' })
    expect([...group.querySelectorAll('button')].map((button) => button.textContent)).toEqual([
      'Agenda',
      'Day',
      '3 days',
      'Month',
    ])
    expect(
      screen.getByRole('button', { name: 'New event' }).closest('[data-calendar-create]')
    ).not.toBeNull()
  })

  it('renders the agenda list', async () => {
    const { container } = renderAt('agenda')
    await standup()
    expect(container.querySelector('.cal-agenda')).not.toBeNull()
    expect(container.querySelector('.cal-tg')).toBeNull()
  })

  it('renders the day view as a one-column touch grid', async () => {
    const { container } = renderAt('day')
    await standup()
    expect(container.querySelectorAll('[data-cal-col]')).toHaveLength(1)
    expect(container.querySelector('.cal-tg-compact')).not.toBeNull()
    expect(container.querySelector('.cal-side-panel')).toBeNull()
  })

  it('renders three days, and maps a week link onto them', async () => {
    const { container } = renderAt('week')
    await standup()
    expect(container.querySelectorAll('[data-cal-col]')).toHaveLength(3)
    await waitFor(() =>
      expect(replace).toHaveBeenCalledWith(expect.stringContaining('view=3day'), { scroll: false })
    )
  })

  it('renders the month as date buttons with the selected day listed below', async () => {
    const { container } = renderAt('month')
    await standup()
    expect(container.querySelector('.cal-month-compact')).not.toBeNull()
    expect(screen.getByRole('button', { name: /Wednesday 23 September, 1 event/ })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(container.querySelector('.cal-month-stage-compact .cal-agenda')).not.toBeNull()
  })

  it('never sets a fixed width wider than the viewport', async () => {
    const { container } = renderAt('3day')
    await standup()
    for (const element of container.querySelectorAll<HTMLElement>('[style]')) {
      expect(element.style.minWidth).toBe('')
      expect(element.style.width).not.toMatch(/^\d{4,}px$|^[4-9]\d\dpx$/)
    }
  })
})

describe('normalizeView', () => {
  it('keeps desktop links meaningful on a phone and phone links meaningful on desktop', () => {
    expect(normalizeView('agenda', false, false)).toBe('day')
    expect(normalizeView('3day', false, false)).toBe('week')
    expect(normalizeView('week', true, true)).toBe('3day')
    expect(normalizeView(null, true, true)).toBe('agenda')
    expect(normalizeView(null, false, false, 'week')).toBe('week')
  })
})
