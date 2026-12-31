import { EventEmitter } from 'node:events'
import { setPriority } from 'node:os'
import { DelayedError, Worker, type Job, type RedisClient } from 'bullmq'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DrainableWorker,
  reportSlowWorkerDrainWait,
  startWorkerDrainControl,
  WORKER_DRAIN_POLL_MS,
  WORKER_DRAIN_RELEASE_MS,
  workerDrainLoop,
  WORKER_DRAIN_STATE_TTL_SECONDS,
  type WorkerDrainActiveJob,
  type WorkerDrainState,
} from './workerDrainControl'

vi.mock('node:os', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:os')>(),
  setPriority: vi.fn(),
}))

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

function fakeRedis() {
  const values = new Map<string, string>()
  const set = vi.fn(async (key: string, value: string, _expiry: 'EX', _ttl: number) => {
    values.set(key, value)
    return 'OK'
  })
  return {
    values,
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    set,
    eval: vi.fn(async (_script: string, _numberOfKeys: number, ...args: string[]) => {
      const [requestKey, stateKey, request, state, ttl] = args
      if (values.get(requestKey) === request) await set(stateKey!, state!, 'EX', Number(ttl))
    }),
    del: vi.fn(async (key: string) => Number(values.delete(key))),
  }
}

afterEach(() => { vi.useRealTimers() })

