'use client'

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
} from 'react'
import { getISOWeek, isSameDay, isWeekend } from 'date-fns'
import { SaraIcon } from '@/design-system'
import type { CalendarDefinition, CalendarEvent, CalendarTimeFormat } from '@/lib/api/calendar'
import {
  clamp,
  createRange,
  currentTimeOffset,
  isEventEditable,
  layoutLanes,
  moveRange,
  normalizeHourWindow,
  pixelsToMinutes,
  placeInDay,
  resizeRange,
  segmentsForDay,
  timeZoneLabel,
  type TimeRange,
} from '@/lib/calendar/grid-math'
import { cn } from '@/lib/utils'
import {
  accentStyle,
  digitsStyle,
  useCalendarFormat,
  useSwipe,
  type CalendarFormat,
} from './use-calendar-format'

const LONG_PRESS_MS = 380
const MOUSE_SLOP_PX = 4
const TOUCH_SLOP_PX = 8

export interface TimeGridProps {
  days: Date[]
  events: CalendarEvent[]
  calendarsById: Map<string, CalendarDefinition>
  now: Date
  startHour?: number
  endHour?: number
  timeFormat?: CalendarTimeFormat
  showWeekNumbers?: boolean
  compact?: boolean
  /** The app's appearance density; compact tightens the hour height. */
  density?: 'comfortable' | 'compact'
  onEventClick: (event: CalendarEvent) => void
  onCreate: (range: TimeRange, allDay?: boolean) => void
  onEventChange: (event: CalendarEvent, range: TimeRange) => void
  onDayClick?: (day: Date) => void
  onShift?: (direction: -1 | 1) => void
}

interface Drag {
  kind: 'move' | 'resize' | 'create'
  pointerId: number
  touch: boolean
  event?: CalendarEvent
  origin: TimeRange
  dayIndex: number
  pressMinutes: number
  x: number
  y: number
  scrollTop: number
  active: boolean
  preview: TimeRange | null
}

/** Hour height in px by viewport (touch needs room) and appearance density. */
export const HOUR_HEIGHT = {
  comfortable: { desktop: 48, touch: 56 },
  compact: { desktop: 40, touch: 48 },
} as const

const eventRange = (event: CalendarEvent): TimeRange => ({
  start: new Date(event.start_time),
  end: new Date(event.end_time),
})

