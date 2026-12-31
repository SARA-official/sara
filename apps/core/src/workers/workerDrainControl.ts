import { setPriority } from 'node:os'
import { Worker, type Job, type RedisClient } from 'bullmq'

let drainRequested = false

/** True only while this worker generation is being drained. */
export function isWorkerDrainRequested(): boolean { return drainRequested }

export const WORKER_DRAIN_POLL_MS = 5_000
export const WORKER_DRAIN_RELEASE_MS = 15 * 60_000
export const WORKER_DRAIN_STATE_TTL_SECONDS = 3_600

export interface WorkerDrainActiveJob {
  queue: string
  job_id: string
  name: string | null
  started_at?: string
}

interface WorkerAdmissionPause {
  idle: Promise<void>
  markIdle(): void
}

/** Keep BullMQ's own loop and locks live while closing this consumer's admission. */
export class DrainableWorker<Data = any, Result = any, Name extends string = string>
  extends Worker<Data, Result, Name> {
  private readonly runningProcessors = new Set<WorkerDrainActiveJob>()
  private readonly processing = new Set<string>()
  private readonly prefetched = new Set<string>()
  private readonly admissionWaiters = new Set<() => void>()
  private claimsInFlight = 0
  private admissionPause: WorkerAdmissionPause | undefined

  readRunningProcessors(): WorkerDrainActiveJob[] {
    return [...this.runningProcessors]
  }

  protected override async callProcessJob(
    job: Job<Data, Result, Name>,
    token: string,
    signal?: AbortSignal,
  ): Promise<Result> {
    const active = { queue: this.name, job_id: job.id!, name: job.name, started_at: new Date().toISOString() }
    this.runningProcessors.add(active)
    try {
      return await super.callProcessJob(job, token, signal)
    } finally {
      this.runningProcessors.delete(active)
    }
  }

  protected override async moveToActive(
    client: RedisClient,
    token: string,
    name?: string,
  ): Promise<Job<Data, Result, Name>> {
    if (this.admissionPause) {
      while (this.admissionPause && !this.closing) {
        // A delayed job can request a replacement inline. Let it acknowledge first,
        // along with any prefetched job queued in the same BullMQ loop.
        // BullMQ's protected signature omits its no-job result.
        if (this.processing.has(token) || this.prefetched.size) return undefined!
        await new Promise<void>((wake) => { this.admissionWaiters.add(wake) })
      }
      if (this.closing) return undefined!
    }
    this.claimsInFlight += 1
    try {
      const job = await super.moveToActive(client, token, name)
      if (job) this.recordPrefetch(token)
      return job
    } finally {
      this.claimsInFlight -= 1
      this.markIdle()
    }
  }

  override async processJob(
    job: Job<Data, Result, Name>,
    token: string,
    fetchNext: () => boolean = () => true,
  ): Promise<void | Job<Data, Result, Name>> {
    this.prefetched.delete(token)
    this.processing.add(token)
    try {
      // Completion and failure can also prefetch the next job in the same Redis command.
      const next = await super.processJob(job, token, () => !this.admissionPause && fetchNext())
      if (next) this.recordPrefetch(token)
      return next
    } finally {
      this.processing.delete(token)
      this.markIdle()
    }
  }

  private recordPrefetch(token: string): void {
    this.prefetched.add(token)
    // Let BullMQ dispatch an already claimed job queued behind a gated fetch.
    this.wakeAdmissionWaiters()
  }

  private wakeAdmissionWaiters(): void {
    for (const wake of this.admissionWaiters) wake()
    this.admissionWaiters.clear()
  }

  private markIdle(): void {
    if (!this.claimsInFlight && !this.processing.size && !this.prefetched.size) {
      this.admissionPause?.markIdle()
    }
  }

  pauseForDrain(): Promise<void> {
    if (!this.admissionPause) {
      let markIdle!: () => void
      const idle = new Promise<void>((resolve) => { markIdle = resolve })
      this.admissionPause = { idle, markIdle }
      this.markIdle()
    }
    return this.admissionPause.idle
  }

  resumeAfterDrain(): void {
    if (this.closing) return
    const pause = this.admissionPause
    this.admissionPause = undefined
    pause?.markIdle()
    this.wakeAdmissionWaiters()
  }

  override close(force?: boolean): Promise<void> {
    this.pauseForDrain()
    const closing = super.close(force)
    this.admissionPause?.markIdle()
    this.wakeAdmissionWaiters()
    return closing
  }
}

