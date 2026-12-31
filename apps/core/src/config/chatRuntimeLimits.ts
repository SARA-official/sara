export const AI_EMPLOYEE_CHAT_PROGRESS_HEARTBEAT_MS_ENV = 'AI_EMPLOYEE_CHAT_PROGRESS_HEARTBEAT_MS'
export const AI_EMPLOYEE_CHAT_NO_PROGRESS_WARN_MS_ENV = 'AI_EMPLOYEE_CHAT_NO_PROGRESS_WARN_MS'
export const AI_EMPLOYEE_CHAT_NO_PROGRESS_ABORT_MS_ENV = 'AI_EMPLOYEE_CHAT_NO_PROGRESS_ABORT_MS'
export const AI_EMPLOYEE_CHAT_JOB_HARD_MS_ENV = 'AI_EMPLOYEE_CHAT_JOB_HARD_MS'
export const AI_EMPLOYEE_CHAT_QUEUE_WAIT_MAX_MS_ENV = 'AI_EMPLOYEE_CHAT_QUEUE_WAIT_MAX_MS'
export const AI_EMPLOYEE_WORKER_CONCURRENCY_ENV = 'AI_EMPLOYEE_WORKER_CONCURRENCY'
export const SARA_CHAT_BACKGROUND_DEPENDENCY_STALE_MINUTES_ENV =
  'SARA_CHAT_BACKGROUND_DEPENDENCY_STALE_MINUTES'

export const DEFAULT_AI_EMPLOYEE_CHAT_PROGRESS_HEARTBEAT_MS = 15_000
export const DEFAULT_AI_EMPLOYEE_CHAT_NO_PROGRESS_WARN_MS = 45_000
export const DEFAULT_AI_EMPLOYEE_CHAT_NO_PROGRESS_ABORT_MS = 120_000
export const DEFAULT_AI_EMPLOYEE_CHAT_JOB_HARD_MS = 300_000
export const DEFAULT_AI_EMPLOYEE_CHAT_QUEUE_WAIT_MAX_MS = 900_000

/**
 * How many chat turns the AI-employee worker runs at once.
 *
 * This value used to be a bare `2` inline in `createAiEmployeeWorker`. It arrived on 2026-04-08 in
 * `99f8c0e92` ("push ai employee queue and task drawer markdown viewer") as one line of a 13-file
 * feature drop, was never touched again, and carried no comment, no doc and no test. It is named
 * here so the next person changing it inherits the measurement instead of the folklore.
 *
 * **What it costs.** The limit is a hard cliff, not a soft degradation: turn N waits
 * `floor((N-1)/limit)` whole turns before it starts. Measured 2026-08-19 against BullMQ 5.67.2 on
 * an isolated Redis — with the limit at 2 and a 15.4 s turn, the 3rd and 4th simultaneous turns
 * waited 15.5 s each before any work began. The live `queue.dev.ai_employee.run` event stream over
 * 620 h agrees: of 248 jobs, all 14 enqueued while 2 were already running waited >1 s (p50 35 s),
 * and 0 of the 234 enqueued with 0 or 1 running did.
 *
 * **Why it is not simply raised.** The one ceiling that is real is the Postgres pool, not the model
 * provider and not memory:
 *
 * - `config/database.ts` caps the pool at 30 (`DATABASE_POOL_MAX`, production default).
 * - One chat turn peaks at ~10 simultaneous checkouts — `loadChatCapabilities` in
 *   `ai-employees/canonical/sources/chat/context.ts` is a 10-way `Promise.all`.
 * - That pool is shared by every other lane in the same worker process (evidence_research,
 *   connector, heartbeat, and the WorkPlanner pools — together ~20 further job slots).
 *
 * So the chat lane alone reaches the pool ceiling at a limit of 3. Raising this number without
 * first raising `DATABASE_POOL_MAX` trades a legible queue wait for pool-acquire contention across
 * every lane, which surfaces as unrelated query latency rather than as waiting. an internal task released
 * both `AI_EMPLOYEE_WORKER_CONCURRENCY` and `DATABASE_POOL_MAX` into the deploy env allowlist in
 * `scripts/deploy/sara-deploy`, so slots and pool size are per-environment values (the Demo chat
 * worker is governed by the Demo runtime controller); this code default stays 2, the clamp ceiling 8.
 *
 * Nothing else was found to protect: there is no provider rate limiting, 429 handling or backoff
 * anywhere on the LLM path; there is no memory cap on the worker process and no measured per-run
 * memory figure; and the CoreEngine serialization is per-`agent_session` by design and does not
 * serialize across sessions.
 *
 * `docs/chat-repair-2026-07-24.md` states the standing rule for this knob: increase it only from
 * measured CPU, memory, database I/O, provider latency and queue age.
 */
export const DEFAULT_AI_EMPLOYEE_WORKER_CONCURRENCY = 2

/**
 * How many database connections one chat turn may hold, and so how many reads of a response run at once.
 *
 * Both are one number on purpose. Demo, 22 to 29 December 2026: a read holds a connection for 0.7 to 0.95 of its time, so
 * a fifth read would only wait for one, inside its own time limit. Two to four at once take the same time each (median
 * 6.8 to 7.3 s). 18 of 1,151 responses asked for more than four. More connections for one turn come out of the pool that
 * all other chats of the process share.
 */
export const CHAT_TURN_DATABASE_CONNECTIONS = 4

const MIN_CHAT_RUNTIME_MS = 5_000
const MAX_CHAT_RUNTIME_MS = 3_600_000

