import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { whenIdle } from './when-idle'

describe('whenIdle', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('waits for rest, starts over after a busy stretch, and runs one after the other', async () => {
    const first = vi.fn()
    const second = vi.fn()
    whenIdle(first)
    whenIdle(second)
    await vi.advanceTimersByTimeAsync(1_000)
    const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(performance.now() + 5_000)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(first).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(first).toHaveBeenCalledOnce()
    expect(second).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_600)
    expect(second).toHaveBeenCalledOnce()
    clock.mockRestore()
  })

  it('does nothing after it was called off', async () => {
    const work = vi.fn()
    whenIdle(work)()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(work).not.toHaveBeenCalled()
  })
})