describe('instance-scoped worker drain control', () => {
  it('keeps refreshing draining until the active job and loop finish, without accepting a second job', async () => {
    vi.useFakeTimers()
    const redis = fakeRedis()
    const jobFinished = deferred()
    const loopFinished = deferred()
    const firstJob: WorkerDrainActiveJob = {
      queue: 'queue.demo.ai_employee.chat', job_id: 'first', name: 'TEST 21.27 running job',
    }
    let active: WorkerDrainActiveJob[] = []
    let paused = false
    const processed: string[] = []
    const waiting: WorkerDrainActiveJob[] = []
    function acceptNextJob() {
      if (paused || active.length > 0) return
      const job = waiting.shift()
      if (!job) return
      active = [job]
      processed.push(job.job_id)
    }
    waiting.push(firstJob)
    acceptNextJob()
    const pause = vi.fn(async () => {
      paused = true
      await Promise.all([jobFinished.promise, loopFinished.promise])
    })
    const onError = vi.fn()
    const resume = vi.fn(async () => { paused = false; acceptNextJob() })
    const control = startWorkerDrainControl({
      runtimeInstanceId: 'old-instance', redis,
      participants: [{ name: 'queue.demo.test', pause, resume }],
      readActiveJobs: async () => [...active],
      onError,
    })
    try {
      // A request belonging to another worker/new generation is never inherited.
      redis.values.set('sara:worker-drain:another-instance', new Date().toISOString())
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
      expect(pause).not.toHaveBeenCalled()
      expect(redis.set).not.toHaveBeenCalled()

      redis.values.set('sara:worker-drain:old-instance', new Date().toISOString())
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
      const state = () => JSON.parse(
        redis.values.get('sara:worker-drain-state:old-instance')!
      ) as WorkerDrainState
      expect(state()).toEqual({ state: 'draining', active: [firstJob], updated_at: expect.any(String) })
      expect(redis.set).toHaveBeenLastCalledWith(
        'sara:worker-drain-state:old-instance', expect.any(String), 'EX', WORKER_DRAIN_STATE_TTL_SECONDS
      )
      waiting.push({ ...firstJob, job_id: 'second' })
      await vi.advanceTimersByTimeAsync(2 * WORKER_DRAIN_POLL_MS)
      expect(state().active).toEqual([firstJob])
      expect(new Date(state().updated_at).getTime()).toBe(Date.now())
      expect(pause).toHaveBeenCalledTimes(1)

      active = []
      jobFinished.resolve()
      acceptNextJob()
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
      expect(state()).toMatchObject({ state: 'draining', active: [] })
      expect(processed).toEqual(['first'])
      expect(waiting.map((job) => job.job_id)).toEqual(['second'])

      loopFinished.resolve()
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
      expect(state()).toMatchObject({ state: 'drained', active: [] })
      acceptNextJob()
      expect(processed).toEqual(['first'])
      expect(onError).not.toHaveBeenCalled()

      const releasedAt = Date.now()
      redis.values.delete('sara:worker-drain:old-instance')
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
      expect(processed).toEqual(['first', 'second'])
      expect(Date.now() - releasedAt).toBeLessThanOrEqual(10_000)
      expect(resume).toHaveBeenCalledTimes(1)
      expect(redis.values.has('sara:worker-drain-state:old-instance')).toBe(false)
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
      expect(resume).toHaveBeenCalledTimes(1)

      // The same process can drain again after release; no old completion is inherited.
      redis.values.set('sara:worker-drain:old-instance', new Date().toISOString())
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
      expect(pause).toHaveBeenCalledTimes(2)
      expect(state().active.map((job) => job.job_id)).toEqual(['second'])
    } finally {
      control.stop()
      jobFinished.resolve()
      loopFinished.resolve()
    }
    const reads = redis.get.mock.calls.length
    await vi.advanceTimersByTimeAsync(2 * WORKER_DRAIN_POLL_MS)
    expect(redis.get).toHaveBeenCalledTimes(reads)
  })

  it('reports each slow pause and resume once without releasing the drain barrier', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const redis = fakeRedis()
    const requestKey = 'sara:worker-drain:instance'
    const stateKey = 'sara:worker-drain-state:instance'
    const pauseFinished = deferred()
    const resumeFinished = deferred()
    const active: WorkerDrainActiveJob[] = []
    redis.values.set(requestKey, 'requested')
    const control = startWorkerDrainControl({
      runtimeInstanceId: 'instance', redis,
      participants: [
        { name: 'queue.demo.test', pause: () => pauseFinished.promise, resume: () => {} },
        { name: 'prepared-advance-arrival', pause: () => {}, resume: () => resumeFinished.promise },
      ],
      readActiveJobs: async () => [...active],
      onError: vi.fn(),
    })
    const state = () => JSON.parse(redis.values.get(stateKey)!) as WorkerDrainState
    try {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(9_999)
      expect(warn).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('phase=pause participant=queue.demo.test'))
      await vi.advanceTimersByTimeAsync(10_000)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(state()).toMatchObject({ state: 'draining', active: [] })

      active.push({ queue: 'queue.demo.test', job_id: 'active', name: null })
      pauseFinished.resolve()
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
      expect(state()).toMatchObject({ state: 'draining', active })
      active.length = 0
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
      expect(state()).toMatchObject({ state: 'drained', active: [] })

      redis.values.delete(requestKey)
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
      expect(redis.values.has(stateKey)).toBe(false)
      await vi.advanceTimersByTimeAsync(9_999)
      expect(warn).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(warn).toHaveBeenCalledTimes(2)
      expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('phase=resume participant=prepared-advance-arrival'))
      await vi.advanceTimersByTimeAsync(10_000)
      expect(warn).toHaveBeenCalledTimes(2)
    } finally {
      control.stop()
      pauseFinished.resolve()
      resumeFinished.resolve()
      warn.mockRestore()
    }
  })

  it('clears the wait timer on early fulfillment or rejection and preserves the outcome', async () => {
    vi.useFakeTimers()
    const value = { done: true }
    const error = new Error('pause failed')
    await expect(reportSlowWorkerDrainWait('resume', 'email-index-sweep', Promise.resolve(value))).resolves.toBe(value)
    await expect(reportSlowWorkerDrainWait('pause', 'email-index-sweep', Promise.reject(error))).rejects.toBe(error)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('never reports drained when pausing a worker or loop failed', async () => {
    vi.useFakeTimers()
    const redis = fakeRedis()
    redis.values.set('sara:worker-drain:instance', new Date().toISOString())
    const failure = new Error('TEST 21.27 pause failed')
    const onError = vi.fn()
    const control = startWorkerDrainControl({
      runtimeInstanceId: 'instance', redis,
      participants: [{ name: 'queue.demo.test', pause: vi.fn().mockRejectedValue(failure), resume: () => {} }],
      readActiveJobs: async () => [],
      onError,
    })
    try {
      await vi.advanceTimersByTimeAsync(2 * WORKER_DRAIN_POLL_MS)
      expect(onError).toHaveBeenCalledWith(failure)
      const states = redis.set.mock.calls.map((call) => JSON.parse(call[1]) as WorkerDrainState)
      expect(states.length).toBeGreaterThan(1)
      expect(states.every((state) => state.state === 'draining')).toBe(true)
    } finally {
      control.stop()
    }
  })

  it('lets an in-flight pause finish before release, and never resumes after shutdown', async () => {
    vi.useFakeTimers()
    const redis = fakeRedis()
    const pauseFinished = deferred()
    redis.values.set('sara:worker-drain:instance', new Date().toISOString())
    const restarted = vi.fn()
    const resume = vi.fn(() => restarted())
    const control = startWorkerDrainControl({
      runtimeInstanceId: 'instance', redis,
      participants: [workerDrainLoop('prepared-advance-arrival', () => pauseFinished.promise, resume)],
      readActiveJobs: async () => [],
      onError: vi.fn(),
    })
    try {
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
      redis.values.delete('sara:worker-drain:instance')
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
      expect(resume).not.toHaveBeenCalled()
      expect(restarted).not.toHaveBeenCalled()
      expect(redis.values.has('sara:worker-drain-state:instance')).toBe(false)
      control.stop()
      pauseFinished.resolve()
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
      expect(restarted).not.toHaveBeenCalled()
    } finally {
      control.stop()
      pauseFinished.resolve()
    }
  })

  it('retries failed state cleanup without restarting loops twice, then accepts a new drain', async () => {
    vi.useFakeTimers()
    const redis = fakeRedis()
    const resume = vi.fn(async () => undefined)
    const pause = vi.fn(async () => undefined)
    const onError = vi.fn()
    redis.values.set('sara:worker-drain:instance', new Date().toISOString())
    const control = startWorkerDrainControl({
      runtimeInstanceId: 'instance', redis,
      participants: [{ name: 'queue.demo.test', pause, resume }],
      readActiveJobs: async () => [],
      onError,
    })
    try {
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
      redis.del.mockRejectedValueOnce(new Error('TEST 21.27 state cleanup unavailable'))
      redis.values.delete('sara:worker-drain:instance')
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
      expect(resume).not.toHaveBeenCalled()
      expect(onError).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
      expect(resume).toHaveBeenCalledTimes(1)
      expect(redis.values.has('sara:worker-drain-state:instance')).toBe(false)
      redis.values.set('sara:worker-drain:instance', new Date().toISOString())
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
      expect(resume).toHaveBeenCalledTimes(1)
      expect(pause).toHaveBeenCalledTimes(2)
      expect(redis.values.has('sara:worker-drain-state:instance')).toBe(true)
    } finally {
      control.stop()
    }
  })
})

