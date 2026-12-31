'use client'

import { useEffect, useState } from 'react'

export type TodayDayPart = 'morning' | 'afternoon' | 'evening'

export function dayPartOf(hour: number): TodayDayPart {
  return hour >= 18 ? 'evening' : hour >= 12 ? 'afternoon' : 'morning'
}

/**
 * The reader's part of day. Null on the server and on the first client render (same HTML on both),
 * then named after mount and renamed each minute, so the greeting matches the reader's clock.
 */
export function useDayPart(): TodayDayPart | null {
  const [part, setPart] = useState<TodayDayPart | null>(null)
  useEffect(() => {
    const tick = () => setPart(dayPartOf(new Date().getHours()))
    tick()
    const timer = setInterval(tick, 60_000)
    return () => clearInterval(timer)
  }, [])
  return part
}
