'use client'

import { useLayoutEffect, useMemo, useRef } from 'react'
import { isSameDay } from 'date-fns'
import { SaraIcon } from '@/design-system'
import type { CalendarDefinition, CalendarEvent, CalendarTimeFormat } from '@/lib/api/calendar'
import { segmentsForDay } from '@/lib/calendar/grid-math'
import { cn } from '@/lib/utils'
import { accentStyle, useCalendarFormat } from './use-calendar-format'

export interface AgendaListProps {
  days: Date[]
  events: CalendarEvent[]
  calendarsById: Map<string, CalendarDefinition>
  now: Date
  /** The day to scroll to and to keep even when empty. */
  focusDate: Date
  timeFormat?: CalendarTimeFormat
  /** Keep every day in `days`, even the empty ones (the day panel); otherwise only days with events. */
  showEmptyDays?: boolean
  partial?: boolean
  onEventClick: (event: CalendarEvent) => void
}

/** A day-grouped list with sticky day headers — the mobile agenda and the desktop day panel. */
export function AgendaList(props: AgendaListProps) {
  const { days, events, calendarsById, now, focusDate } = props
  const format = useCalendarFormat(props.timeFormat)
  const focusRef = useRef<HTMLElement | null>(null)
  const scrollerRef = useRef<HTMLDivElement | null>(null)

  const groups = useMemo(
    () =>
      days
        .map((day) => {
          const { allDay, timed } = segmentsForDay(events, day)
          return { day, items: [...allDay, ...timed.map((entry) => entry.event)] }
        })
        .filter(
          ({ day, items }) => props.showEmptyDays || items.length > 0 || isSameDay(day, focusDate)
        ),
    [days, events, focusDate, props.showEmptyDays]
  )

  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    const target = focusRef.current
    if (scroller && target) scroller.scrollTop = target.offsetTop - scroller.offsetTop
  }, [focusDate])

  return (
    <div ref={scrollerRef} className="cal-agenda">
      {groups.map(({ day, items }) => {
        const focused = isSameDay(day, focusDate)
        return (
          <section
            key={day.toDateString()}
            ref={focused ? focusRef : undefined}
            aria-label={format.date(day, { weekday: 'long', day: 'numeric', month: 'long' })}
          >
            <h3 className={cn('cal-agenda-day', isSameDay(day, now) && 'cal-is-today')}>
              <span>{format.date(day, { weekday: 'long', day: 'numeric', month: 'long' })}</span>
              {isSameDay(day, now) ? (
                <span className="cal-agenda-today">{format.t('nav.today')}</span>
              ) : null}
            </h3>
            {items.length === 0 ? (
              <p className="cal-agenda-empty">{format.t(props.partial ? 'nav.emptyPageDay' : 'agenda.empty')}</p>
            ) : (
              <ul>
                {items.map((event) => {
                  const calendar = calendarsById.get(event.calendar_id || '')
                  const past = !event.all_day && new Date(event.end_time) < now
                  return (
                    <li key={event.id}>
                      <button
                        type="button"
                        className={cn(
                          'cal-agenda-item',
                          past && 'cal-is-past',
                          event.status === 'cancelled' && 'cal-event-cancelled'
                        )}
                        style={accentStyle(calendar)}
                        aria-label={format.describe(event)}
                        onClick={() => props.onEventClick(event)}
                      >
                        <span className="cal-agenda-time">{format.when(event)}</span>
                        <span className="cal-agenda-title">
                          {event.recurrence_rule ? (
                            <SaraIcon
                              name="status.recurring"
                              size="xs"
                              className="cal-event-icon"
                              decorative
                            />
                          ) : null}
                          {format.title(event)}
                        </span>
                        {event.location || calendar ? (
                          <span className="cal-agenda-meta">
                            {event.location || calendar?.name}
                          </span>
                        ) : null}
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>
        )
      })}
    </div>
  )
}