describe('worker drain recovery', () => {
  const requestKey = 'sara:worker-drain:instance'
  const stateKey = 'sara:worker-drain-state:instance'

  it.each([true, false])('pauses heartbeat and releases after 15 min with a hung consumer that has jobs: %s', async (hasJob) => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const redis = fakeRedis()
    const hung = deferred()
    const active: WorkerDrainActiveJob[] = hasJob ? [{
      queue: 'queue.demo.heartbeat.connector', job_id: 'TEST-21.32', name: 'TEST connector',
      started_at: new Date().toISOString(),
    }] : []
    const pauseConnector = vi.fn(() => hung.promise)
    const releaseConnector = vi.fn(() => hung.promise)
    const releaseMail = vi.fn()
    const pauseTick = vi.fn()
    const pauseDispatch = vi.fn()
    const releaseTick = vi.fn()
    const releaseDispatch = vi.fn()
    const onError = vi.fn()
    redis.values.set(requestKey, new Date().toISOString())
    const control = startWorkerDrainControl({
      runtimeInstanceId: 'instance', redis,
      participants: [
        {
          name: 'queue.demo.heartbeat.connector',
          pause: pauseConnector, resume: releaseConnector, readActiveJobs: () => active,
        },
        { name: 'email-index-sweep', pause: () => {}, resume: releaseMail },
        { name: 'queue.demo.heartbeat.tick.v2', pause: pauseTick, resume: releaseTick },
        { name: 'queue.demo.heartbeat.tick.v2.dispatch', pause: pauseDispatch, resume: releaseDispatch },
      ],
      readActiveJobs: async () => [],
      onError,
    })
    const state = () => JSON.parse(redis.values.get(stateKey)!) as WorkerDrainState
    try {
      await vi.advanceTimersByTimeAsync(10_000)
      expect(state()).toMatchObject({ state: 'draining', active })
      expect(pauseTick).toHaveBeenCalledTimes(1)
      expect(pauseDispatch).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(
        `phase=pause participant=queue.demo.heartbeat.connector active=${JSON.stringify(active)}`,
      ))
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_RELEASE_MS - 10_001)
      expect(state().state).toBe('draining')
      expect(releaseMail).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(state()).toMatchObject({
        state: 'released',
        active,
        blocked_participants: [{ participant: 'queue.demo.heartbeat.connector', active }],
      })
      expect(releaseConnector).toHaveBeenCalledTimes(1)
      expect(releaseMail).toHaveBeenCalledTimes(1)
      expect(releaseTick).toHaveBeenCalledTimes(1)
      expect(releaseDispatch).toHaveBeenCalledTimes(1)
      expect(active.length).toBe(hasJob ? 1 : 0)

      await vi.advanceTimersByTimeAsync(2 * WORKER_DRAIN_POLL_MS)
      expect(pauseConnector).toHaveBeenCalledTimes(1)
      redis.values.set(requestKey, new Date().toISOString())
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
      expect(state().state).toBe('draining')
      expect(pauseConnector).toHaveBeenCalledTimes(2)
      expect(onError).not.toHaveBeenCalled()
    } finally {
      control.stop()
      hung.resolve()
      warn.mockRestore()
    }
  })

  it('pauses both heartbeat participants at request start and drains twice without borrowing prior completion', async () => {
    vi.useFakeTimers()
    const redis = fakeRedis()
    const first = deferred()
    const second = deferred()
    const pauseOther = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const pauseTick = vi.fn()
    const pauseDispatch = vi.fn()
    redis.values.set(requestKey, new Date().toISOString())
    const control = startWorkerDrainControl({
      runtimeInstanceId: 'instance', redis,
      participants: [
        { name: 'other', pause: pauseOther, resume: () => {} },
        { name: 'tick', pause: pauseTick, resume: () => {} },
        { name: 'dispatch', pause: pauseDispatch, resume: () => {} },
      ],
      readActiveJobs: async () => [],
      onError: vi.fn(),
    })
    try {
      for (const [index, pending] of [first, second].entries()) {
        await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
        expect(pauseOther).toHaveBeenCalledTimes(index + 1)
        expect(pauseTick).toHaveBeenCalledTimes(index + 1)
        expect(pauseDispatch).toHaveBeenCalledTimes(index + 1)
        expect(JSON.parse(redis.values.get(stateKey)!)).toMatchObject({ state: 'draining', active: [] })
        pending.resolve()
        await vi.advanceTimersByTimeAsync(2 * WORKER_DRAIN_POLL_MS)
        expect(pauseTick).toHaveBeenCalledTimes(index + 1)
        expect(pauseDispatch).toHaveBeenCalledTimes(index + 1)
        expect(JSON.parse(redis.values.get(stateKey)!)).toMatchObject({ state: 'drained', active: [] })
        redis.values.delete(requestKey)
        await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
        expect(redis.values.has(stateKey)).toBe(false)
        redis.values.set(requestKey, new Date().toISOString())
      }
    } finally {
      control.stop()
    }
  })
})

