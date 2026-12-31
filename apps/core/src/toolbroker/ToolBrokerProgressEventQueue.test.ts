import { describe, expect, it, vi } from 'vitest'
import {
  TOOL_BROKER_PROGRESS_QUEUE_MAX_PENDING,
  ToolBrokerProgressEventQueue,
} from './ToolBrokerProgressEventQueue'

const frame = (runId: string, seq: number) => ({ tenantId: 'tenant-1', runId, seq })

describe('ToolBrokerProgressEventQueue', () => {
  it('writes a run’s frames in the order they were reported', async () => {
    // A progress row that lands after the phase it precedes is worse than a slow one.
    const written: number[] = []
    const queue = new ToolBrokerProgressEventQueue(async (event) => {
      // Uneven latency: without serialisation per run this is exactly what reorders rows.
      await new Promise((resolve) => setTimeout(resolve, (event.seq as number) === 1 ? 20 : 1))
      written.push(event.seq as number)
    })

    queue.enqueue(frame('run-1', 1))
    queue.enqueue(frame('run-1', 2))
    queue.enqueue(frame('run-1', 3))
    await queue.flush('run-1')

    expect(written).toEqual([1, 2, 3])
  })

  it('does not make one run wait for another', async () => {
    const written: string[] = []
    let releaseSlow: () => void = () => undefined
    const slow = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    const queue = new ToolBrokerProgressEventQueue(async (event) => {
      if (event.runId === 'slow-run') await slow
      written.push(event.runId)
    })

    queue.enqueue(frame('slow-run', 1))
    queue.enqueue(frame('fast-run', 1))
    await queue.flush('fast-run')

    expect(written).toEqual(['fast-run'])
    releaseSlow()
    await queue.flushAll()
    expect(written).toEqual(['fast-run', 'slow-run'])
  })

  it('never throws into the caller when a write fails', async () => {
    // This was already the contract when these writes were awaited; moving them off the path does
    // not get to weaken it.
    const warn = vi.fn()
    const queue = new ToolBrokerProgressEventQueue(async () => {
      throw new Error('database unavailable')
    }, warn)

    expect(() => queue.enqueue(frame('run-1', 1))).not.toThrow()
    await expect(queue.flush('run-1')).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('was not recorded'))
  })

  it('keeps writing later frames after one fails', async () => {
    const written: number[] = []
    const queue = new ToolBrokerProgressEventQueue(async (event) => {
      if ((event.seq as number) === 1) throw new Error('transient')
      written.push(event.seq as number)
    }, vi.fn())

    queue.enqueue(frame('run-1', 1))
    queue.enqueue(frame('run-1', 2))
    await queue.flush('run-1')

    expect(written).toEqual([2])
  })

  it('drops the oldest frames rather than growing without bound, and warns once', async () => {
    // A database outage must not turn observability into a memory leak.
    const warn = vi.fn()
    let release: () => void = () => undefined
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const written: number[] = []
    const queue = new ToolBrokerProgressEventQueue(async (event) => {
      await blocked
      written.push(event.seq as number)
    }, warn)

    const overflow = TOOL_BROKER_PROGRESS_QUEUE_MAX_PENDING + 50
    for (let seq = 1; seq <= overflow; seq += 1) queue.enqueue(frame('run-1', seq))

    expect(queue.pending).toBeLessThanOrEqual(TOOL_BROKER_PROGRESS_QUEUE_MAX_PENDING)
    expect(queue.dropped).toBeGreaterThan(0)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('backlog exceeded'))

    release()
    await queue.flushAll()
    // The most recent phase survives, which is the frame a reader actually wants.
    expect(written.at(-1)).toBe(overflow)
  })

  it('flushing a run with nothing queued resolves immediately', async () => {
    const queue = new ToolBrokerProgressEventQueue(async () => undefined)
    await expect(queue.flush('never-used')).resolves.toBeUndefined()
  })
})
