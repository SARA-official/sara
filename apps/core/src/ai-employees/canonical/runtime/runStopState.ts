/**
 * One shared stop/lease state per run.
 *
 * Every stop and lease check of a run (loop fences, executor entry/dispatch/return fences, the
 * post-executor fence, the broker's caller-side `shouldCancel`) used to read `agent_session` and
 * `agent_session_run` itself, each in its own transaction. They now ask `current()`: when the last
 * read is at most `maxAgeMs` old it is reused, otherwise exactly one shared read runs and every
 * concurrent caller waits for it.
 *
 * What stays exact:
 * - The lease is compared with the CURRENT clock on every call, against the expiry the last read
 *   returned, so an expired lease throws at the next check without a new read.
 * - A stop outcome (user cancel, deadline, lease lost, missing row) is repeated to every caller
 *   inside the window; other errors (connection failures) are never cached.
 * - Writes do not use this state: they keep `whereRunLeaseHeld` in their own statement.
 * - The state belongs to one run generation; two runs never share it.
 */
export const RUN_STOP_STATE_MAX_AGE_MS = 1000

export interface RunStopReadResult {
  /** Lease expiry returned by the read, as epoch ms; null when the lease gate is closed. */
  leaseExpiresAtMs: number | null
}

export interface RunStopStateOptions {
  now?: () => number
  maxAgeMs?: number
  /** Errors that describe the run's state (stop, lease, missing row) and may be repeated to callers. */
  isStopError: (error: unknown) => boolean
  /** Error thrown when the cached lease expiry has passed on the current clock. */
  leaseLostError: () => Error
  /** Called once per real read. */
  onRead?: () => void
  /** Called once per `current()` call. */
  onCall?: () => void
}

type Outcome = { ok: true; result: RunStopReadResult } | { ok: false; error: unknown }

export interface RunStopState {
  current(read: () => Promise<RunStopReadResult>): Promise<RunStopReadResult>
  readonly readCalls: number
  lastUsedAtMs(): number
}

export function createRunStopState(options: RunStopStateOptions): RunStopState {
  const now = options.now ?? Date.now
  const maxAgeMs = options.maxAgeMs ?? RUN_STOP_STATE_MAX_AGE_MS
  let cached: { observedAtMs: number; outcome: Outcome } | null = null
  let inflight: Promise<Outcome> | null = null
  let readCalls = 0
  let lastUsed = now()

  const unwrap = (outcome: Outcome): RunStopReadResult => {
    if (!outcome.ok) throw outcome.error
    const expires = outcome.result.leaseExpiresAtMs
    if (expires !== null && expires <= now()) throw options.leaseLostError()
    return outcome.result
  }

  return {
    get readCalls() { return readCalls },
    lastUsedAtMs: () => lastUsed,
    async current(read) {
      lastUsed = now()
      options.onCall?.()
      if (cached && lastUsed - cached.observedAtMs <= maxAgeMs && lastUsed >= cached.observedAtMs) {
        return unwrap(cached.outcome)
      }
      if (!inflight) {
        const startedAtMs = lastUsed
        readCalls += 1
        options.onRead?.()
        const run: Promise<Outcome> = (async (): Promise<Outcome> => {
          try { return { ok: true, result: await read() } }
          catch (error) {
            if (options.isStopError(error)) return { ok: false, error }
            throw error
          }
        })()
        inflight = run
        // Unknown errors reject every waiter and are not cached; the next call reads again.
        void run.then(
          outcome => { cached = { observedAtMs: startedAtMs, outcome } },
          () => { cached = null },
        ).finally(() => { inflight = null })
      }
      return unwrap(await inflight)
    },
  }
}

const registry = new Map<string, RunStopState>()
const REGISTRY_IDLE_MS = 10 * 60 * 1000

/** One state per run generation. Idle entries are dropped when a new run starts, so it stays bounded. */
export function runStopStateFor(key: string, create: () => RunStopState, now: () => number = Date.now): RunStopState {
  const existing = registry.get(key)
  if (existing) return existing
  const at = now()
  for (const [k, state] of registry) if (at - state.lastUsedAtMs() > REGISTRY_IDLE_MS) registry.delete(k)
  const state = create()
  registry.set(key, state)
  return state
}

/** Test seam. */
export function resetRunStopStatesForTest(): void { registry.clear() }