describe('worker drain priority', () => {
  it.each([false, true])('resets priority once at request start and continues on error: %s', async (fails) => {
    vi.useFakeTimers()
    const priority = vi.mocked(setPriority).mockClear()
    const failure = new Error('setPriority failed')
    if (fails) priority.mockImplementationOnce(() => { throw failure })
    const redis = fakeRedis()
    const requestKey = 'sara:worker-drain:instance'
    const pause = vi.fn()
    const resume = vi.fn()
    const onError = vi.fn()
    const control = startWorkerDrainControl({
      runtimeInstanceId: 'instance', redis,
      participants: [{ name: 'worker', pause, resume }],
      readActiveJobs: async () => [],
      onError,
    })
    try {
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
      expect(priority).not.toHaveBeenCalled()

      redis.values.set(requestKey, new Date().toISOString())
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS * 2)
      expect(priority).toHaveBeenCalledWith(0, 0)
      expect(priority.mock.invocationCallOrder[0]).toBeLessThan(pause.mock.invocationCallOrder[0]!)
      expect(pause).toHaveBeenCalledTimes(1)
      expect(JSON.parse(redis.values.get('sara:worker-drain-state:instance')!)).toMatchObject({ state: 'drained' })
      expect(onError.mock.calls).toEqual(fails ? [[failure]] : [])

      redis.values.delete(requestKey)
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
      expect(resume).toHaveBeenCalledTimes(1)
      control.stop()
      expect(priority).toHaveBeenCalledTimes(1)
    } finally {
      control.stop()
    }
  })
})

describe('worker drain recovery after a previous state', () => {
  const requestKey = 'sara:worker-drain:instance'
  const stateKey = 'sara:worker-drain-state:instance'

  it.each([false, true])('clears released state before the next drain (request removed first: %s)', async (removeFirst) => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const redis = fakeRedis()
    const firstPause = deferred()
    const pause = vi.fn().mockReturnValueOnce(firstPause.promise)
    const resume = vi.fn()
    const nextRead = deferred()
    const readActiveJobs = vi.fn(async () => [])
    redis.values.set(requestKey, new Date().toISOString())
    const control = startWorkerDrainControl({
      runtimeInstanceId: 'instance', redis,
      participants: [{ name: 'connector', pause, resume }],
      readActiveJobs, onError: (error) => { throw error },
    })
    try {
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_RELEASE_MS)
      expect(JSON.parse(redis.values.get(stateKey)!)).toMatchObject({ state: 'released' })
      if (removeFirst) {
        redis.values.delete(requestKey)
        await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
        expect(redis.values.has(stateKey)).toBe(false)
      }

      readActiveJobs.mockImplementationOnce(async () => { await nextRead.promise; return [] })
      redis.values.set(requestKey, new Date().toISOString())
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
      expect(redis.del).toHaveBeenCalledWith(stateKey)
      expect(redis.values.has(stateKey)).toBe(false)
      expect(resume).toHaveBeenCalledTimes(1)
      expect(pause).toHaveBeenCalledTimes(2)
      nextRead.resolve()
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
      expect(JSON.parse(redis.values.get(stateKey)!)).toMatchObject({ state: 'drained', active: [] })
    } finally {
      control.stop()
      firstPause.resolve()
      nextRead.resolve()
      warn.mockRestore()
    }
  })

  it('uses the original deadline when a drained queue becomes active again', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const redis = fakeRedis()
    const resume = vi.fn()
    const active: WorkerDrainActiveJob[] = []
    redis.values.set(requestKey, new Date().toISOString())
    const control = startWorkerDrainControl({
      runtimeInstanceId: 'instance', redis,
      participants: [
        { name: 'connector', pause: () => {}, resume },
        { name: 'tick', pause: () => {}, resume },
      ],
      readActiveJobs: async () => active, onError: (error) => { throw error },
    })
    const state = () => JSON.parse(redis.values.get(stateKey)!) as WorkerDrainState
    try {
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_RELEASE_MS - 2 * WORKER_DRAIN_POLL_MS)
      expect(state().state).toBe('drained')
      expect(resume).not.toHaveBeenCalled()

      active.push({ queue: 'connector', job_id: 'late', name: null })
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS)
      expect(state()).toMatchObject({ state: 'draining', active })
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_POLL_MS - 1)
      expect(state().state).toBe('draining')
      expect(resume).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(state()).toMatchObject({
        state: 'released', active, blocked_participants: [{ participant: 'connector', active }],
      })
      expect(resume).toHaveBeenCalledTimes(2)
    } finally {
      control.stop()
      warn.mockRestore()
    }
  })

  it('names the participants when all pauses settle between the last poll and release', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const redis = fakeRedis()
    const firstPause = deferred()
    const pauseTick = vi.fn()
    redis.values.set(requestKey, new Date(Date.now() - 1_000).toISOString())
    const control = startWorkerDrainControl({
      runtimeInstanceId: 'instance', redis,
      participants: [
        { name: 'connector', pause: () => firstPause.promise, resume: () => {} },
        { name: 'tick', pause: pauseTick, resume: () => {} },
      ],
      readActiveJobs: async () => [], onError: (error) => { throw error },
    })
    try {
      await vi.advanceTimersByTimeAsync(WORKER_DRAIN_RELEASE_MS - 3_000)
      firstPause.resolve()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(pauseTick).toHaveBeenCalledTimes(1)
      expect(JSON.parse(redis.values.get(stateKey)!)).toMatchObject({
        state: 'released', active: [], blocked_participants: [
          { participant: 'connector', active: [] },
          { participant: 'tick', active: [] },
        ],
      })
    } finally {
      control.stop()
      firstPause.resolve()
      warn.mockRestore()
    }
  })
})

