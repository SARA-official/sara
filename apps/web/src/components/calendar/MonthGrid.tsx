'use client'

import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  addDays,
  endOfMonth,
  endOfWeek,
  getISOWeek,
  isSameDay,
  isSameMonth,
  isWeekend,
  startOfMonth,
  startOfWeek,
} from 'date-fns'
import { Button, Popover, PopoverContent, PopoverTrigger } from '@/design-system'
import type { CalendarDefinition, CalendarEvent, CalendarTimeFormat } from '@/lib/api/calendar'
import { segmentsForDay } from '@/lib/calendar/grid-math'
import { getEventSegmentForDay } from '@/lib/calendar'
import { cn } from '@/lib/utils'
import {
  accentStyle,
  digitsStyle,
  useCalendarFormat,
  useSwipe,
  type CalendarFormat,
} from './use-calendar-format'

const MAX_VISIBLE = 3
const MAX_DOTS = 3
/**
 * Cell geometry, mirrored from the stylesheet: 4 px padding, a 20 px day-number row and 20 px
 * event rows on a 22 px pitch. A cell shows as many rows as its measured height holds.
 */
const CELL_CHROME_PX = 28
const EVENT_PITCH_PX = 22

/** How many event rows a week row of this height holds; unmeasured rows keep the default. */
export function rowsThatFit(rowHeight: number): number {
  if (!(rowHeight > 0)) return MAX_VISIBLE
  return Math.max(1, Math.floor((rowHeight - CELL_CHROME_PX) / EVENT_PITCH_PX))
}

type WeekStart = 0 | 1 | 2 | 3 | 4 | 5 | 6

export interface MonthGridProps {
  anchorDate: Date
  events: CalendarEvent[]
  calendarsById: Map<string, CalendarDefinition>
  now: Date
  weekStartDay?: number
  timeFormat?: CalendarTimeFormat
  showWeekNumbers?: boolean
  /** Compact: dots instead of chips, the whole cell selects the date. */
  compact?: boolean
  selectedDate?: Date
  onSelectDate: (date: Date) => void
  onEventClick: (event: CalendarEvent) => void
  onCreate?: (day: Date) => void
  onShift?: (direction: -1 | 1) => void
}

export function monthWeeks(anchorDate: Date, weekStartDay = 1): Date[][] {
  const weekStartsOn = (((Math.round(weekStartDay) % 7) + 7) % 7) as WeekStart
  const first = startOfWeek(startOfMonth(anchorDate), { weekStartsOn })
  const last = endOfWeek(endOfMonth(anchorDate), { weekStartsOn })
  const weeks: Date[][] = []
  for (let cursor = first; cursor <= last; cursor = addDays(cursor, 7)) {
    weeks.push(Array.from({ length: 7 }, (_, index) => addDays(cursor, index)))
  }
  return weeks
}

export function MonthGrid(props: MonthGridProps) {
  const { anchorDate, compact = false } = props
  const format = useCalendarFormat(props.timeFormat)
  const rootRef = useRef<HTMLDivElement | null>(null)
  useSwipe(rootRef, props.onShift)
  const [capacity, setCapacity] = useState(MAX_VISIBLE)
  const weeks = useMemo(
    () => monthWeeks(anchorDate, props.weekStartDay),
    [anchorDate, props.weekStartDay]
  )

  // Week rows share the grid height equally, so one measured row speaks for all of them.
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root || compact) return
    const measure = () => {
      const row = root.querySelector<HTMLElement>('.cal-month-row:not(.cal-month-weekdays)')
      setCapacity(rowsThatFit(row?.getBoundingClientRect().height ?? 0))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(root)
    return () => observer.disconnect()
  }, [compact, weeks.length])

  return (
    <div
      ref={rootRef}
      className={cn('cal-month', compact && 'cal-month-compact')}
      style={{ gridTemplateRows: `auto repeat(${weeks.length}, minmax(0, 1fr))` }}
    >
      <div
        className={cn(
          'cal-month-row cal-month-weekdays',
          props.showWeekNumbers && 'cal-month-with-weeks'
        )}
      >
        {props.showWeekNumbers ? <span aria-hidden="true" /> : null}
        {weeks[0].map((day) => (
          <span key={day.getDay()} className={isWeekend(day) ? 'cal-is-weekend' : undefined}>
            {format.date(day, { weekday: compact ? 'narrow' : 'short' })}
          </span>
        ))}
      </div>
      {weeks.map((week) => (
        <div
          key={week[0].toDateString()}
          className={cn('cal-month-row', props.showWeekNumbers && 'cal-month-with-weeks')}
        >
          {props.showWeekNumbers ? (
            <span className="cal-month-weeknum">{getISOWeek(week[0])}</span>
          ) : null}
          {week.map((day) => (
            <MonthCell
              key={day.toDateString()}
              day={day}
              {...props}
              format={format}
              capacity={capacity}
            />
          ))}
        </div>
      ))}
    </div>
  )
}