/** Report a slow participant without settling its drain wait. */
export function reportSlowWorkerDrainWait<T>(
  phase: 'pause' | 'resume',
  participant: string,
  pending: Promise<T>,
  readActiveJobs: () => WorkerDrainActiveJob[] = () => []
): Promise<T> {
  const timer = setTimeout(() => {
    console.warn(
      `Worker drain wait still pending after 10 s: phase=${phase} participant=${participant} active=${JSON.stringify(readActiveJobs())}`
    )
  }, 10_000)
  timer.unref()
  const clearWaitTimer = () => clearTimeout(timer)
  void pending.then(clearWaitTimer, clearWaitTimer)
  return pending
}

export interface WorkerDrainParticipant {
  name: string
  pause(isDraining: () => boolean): void | Promise<void>
  resume(isReleased: () => boolean): void | Promise<void>
  readActiveJobs?(): WorkerDrainActiveJob[]
}

/** A loop must finish its own transition before changing direction, independent of other loops. */
export function workerDrainLoop(
  name: string,
  pause: () => void | Promise<void>,
  resume: (isReleased: () => boolean) => void | Promise<void>,
): WorkerDrainParticipant {
  let tail = Promise.resolve()
  const schedule = (isCurrent: () => boolean, transition: () => void | Promise<void>) => {
    const next = tail.then(() => {
      if (isCurrent()) return transition()
    })
    tail = next.catch(() => undefined)
    return next
  }
  return {
    name,
    pause: (isDraining) => schedule(isDraining, pause),
    resume: (isReleased) => schedule(isReleased, () => resume(isReleased)),
  }
}

interface WorkerDrainBlocker {
  participant: string
  active: WorkerDrainActiveJob[]
}

export interface WorkerDrainState {
  state: 'draining' | 'drained' | 'released'
  active: WorkerDrainActiveJob[]
  updated_at: string
  blocked_participants?: WorkerDrainBlocker[]
}

interface WorkerDrainDependencies {
  runtimeInstanceId: string
  redis: {
    get(key: string): Promise<string | null>
    eval(script: string, numberOfKeys: number, ...args: string[]): Promise<unknown>
    del(key: string): Promise<unknown>
  }
  participants: WorkerDrainParticipant[]
  readActiveJobs(): Promise<WorkerDrainActiveJob[]>
  readLocalJobs?(): WorkerDrainActiveJob[]
  onError(error: unknown): void
}

interface WorkerDrainAttempt {
  request: string
  releaseAt: number
  timer?: ReturnType<typeof setTimeout>
  state: WorkerDrainState['state']
  started: Set<WorkerDrainParticipant>
  pending: Set<WorkerDrainParticipant>
  failed: Set<WorkerDrainParticipant>
  redisJobs: WorkerDrainActiveJob[]
  release?: WorkerDrainState
}

function mergeActiveJobs(redisJobs: WorkerDrainActiveJob[], localJobs: WorkerDrainActiveJob[]): WorkerDrainActiveJob[] {
  const localKeys = new Set(localJobs.map(({ queue, job_id }) => JSON.stringify([queue, job_id])))
  return [...redisJobs.filter(({ queue, job_id }) => !localKeys.has(JSON.stringify([queue, job_id]))), ...localJobs]
}