describe('worker drain heartbeat deadline', () => {
  const requestKey = 'sara:worker-drain:instance'
  const stateKey = 'sara:worker-drain-state:instance'

  it.each([WORKER_DRAIN_POLL_MS, 150_000])('keeps the original 15 min deadline with heartbeat dispatch active (%i ms other pause)', async (otherPauseMs) => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const redis = fakeRedis()
    const otherPause = deferred()
    const finishDispatch = deferred()
    const tick = 'queue.demo.heartbeat.tick.v2'
    const dispatch = 'queue.demo.heartbeat.tick.v2.dispatch'
    const active = [{ queue: dispatch, job_id: 'long-dispatch', name: 'TEST 21.32 S11' }]
    const dispatchFinished = vi.fn()
    const pendingDispatch = finishDispatch.promise.then(dispatchFinished)
    const resumeOther = vi.fn()
    const resumeDispatch = vi.fn()
    let ticking = true
    const pauseTick = vi.fn(() => { ticking = false })
    const resumeTick = vi.fn(() => { ticking = true })
    const requestedAt = Date.now()
    redis.values.set(requestKey, new Date(requestedAt).toISOString())
    const control = startWorkerDrainControl({
      runtimeInstanceId: 'instance', redis,
      participants: [
        { name: 'other', pause: () => otherPause.promise, resume: resumeOther },
        { name: tick, pause: pauseTick, resume: resumeTick },
        { name: dispatch, pause: () => pendingDispatch, resume: resumeDispatch },
      ],
      readActiveJobs: async () => active,
      onError: (error) => { throw error },
    })
    const state = () => JSON.parse(redis.values.get(stateKey)!) as WorkerDrainState
    try {
      await vi.advanceTimersByTimeAsync(otherPauseMs)
      expect(pauseTick).toHaveBeenCalledTimes(1)
      expect(ticking).toBe(false)
      otherPause.resolve()

      await vi.advanceTimersByTimeAsync(15 * 60_000 - otherPauseMs - 1)
      expect(state()).toMatchObject({ state: 'draining', active })
      expect(ticking).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(state()).toMatchObject({
        state: 'released',
        active,
        blocked_participants: [{ participant: dispatch, active }],
        updated_at: new Date(requestedAt + 15 * 60_000).toISOString(),
      })
      expect(ticking).toBe(true)
      expect(resumeTick).toHaveBeenCalledTimes(1)
      expect(resumeOther).toHaveBeenCalledTimes(1)
      expect(resumeDispatch).toHaveBeenCalledTimes(1)
      expect(dispatchFinished).not.toHaveBeenCalled()
    } finally {
      control.stop()
      otherPause.resolve()
      finishDispatch.resolve()
      warn.mockRestore()
    }
  })
})

type ScriptResult = [null, null, number, number] | [{ id: string }, string, number, number] | []
type Processor = (job: Job, token?: string) => Promise<number | void>

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// The planner's harness drives BullMQ's real worker loop with Redis replies at its script boundary.
class WorkerHarnessRedis extends EventEmitter {
  status = 'ready'
  readonly options = { maxRetriesPerRequest: null }
  private readonly waiting = new Set<(error: Error) => void>()

  constructor(private readonly takeMarker: () => boolean) { super() }

