import { describe, expect, it, vi } from 'vitest'

import {
  AI_EMPLOYEE_QUEUE_WAIT_BLOCKED_MS,
  recordAiEmployeeQueueWait,
  type QueueWaitJob,
} from './aiEmployeeQueueWait'

function job(overrides: Partial<QueueWaitJob> = {}): QueueWaitJob {
  return {
    id: 'ai_employee_chat_turn_test',
    timestamp: 1_000_000,
    processedOn: 1_000_000,
    log: vi.fn(async () => undefined),
    data: { chat_turn_id: 'turn-1' },
    ...overrides,
  } as QueueWaitJob
}

describe('recordAiEmployeeQueueWait', () => {
  it('measures the wait as the gap between enqueue and pickup', () => {
    const observation = recordAiEmployeeQueueWait(
      job({ timestamp: 1_000_000, processedOn: 1_015_400 }),
      'queue.dev.ai_employee.run',
      { warn: vi.fn(), workerConcurrency: 2 }
    )

    // 15.4 s is the measured mean turn, and therefore what the third simultaneous turn waits.
    expect(observation.queueWaitMs).toBe(15_400)
    expect(observation.blocked).toBe(true)
  })

  it('leaves a healthy queue silent', () => {
    const warn = vi.fn()
    const target = job({ timestamp: 1_000_000, processedOn: 1_000_009 })

    // 9 ms is the measured p50 for a job that found a free slot.
    const observation = recordAiEmployeeQueueWait(target, 'queue.dev.ai_employee.run', {
      warn,
      workerConcurrency: 2,
    })

    expect(observation).toEqual({ queueWaitMs: 9, blocked: false })
    expect(warn).not.toHaveBeenCalled()
  })

  it('still records the wait on the job log when it is not blocked', async () => {
    // The warn leg is conditional; the per-turn record is not. A queue wait that is only written
    // when it is already bad cannot show that a healthy queue was healthy.
    const target = job({ timestamp: 1_000_000, processedOn: 1_000_009 })
    recordAiEmployeeQueueWait(target, 'queue.dev.ai_employee.run', {
      warn: vi.fn(),
      workerConcurrency: 2,
    })

    await vi.waitFor(() => expect(target.log).toHaveBeenCalledTimes(1))
    expect(vi.mocked(target.log).mock.calls[0]?.[0]).toContain('wait_ms=9')
    expect(vi.mocked(target.log).mock.calls[0]?.[0]).toContain('blocked=false')
  })

  it('warns above the threshold and stays quiet just below it', () => {
    const quiet = vi.fn()
    const loud = vi.fn()

    recordAiEmployeeQueueWait(
      job({ timestamp: 0, processedOn: AI_EMPLOYEE_QUEUE_WAIT_BLOCKED_MS - 1 }),
      'q',
      { warn: quiet, workerConcurrency: 2 }
    )
    recordAiEmployeeQueueWait(
      job({ timestamp: 0, processedOn: AI_EMPLOYEE_QUEUE_WAIT_BLOCKED_MS }),
      'q',
      { warn: loud, workerConcurrency: 2 }
    )

    expect(quiet).not.toHaveBeenCalled()
    expect(loud).toHaveBeenCalledTimes(1)
    expect(loud.mock.calls[0]?.[0]).toContain('worker_slots=2')
  })

  it('falls back to now when the job has not been stamped as processed', () => {
    const observation = recordAiEmployeeQueueWait(
      job({ timestamp: 1_000_000, processedOn: null as unknown as number }),
      'q',
      { now: () => 1_002_500, warn: vi.fn(), workerConcurrency: 2 }
    )

    expect(observation.queueWaitMs).toBe(2_500)
  })

  it('never reports a negative wait when clocks disagree', () => {
    const observation = recordAiEmployeeQueueWait(
      job({ timestamp: 1_000_000, processedOn: 999_000 }),
      'q',
      { warn: vi.fn(), workerConcurrency: 2 }
    )

    expect(observation.queueWaitMs).toBe(0)
    expect(observation.blocked).toBe(false)
  })

  it('does not let a failing job log reject into the turn', async () => {
    const target = job({
      timestamp: 0,
      processedOn: 5_000,
      log: vi.fn(async () => {
        throw new Error('redis unavailable')
      }),
    })

    expect(() =>
      recordAiEmployeeQueueWait(target, 'q', { warn: vi.fn(), workerConcurrency: 2 })
    ).not.toThrow()

    await vi.waitFor(() => expect(target.log).toHaveBeenCalled())
    // An unhandled rejection here would fail the suite; reaching this line is the assertion.
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
})
