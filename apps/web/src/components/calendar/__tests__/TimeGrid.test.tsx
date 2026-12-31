/**
 * The time grid: what each view renders, and what a press, a drag, a resize and a keyboard
 * nudge hand back. Geometry is faked (100 px columns, 48 px hours at comfortable density) so a
 * pointer delta maps to a known number of minutes.
 */
import { act, fireEvent, screen, within } from '@testing-library/react'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { TimeGrid, HOUR_HEIGHT, type TimeGridProps } from '../TimeGrid'
import {
  at,
  calendarEvent,
  calendarsById,
  google,
  installPointerEvent,
  layoutColumns,
  renderCalendar,
} from './render'

beforeAll(installPointerEvent)

const week = Array.from({ length: 7 }, (_, index) => at(21 + index, 0))
const standup = calendarEvent({
  id: 'standup',
  title: 'Standup',
  start_time: at(23, 9).toISOString(),
  end_time: at(23, 10).toISOString(),
})

function renderGrid(overrides: Partial<TimeGridProps> = {}, locale: 'en' | 'de' = 'en') {
  const props: TimeGridProps = {
    days: week,
    events: [standup],
    calendarsById,
    now: at(23, 13, 30),
    timeFormat: 'auto',
    onEventClick: vi.fn(),
    onCreate: vi.fn(),
    onEventChange: vi.fn(),
    ...overrides,
  }
  const view = renderCalendar(<TimeGrid {...props} />, locale)
  layoutColumns(view.container)
  return { ...view, props }
}

const hour = HOUR_HEIGHT.comfortable.desktop

describe('TimeGrid rendering', () => {
  it('renders one column per day, a focusable event, and the now line only in today', () => {
    const { container } = renderGrid()
    const columns = container.querySelectorAll('[data-cal-col]')
    expect(columns).toHaveLength(7)
    expect(within(columns[2] as HTMLElement).getByRole('button', { name: /Standup/ })).toBeVisible()
    expect(container.querySelectorAll('.cal-now')).toHaveLength(1)
    expect(columns[2].querySelector('.cal-now')).toHaveStyle({ top: `${13.5 * hour}px` })
  })

  it('renders a single day and a three-day window', () => {
    expect(
      renderGrid({ days: [at(23, 0)] }).container.querySelectorAll('[data-cal-col]')
    ).toHaveLength(1)
    expect(
      renderGrid({ days: week.slice(2, 5) }).container.querySelectorAll('[data-cal-col]')
    ).toHaveLength(3)
  })

  it('puts all-day events in the all-day row and lays overlaps side by side', () => {
    const offsite = calendarEvent({
      id: 'offsite',
      title: 'Offsite',
      all_day: true,
      start_date: '2026-09-23',
      end_date: '2026-09-23',
    })
    const overlap = calendarEvent({
      id: 'overlap',
      title: 'Overlap',
      start_time: at(23, 9, 30).toISOString(),
      end_time: at(23, 10, 30).toISOString(),
    })
    const { container } = renderGrid({ events: [standup, overlap, offsite] })
    expect(container.querySelector('.cal-tg-allday .cal-chip')).toHaveTextContent('Offsite')
    const first = screen.getByRole('button', { name: /Standup/ })
    const second = screen.getByRole('button', { name: /Overlap/ })
    expect(first.style.width).toBe('calc(50% - 3px)')
    expect(second.style.left).toBe('calc(50% + 1px)')
  })

  it('uses the app density for the hour height', () => {
    const comfortable = renderGrid().container.querySelector('.cal-tg') as HTMLElement
    expect(comfortable.style.getPropertyValue('--cal-hour-h')).toBe('48px')
    const compact = renderGrid({ density: 'compact' }).container.querySelector(
      '.cal-tg'
    ) as HTMLElement
    expect(compact.style.getPropertyValue('--cal-hour-h')).toBe('40px')
    const touch = renderGrid({ compact: true }).container.querySelector('.cal-tg') as HTMLElement
    expect(touch.style.getPropertyValue('--cal-hour-h')).toBe('56px')
  })

  it('carries only the calendar colour inline, so dark mode and themes come from tokens', () => {
    document.documentElement.classList.add('dark')
    const { container } = renderGrid()
    const event = screen.getByRole('button', { name: /Standup/ })
    expect(event.style.getPropertyValue('--cal-accent')).toBe('#0f766e')
    for (const element of container.querySelectorAll<HTMLElement>('[style]')) {
      expect(element.style.color).toBe('')
      expect(element.style.backgroundColor).toBe('')
      expect(element.style.borderColor).toBe('')
    }
    document.documentElement.classList.remove('dark')
  })

  it('follows the locale for weekdays and times', () => {
    renderGrid({}, 'de')
    expect(screen.getByRole('button', { name: /Mittwoch, 23\. September/ })).toBeVisible()
    expect(screen.getByRole('button', { name: /Standup, 09:00\s?.\s?10:00/ })).toBeVisible()
    expect(screen.getByText('Ganztägig')).toBeVisible()
  })
})

