import { describe, expect, it } from 'vitest'

import {
  AI_EMPLOYEE_WORKER_CONCURRENCY_ENV,
  DEFAULT_AI_EMPLOYEE_WORKER_CONCURRENCY,
  clampWorkerConcurrency,
  getAiEmployeeChatRuntimeLimits,
} from './chatRuntimeLimits'

describe('AI employee worker concurrency', () => {
  it('keeps the deployed default at the value the worker has always run', () => {
    // Naming the constant must not change behaviour. This value was measured, not chosen: the
    // Postgres pool is 30, one chat turn peaks at ~10 checkouts, and ~20 further job slots in the
    // same worker process share that pool — so the chat lane alone reaches the ceiling at 3.
    expect(DEFAULT_AI_EMPLOYEE_WORKER_CONCURRENCY).toBe(2)
    expect(getAiEmployeeChatRuntimeLimits({}).workerConcurrency).toBe(2)
  })

  it('can be overridden without a code change', () => {
    const limits = getAiEmployeeChatRuntimeLimits({
      [AI_EMPLOYEE_WORKER_CONCURRENCY_ENV]: '3',
    } as NodeJS.ProcessEnv)

    expect(limits.workerConcurrency).toBe(3)
  })

  it('refuses a value that would starve the connection pool', () => {
    // The ceiling exists so an operator cannot turn a legible queue wait into pool-acquire
    // contention across every lane in the worker process, which surfaces as unrelated query
    // latency rather than as waiting.
    expect(clampWorkerConcurrency('50', DEFAULT_AI_EMPLOYEE_WORKER_CONCURRENCY)).toBe(8)
    expect(clampWorkerConcurrency(1000, DEFAULT_AI_EMPLOYEE_WORKER_CONCURRENCY)).toBe(8)
  })

  it('refuses a value that would stop the lane entirely', () => {
    expect(clampWorkerConcurrency('0', DEFAULT_AI_EMPLOYEE_WORKER_CONCURRENCY)).toBe(1)
    expect(clampWorkerConcurrency(-4, DEFAULT_AI_EMPLOYEE_WORKER_CONCURRENCY)).toBe(1)
  })

  it('falls back to the default for anything that is not a number', () => {
    for (const value of ['', '  ', 'two', undefined, null, {}]) {
      expect(clampWorkerConcurrency(value, DEFAULT_AI_EMPLOYEE_WORKER_CONCURRENCY)).toBe(2)
    }
  })

  it('ignores the retired foreground soft setting', () => {
    expect(getAiEmployeeChatRuntimeLimits({ AI_EMPLOYEE_CHAT_FOREGROUND_SOFT_MS: '91000' }))
      .not.toHaveProperty('foregroundSoftMs')
  })

  it('does not disturb the existing millisecond limits', () => {
    // `workerConcurrency` shares a clamp-shaped name with the runtime timeouts but not their
    // bounds; a 5 s floor applied to a job count would silently become 5000 workers.
    const limits = getAiEmployeeChatRuntimeLimits({} as NodeJS.ProcessEnv)

    expect(limits.queueWaitMaxMs).toBe(900_000)
    expect(limits.jobHardMs).toBe(300_000)
    expect(limits.workerConcurrency).toBeLessThan(limits.jobHardMs)
  })
})