export function TimeGrid(props: TimeGridProps) {
  const { days, events, calendarsById, now, compact = false, timeFormat = 'auto' } = props
  const { startHour, endHour } = normalizeHourWindow(props.startHour, props.endHour)
  const format = useCalendarFormat(timeFormat)
  const { t } = format
  const hourHeight = HOUR_HEIGHT[props.density ?? 'comfortable'][compact ? 'touch' : 'desktop']
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const columnsRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<Drag | null>(null)
  const suppressClickRef = useRef(false)
  const longPressRef = useRef<number | undefined>(undefined)
  const [drag, setDragState] = useState<Drag | null>(null)
  const callbacks = useRef(props)
  callbacks.current = props

  const setDrag = (next: Drag | null) => {
    dragRef.current = next
    setDragState(next)
  }

  const segments = useMemo(() => days.map((day) => segmentsForDay(events, day)), [days, events])
  const hasAllDay = segments.some((segment) => segment.allDay.length > 0)
  const firstDayKey = days[0]?.toDateString()

  useSwipe(scrollerRef, props.onShift, () => !dragRef.current?.active)

  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    if (scroller) scroller.scrollTop = Math.max(0, startHour * hourHeight - 8)
  }, [firstDayKey, days.length, startHour, hourHeight])

  // A touch drag must not scroll the page; only a non-passive listener can stop that.
  useEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const block = (event: TouchEvent) => {
      if (dragRef.current?.active) event.preventDefault()
    }
    scroller.addEventListener('touchmove', block, { passive: false })
    return () => scroller.removeEventListener('touchmove', block)
  }, [])

  const pointToGrid = (clientX: number, clientY: number, current: Drag) => {
    const columns = columnsRef.current?.querySelectorAll<HTMLElement>('[data-cal-col]') ?? []
    let dayIndex = current.dayIndex
    columns.forEach((column, index) => {
      const rect = column.getBoundingClientRect()
      if (clientX >= rect.left && clientX < rect.right) dayIndex = index
    })
    const scrollDelta = (scrollerRef.current?.scrollTop ?? 0) - current.scrollTop
    return {
      dayIndex,
      deltaMinutes: pixelsToMinutes(clientY - current.y + scrollDelta, hourHeight),
    }
  }

  const previewFor = (current: Drag, clientX: number, clientY: number): TimeRange => {
    const { dayIndex, deltaMinutes } = pointToGrid(clientX, clientY, current)
    if (current.kind === 'move')
      return moveRange(current.origin, deltaMinutes, dayIndex - current.dayIndex)
    if (current.kind === 'resize') return resizeRange(current.origin, deltaMinutes)
    return createRange(
      days[current.dayIndex],
      current.pressMinutes,
      current.pressMinutes + deltaMinutes
    )
  }

  useEffect(() => {
    if (!drag) return
    const onMove = (event: globalThis.PointerEvent) => {
      const current = dragRef.current
      if (!current || event.pointerId !== current.pointerId) return
      const distance = Math.hypot(event.clientX - current.x, event.clientY - current.y)
      if (!current.active) {
        if (current.touch) {
          if (distance > TOUCH_SLOP_PX) cancel()
          return
        }
        if (distance < MOUSE_SLOP_PX) return
      }
      setDrag({
        ...current,
        active: true,
        preview: previewFor(current, event.clientX, event.clientY),
      })
    }
    const onUp = (event: globalThis.PointerEvent) => {
      const current = dragRef.current
      if (!current || event.pointerId !== current.pointerId) return
      window.clearTimeout(longPressRef.current)
      setDrag(null)
      const { onCreate, onEventChange } = callbacks.current
      if (current.kind === 'create') {
        onCreate(
          current.active && current.preview
            ? current.preview
            : createRange(days[current.dayIndex], current.pressMinutes)
        )
        return
      }
      if (!current.active || !current.preview || !current.event) return
      suppressClickRef.current = true
      window.setTimeout(() => (suppressClickRef.current = false), 0)
      const { start, end } = current.preview
      if (+start !== +current.origin.start || +end !== +current.origin.end)
        onEventChange(current.event, current.preview)
    }
    const cancel = () => {
      window.clearTimeout(longPressRef.current)
      setDrag(null)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', cancel)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', cancel)
    }
    // Listeners are rebound only when a drag starts or ends; the ref carries the live state.
  }, [drag !== null])

  const begin = (
    pointer: PointerEvent<HTMLElement>,
    kind: Drag['kind'],
    dayIndex: number,
    event?: CalendarEvent
  ) => {
    if (pointer.button !== 0) return
    const column =
      (pointer.currentTarget.closest('[data-cal-col]') as HTMLElement | null) ??
      pointer.currentTarget
    const pressMinutes = pixelsToMinutes(
      pointer.clientY - column.getBoundingClientRect().top,
      hourHeight
    )
    const touch = pointer.pointerType === 'touch'
    const next: Drag = {
      kind,
      pointerId: pointer.pointerId,
      touch,
      event,
      origin: event ? eventRange(event) : createRange(days[dayIndex], pressMinutes),
      dayIndex,
      pressMinutes: clamp(pressMinutes, 0, endHour * 60),
      x: pointer.clientX,
      y: pointer.clientY,
      scrollTop: scrollerRef.current?.scrollTop ?? 0,
      active: false,
      preview: null,
    }
    setDrag(next)
    if (touch && kind !== 'create') {
      longPressRef.current = window.setTimeout(() => {
        const current = dragRef.current
        if (!current || current.pointerId !== next.pointerId) return
        navigator.vibrate?.(8)
        setDrag({ ...current, active: true, preview: current.origin })
      }, LONG_PRESS_MS)
    }
  }

  const onEventKeyDown = (keyboard: KeyboardEvent, event: CalendarEvent) => {
    if (!keyboard.altKey || !isEventEditable(event, calendarsById)) return
    const minutes = { ArrowUp: -15, ArrowDown: 15 }[keyboard.key]
    const daysDelta = { ArrowLeft: -1, ArrowRight: 1 }[keyboard.key]
    const range = eventRange(event)
    let next: TimeRange | null = null
    if (minutes && keyboard.shiftKey) next = resizeRange(range, minutes)
    else if (minutes) next = moveRange(range, minutes, 0)
    else if (daysDelta) next = moveRange(range, 0, daysDelta)
    if (!next) return
    keyboard.preventDefault()
    props.onEventChange(event, next)
  }

  const px = (minutes: number) => (minutes / 60) * hourHeight
  const nowOffset = currentTimeOffset(now, endHour, hourHeight)
  const todayIndex = days.findIndex((day) => isSameDay(day, now))
  const gridStyle = {
    '--cal-days': days.length,
    '--cal-hour-h': `${hourHeight}px`,
  } as CSSProperties

  return (
    <div className={cn('cal-tg', compact && 'cal-tg-compact')} style={gridStyle}>
      <div ref={scrollerRef} className="cal-tg-scroll" data-dragging={drag?.active || undefined}>
        <div className="cal-tg-head">
          <div className="cal-tg-corner">
            {props.showWeekNumbers && days[0] ? (
              <span>{t('grid.weekNumber', { week: getISOWeek(days[0]) })}</span>
            ) : null}
            <span>{timeZoneLabel(format.locale, days[0])}</span>
          </div>
          {days.map((day) => (
            <button
              key={day.toDateString()}
              type="button"
              className={cn(
                'cal-tg-dayhead',
                isSameDay(day, now) && 'cal-is-today',
                isWeekend(day) && 'cal-is-weekend'
              )}
              onClick={() => props.onDayClick?.(day)}
              disabled={!props.onDayClick}
              aria-label={format.date(day, { weekday: 'long', day: 'numeric', month: 'long' })}
            >
              <span className="cal-tg-weekday">{format.date(day, { weekday: 'short' })}</span>
              <span
                className="cal-daynum"
                style={isSameDay(day, now) ? digitsStyle(day) : undefined}
              >
                {format.date(day, { day: 'numeric' })}
              </span>
            </button>
          ))}
          {(hasAllDay || !compact) && (
            <>
              <div className="cal-tg-corner cal-tg-allday-label">{t('event.allDay')}</div>
              {days.map((day, index) => (
                <div
                  key={day.toDateString()}
                  className="cal-tg-allday"
                  onClick={(click) => {
                    if (click.target !== click.currentTarget) return
                    props.onCreate({ start: day, end: day }, true)
                  }}
                >
                  {segments[index].allDay.map((event) => (
                    <button
                      key={event.id}
                      type="button"
                      className="cal-chip cal-chip-solid"
                      style={accentStyle(calendarsById.get(event.calendar_id || ''))}
                      aria-label={format.describe(event)}
                      onClick={() => props.onEventClick(event)}
                    >
                      <span className="cal-chip-title">{format.title(event)}</span>
                    </button>
                  ))}
                </div>
              ))}
            </>
          )}
        </div>

        <div className="cal-tg-body" style={{ height: px(endHour * 60) }}>
          <div className="cal-tg-gutter" aria-hidden="true">
            {Array.from({ length: endHour - 1 }, (_, index) => index + 1).map((hour) => (
              <span key={hour} className="cal-tg-hour" style={{ top: px(hour * 60) }}>
                {format.fmt.hour(hour)}
              </span>
            ))}
          </div>
          <div ref={columnsRef} className="cal-tg-columns">
            {nowOffset !== null && todayIndex >= 0 && (
              <div className="cal-now-faint" style={{ top: nowOffset }} aria-hidden="true" />
            )}
            {days.map((day, dayIndex) => (
              <DayColumn
                key={day.toDateString()}
                day={day}
                dayIndex={dayIndex}
                segments={segments[dayIndex].timed}
                calendarsById={calendarsById}
                endHour={endHour}
                px={px}
                format={format}
                drag={drag}
                nowOffset={dayIndex === todayIndex ? nowOffset : null}
                onBegin={begin}
                onEventKeyDown={onEventKeyDown}
                onEventClick={(event) => {
                  if (!suppressClickRef.current) props.onEventClick(event)
                }}
              />
            ))}
          </div>
        </div>
      </div>
      <p id="cal-keyboard-hint" className="sr-only">
        {t('grid.keyboardHint')}
      </p>
    </div>
  )
}

