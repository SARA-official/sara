/**
 * How long BullMQ keeps FAILED jobs, per queue kind. One readable place (plan 21.5, "no silent limits"):
 * every `removeOnFail` in Core takes its value from here and the process view's queue table names it.
 * `false` (keep forever) is not an allowed value for a queue: it fills Redis (maxmemory 512 MB, noeviction on Demo).
 * The numbers are the ones the queues already used; this file only makes them one list.
 */
import type { KeepJobs } from 'bullmq'

const DAY_SECONDS = 24 * 60 * 60

export const FAILED_JOB_RETENTION = Object.freeze({
  /** createQueue() default, evidence research, agentic and workflow runs. */
  default: Object.freeze({ count: 5000, age: 30 * DAY_SECONDS }),
  /** Heartbeat lane queues (`queue.*.heartbeat.*`). */
  heartbeat: Object.freeze({ count: 1000, age: 14 * DAY_SECONDS }),
  /** WorkPlanner specialised pool queues. */
  workplanner_pool: Object.freeze({ count: 10_000, age: 7 * DAY_SECONDS }),
})

export type FailedRetentionKind = keyof typeof FAILED_JOB_RETENTION

export function failedRetentionKindForQueue(queueName: string): FailedRetentionKind {
  if (/(^|\.)heartbeat\./u.test(queueName)) return 'heartbeat'
  if (/(^|\.)workplanner\.pool\./u.test(queueName)) return 'workplanner_pool'
  return 'default'
}

/** The `removeOnFail` option for jobs of this kind (a fresh object; BullMQ may keep the reference). */
export function failedJobRetention(kind: FailedRetentionKind = 'default'): KeepJobs {
  const { count, age } = FAILED_JOB_RETENTION[kind]
  return { count, age }
}

/** Short German text for the queue table, e.g. "letzte 1000, höchstens 14 Tage". */
export function describeFailedRetention(queueName: string): string {
  const { count, age } = FAILED_JOB_RETENTION[failedRetentionKindForQueue(queueName)]
  return `letzte ${count}, höchstens ${Math.round(age / DAY_SECONDS)} Tage`
}