function MonthCell({
  day,
  format,
  capacity,
  ...props
}: MonthGridProps & { day: Date; format: CalendarFormat; capacity: number }) {
  const { segments, calendarIds } = useMemo(() => {
    const { allDay, timed } = segmentsForDay(props.events, day)
    const list = [...allDay, ...timed.map((entry) => entry.event)]
    return {
      segments: list,
      calendarIds: [...new Set(list.map((event) => event.calendar_id || ''))],
    }
  }, [props.events, day])
  const outside = !isSameMonth(day, props.anchorDate)
  const today = isSameDay(day, props.now)
  const selected = props.selectedDate ? isSameDay(day, props.selectedDate) : false
  const dayLabel = format.date(day, { weekday: 'long', day: 'numeric', month: 'long' })

  if (props.compact) {
    return (
      <button
        type="button"
        className={cn('cal-month-cell', outside && 'cal-is-outside', selected && 'cal-is-selected')}
        aria-pressed={selected}
        aria-label={format.t('month.dayWithCount', { day: dayLabel, count: segments.length })}
        onClick={() => props.onSelectDate(day)}
      >
        <span
          className={cn('cal-daynum', today && 'cal-is-today')}
          style={today ? digitsStyle(day) : undefined}
        >
          {format.date(day, { day: 'numeric' })}
        </span>
        <span className="cal-month-dots" aria-hidden="true">
          {calendarIds.slice(0, MAX_DOTS).map((id) => (
            <span key={id} className="cal-dot" style={accentStyle(props.calendarsById.get(id))} />
          ))}
        </span>
      </button>
    )
  }

  const visible = segments.length > capacity ? segments.slice(0, capacity - 1) : segments
  const hidden = segments.length - visible.length

  return (
    <div
      className={cn('cal-month-cell', outside && 'cal-is-outside', today && 'cal-month-cell-today')}
      onClick={(click) => {
        if (click.target === click.currentTarget) props.onCreate?.(day)
      }}
    >
      <button
        type="button"
        className={cn('cal-daynum', today && 'cal-is-today')}
        style={today ? digitsStyle(day) : undefined}
        aria-label={dayLabel}
        onClick={() => props.onSelectDate(day)}
      >
        {format.date(day, { day: 'numeric' })}
      </button>
      {visible.map((event) => (
        <MonthChip key={event.id} event={event} day={day} format={format} {...props} />
      ))}
      {hidden > 0 ? (
        <Popover>
          <span className="cal-month-more">
            <PopoverTrigger asChild>
              <Button variant="ghost" appearance="link" size="3xs" align="start">
                {format.t('month.more', { count: hidden })}
              </Button>
            </PopoverTrigger>
          </span>
          <PopoverContent align="start" width="lg" inset="compact" className="cal-month-popover">
            <p className="cal-month-popover-title">{dayLabel}</p>
            {segments.map((event) => (
              <MonthChip key={event.id} event={event} day={day} format={format} {...props} />
            ))}
          </PopoverContent>
        </Popover>
      ) : null}
    </div>
  )
}

function MonthChip({
  event,
  day,
  format,
  calendarsById,
  onEventClick,
}: MonthGridProps & { event: CalendarEvent; day: Date; format: CalendarFormat }) {
  const segment = getEventSegmentForDay(event, day)
  const solid = event.all_day || Boolean(segment?.continuesBefore || segment?.continuesAfter)
  return (
    <button
      type="button"
      className={cn(
        'cal-chip',
        solid ? 'cal-chip-solid' : 'cal-chip-dot',
        segment?.continuesBefore && 'cal-chip-cont-before',
        segment?.continuesAfter && 'cal-chip-cont-after',
        event.status === 'cancelled' && 'cal-event-cancelled'
      )}
      style={accentStyle(calendarsById.get(event.calendar_id || ''))}
      aria-label={format.describe(event)}
      onClick={() => onEventClick(event)}
    >
      {solid ? null : <span className="cal-dot" aria-hidden="true" />}
      {solid ? null : (
        <span className="cal-chip-time">{format.fmt.time(new Date(event.start_time))}</span>
      )}
      <span className="cal-chip-title">{format.title(event)}</span>
    </button>
  )
}