/** Pause and resume only this runtime generation; a missing request releases the drain. */
export function startWorkerDrainControl(deps: WorkerDrainDependencies): { stop(): void } {
  if (!deps.runtimeInstanceId.trim()) throw new Error('Worker drain requires a runtime instance ID.')
  const requestKey = `sara:worker-drain:${deps.runtimeInstanceId}`
  const stateKey = `sara:worker-drain-state:${deps.runtimeInstanceId}`
  let stopped = false
  let polling = false
  let attempt: WorkerDrainAttempt | undefined

  function activeJobs(current: WorkerDrainAttempt) {
    const local = deps.participants.flatMap((participant) => participant.readActiveJobs?.() ?? [])
    return mergeActiveJobs(current.redisJobs, [...local, ...(deps.readLocalJobs?.() ?? [])])
  }

  function pause(current: WorkerDrainAttempt, participants: WorkerDrainParticipant[]) {
    const isDraining = () => !stopped && attempt === current && current.state === 'draining'
    for (const participant of participants) {
      current.started.add(participant)
      current.pending.add(participant)
      const pending = Promise.resolve().then(() => {
        if (isDraining()) return participant.pause(isDraining)
      })
      void reportSlowWorkerDrainWait('pause', participant.name, pending, () =>
        participant.readActiveJobs?.() ?? []
      ).then(
        () => { current.pending.delete(participant) },
        (error) => {
          current.pending.delete(participant)
          current.failed.add(participant)
          deps.onError(error)
        }
      )
    }
  }

  function release(current: WorkerDrainAttempt) {
    if (current.state === 'released') return
    clearTimeout(current.timer)
    current.state = 'released'
    drainRequested = false
    const isReleased = () => !stopped && (!attempt || attempt === current)
    for (const participant of current.started) {
      const pending = Promise.resolve().then(() => {
        if (isReleased()) return participant.resume(isReleased)
      })
      void reportSlowWorkerDrainWait('resume', participant.name, pending, () =>
        participant.readActiveJobs?.() ?? []
      ).catch(deps.onError)
    }
  }

  function expire(current: WorkerDrainAttempt) {
    if (current.state !== 'draining') return
    const active = activeJobs(current)
    const names = new Set([...current.pending, ...current.failed].map(({ name }) => name))
    for (const job of active) names.add(job.queue)
    if (names.size === 0) {
      for (const { name } of current.started) names.add(name)
    }
    const blocked_participants = [...names].map((participant) => ({
      participant, active: active.filter((job) => job.queue === participant),
    }))
    current.release = { state: 'released', active, blocked_participants, updated_at: new Date().toISOString() }
    release(current)
    console.warn(`Worker drain released after ${WORKER_DRAIN_RELEASE_MS / 1_000} s: instance=${deps.runtimeInstanceId} blocked_participants=${JSON.stringify(blocked_participants)}`)
    void poll()
  }

  function scheduleRelease(current: WorkerDrainAttempt): void {
    clearTimeout(current.timer)
    current.timer = setTimeout(() => { expire(current) }, Math.max(current.releaseAt - Date.now(), 0))
    current.timer.unref()
  }

  function start(request: string): WorkerDrainAttempt {
    // The existing controller writes the request time as the key's value.
    const now = Date.now()
    const requestedAt = Date.parse(request)
    const releaseAt = (Number.isFinite(requestedAt) ? Math.min(requestedAt, now) : now) + WORKER_DRAIN_RELEASE_MS
    const current: WorkerDrainAttempt = {
      request, state: 'draining', started: new Set(), pending: new Set(), failed: new Set(), redisJobs: [], releaseAt,
    }
    scheduleRelease(current)
    drainRequested = true
    // Today may have lowered the main thread's priority. Keep drain polling at normal priority.
    try {
      setPriority(0, 0)
    } catch (error) {
      deps.onError(error)
    }
    pause(current, deps.participants)
    return current
  }

  async function poll(): Promise<void> {
    if (stopped || polling) return
    polling = true
    const deadline = Date.now() + 10_000
    async function bounded<T>(name: string, operation: () => Promise<T>): Promise<T> {
      const remaining = Math.max(0, Math.min(5_000, deadline - Date.now()))
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        return await Promise.race([
          operation(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(new Error(`Worker drain poll exceeded time limit: instance=${deps.runtimeInstanceId} operation=${name}`))
            }, remaining)
          }),
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    try {
      const requested = await bounded('redis.get', () => deps.redis.get(requestKey))
      if (stopped) return
      if (attempt && requested !== attempt.request) {
        // Clear the previous request's state before releasing it or starting a new one.
        await bounded('redis.del', () => deps.redis.del(stateKey))
        if (stopped) return
        if (attempt.state !== 'released') {
          release(attempt)
          // Start each release before giving a newer request control of the participants.
          await Promise.resolve()
        }
        attempt = undefined
      }
      if (requested === null) return
      const current = attempt ?? (attempt = start(requested))
      let state = current.release
      if (!state) {
        current.redisJobs = await bounded('readActiveJobs', () => deps.readActiveJobs())
        if (stopped) return
        const active = activeJobs(current)
        // New activity invalidates the empty proof without extending the pinned request.
        if (current.state === 'drained' && active.length > 0) {
          current.state = 'draining'
          scheduleRelease(current)
        }
        if (Date.now() >= current.releaseAt) expire(current)
        if (!current.release && current.pending.size === 0 && current.failed.size === 0 && active.length === 0) {
          clearTimeout(current.timer)
          current.state = 'drained'
        }
        state = current.release ?? { state: current.state, active, updated_at: new Date().toISOString() }
      }
      // A late poll for a previous request must never authorize a STOP under a newer request.
      await bounded('redis state write', () => deps.redis.eval(
        "if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3]) end",
        2, requestKey, stateKey, current.request, JSON.stringify(state), String(WORKER_DRAIN_STATE_TTL_SECONDS),
      ))
    } catch (error) {
      deps.onError(error)
    } finally {
      polling = false
    }
  }

  const timer = setInterval(() => { void poll() }, WORKER_DRAIN_POLL_MS)
  timer.unref()
  void poll()
  return {
    stop() {
      stopped = true
      drainRequested = false
      clearInterval(timer)
      clearTimeout(attempt?.timer)
    },
  }
}