describe('TimeGrid interaction', () => {
  it('opens an event on click', () => {
    const { props } = renderGrid()
    fireEvent.click(screen.getByRole('button', { name: /Standup/ }))
    expect(props.onEventClick).toHaveBeenCalledWith(standup)
  })

  it('creates an hour from the pressed 15-minute slot', () => {
    const { container, props } = renderGrid()
    const column = container.querySelectorAll('[data-cal-col]')[4]
    fireEvent.pointerDown(column, { pointerId: 1, button: 0, clientX: 450, clientY: 14.4 * hour })
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 450, clientY: 14.4 * hour })
    expect(props.onCreate).toHaveBeenCalledWith({ start: at(25, 14, 15), end: at(25, 15, 15) })
  })

  it('creates the dragged span with a visible preview', () => {
    const { container, props } = renderGrid()
    const column = container.querySelectorAll('[data-cal-col]')[0]
    fireEvent.pointerDown(column, { pointerId: 1, button: 0, clientX: 50, clientY: 9 * hour })
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 50, clientY: 10.5 * hour })
    expect(container.querySelector('.cal-event-preview')).toHaveTextContent('New event')
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 50, clientY: 10.5 * hour })
    expect(props.onCreate).toHaveBeenCalledWith({ start: at(21, 9), end: at(21, 10, 30) })
  })

  it('moves an event by a snapped delta and across days', () => {
    const { container, props } = renderGrid()
    const event = screen.getByRole('button', { name: /Standup/ })
    fireEvent.pointerDown(event, { pointerId: 2, button: 0, clientX: 250, clientY: 9 * hour })
    fireEvent.pointerMove(window, { pointerId: 2, clientX: 350, clientY: 9 * hour + 0.6 * hour })
    const preview = container
      .querySelectorAll('[data-cal-col]')[3]
      .querySelector('.cal-event-preview')
    expect(preview).toHaveTextContent('Standup')
    fireEvent.pointerUp(window, { pointerId: 2, clientX: 350, clientY: 9 * hour + 0.6 * hour })
    expect(props.onEventChange).toHaveBeenCalledWith(standup, {
      start: at(24, 9, 30),
      end: at(24, 10, 30),
    })
    fireEvent.click(event)
    expect(props.onEventClick).not.toHaveBeenCalled()
  })

  it('resizes from the bottom handle', () => {
    const { container, props } = renderGrid()
    const handle = container.querySelector('.cal-event-resize') as HTMLElement
    fireEvent.pointerDown(handle, { pointerId: 3, button: 0, clientX: 250, clientY: 10 * hour })
    fireEvent.pointerMove(window, { pointerId: 3, clientX: 250, clientY: 10.8 * hour })
    fireEvent.pointerUp(window, { pointerId: 3, clientX: 250, clientY: 10.8 * hour })
    expect(props.onEventChange).toHaveBeenCalledWith(standup, {
      start: at(23, 9),
      end: at(23, 10, 45),
    })
  })

  it('leaves events it does not own alone: no handle, no drag', () => {
    const synced = calendarEvent({ id: 'synced', title: 'Synced', calendar_id: google.id })
    const { container, props } = renderGrid({ events: [synced] })
    expect(container.querySelector('.cal-event-resize')).toBeNull()
    const event = screen.getByRole('button', { name: /Synced/ })
    fireEvent.pointerDown(event, { pointerId: 4, button: 0, clientX: 250, clientY: 9 * hour })
    fireEvent.pointerMove(window, { pointerId: 4, clientX: 250, clientY: 11 * hour })
    fireEvent.pointerUp(window, { pointerId: 4, clientX: 250, clientY: 11 * hour })
    expect(props.onEventChange).not.toHaveBeenCalled()
    expect(props.onCreate).not.toHaveBeenCalled()
  })

  it('moves and resizes from the keyboard', () => {
    const { props } = renderGrid()
    const event = screen.getByRole('button', { name: /Standup/ })
    fireEvent.keyDown(event, { key: 'ArrowDown', altKey: true })
    expect(props.onEventChange).toHaveBeenLastCalledWith(standup, {
      start: at(23, 9, 15),
      end: at(23, 10, 15),
    })
    fireEvent.keyDown(event, { key: 'ArrowUp', altKey: true, shiftKey: true })
    expect(props.onEventChange).toHaveBeenLastCalledWith(standup, {
      start: at(23, 9),
      end: at(23, 9, 45),
    })
    fireEvent.keyDown(event, { key: 'ArrowRight', altKey: true })
    expect(props.onEventChange).toHaveBeenLastCalledWith(standup, {
      start: at(24, 9),
      end: at(24, 10),
    })
  })

  it('needs a long press before a touch drag starts, so a swipe still scrolls', () => {
    vi.useFakeTimers()
    try {
      const { container, props } = renderGrid({ compact: true })
      layoutColumns(container)
      const touchHour = HOUR_HEIGHT.comfortable.touch
      const event = screen.getByRole('button', { name: /Standup/ })
      fireEvent.pointerDown(event, {
        pointerId: 5,
        pointerType: 'touch',
        button: 0,
        clientX: 250,
        clientY: 9 * touchHour,
      })
      fireEvent.pointerMove(window, {
        pointerId: 5,
        pointerType: 'touch',
        clientX: 250,
        clientY: 9 * touchHour + 30,
      })
      expect(container.querySelector('.cal-event-preview')).toBeNull()

      fireEvent.pointerDown(event, {
        pointerId: 6,
        pointerType: 'touch',
        button: 0,
        clientX: 250,
        clientY: 9 * touchHour,
      })
      act(() => {
        vi.advanceTimersByTime(400)
      })
      fireEvent.pointerMove(window, {
        pointerId: 6,
        pointerType: 'touch',
        clientX: 250,
        clientY: 10 * touchHour,
      })
      expect(container.querySelector('.cal-event-preview')).toHaveTextContent('Standup')
      fireEvent.pointerUp(window, {
        pointerId: 6,
        pointerType: 'touch',
        clientX: 250,
        clientY: 10 * touchHour,
      })
      expect(props.onEventChange).toHaveBeenCalledWith(standup, {
        start: at(23, 10),
        end: at(23, 11),
      })
    } finally {
      vi.useRealTimers()
    }
  })
})
