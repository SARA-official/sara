import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPreparedAdvanceRefill } from './preparedAdvanceRefill'

const tick = {
  worker_id: 'real-tick-worker',
  tick_number: 1792743000,
  tick_started_at: '2026-10-23T08:10:00.000Z',
}

const arrivalEvent = {
  deduplicationId: 'prepared.advance',
  deduplicatedJobId: 'dispatch-prepared-arrival-6bb71c85-6cfe-4649-b178-960739e7d5e1',
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function setup(nextRetryAt?: () => Promise<Date | null>) {
  const ordinary = {
    isPaused: vi.fn(async () => false),
    getJobCounts: vi.fn(async () => ({ active: 0, wait: 0, prioritized: 0 })),
  }
  const wiki = {
    isPaused: vi.fn(async () => false),
    getJobCounts: vi.fn(async () => ({ active: 1, wait: 0, prioritized: 0 })),
  }
  const deps = {
    enabled: vi.fn(() => true),
    cutoff: vi.fn(() => '2026-10-23T08:00:00.000Z'),
    inputs: () => [
      { queue: ordinary, concurrency: 1 },
      { queue: wiki, concurrency: 1 },
    ],
    enqueue: vi.fn(async () => ({ accepted: true })),
    ...(nextRetryAt ? { nextRetryAt } : {}),
    onError: vi.fn(),
  }
  return { refill: createPreparedAdvanceRefill(deps), deps, ordinary, wiki }
}

afterEach(() => vi.useRealTimers())

describe('prepared advance completion refill', () => {
  it('retains a remote committed arrival suppressed after an active empty discovery', async () => {
    const { refill, deps } = setup()
    await refill.captureTick(tick)
    // An unrelated process adds an arrival while this dispatcher is already active. There
    // was no local executor completion and the empty pass will not produce one.
    deps.enqueue.mockResolvedValueOnce({ accepted: false })
    await refill.arrivalDeduplicated(arrivalEvent)
    expect(deps.enqueue).toHaveBeenCalledTimes(1)
    await refill.dispatchSettled()
    expect(deps.enqueue).toHaveBeenCalledTimes(2)
    await refill.dispatchSettled()
    expect(deps.enqueue).toHaveBeenCalledTimes(2)
  })

  it('handles the remote event arriving after the active dispatch completion callback', async () => {
    const { refill, deps } = setup()
    await refill.captureTick(tick)
    await refill.dispatchSettled()
    expect(deps.enqueue).not.toHaveBeenCalled()
    await refill.arrivalDeduplicated(arrivalEvent)
    expect(deps.enqueue).toHaveBeenCalledTimes(1)
    await refill.dispatchSettled()
    expect(deps.enqueue).toHaveBeenCalledTimes(1)
  })

  it('coalesces a burst of suppressed arrivals into one follow-up after completion', async () => {
    const { refill, deps } = setup()
    await refill.captureTick(tick)
    deps.enqueue.mockResolvedValue({ accepted: false })
    await Promise.all(Array.from({ length: 4 }, (_, i) => refill.arrivalDeduplicated({
      ...arrivalEvent, deduplicatedJobId: `${arrivalEvent.deduplicatedJobId}-${i}`,
    })))
    expect(deps.enqueue).toHaveBeenCalledTimes(4)
    deps.enqueue.mockResolvedValue({ accepted: true })
    await refill.dispatchSettled()
    expect(deps.enqueue).toHaveBeenCalledTimes(5)
    await refill.dispatchSettled()
    expect(deps.enqueue).toHaveBeenCalledTimes(5)
  })

  it('ignores its own refill dedup events and dedup events for another task', async () => {
    const { refill, deps } = setup()
    await refill.captureTick(tick)
    await refill.arrivalDeduplicated({
      ...arrivalEvent, deduplicatedJobId: 'dispatch-own-refill',
    })
    await refill.arrivalDeduplicated({ ...arrivalEvent, deduplicationId: 'email.gate' })
    await refill.dispatchSettled()
    expect(deps.enqueue).not.toHaveBeenCalled()
  })

  it('retains an arrival received before the real tick, but never wakes after stop', async () => {
    const { refill, deps } = setup()
    await refill.arrivalDeduplicated(arrivalEvent)
    expect(deps.enqueue).not.toHaveBeenCalled()
    await refill.captureTick(tick)
    expect(deps.enqueue).toHaveBeenCalledTimes(1)
    await refill.stop()
    await refill.arrivalDeduplicated(arrivalEvent)
    await refill.dispatchSettled()
    expect(deps.enqueue).toHaveBeenCalledTimes(1)
  })

  it('waits for persisted real tick attribution and does not run itself repeatedly', async () => {
    const { refill, deps } = setup()
    await refill.executorSettled()
    expect(deps.enqueue).not.toHaveBeenCalled()
    await refill.captureTick(tick)
    expect(deps.enqueue).toHaveBeenCalledTimes(1)
    expect(deps.enqueue).toHaveBeenCalledWith({
      ...tick,
      task: 'prepared.advance',
      trigger: 'executor_capacity_refill',
    })
    await refill.dispatchSettled()
    await refill.dispatchSettled()
    expect(deps.enqueue).toHaveBeenCalledTimes(1)
  })

  it('replays a deduplicated completion only after the active dispatcher settles', async () => {
    const { refill, deps } = setup()
    deps.enqueue.mockResolvedValueOnce({ accepted: false })
    await refill.captureTick(tick)
    await refill.executorSettled()
    expect(deps.enqueue).toHaveBeenCalledTimes(1)
    await refill.dispatchSettled()
    await refill.dispatchSettled()
    expect(deps.enqueue).toHaveBeenCalledTimes(2)
  })

  it('keeps the dispatch completion arriving before a deduplicated add resolves', async () => {
    const { refill, deps } = setup()
    const add = deferred<{ accepted: boolean }>()
    const entered = deferred<void>()
    deps.enqueue.mockImplementationOnce(() => {
      entered.resolve()
      return add.promise
    })
    await refill.captureTick(tick)
    const completion = refill.executorSettled()
    await entered.promise
    const settled = refill.dispatchSettled()
    add.resolve({ accepted: false })
    await Promise.all([completion, settled])
    expect(deps.enqueue).toHaveBeenCalledTimes(2)
    await refill.dispatchSettled()
    expect(deps.enqueue).toHaveBeenCalledTimes(2)
  })

  it('does not consume a newer executor completion while an accepted add is unresolved', async () => {
    const { refill, deps } = setup()
    const add = deferred<{ accepted: boolean }>()
    const entered = deferred<void>()
    deps.enqueue.mockImplementationOnce(() => {
      entered.resolve()
      return add.promise
    })
    await refill.captureTick(tick)
    const first = refill.executorSettled()
    await entered.promise
    const second = refill.executorSettled()
    add.resolve({ accepted: true })
    await Promise.all([first, second])
    expect(deps.enqueue).toHaveBeenCalledTimes(2)
  })

  it('counts active, waiting and prioritized work and allows the other physical input', async () => {
    const { refill, deps, ordinary, wiki } = setup()
    ordinary.getJobCounts.mockResolvedValue({ active: 0, wait: 1, prioritized: 0 })
    await refill.captureTick(tick)
    await refill.executorSettled()
    expect(deps.enqueue).not.toHaveBeenCalled()
    ordinary.getJobCounts.mockResolvedValue({ active: 0, wait: 0, prioritized: 1 })
    await refill.executorSettled()
    expect(deps.enqueue).not.toHaveBeenCalled()
    wiki.getJobCounts.mockResolvedValue({ active: 0, wait: 0, prioritized: 0 })
    await refill.executorSettled()
    expect(deps.enqueue).toHaveBeenCalledTimes(1)
    expect(ordinary.getJobCounts).toHaveBeenCalledWith('active', 'wait', 'prioritized')
  })

  it('does not enqueue for paused inputs, disabled heartbeat or a tick before cutoff', async () => {
    const { refill, deps, ordinary, wiki } = setup()
    await refill.captureTick(tick)
    ordinary.isPaused.mockResolvedValue(true)
    wiki.isPaused.mockResolvedValue(true)
    await refill.executorSettled()
    expect(deps.enqueue).not.toHaveBeenCalled()
    ordinary.isPaused.mockResolvedValue(false)
    deps.enabled.mockReturnValue(false)
    await refill.executorSettled()
    expect(deps.enqueue).not.toHaveBeenCalled()
    deps.enabled.mockReturnValue(true)
    deps.cutoff.mockReturnValue('2026-10-23T08:11:00.000Z')
    await refill.executorSettled()
    expect(deps.enqueue).not.toHaveBeenCalled()
  })

  it('surfaces enqueue failure and retains pending work for the next real wakeup', async () => {
    const { refill, deps } = setup()
    deps.enqueue.mockRejectedValueOnce(new Error('queue unavailable'))
    await refill.captureTick(tick)
    await expect(refill.executorSettled()).rejects.toThrow('queue unavailable')
    expect(deps.enqueue).toHaveBeenCalledTimes(1)
    await refill.dispatchSettled()
    expect(deps.enqueue).toHaveBeenCalledTimes(2)
  })

  it('wakes a persisted retry when due after its completion refill found no ready work', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(tick.tick_started_at))
    const due = Date.now() + 10_000
    const { refill, deps } = setup(async () => due > Date.now() ? new Date(due) : null)
    await refill.captureTick(tick)
    expect(deps.enqueue).not.toHaveBeenCalled()
    await refill.executorSettled()
    await refill.dispatchSettled()
    expect(deps.enqueue).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(9_999)
    expect(deps.enqueue).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(deps.enqueue).toHaveBeenCalledTimes(2)
    expect(deps.enqueue).toHaveBeenLastCalledWith({
      ...tick, task: 'prepared.advance', trigger: 'executor_capacity_refill',
    })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('coalesces the nearest future due time and rearms only for another persisted retry', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(tick.tick_started_at))
    const dueTimes = [Date.now() + 100, Date.now() + 200]
    const { refill, deps } = setup(async () => {
      const due = dueTimes.find((at) => at > Date.now())
      return due === undefined ? null : new Date(due)
    })
    await refill.captureTick(tick)
    await refill.dispatchSettled()
    await refill.captureTick(tick)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(100)
    expect(deps.enqueue).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(100)
    expect(deps.enqueue).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('retains a due-time wake suppressed by the existing dispatcher deduplication', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(tick.tick_started_at))
    const due = Date.now() + 100
    const { refill, deps } = setup(async () => due > Date.now() ? new Date(due) : null)
    deps.enqueue.mockResolvedValueOnce({ accepted: false })
    await refill.captureTick(tick)
    await vi.advanceTimersByTimeAsync(100)
    expect(deps.enqueue).toHaveBeenCalledTimes(1)
    await refill.dispatchSettled()
    expect(deps.enqueue).toHaveBeenCalledTimes(2)
  })

  it('does not arm without a real tick or enqueue when disabled or before the cutoff', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(tick.tick_started_at))
    let due = Date.now() + 100
    const nextRetryAt = vi.fn(async () => due > Date.now() ? new Date(due) : null)
    const { refill, deps } = setup(nextRetryAt)
    await refill.dispatchSettled()
    expect(nextRetryAt).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    await refill.captureTick(tick)
    deps.enabled.mockReturnValue(false)
    await vi.advanceTimersByTimeAsync(100)
    expect(deps.enqueue).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    deps.enabled.mockReturnValue(true)
    due = Date.now() + 100
    await refill.captureTick(tick)
    deps.cutoff.mockReturnValue('2026-10-23T08:11:00.000Z')
    await vi.advanceTimersByTimeAsync(100)
    expect(deps.enqueue).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears its due wake on shutdown even when the metadata read is still in flight', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(tick.tick_started_at))
    const due = new Date(Date.now() + 100)
    const read = deferred<Date | null>()
    const entered = deferred<void>()
    const nextRetryAt = vi.fn(() => {
      entered.resolve()
      return read.promise
    })
    const { refill, deps } = setup(nextRetryAt)
    const capture = refill.captureTick(tick)
    await entered.promise
    const stopped = refill.stop()
    read.resolve(due)
    await Promise.all([capture, stopped])
    expect(vi.getTimerCount()).toBe(0)
    await refill.executorSettled()
    await refill.captureTick(tick)
    await vi.advanceTimersByTimeAsync(100)
    expect(deps.enqueue).not.toHaveBeenCalled()
    expect(nextRetryAt).toHaveBeenCalledTimes(1)
    nextRetryAt.mockResolvedValue(new Date(Date.now() + 100))
    refill.start()
    await refill.captureTick(tick)
    expect(nextRetryAt).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(1)
    await refill.stop()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(100)
    expect(deps.enqueue).not.toHaveBeenCalled()
  })

  it('surfaces due-time enqueue errors and retries on the next real dispatcher event', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(tick.tick_started_at))
    const due = Date.now() + 100
    const { refill, deps } = setup(async () => due > Date.now() ? new Date(due) : null)
    const error = new Error('queue unavailable at retry time')
    deps.enqueue.mockRejectedValueOnce(error)
    await refill.captureTick(tick)
    await vi.advanceTimersByTimeAsync(100)
    expect(deps.onError).toHaveBeenCalledWith(error)
    await refill.dispatchSettled()
    expect(deps.enqueue).toHaveBeenCalledTimes(2)
  })
})
