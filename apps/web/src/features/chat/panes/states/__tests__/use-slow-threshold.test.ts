import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CHAT_SLOW_THRESHOLD_MS, useSlowThreshold } from '../use-slow-threshold'

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('useSlowThreshold', () => {
  it('holds the threshold the canon names', () => {
    expect(CHAT_SLOW_THRESHOLD_MS).toBe(8_000)
  })

  it('stays quiet until the wait passes eight seconds', () => {
    const { result } = renderHook(() => useSlowThreshold(true))

    expect(result.current).toBe(false)
    act(() => void vi.advanceTimersByTime(CHAT_SLOW_THRESHOLD_MS - 1))
    expect(result.current).toBe(false)
    act(() => void vi.advanceTimersByTime(1))
    expect(result.current).toBe(true)
  })

  it('never fires while nothing is waiting', () => {
    const { result } = renderHook(() => useSlowThreshold(false))

    act(() => void vi.advanceTimersByTime(CHAT_SLOW_THRESHOLD_MS * 4))
    expect(result.current).toBe(false)
  })

  it('resets the moment the wait ends, so the next wait starts clean', () => {
    const { result, rerender } = renderHook(({ waiting }) => useSlowThreshold(waiting), {
      initialProps: { waiting: true },
    })

    act(() => void vi.advanceTimersByTime(CHAT_SLOW_THRESHOLD_MS))
    expect(result.current).toBe(true)

    rerender({ waiting: false })
    expect(result.current).toBe(false)

    rerender({ waiting: true })
    expect(result.current).toBe(false)
    act(() => void vi.advanceTimersByTime(CHAT_SLOW_THRESHOLD_MS))
    expect(result.current).toBe(true)
  })
})