  async connect() { this.status = 'ready' }
  duplicate() { return new WorkerHarnessRedis(this.takeMarker) }
  async info() { return 'redis_version:7.2.4\r\nmaxmemory_policy:noeviction\r\n' }
  defineCommand() {}

  disconnect() {
    this.status = 'end'
    for (const reject of this.waiting) reject(new Error('Connection is closed.'))
    setImmediate(() => this.emit('end'))
  }

  async quit() { this.disconnect() }

  bzpopmin(_key: string, seconds: number): Promise<string[] | null> {
    return new Promise((resolve, reject) => {
      if (this.status === 'end') {
        reject(new Error('Connection is closed.'))
        return
      }
      const finish = (settle: () => void) => {
        clearInterval(check)
        clearTimeout(timeout)
        this.waiting.delete(onDisconnect)
        settle()
      }
      const onDisconnect = (error: Error) => finish(() => reject(error))
      const check = setInterval(() => {
        if (this.takeMarker()) finish(() => resolve(['marker', '0', '0']))
      }, 1)
      const timeout = setTimeout(() => finish(() => resolve(null)), seconds * 1_000)
      this.waiting.add(onDisconnect)
    })
  }
}

function openWorkerHarness<W extends Worker>(
  WorkerClass: new (...args: ConstructorParameters<typeof Worker>) => W,
  options: {
    concurrency: number
    seed: number
    connectionErrorRate?: number
    jobFailureRate?: number
    delayRate?: number
    process?: Processor
    afterClaim?: (id: string) => Promise<void>
    repeat?: { ids: string[]; every: number }
    rateLimitTtl?: () => number
  },
) {
  let seed = options.seed
  const random = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 2 ** 32
  }
  const waiting: string[] = []
  const active = new Map<string, string>()
  const delayed = new Map<string, number>()
  const parentsByChild = new Map<string, string>()
  const completed = new Map<string, number>()
  const claims: string[] = []
  const errors: string[] = []
  let marker = false
  let running = 0
  let peakRunning = 0

  function add(id: string) {
    waiting.push(id)
    marker = true
  }
  function delay(id: string, ms: number) {
    active.delete(id)
    delayed.set(id, Date.now() + ms)
  }
  function addFlow(parent: string, child: string) {
    parentsByChild.set(child, parent)
    add(child)
  }
  function claim(token: string): Exclude<ScriptResult, []> {
    for (const [id, at] of delayed) {
      if (at <= Date.now()) {
        delayed.delete(id)
        waiting.push(id)
      }
    }
    const rateLimitTtl = options.rateLimitTtl?.() ?? 0
    if (waiting.length && rateLimitTtl > 0) return [null, null, rateLimitTtl, 0]
    const id = waiting.shift()
    if (id === undefined) {
      return [null, null, 0, delayed.size ? Math.min(...delayed.values()) : 0]
    }
    if (active.has(id)) throw new Error(`Double claim of ${id}`)
    active.set(id, token)
    claims.push(id)
    if (waiting.length) marker = true
    return [{ id }, id, 0, 0]
  }
  async function process(job: Job, token?: string) {
    running += 1
    peakRunning = Math.max(peakRunning, running)
    try {
      if (options.process) return await options.process(job, token)
      await sleep(random() * 8)
      const draw = random()
      if (draw < (options.delayRate ?? 0)) {
        delay(job.id!, 3)
        throw new DelayedError()
      }
      if (draw < (options.delayRate ?? 0) + (options.jobFailureRate ?? 0)) {
        throw new Error('TEST processor failed')
      }
      return 1
    } finally {
      running -= 1
    }
  }
  const connection = new WorkerHarnessRedis(() => {
    const ready = marker || [...delayed.values()].some((at) => at <= Date.now())
    marker = false
    return ready
  })
  const worker = new WorkerClass('test-worker-drain', process, {
    connection: connection as unknown as RedisClient,
    autorun: false,
    concurrency: options.concurrency,
    drainDelay: 0.02,
    runRetryDelay: 5,
    stalledInterval: 20,
  })
  const repeat = options.repeat
  const scheduleRepeat = vi.fn(async (...args: [string, unknown, string, unknown, unknown, { producerId: string }]) => {
    if (!repeat) return
    const next = repeat.ids[repeat.ids.indexOf(args[5].producerId) + 1]
    if (next) delay(next, repeat.every)
  })
  if (repeat) {
    Object.defineProperty(worker, 'jobScheduler', {
      value: Promise.resolve({ upsertJobScheduler: scheduleRepeat }),
    })
  }
  worker.on('error', (error) => { errors.push(error.message) })
  async function scriptLatency() {
    await sleep(random() * 3)
    if (random() < (options.connectionErrorRate ?? 0)) throw new Error('Connection is closed.')
  }
  async function finish(id: string, token: string, fetch: boolean): Promise<ScriptResult> {
    await scriptLatency()
    if (active.get(id) !== token) throw new Error(`Lock mismatch for ${id}`)
    active.delete(id)
    completed.set(id, (completed.get(id) ?? 0) + 1)
    const parent = parentsByChild.get(id)
    if (parent) {
      parentsByChild.delete(id)
      add(parent)
    }
    const result: ScriptResult = fetch ? claim(token) : []
    await sleep(random() * 3)
    return result
  }
  Object.assign(worker, {
    scripts: {
      moveToActive: async (_client: RedisClient, token: string) => {
        await scriptLatency()
        const result = claim(token)
        if (result[1]) await options.afterClaim?.(result[1])
        await sleep(random() * 3)
        return result
      },
      extendLocks: async () => [],
      moveStalledJobsToWait: async () => [],
    },
    createJob: (_data: object, id: string) => ({
      id, name: 'TEST 21.32', data: {},
      opts: repeat?.ids.includes(id) ? { repeat: { every: repeat.every } } : {},
      repeatJobKey: repeat?.ids.includes(id) ? 'test-repeat' : undefined,
      moveToCompleted: (_result: unknown, token: string, fetch: boolean) => finish(id, token, fetch),
      moveToFailed: (_error: Error, token: string, fetch: boolean) => finish(id, token, fetch),
    }),
  })
  void worker.run().catch((error: Error) => { errors.push(`run: ${error.message}`) })
  return {
    worker, add, addFlow, delay, active, completed, claims, errors, random, scheduleRepeat,
    get peakRunning() { return peakRunning },
  }
}

