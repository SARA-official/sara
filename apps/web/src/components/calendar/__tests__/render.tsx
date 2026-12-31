/**
 * Test harness for the calendar surfaces. It renders with the shipped `calendar` catalogues, so a
 * missing key fails here the way it would in the product, and builds events from local clock
 * components so 09:30 means 09:30 on every host.
 */
import { render } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'
import type { CalendarDefinition, CalendarEvent } from '@/lib/api/calendar'
import { loadMessages } from '@/i18n/load-messages'

const catalogues = { en: await loadMessages('en'), de: await loadMessages('de') }

/** A fresh client per render so one test's cache can never leak into the next. */
export function newTestQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  })
}

export function renderCalendar(
  ui: ReactElement,
  locale: 'en' | 'de' = 'en',
  queryClient: QueryClient = newTestQueryClient()
) {
  return render(
    <QueryClientProvider client={queryClient}>
      <NextIntlClientProvider locale={locale} messages={catalogues[locale]}>
        {ui}
      </NextIntlClientProvider>
    </QueryClientProvider>
  )
}

/** 2026-09-21 is a Monday. */
export const at = (day: number, hour: number, minute = 0) => new Date(2026, 8, day, hour, minute)

export const sara: CalendarDefinition = {
  id: 'sara',
  provider: 'sara',
  provider_calendar_id: 'sara',
  name: 'SARA',
  account_label: null,
  account_email: null,
  color: '#0f766e',
  foreground_color: null,
  is_default: true,
  is_primary: true,
  writable: true,
  visible_by_default: true,
}

export const google: CalendarDefinition = {
  ...sara,
  id: 'google',
  provider: 'google',
  name: 'Google',
}

export const calendarsById = new Map([
  [sara.id, sara],
  [google.id, google],
])

export function calendarEvent(overrides: Partial<CalendarEvent> & { id: string }): CalendarEvent {
  return {
    tenant_id: 't',
    user_id: 'u',
    provider_id: 'p',
    provider_event_id: overrides.id,
    title: overrides.id,
    start_time: at(23, 9).toISOString(),
    end_time: at(23, 10).toISOString(),
    all_day: false,
    status: 'confirmed',
    calendar_id: sara.id,
    created_at: at(1, 0).toISOString(),
    updated_at: at(1, 0).toISOString(),
    ...overrides,
  }
}

/** jsdom has no PointerEvent; MouseEvent carries the coordinates and button we need. */
export function installPointerEvent() {
  if (typeof window.PointerEvent !== 'undefined') return
  class PointerEventPolyfill extends MouseEvent {
    pointerId: number
    pointerType: string
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init)
      this.pointerId = init.pointerId ?? 1
      this.pointerType = init.pointerType ?? 'mouse'
    }
  }
  ;(window as unknown as { PointerEvent: unknown }).PointerEvent = PointerEventPolyfill
}

/** Lay the day columns out side by side, 100 px wide, starting at the top of the grid body. */
export function layoutColumns(container: HTMLElement) {
  container.querySelectorAll<HTMLElement>('[data-cal-col]').forEach((column, index) => {
    column.getBoundingClientRect = () =>
      ({
        left: index * 100,
        right: (index + 1) * 100,
        top: 0,
        bottom: 1152,
        width: 100,
        height: 1152,
      }) as DOMRect
  })
}
