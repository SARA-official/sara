export type CalendarView = 'month' | 'week' | 'day'

export interface CalendarEvent {
  id: string
  title: string
  start: Date
  end: Date
  allDay?: boolean
  color?: string
}

export interface CalendarRange {
  start: Date
  end: Date
  title: string
}

export interface CalendarViewState {
  anchorDate: Date
  view: CalendarView
}
