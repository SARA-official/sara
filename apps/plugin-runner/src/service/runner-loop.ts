import type { RunOnceResult } from '../supervisor'

/**
 * TD-046 S3: the runner service's claim loop.
 *
 * `maxConcurrentInvocations` workers each pull one claim at a time through the supervisor
 * (`runOnce` -> Core `claims/next`), so at most that many attempts run in this process. An idle or
 * deferred pull waits `idlePollMs`; a failed pull (Core unreachable, a refused call) backs off
 * exponentially up to `maxErrorBackoffMs`, so a Core restart is not answered with a request storm.
 *
 * Shutdown (`stop`) is two-phased, for PM2's SIGTERM -> `kill_timeout` -> SIGKILL:
 * 1. stop claiming at once and let running attempts finish (drain) for `drainTimeoutMs`;
 * 2. then cancel whatever still runs with reason `system_shutdown` (the supervisor kills the child
 *    and commits the cancellation) and wait `cancelGraceMs` for those commits.
 * `drainTimeoutMs + cancelGraceMs` must stay below the supervisor's `kill_timeout`.
 */
export interface RunnerLoopSupervisor {
  runOnce(options: { readonly shutdown?: AbortSignal }): Promise<RunOnceResult>
}

export type RunnerLogLevel = 'info' | 'warn' | 'error'

export interface RunnerLoopLogger {
  log(level: RunnerLogLevel, event: string, fields?: Readonly<Record<string, unknown>>): void
}

export interface RunnerLoopOptions {
  readonly supervisor: RunnerLoopSupervisor
  readonly maxConcurrentInvocations: number
  readonly idlePollMs: number
  readonly errorBackoffMs?: number
  readonly maxErrorBackoffMs?: number
  readonly logger: RunnerLoopLogger
}

export interface RunnerLoopStopResult {
  /** Every running attempt finished on its own within the drain window. */
  readonly drained: boolean
  /** Attempts still running after the drain were cancelled with `system_shutdown`. */
  readonly cancelled: boolean
  /** Something was still running after the cancel grace; the caller exits anyway. */
  readonly forced: boolean
}

const pause = (milliseconds: number, signal: AbortSignal): Promise<void> =>
  new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(done, milliseconds)
    function done(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })

const within = async (work: Promise<unknown>, milliseconds: number): Promise<boolean> => {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      work.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), milliseconds)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Names only: an error's message may carry data, its name and code never do. */
const describeError = (error: unknown): Record<string, unknown> => {
  if (!(error instanceof Error)) return { error: 'unknown' }
  const detail = error as Error & { kind?: unknown; status?: unknown; code?: unknown }
  return {
    error: error.name,
    ...(typeof detail.kind === 'string' ? { kind: detail.kind } : {}),
    ...(typeof detail.status === 'number' ? { status: detail.status } : {}),
    ...(typeof detail.code === 'string' ? { code: detail.code } : {}),
  }
}

export class RunnerServiceLoop {
  private readonly claiming = new AbortController()

  private readonly shutdown = new AbortController()

  private workers: Promise<void>[] = []

  private running = 0

  constructor(private readonly options: RunnerLoopOptions) {
    if (
      !Number.isSafeInteger(options.maxConcurrentInvocations) ||
      options.maxConcurrentInvocations < 1 ||
      !Number.isSafeInteger(options.idlePollMs) ||
      options.idlePollMs < 1
    ) {
      throw new Error('Runner loop concurrency and poll interval must be positive integers.')
    }
  }

  /** Attempts currently inside `runOnce` (claiming, running or committing). */
  get inFlight(): number {
    return this.running
  }

  start(): void {
    if (this.workers.length > 0) throw new Error('Runner loop already started.')
    for (let slot = 0; slot < this.options.maxConcurrentInvocations; slot += 1) {
      this.workers.push(this.work(slot))
    }
  }

  async stop(input: {
    readonly drainTimeoutMs: number
    readonly cancelGraceMs: number
  }): Promise<RunnerLoopStopResult> {
    this.claiming.abort()
    const all = Promise.all(this.workers)
    this.options.logger.log('info', 'runner_draining', { in_flight: this.running })
    if (await within(all, input.drainTimeoutMs)) {
      return { drained: true, cancelled: false, forced: false }
    }
    this.options.logger.log('warn', 'runner_cancelling_for_shutdown', { in_flight: this.running })
    this.shutdown.abort(new Error('Runner service shutdown.'))
    const settled = await within(all, input.cancelGraceMs)
    return { drained: false, cancelled: true, forced: !settled }
  }

  private async work(slot: number): Promise<void> {
    const initialBackoff = this.options.errorBackoffMs ?? 500
    const maxBackoff = this.options.maxErrorBackoffMs ?? 15_000
    let backoff = initialBackoff
    while (!this.claiming.signal.aborted) {
      let result: RunOnceResult
      this.running += 1
      try {
        result = await this.options.supervisor.runOnce({ shutdown: this.shutdown.signal })
      } catch (error) {
        this.options.logger.log('error', 'runner_attempt_failed', {
          slot,
          retry_in_ms: backoff,
          ...describeError(error),
        })
        await pause(backoff, this.claiming.signal)
        backoff = Math.min(backoff * 2, maxBackoff)
        continue
      } finally {
        this.running -= 1
      }
      backoff = initialBackoff
      if (result.status === 'completed') {
        this.options.logger.log('info', 'runner_attempt_committed', {
          slot,
          dispatch_id: result.dispatchId,
          attempt_id: result.attemptId,
          attempt_state: result.completion.attemptState,
          cancellation_reason: result.completion.cancellationReason,
        })
        continue
      }
      if (result.status === 'claim_lost') {
        this.options.logger.log('warn', 'runner_claim_lost', { slot })
        continue
      }
      await pause(this.options.idlePollMs, this.claiming.signal)
    }
  }
}
