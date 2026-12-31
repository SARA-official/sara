'use client'

import { useEffect, useState } from 'react'

/** Minutes since midnight and the civil day (YYYY-MM-DD) of `date` in `timeZone`. Null when the zone is unusable. */
export function clockInZone(date: Date, timeZone: string): { minutes: number; day: string } | null {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(date)
    const get = (type: string) => parts.find((part) => part.type === type)?.value ?? ''
    const hour = Number(get('hour'))
    const minute = Number(get('minute'))
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null
    return { minutes: hour * 60 + minute, day: `${get('year')}-${get('month')}-${get('day')}` }
  } catch {
    return null
  }
}

/**
 * The "Jetzt" position follows the CLIENT clock: it ticks once a minute, aligned to the minute, and
 * not the time the page snapshot was made. Until mounted (and for any day that is not today in the
 * zone) the snapshot value is kept, so server and first client render agree and an old page never
 * draws a "now" on another day.
 */
export function useNowMinutes(snapshotNow: number, dayIso: string, timeZone: string): number {
  const [clock, setClock] = useState<number | null>(null)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = () => {
      const now = new Date()
      const zoned = clockInZone(now, timeZone)
      setClock(zoned && zoned.day === dayIso ? zoned.minutes : null)
      timer = setTimeout(tick, 60_000 - (now.getSeconds() * 1000 + now.getMilliseconds()) + 50)
    }
    tick()
    return () => { if (timer) clearTimeout(timer) }
  }, [dayIso, timeZone])
  return clock ?? snapshotNow
}
