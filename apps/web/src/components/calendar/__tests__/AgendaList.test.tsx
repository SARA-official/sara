import { fireEvent, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { AgendaList } from '../AgendaList'
import { at, calendarEvent, calendarsById, renderCalendar } from './render'

const days = Array.from({ length: 7 }, (_, index) => at(21 + index, 0))
const events = [
  calendarEvent({
    id: 'review',
    title: 'Review',
    start_time: at(25, 14).toISOString(),
    end_time: at(25, 15).toISOString(),
  }),
  calendarEvent({
    id: 'offsite',
    title: 'Offsite',
    all_day: true,
    start_date: '2026-09-25',
    end_date: '2026-09-25',
  }),
]

describe('AgendaList', () => {
  it('lists only days with events plus the focused day, all-day first, and says so when empty', () => {
    const onEventClick = vi.fn()
    renderCalendar(
      <AgendaList
        days={days}
        events={events}
        calendarsById={calendarsById}
        now={at(23, 8)}
        focusDate={at(23, 12)}
        onEventClick={onEventClick}
      />
    )
    const sections = screen.getAllByRole('region')
    expect(sections).toHaveLength(2)
    expect(within(sections[0]).getByText('Nothing scheduled.')).toBeVisible()
    expect(within(sections[0]).getByText('Today')).toBeVisible()
    const items = within(sections[1]).getAllByRole('button')
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringContaining('Offsite'),
      expect.stringContaining('Review'),
    ])
    fireEvent.click(items[1])
    expect(onEventClick).toHaveBeenCalledWith(events[0])
  })

  it('keeps empty days when asked (the desktop day panel)', () => {
    renderCalendar(
      <AgendaList
        days={days.slice(0, 2)}
        events={[]}
        calendarsById={calendarsById}
        now={at(23, 8)}
        focusDate={at(21, 12)}
        showEmptyDays
        onEventClick={vi.fn()}
      />,
      'de'
    )
    expect(screen.getAllByText('Nichts geplant.')).toHaveLength(2)
  })
})