describe('DrainableWorker admission in the BullMQ loop', () => {
  for (const concurrency of [1, 2, 4]) {
    it.each([1, 2, 3, 4, 5, 6])(`balances claims through repeated pauses at concurrency ${concurrency}, seed %s`, async (seed) => {
      const fixture = openWorkerHarness(DrainableWorker, {
        concurrency, seed: seed * 77 + concurrency,
        connectionErrorRate: 0.03, jobFailureRate: 0.1, delayRate: 0.15,
      })
      const { worker, add, active, completed, claims, errors, random } = fixture
      let jobs = 0
      try {
        for (let round = 0; round < 12; round += 1) {
          const count = Math.ceil(random() * 12)
          for (let index = 0; index < count; index += 1) add(`job-${jobs++}`)
          await sleep(random() * 25)
          const idle = worker.pauseForDrain()
          if (random() < 0.3) {
            await sleep(random() * 4)
            worker.resumeAfterDrain()
            continue
          }
          await idle
          expect(active.size).toBe(0)
          expect(worker.readRunningProcessors()).toEqual([])
          const before = claims.length
          add(`job-${jobs++}`)
          await sleep(30)
          expect(claims).toHaveLength(before)
          worker.resumeAfterDrain()
        }
        await vi.waitFor(() => expect(completed.size).toBe(jobs), { timeout: 6_000 })
        expect([...completed.values()]).toEqual(Array(jobs).fill(1))
        expect(active.size).toBe(0)
        expect(fixture.peakRunning).toBeLessThanOrEqual(concurrency)
      } finally {
        await worker.close()
      }
      expect(errors.filter((error) => !error.includes('Connection is closed.'))).toEqual([])
    }, 30_000)
  }

  it('lets an in-flight prefetch finish without making a new claim during the drain', async () => {
    const prefetched = deferred()
    const { worker, add, active, claims, completed } = openWorkerHarness(DrainableWorker, {
      concurrency: 2, seed: 3,
      afterClaim: async (id) => { if (id === 'prefetched') await prefetched.promise },
    })
    try {
      add('prefetched')
      await vi.waitFor(() => expect(active.has('prefetched')).toBe(true))
      const idle = worker.pauseForDrain()
      add('next')
      prefetched.resolve()
      await idle
      expect(claims).toEqual(['prefetched'])
      expect(completed.get('prefetched')).toBe(1)
      expect(worker.readRunningProcessors()).toEqual([])
      worker.resumeAfterDrain()
      await vi.waitFor(() => expect(completed.get('next')).toBe(1))
    } finally {
      prefetched.resolve()
      await worker.close()
    }
  })

  it('lets healthy slots continue on release and drains them again on the same worker', async () => {
    const hung = deferred()
    const { worker, add, completed, claims } = openWorkerHarness(DrainableWorker, {
      concurrency: 4, seed: 3,
      process: async (job) => { if (job.id === 'hung') await hung.promise },
    })
    try {
      add('hung')
      await vi.waitFor(() => expect(worker.readRunningProcessors().map(({ job_id }) => job_id)).toEqual(['hung']))
      const firstIdle = vi.fn()
      void worker.pauseForDrain().then(firstIdle)
      add('healthy')
      await sleep(30)
      expect(claims).toEqual(['hung'])
      expect(firstIdle).not.toHaveBeenCalled()

      worker.resumeAfterDrain()
      await vi.waitFor(() => expect(completed.get('healthy')).toBe(1))
      const secondIdle = vi.fn()
      const drainedAgain = worker.pauseForDrain().then(secondIdle)
      await sleep(30)
      expect(secondIdle).not.toHaveBeenCalled()
      hung.resolve()
      await drainedAgain
      expect(completed.get('hung')).toBe(1)
      expect(worker.readRunningProcessors()).toEqual([])
    } finally {
      hung.resolve()
      await worker.close()
    }
  })

  it.each(['drained', 'running', 'released'] as const)('closes as on SIGINT while %s with zero new claims', async (phase) => {
    const finish = deferred()
    const { worker, add, delay, active, claims } = openWorkerHarness(DrainableWorker, {
      concurrency: 1, seed: 9,
      process: async (job) => {
        if (job.id !== 'first') return
        await finish.promise
        delay('first', 10_000)
        throw new DelayedError() // BullMQ will try an inline replacement claim.
      },
    })
    try {
      add('first')
      await vi.waitFor(() => expect(worker.readRunningProcessors()).toHaveLength(1))
      const idle = worker.pauseForDrain()
      if (phase === 'drained') {
        finish.resolve()
        await idle
      } else if (phase === 'released') {
        worker.resumeAfterDrain()
      }
      const closing = worker.close()
      add('waiting')
      worker.resumeAfterDrain()
      finish.resolve()
      await closing
      expect(claims).toEqual(['first'])
      expect(active.size).toBe(0)
    } finally {
      finish.resolve()
      await worker.close()
    }
  })

  it('keeps plain BullMQ completion and concurrency outside a drain', async () => {
    for (const WorkerClass of [Worker, DrainableWorker]) {
      const fixture = openWorkerHarness(WorkerClass, {
        concurrency: 4, seed: 5, jobFailureRate: 0.1, delayRate: 0.1,
      })
      try {
        const ids = Array.from({ length: 200 }, (_, index) => `job-${index}`)
        for (const id of ids) fixture.add(id)
        await vi.waitFor(() => expect(fixture.completed.size).toBe(ids.length), { timeout: 15_000 })
        expect([...fixture.completed.keys()].sort()).toEqual(ids.sort())
        expect([...fixture.completed.values()]).toEqual(Array(ids.length).fill(1))
        expect(fixture.peakRunning).toBeLessThanOrEqual(4)
      } finally {
        await fixture.worker.close()
      }
    }
  }, 40_000)
})

