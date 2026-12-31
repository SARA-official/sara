import type { HeartbeatDispatchJobData, HeartbeatTickJobData } from './types'
import { isAfterBackgroundProcessingCutoff } from '../workers/processingCutoff'

// Only committed arrivals use this prefix. Refill attempts must not feed their own dedup events
// back into the pending generation, or an active dispatcher would continually wake itself.
export const PREPARED_ADVANCE_ARRIVAL_DISPATCH_PREFIX = 'dispatch-prepared-arrival-'

interface ExecutorInput {
  concurrency: number
  queue: {
    isPaused(): Promise<boolean>
    getJobCounts(...states: string[]): Promise<Record<string, number>>
  }
}

interface PreparedAdvanceRefillDependencies {
  enabled(): boolean
  cutoff(): string | undefined
  inputs(): ExecutorInput[]
  enqueue(data: HeartbeatDispatchJobData): Promise<{ accepted: boolean }>
  /** Nearest persisted future retry in this worker's tenant/lane scope, not a retry policy. */
  nextRetryAt?(): Promise<Date | null>
  onError?(error: unknown): void
}

/** Completion wakeups reuse the minute tick's identity and the existing deduplicated dispatcher. */
export function createPreparedAdvanceRefill(deps: PreparedAdvanceRefillDependencies) {
  let tick: HeartbeatTickJobData | undefined
  let generation = 0
  let consumed = 0
  let tail: Promise<void> = Promise.resolve()
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryWakeAt: number | undefined
  let stopped = false

  function mayRefill() {
    return !stopped && tick && deps.enabled() &&
      isAfterBackgroundProcessingCutoff(tick.tick_started_at, deps.cutoff())
  }

  function clearRetryWake() {
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = undefined
    retryWakeAt = undefined
  }

  function armRetryWake(at: number) {
    retryWakeAt = at
    // The cap is Node's timer representation, not a work deadline. A distant retry is rearmed.
    retryTimer = setTimeout(() => {
      void retryDue(at).catch((error) => {
        if (deps.onError) deps.onError(error)
        else console.error('Failed to wake prepared advance retry:', error)
      })
    }, Math.min(Math.max(0, at - Date.now()), 2_147_483_647))
    retryTimer.unref?.()
  }

  async function retryDue(at: number) {
    retryTimer = undefined
    retryWakeAt = undefined
    if (!mayRefill()) return
    if (Date.now() < at) {
      armRetryWake(at)
      return
    }
    generation += 1
    await request()
  }

  async function refreshRetryWake() {
    if (!mayRefill() || !deps.nextRetryAt) {
      clearRetryWake()
      return
    }
    const next = await deps.nextRetryAt()
    if (!mayRefill()) {
      clearRetryWake()
      return
    }
    const at = next?.getTime()
    if (at !== undefined && !Number.isFinite(at))
      throw new Error('Prepared advance retry wake received an invalid persisted due time.')
    if (at === retryWakeAt) return
    clearRetryWake()
    if (at !== undefined) armRetryWake(at)
  }

  async function attempt() {
    const observed = generation
    if (observed === consumed || !mayRefill()) return

    let free = false
    for (const input of deps.inputs()) {
      if (await input.queue.isPaused()) continue
      const counts = await input.queue.getJobCounts('active', 'wait', 'prioritized')
      const occupied = ['active', 'wait', 'prioritized'].reduce((total, state) => {
        const count = counts[state] ?? 0
        if (!Number.isSafeInteger(count) || count < 0)
          throw new Error('Prepared advance refill received invalid executor occupancy.')
        return total + count
      }, 0)
      if (occupied < input.concurrency) free = true
    }
    if (!free) {
      // The next executor completion (or ordinary minute tick) supplies the next opportunity.
      consumed = observed
      return
    }
    if (!mayRefill()) return
    const result = await deps.enqueue({
      ...tick!,
      task: 'prepared.advance',
      trigger: 'executor_capacity_refill',
    })
    // A suppressed wakeup remains pending until the active dispatcher has finalized. Never
    // release its dedup key early: that would admit overlapping claim-capacity snapshots.
    if (result.accepted) consumed = observed
  }

  function request() {
    // Append even while enqueue is unresolved: a dispatcher can finalize before add returns.
    const result = tail.then(async () => {
      await attempt()
      await refreshRetryWake()
    })
    tail = result.catch(() => undefined)
    return result
  }

  return {
    captureTick(data: HeartbeatTickJobData) {
      if (stopped) return Promise.resolve()
      tick = { ...data }
      return request()
    },
    executorSettled() {
      if (stopped) return Promise.resolve()
      generation += 1
      return request()
    },
    arrivalDeduplicated(event: { deduplicationId: string; deduplicatedJobId: string }) {
      if (stopped || event.deduplicationId !== 'prepared.advance' ||
        !event.deduplicatedJobId.startsWith(PREPARED_ADVANCE_ARRIVAL_DISPATCH_PREFIX)) {
        return Promise.resolve()
      }
      // The producer may be Core or the Chat worker. Its suppressed queue event is the existing
      // cross-process hint, not authority to claim. Keep it pending through the active pass;
      // if completion was observed first, request immediately schedules the same guarded refill.
      generation += 1
      return request()
    },
    dispatchSettled() {
      return stopped ? Promise.resolve() : request()
    },
    start() {
      stopped = false
    },
    async stop() {
      stopped = true
      tick = undefined
      consumed = generation
      clearRetryWake()
      await tail
    },
  }
}
