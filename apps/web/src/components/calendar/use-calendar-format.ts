'use client'

import { useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { FORMAT_LOCALE_BY_UI_LOCALE, isUiLocale } from '@/i18n/config'
import type { CalendarDefinition, CalendarEvent, CalendarTimeFormat } from '@/lib/api/calendar'
import { getCalendarAccent } from '@/lib/calendar'
import { createTimeFormatter } from '@/lib/calendar/grid-math'
import { initialWheelPaging, isHorizontalWheel, stepWheelPaging } from '@/lib/calendar/wheel-paging'

/** Locale-aware labels shared by every calendar surface; all copy comes from `calendar.*`. */
export function useCalendarFormat(timeFormat: CalendarTimeFormat = 'auto') {
  const t = useTranslations('calendar')
  const uiLocale = useLocale()
  const locale = isUiLocale(uiLocale) ? FORMAT_LOCALE_BY_UI_LOCALE[uiLocale] : uiLocale

  return useMemo(() => {
    const fmt = createTimeFormatter(locale, timeFormat)
    const title = (event: CalendarEvent) => event.title?.trim() || t('event.untitled')
    const when = (event: CalendarEvent) => {
      if (event.all_day) return t('event.allDay')
      const start = new Date(event.start_time)
      const end = new Date(event.end_time)
      return end > start ? fmt.range(start, end) : fmt.time(start)
    }
    const date = (value: Date, options: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat(locale, options).format(value)
    const describe = (event: CalendarEvent) =>
      t('event.label', { title: title(event), when: when(event) })
    return { t, locale, fmt, title, when, date, describe }
  }, [locale, t, timeFormat])
}

export type CalendarFormat = ReturnType<typeof useCalendarFormat>

/** The calendar's own colour is data, handed to CSS as a custom property — never a literal. */
export function accentStyle(calendar?: CalendarDefinition | null): CSSProperties {
  return { '--cal-accent': getCalendarAccent(calendar) } as CSSProperties
}

/** How many digits a day number has, so the today pill can centre them without moving them. */
export function digitsStyle(day: Date): CSSProperties {
  return { '--cal-digits': day.getDate() >= 10 ? 2 : 1 } as CSSProperties
}

/** A clock that ticks once a minute, aligned to the minute boundary. */
export function useNow(intervalMs = 60_000) {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    let timer: number
    const tick = () => {
      setNow(new Date())
      timer = window.setTimeout(tick, intervalMs - (Date.now() % intervalMs))
    }
    timer = window.setTimeout(tick, intervalMs - (Date.now() % intervalMs))
    return () => window.clearTimeout(timer)
  }, [intervalMs])
  return now
}

/**
 * Horizontal touch swipe on a phone grid: one page per swipe. `enabled()` lets an in-flight drag
 * veto it. Trackpad paging is `useTrackpadPaging`, bound once around every view.
 */
export function useSwipe(
  ref: RefObject<HTMLElement | null>,
  onShift: ((direction: -1 | 1) => void) | undefined,
  enabled: () => boolean = () => true
) {
  const handler = useRef(onShift)
  const guard = useRef(enabled)
  handler.current = onShift
  guard.current = enabled

  useEffect(() => {
    const node = ref.current
    if (!node) return
    let touch: { x: number; y: number } | null = null

    const onTouchStart = (event: TouchEvent) => {
      const point = event.touches[0]
      touch = event.touches.length === 1 ? { x: point.clientX, y: point.clientY } : null
    }
    const onTouchEnd = (event: TouchEvent) => {
      if (!touch || !handler.current || !guard.current()) return (touch = null)
      const point = event.changedTouches[0]
      const dx = point.clientX - touch.x
      const dy = point.clientY - touch.y
      touch = null
      if (Math.abs(dx) >= 56 && Math.abs(dx) > Math.abs(dy) * 1.5) handler.current(dx < 0 ? 1 : -1)
    }

    node.addEventListener('touchstart', onTouchStart, { passive: true })
    node.addEventListener('touchend', onTouchEnd, { passive: true })
    return () => {
      node.removeEventListener('touchstart', onTouchStart)
      node.removeEventListener('touchend', onTouchEnd)
    }
  }, [ref])
}

/** An overlay that owns the pointer: an open dialog, sheet or popover. */
const OPEN_OVERLAY = '[role="dialog"], [data-radix-popper-content-wrapper]'

/** Whether the swipe started over an inner list that can itself scroll sideways. */
function scrollsSideways(target: EventTarget | null, boundary: HTMLElement) {
  for (
    let node = target instanceof Element ? target : null;
    node && node !== boundary;
    node = node.parentElement
  ) {
    if (node.scrollWidth <= node.clientWidth + 1) continue
    const overflow = getComputedStyle(node).overflowX
    if (overflow === 'auto' || overflow === 'scroll') return true
  }
  return false
}

/**
 * Two-finger horizontal trackpad swipe pages back and forward on every view: once per gesture,
 * and the next gesture counts the moment it starts (see `wheel-paging`). Vertical scrolling,
 * anything during a drag or resize (a grid marks itself `data-dragging`), an inner list that
 * scrolls sideways and an open dialog or popover pass through untouched; `preventDefault` is
 * called only on the event that pages.
 */
export function useTrackpadPaging(
  ref: RefObject<HTMLElement | null>,
  onShift: ((direction: -1 | 1) => void) | undefined
) {
  const handler = useRef(onShift)
  handler.current = onShift

  useEffect(() => {
    const node = ref.current
    if (!node) return
    let state = initialWheelPaging
    const onWheel = (event: WheelEvent) => {
      if (!handler.current || event.ctrlKey || !isHorizontalWheel(event)) return
      if (node.querySelector('[data-dragging]') || scrollsSideways(event.target, node)) return
      if (document.querySelector(OPEN_OVERLAY)) return
      const step = stepWheelPaging(state, event)
      state = step.state
      if (step.page === 0) return
      event.preventDefault()
      handler.current(step.page)
    }
    node.addEventListener('wheel', onWheel, { passive: false })
    return () => node.removeEventListener('wheel', onWheel)
  }, [ref])
}
