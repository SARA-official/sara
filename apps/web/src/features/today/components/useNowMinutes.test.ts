import { describe, it, expect, vi, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { clockInZone, useNowMinutes } from './useNowMinutes'

afterEach(() => vi.useRealTimers())

describe('Jetzt follows the client clock', () => {
  it('reads minutes and civil day in the zone', () => {
    expect(clockInZone(new Date('2026-11-10T20:51:30Z'), 'Europe/Vienna')).toEqual({ minutes: 21 * 60 + 51, day: '2026-11-10' })
  })
  it('replaces the stale snapshot time and ticks on the minute', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-10T20:48:10Z'))
    const { result } = renderHook(() => useNowMinutes(21 * 60 + 36, '2026-11-10', 'Europe/Vienna'))
    expect(result.current).toBe(21 * 60 + 48)
    act(() => { vi.advanceTimersByTime(50_100) })
    expect(result.current).toBe(21 * 60 + 49)
  })
  it('keeps the snapshot for a day that is not today', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-11T20:48:10Z'))
    const { result } = renderHook(() => useNowMinutes(500, '2026-11-10', 'Europe/Vienna'))
    expect(result.current).toBe(500)
  })
})