/**
 * How long a chat turn parked in `waiting_for_background_dependency` tolerates
 * a dependency run that shows no semantic progress before the turn is released
 * with an honest failure notice.
 *
 * A separate knob from `noProgressAbortMs` (120 s) on purpose. That one bounds a
 * turn holding a worker slot; this one bounds a turn holding nothing but a
 * promise, while a durable background operation legitimately takes minutes. The
 * two Evidence Research runs that produced usable answers took 3m51s and 6m16s
 * -- both stamp progress continuously, so neither is touched by a five-minute
 * *staleness* window. What this catches is the shape of run 51e58d9b: 49
 * minutes of a chat turn waiting on a run nobody would ever release it from.
 */
const DEFAULT_CHAT_BACKGROUND_DEPENDENCY_STALE_MINUTES = 5
const MIN_CHAT_BACKGROUND_DEPENDENCY_STALE_MINUTES = 1
const MAX_CHAT_BACKGROUND_DEPENDENCY_STALE_MINUTES = 360

export function clampBackgroundDependencyStaleMinutes(value: unknown, fallback: number): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Number.parseFloat(value.trim())
        : Number.NaN

  if (!Number.isFinite(parsed)) return fallback
  return Math.min(
    MAX_CHAT_BACKGROUND_DEPENDENCY_STALE_MINUTES,
    Math.max(MIN_CHAT_BACKGROUND_DEPENDENCY_STALE_MINUTES, Math.trunc(parsed))
  )
}

const MIN_WORKER_CONCURRENCY = 1
/**
 * Deliberately low. The pool arithmetic above puts the real ceiling at ~3, so a typo or an
 * enthusiastic operator must not be able to set 50 and convert this into pool starvation.
 */
const MAX_WORKER_CONCURRENCY = 8

export function clampWorkerConcurrency(value: unknown, fallback: number): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Number.parseInt(value.trim(), 10)
        : Number.NaN

  if (!Number.isFinite(parsed)) return fallback
  return Math.min(MAX_WORKER_CONCURRENCY, Math.max(MIN_WORKER_CONCURRENCY, Math.trunc(parsed)))
}

export function clampChatRuntimeMs(value: unknown, fallback: number): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Number.parseInt(value.trim(), 10)
        : Number.NaN

  if (!Number.isFinite(parsed)) return fallback
  return Math.min(MAX_CHAT_RUNTIME_MS, Math.max(MIN_CHAT_RUNTIME_MS, Math.trunc(parsed)))
}

export interface AiEmployeeChatRuntimeLimits {
  progressHeartbeatMs: number
  noProgressWarnMs: number
  noProgressAbortMs: number
  jobHardMs: number
  queueWaitMaxMs: number
  /** @see DEFAULT_CHAT_BACKGROUND_DEPENDENCY_STALE_MINUTES */
  backgroundDependencyStaleMs: number
  /** @see DEFAULT_AI_EMPLOYEE_WORKER_CONCURRENCY — read this before changing it. */
  workerConcurrency: number
}

export function getAiEmployeeChatRuntimeLimits(
  envSource: NodeJS.ProcessEnv = process.env
): AiEmployeeChatRuntimeLimits {
  const progressHeartbeatMs = clampChatRuntimeMs(
    envSource[AI_EMPLOYEE_CHAT_PROGRESS_HEARTBEAT_MS_ENV],
    DEFAULT_AI_EMPLOYEE_CHAT_PROGRESS_HEARTBEAT_MS
  )
  const noProgressWarnMs = clampChatRuntimeMs(
    envSource[AI_EMPLOYEE_CHAT_NO_PROGRESS_WARN_MS_ENV],
    DEFAULT_AI_EMPLOYEE_CHAT_NO_PROGRESS_WARN_MS
  )
  const noProgressAbortMs = Math.max(
    noProgressWarnMs,
    clampChatRuntimeMs(
      envSource[AI_EMPLOYEE_CHAT_NO_PROGRESS_ABORT_MS_ENV],
      DEFAULT_AI_EMPLOYEE_CHAT_NO_PROGRESS_ABORT_MS
    )
  )
  const jobHardMs = Math.max(
    noProgressAbortMs,
    clampChatRuntimeMs(
      envSource[AI_EMPLOYEE_CHAT_JOB_HARD_MS_ENV],
      DEFAULT_AI_EMPLOYEE_CHAT_JOB_HARD_MS
    )
  )
  const queueWaitMaxMs = clampChatRuntimeMs(
    envSource[AI_EMPLOYEE_CHAT_QUEUE_WAIT_MAX_MS_ENV],
    DEFAULT_AI_EMPLOYEE_CHAT_QUEUE_WAIT_MAX_MS
  )

  const backgroundDependencyStaleMs =
    clampBackgroundDependencyStaleMinutes(
      envSource[SARA_CHAT_BACKGROUND_DEPENDENCY_STALE_MINUTES_ENV],
      DEFAULT_CHAT_BACKGROUND_DEPENDENCY_STALE_MINUTES
    ) * 60_000

  const workerConcurrency = clampWorkerConcurrency(
    envSource[AI_EMPLOYEE_WORKER_CONCURRENCY_ENV],
    DEFAULT_AI_EMPLOYEE_WORKER_CONCURRENCY
  )

  return {
    progressHeartbeatMs,
    noProgressWarnMs,
    noProgressAbortMs,
    jobHardMs,
    queueWaitMaxMs,
    backgroundDependencyStaleMs,
    workerConcurrency,
  }
}
