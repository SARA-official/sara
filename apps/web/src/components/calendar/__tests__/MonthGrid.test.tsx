import { fireEvent, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { MonthGrid, monthWeeks, type MonthGridProps } from '../MonthGrid'
import { at, calendarEvent, calendarsById, renderCalendar } from './render'

const busyDay = Array.from({ length: 5 }, (_, index) =>
  calendarEvent({
    id: `e${index}`,
    title: `Meeting ${index}`,
    start_time: at(23, 9 + index).toISOString(),
    end_time: at(23, 10 + index).toISOString(),
  })
)

function renderMonth(overrides: Partial<MonthGridProps> = {}, locale: 'en' | 'de' = 'en') {
  const props: MonthGridProps = {
    anchorDate: at(23, 12),
    events: busyDay,
    calendarsById,
    now: at(23, 13),
    weekStartDay: 1,
    onSelectDate: vi.fn(),
    onEventClick: vi.fn(),
    onCreate: vi.fn(),
    ...overrides,
  }
  return { ...renderCalendar(<MonthGrid {...props} />, locale), props }
}

describe('monthWeeks', () => {
  it('covers the month in whole weeks from the configured first weekday', () => {
    const mondayFirst = monthWeeks(at(23, 12), 1)
    expect(mondayFirst).toHaveLength(5)
    expect(mondayFirst[0][0]).toEqual(new Date(2026, 7, 31)) // Monday 31 August
    expect(monthWeeks(at(23, 12), 0)[0][0].getDay()).toBe(0)
  })
})

describe('MonthGrid', () => {
  it('shows two events and a "+N more" that lists the whole day', () => {
    renderMonth()
    expect(screen.getByRole('button', { name: /Meeting 0/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: /Meeting 2/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '+3 more' }))
    expect(screen.getByRole('button', { name: /Meeting 4/ })).toBeVisible()
  })

  it('says "+N weitere" and uses German weekday names in German', () => {
    renderMonth({}, 'de')
    expect(screen.getByRole('button', { name: '+3 weitere' })).toBeVisible()
    expect(screen.getByText('Mo')).toBeVisible()
  })

  it('opens a date from its number, creates from empty space, opens an event on click', () => {
    const { props, container } = renderMonth()
    fireEvent.click(screen.getByRole('button', { name: /Wednesday 23 September/ }))
    expect(props.onSelectDate).toHaveBeenCalledWith(at(23, 0))
    const emptyCell = container.querySelectorAll('.cal-month-cell')[10]
    fireEvent.click(emptyCell)
    expect(props.onCreate).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: /Meeting 1/ }))
    expect(props.onEventClick).toHaveBeenCalledWith(busyDay[1])
  })

  it('is a grid of 44 px date buttons with dots on a phone', () => {
    const { props, container } = renderMonth({ compact: true, selectedDate: at(23, 12) })
    expect(container.querySelector('.cal-month-compact')).not.toBeNull()
    const day = screen.getByRole('button', { name: /Wednesday 23 September, 5 events/ })
    expect(day).toHaveAttribute('aria-pressed', 'true')
    expect(day.querySelectorAll('.cal-dot')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: /Thursday 24 September, no events/ }))
    expect(props.onSelectDate).toHaveBeenCalledWith(at(24, 0))
  })
})
