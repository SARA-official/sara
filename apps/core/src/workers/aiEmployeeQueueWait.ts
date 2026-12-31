/**
 * How long a chat turn waited for a worker slot, recorded where it can be found afterwards.
 *
 * The AI-employee worker runs a fixed number of turns at once, so a turn arriving while every slot
 * is taken does not start late by a little — it starts a whole turn late. Measured 2026-08-19 over
 * 620 h of the live `queue.dev.ai_employee.run` event stream: of 248 jobs, the 14 enqueued while
 * the worker was full waited a median of 35 s, and none of the 234 enqueued with a free slot waited
 * more than a second.
 *
 * That wait left no trace. `chat_turn.updated_at` is stamped when the worker picks the job up, but
 * every later update overwrites it, so by the time a turn finishes there is nothing to say whether
 * it was slow or merely late to start — and the difference matters, because they have opposite
 * fixes.
 */
import type { Job } from 'bullmq'

import { getAiEmployeeChatRuntimeLimits } from '../config/chatRuntimeLimits'

/**
 * The bar above which a queue wait stops being scheduling noise and becomes head-of-line blocking.
 *
 * Not a round number picked for looking reasonable. Over the 620 h sample above it separates the
 * two populations exactly: every one of the 14 jobs enqueued into a full worker waited longer than
 * this, and none of the 234 enqueued with a free slot did. p90 for a job with a free slot was
 * 126 ms, so this sits an order of magnitude clear of normal scheduling.
 */
export const AI_EMPLOYEE_QUEUE_WAIT_BLOCKED_MS = 1_000

export interface AiEmployeeQueueWaitObservation {
  queueWaitMs: number
  blocked: boolean
}

/** The parts of a BullMQ job this needs. Narrowed so a test does not have to build a real job. */
export type QueueWaitJob = Pick<Job, 'id' | 'timestamp' | 'processedOn'> & {
  log: (message: string) => Promise<unknown>
  data: { chat_turn_id?: string | null }
}

export interface RecordQueueWaitDeps {
  now?: () => number
  workerConcurrency?: number
  warn?: (message: string) => void
}

/**
 * Record the wait. Returns the observation so callers and tests can assert on it.
 *
 * Deliberately synchronous and deliberately not awaited by the processor: this describes a turn
 * that is already late, and it must neither add to the latency it measures nor fail a turn when
 * Redis is unhappy.
 *
 * Two legs, because neither alone is enough. `job.log` is the per-turn record, but the chat queue
 * is configured `removeOnComplete: true`, so it survives only for turns that fail. The warn leg is
 * what outlives a successful turn, and it fires only above
 * {@link AI_EMPLOYEE_QUEUE_WAIT_BLOCKED_MS} so a healthy queue stays silent.
 */
export function recordAiEmployeeQueueWait(
  job: QueueWaitJob,
  queueName: string,
  deps: RecordQueueWaitDeps = {}
): AiEmployeeQueueWaitObservation {
  const now = deps.now?.() ?? Date.now()
  const workerConcurrency =
    deps.workerConcurrency ?? getAiEmployeeChatRuntimeLimits().workerConcurrency
  const warn = deps.warn ?? ((message: string) => console.warn(message))

  const startedAt = job.processedOn ?? now
  const queueWaitMs = Math.max(0, startedAt - job.timestamp)
  const blocked = queueWaitMs >= AI_EMPLOYEE_QUEUE_WAIT_BLOCKED_MS

  void Promise.resolve()
    .then(() =>
      job.log(
        `queue_wait queue=${queueName} wait_ms=${queueWaitMs} blocked=${blocked} ` +
          `worker_slots=${workerConcurrency} chat_turn_id=${job.data.chat_turn_id ?? 'none'}`
      )
    )
    .catch(() => {
      /* observability must never fail the turn it describes */
    })

  if (blocked) {
    warn(
      `⏳ AI employee job ${job.id} waited ${queueWaitMs} ms for a worker slot on ${queueName} ` +
        `(worker_slots=${workerConcurrency}). The user was waiting before the turn began.`
    )
  }

  return { queueWaitMs, blocked }
}
