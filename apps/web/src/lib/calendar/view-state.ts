import {
  addDays,
  addMonths,
  endOfDay,
  endOfMonth,
  endOfWeek,
  formatMonthTitle,
  startOfDay,
  startOfMonth,
  startOfWeek,
} from './date-math'
import type { CalendarRange, CalendarView, CalendarViewState } from './types'

export function getInitialCalendarViewState(now = new Date()): CalendarViewState {
  return {
    anchorDate: now,
    view: 'month',
  }
}

export function moveAnchorDate(view: CalendarView, anchorDate: Date, direction: -1 | 1): Date {
  switch (view) {
    case 'month':
      return addMonths(anchorDate, direction)
    case 'week':
      return addDays(anchorDate, direction * 7)
    case 'day':
      return addDays(anchorDate, direction)
    default:
      return anchorDate
  }
}

export function getRangeForView(
  view: CalendarView,
  anchorDate: Date,
  weekStartsOn = 0
): CalendarRange {
  switch (view) {
    case 'month': {
      const start = startOfMonth(anchorDate)
      const end = endOfMonth(anchorDate)
      return { start, end, title: formatMonthTitle(anchorDate) }
    }
    case 'week': {
      const start = startOfWeek(anchorDate, weekStartsOn)
      const end = endOfWeek(anchorDate, weekStartsOn)
      const title = `${new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(start)} - ${new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' }).format(end)}`
      return { start, end, title }
    }
    case 'day': {
      const start = startOfDay(anchorDate)
      const end = endOfDay(anchorDate)
      const title = new Intl.DateTimeFormat('en-US', {
        weekday: 'long',
        month: 'long',
        day: 'numeric',
        year: 'numeric',
      }).format(anchorDate)
      return { start, end, title }
    }
    default:
      return getRangeForView('month', anchorDate)
  }
}
