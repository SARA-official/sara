/**
 * Is this chat turn waiting for a worker slot, or is it about to start?
 *
 * The AI-employee worker runs a fixed number of turns at once. Below that number a turn starts in
 * milliseconds; at that number the next turn waits for a whole turn to finish. Measured 2026-08-19
 * over 620 h of the live queue event stream: of 248 jobs, the 14 enqueued while the worker was full
 * waited a median of 35 s, and none of the 234 enqueued with a free slot waited more than a second.
 *
 * Nothing in the product distinguished those two cases. `chat_turn.status` is `'queued'` for both,
 * and the chat stream's admission event said "the turn is queued for the AI employee worker" for
 * both — so a user waiting behind two other turns was indistinguishable from a slow model. This
 * module is the measurement that makes them distinguishable.
 *
 * Every read here is best-effort. A backlog reading is a nicety on a path that must work without
 * it, so a Redis failure returns `null` and the caller carries on unannotated rather than failing a
 * turn to describe one.
 */
import type { Queue } from 'bullmq'

import type { RuntimeEventDraft } from '../../ai-employees/canonical/runtime/runtimeEvents'
import { getAiEmployeeChatRuntimeLimits } from '../../config/chatRuntimeLimits'

export interface ChatQueueBacklog {
  /** Turns the worker is running right now. */
  activeRuns: number
  /** Turns already queued and not yet started, this one included. */
  waitingTurns: number
  /** How many turns the worker runs at once. */
  workerSlots: number
  /**
   * True when every worker slot is taken, i.e. this turn cannot start until a running turn
   * finishes. This is the state that was previously invisible.
   */
  blocked: boolean
}

/**
 * How long the backlog read may take before it is abandoned.
 *
 * ioredis queues commands rather than failing them, so an unreachable Redis makes `getJobCounts`
 * pend instead of reject. One of the two callers is inside the chat SSE response, so an unbounded
 * read could hold a stream open waiting to describe a delay — the exact failure this whole change
 * exists to prevent, caused by the instrument. The bound is generous against the measured healthy
 * read (sub-millisecond, local Redis) and short against a human waiting.
 */
export const CHAT_QUEUE_BACKLOG_READ_TIMEOUT_MS = 250

/**
 * Read the queue's occupancy.
 *
 * `activeRuns` is read after the caller's own job was added, so a turn that starts immediately sees
 * itself among the active jobs. `blocked` is therefore expressed against the slot count rather than
 * against "is anything else running": one other running turn on a two-slot worker is not a wait.
 */
export async function readChatQueueBacklog(
  queue: Pick<Queue, 'getJobCounts'>,
  workerSlots: number = getAiEmployeeChatRuntimeLimits().workerConcurrency,
  timeoutMs: number = CHAT_QUEUE_BACKLOG_READ_TIMEOUT_MS
): Promise<ChatQueueBacklog | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const counts = await Promise.race([
      queue.getJobCounts('active', 'waiting'),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs)
        // Do not hold the process open for a reading nobody is waiting on.
        timer.unref?.()
      }),
    ])
    if (!counts) return null

    const activeRuns = toCount(counts.active)
    const waitingTurns = toCount(counts.waiting)

    return {
      activeRuns,
      waitingTurns,
      workerSlots,
      blocked: activeRuns >= workerSlots,
    }
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function toCount(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0
}

/**
 * How many turns must finish before this one starts.
 *
 * Reported rather than a time estimate: the wait is a whole turn per full slot-group, and turn
 * duration on this path ranged 9 s to 28 s in the same measurement, so a seconds figure would be
 * wrong often enough to be worse than no figure. A count of turns ahead is a fact.
 */
export function turnsAheadOf(backlog: ChatQueueBacklog): number {
  if (!backlog.blocked) return 0
  return Math.max(1, Math.ceil(backlog.waitingTurns / Math.max(1, backlog.workerSlots)))
}

/** The catalogue key for "this turn is parked behind turns that hold every worker slot". */
export const CHAT_WORKER_SLOT_WAIT_MESSAGE_KEY = 'runtime.wait.chat_worker_slot'

/**
 * The durable runtime event for a turn that cannot start yet, or `null` when there is nothing to
 * report.
 *
 * Pure, so the decision "is this worth a durable row" is testable without a database, a queue or a
 * transaction — and so that decision cannot quietly drift into the service method that calls it.
 *
 * `session.waiting` is the existing closed-vocabulary event for a parked session. Its `reason` is a
 * catalogue key plus params rather than a sentence, which is what keeps deterministic
 * infrastructure out of the business of writing assistant-facing prose (CHAT-011).
 */
export function chatQueueWaitEventDraft(input: {
  tenantId: string
  sessionId: string
  turnId: string
  backlog: ChatQueueBacklog | null
  eventId: string
}): RuntimeEventDraft<'session.waiting'> | null {
  const backlog = input.backlog
  if (!backlog?.blocked) return null

  return {
    event_id: input.eventId,
    tenant_id: input.tenantId,
    session_id: input.sessionId,
    run_id: null,
    step_id: null,
    type: 'session.waiting',
    payload_json: {
      status_key: 'queued',
      // Data only — diagnostics and analytics read this; `status_key` is what the UI renders.
      state: 'queued_behind_active_runs',
      reason: {
        message_key: CHAT_WORKER_SLOT_WAIT_MESSAGE_KEY,
        params: {
          active_runs: backlog.activeRuns,
          worker_slots: backlog.workerSlots,
          turns_ahead: turnsAheadOf(backlog),
        },
      },
    },
  }
}