describe('DrainableWorker scheduled, limited and dependent jobs', () => {
  it('schedules the next repeat occurrence and claims it once after release', async () => {
    const finishFirst = deferred()
    const ids = ['repeat-1', 'repeat-2']
    const { worker, add, claims, completed, scheduleRepeat } = openWorkerHarness(DrainableWorker, {
      concurrency: 1, seed: 3, repeat: { ids, every: 10 },
      process: async (job) => { if (job.id === ids[0]) await finishFirst.promise },
    })
    try {
      add(ids[0]!)
      await vi.waitFor(() => expect(worker.readRunningProcessors()).toHaveLength(1))
      const idle = worker.pauseForDrain()
      finishFirst.resolve()
      await idle
      expect(claims).toEqual([ids[0]])
      expect(scheduleRepeat).toHaveBeenCalledTimes(1)

      worker.resumeAfterDrain()
      await vi.waitFor(() => expect([...completed]).toEqual(ids.map((id) => [id, 1])))
      expect(claims).toEqual(ids)
      expect(scheduleRepeat.mock.calls.map((call) => call[5].producerId)).toEqual(ids)
    } finally {
      finishFirst.resolve()
      await worker.close()
    }
  })

  it('keeps waiting work parked through a BullMQ rate-limit delay and then releases it', async () => {
    let rateLimited = true
    const { worker, add, claims, completed } = openWorkerHarness(DrainableWorker, {
      concurrency: 1, seed: 3, rateLimitTtl: () => rateLimited ? 100 : 0,
    })
    const delay = vi.spyOn(worker, 'delay')
    try {
      add('limited')
      await vi.waitFor(() => expect(delay).toHaveBeenCalled())
      await worker.pauseForDrain()
      rateLimited = false
      await delay.mock.results[0]?.value
      expect(claims).toEqual([])

      worker.resumeAfterDrain()
      await vi.waitFor(() => expect(completed.get('limited')).toBe(1))
      expect(claims).toEqual(['limited'])
    } finally {
      await worker.close()
    }
  })

  it('finishes an active child and leaves its newly eligible parent waiting until release', async () => {
    const finishChild = deferred()
    const { worker, addFlow, claims, completed } = openWorkerHarness(DrainableWorker, {
      concurrency: 1, seed: 3,
      process: async (job) => { if (job.id === 'child') await finishChild.promise },
    })
    try {
      addFlow('parent', 'child')
      await vi.waitFor(() => expect(worker.readRunningProcessors()).toHaveLength(1))
      const idle = worker.pauseForDrain()
      finishChild.resolve()
      await idle
      expect([...completed]).toEqual([['child', 1]])
      expect(claims).toEqual(['child'])

      worker.resumeAfterDrain()
      await vi.waitFor(() => expect(completed.get('parent')).toBe(1))
      expect(claims).toEqual(['child', 'parent'])
    } finally {
      finishChild.resolve()
      await worker.close()
    }
  })
})