interface DayColumnProps {
  day: Date
  dayIndex: number
  segments: Array<{ event: CalendarEvent; range: TimeRange }>
  calendarsById: Map<string, CalendarDefinition>
  endHour: number
  px: (minutes: number) => number
  format: CalendarFormat
  drag: Drag | null
  nowOffset: number | null
  onBegin: (
    pointer: PointerEvent<HTMLElement>,
    kind: Drag['kind'],
    dayIndex: number,
    event?: CalendarEvent
  ) => void
  onEventKeyDown: (keyboard: KeyboardEvent, event: CalendarEvent) => void
  onEventClick: (event: CalendarEvent) => void
}

function DayColumn({
  day,
  dayIndex,
  segments,
  calendarsById,
  endHour,
  px,
  format,
  drag,
  ...handlers
}: DayColumnProps) {
  const placed = layoutLanes(
    segments.map((segment) => ({ item: segment, ...placeInDay(segment.range, day, endHour) }))
  )
  const preview =
    drag?.active && drag.preview && isSameDay(drag.preview.start, day) ? drag.preview : null
  const previewBox = preview ? placeInDay(preview, day, endHour) : null
  const previewCalendar = drag?.event ? calendarsById.get(drag.event.calendar_id || '') : null

  return (
    <div
      data-cal-col=""
      className="cal-tg-col"
      onPointerDown={(pointer) => {
        if (pointer.target === pointer.currentTarget) handlers.onBegin(pointer, 'create', dayIndex)
      }}
    >
      {placed.map(({ item: { event, range }, top, height, lane, lanes, span }) => {
        const calendar = calendarsById.get(event.calendar_id || '')
        const editable = isEventEditable(event, calendarsById)
        const dragged = drag?.active && drag.event?.id === event.id
        const short = px(height) < 40
        return (
          <button
            key={event.id}
            type="button"
            className={cn(
              'cal-event',
              short && 'cal-event-short',
              dragged && 'cal-event-ghost',
              event.status === 'cancelled' && 'cal-event-cancelled',
              event.status === 'tentative' && 'cal-event-tentative',
              editable && 'cal-event-editable'
            )}
            style={{
              ...accentStyle(calendar),
              top: px(top),
              height: Math.max(px(height), 20),
              left: `calc(${(lane / lanes) * 100}% + 1px)`,
              width: `calc(${(span / lanes) * 100}% - 3px)`,
            }}
            aria-label={format.describe(event)}
            aria-describedby={editable ? 'cal-keyboard-hint' : undefined}
            onPointerDown={
              editable ? (pointer) => handlers.onBegin(pointer, 'move', dayIndex, event) : undefined
            }
            onKeyDown={(keyboard) => handlers.onEventKeyDown(keyboard, event)}
            onContextMenu={editable ? (menu) => menu.preventDefault() : undefined}
            onClick={() => handlers.onEventClick(event)}
          >
            <span className="cal-event-title">
              {event.recurrence_rule ? (
                <SaraIcon name="status.recurring" size="xs" className="cal-event-icon" decorative />
              ) : null}
              {format.title(event)}
            </span>
            <span className="cal-event-time">{format.fmt.range(range.start, range.end)}</span>
            {event.location && !short ? (
              <span className="cal-event-meta">{event.location}</span>
            ) : null}
            {editable ? (
              <span
                className="cal-event-resize"
                aria-hidden="true"
                onPointerDown={(pointer) => {
                  pointer.stopPropagation()
                  handlers.onBegin(pointer, 'resize', dayIndex, event)
                }}
              />
            ) : null}
          </button>
        )
      })}
      {preview && previewBox ? (
        <div
          className="cal-event cal-event-preview"
          style={{
            ...accentStyle(previewCalendar),
            top: px(previewBox.top),
            height: Math.max(px(previewBox.height), 20),
          }}
          aria-live="polite"
        >
          <span className="cal-event-title">
            {drag?.event ? format.title(drag.event) : format.t('grid.newEvent')}
          </span>
          <span className="cal-event-time">{format.fmt.range(preview.start, preview.end)}</span>
        </div>
      ) : null}
      {handlers.nowOffset !== null ? (
        <div className="cal-now" style={{ top: handlers.nowOffset }} aria-hidden="true" />
      ) : null}
    </div>
  )
}
