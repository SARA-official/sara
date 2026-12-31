import { createHash, randomUUID } from 'node:crypto'
import type { JobsOptions } from 'bullmq'
import type { WorkPlannerJobData } from '../queues'
import type { ProcessWorkPlannerRunResult } from './WorkPlannerService'
import type { WorkPlannerRunStatus } from './types'

export const WORKPLANNER_QUEUE_JOB_NAME = 'workplanner.run'
export const WORKPLANNER_QUEUE_ATTEMPTS = 1
export const WORKPLANNER_DEFAULT_CONTINUATION_DELAY_MS = 250
export const WORKPLANNER_HANDOFF_MAX_ATTEMPTS = 5

const MAX_CONTINUATION_DELAY_MS = 24 * 60 * 60 * 1_000
const CONTINUABLE_RUN_STATUSES = new Set<WorkPlannerRunStatus>([
  'queued',
  'planning',
  'running',
  'waiting_for_background',
])

export interface WorkPlannerQueueLike {
  add(name: string, data: WorkPlannerJobData, options?: JobsOptions): Promise<unknown>
}

export interface WorkPlannerQueueEnqueueResult {
  enqueued: true
  jobId: string
  continuationSequence: number
}

export type WorkPlannerContinuationScheduleResult =
  | WorkPlannerQueueEnqueueResult
  | {
      enqueued: false
      reason: 'no_continuation' | 'run_not_continuable'
    }

export type WorkPlannerHandoffRetryScheduleResult =
  | WorkPlannerQueueEnqueueResult
  | { enqueued: false; reason: 'handoff_retry_exhausted' }

function workPlannerRunDigest(tenantId: string, runId: string): string {
  const normalizedTenantId = tenantId.trim()
  const normalizedRunId = runId.trim()
  if (!normalizedTenantId || !normalizedRunId) {
    throw new Error('WorkPlanner queue identity requires tenant and run ids.')
  }
  return createHash('sha256')
    .update(normalizedTenantId)
    .update('\0')
    .update(normalizedRunId)
    .digest('hex')
    .slice(0, 40)
}

function normalizeContinuationSequence(value: number | undefined): number {
  if (value === undefined) return 0
  if (!Number.isSafeInteger(value) || value < 0 || value >= Number.MAX_SAFE_INTEGER) {
    throw new Error('WorkPlanner continuation sequence must be a non-negative safe integer.')
  }
  return value
}

function normalizeDelayMs(value: number | null | undefined): number {
  if (!Number.isFinite(value)) return WORKPLANNER_DEFAULT_CONTINUATION_DELAY_MS
  return Math.min(Math.max(Math.floor(value as number), 0), MAX_CONTINUATION_DELAY_MS)
}

export function buildWorkPlannerQueueJobId(input: {
  tenantId: string
  runId: string
  continuationSequence: number
  queueIntentId?: number
}): string {
  const sequence = normalizeContinuationSequence(input.continuationSequence)
  const digest = workPlannerRunDigest(input.tenantId, input.runId)
  if (input.queueIntentId === undefined) return `workplanner-${digest}-${sequence}`
  if (!Number.isSafeInteger(input.queueIntentId) || input.queueIntentId <= 0) {
    throw new Error('WorkPlanner queue intent id must be a positive safe integer.')
  }
  return `workplanner-${digest}-intent-${input.queueIntentId}-${sequence}`
}

/**
 * Identifies one *invocation*, not one run.
 *
 * This used to be a pure function of (tenantId, runId), which made
 * `acquireRunLease`'s `lease_owner = workerId` branch universally true: every
 * concurrent invocation for a run acquired "the" lease and claimed its own batch
 * of nodes. The 2026-07-28 railway canary reached 110 concurrent in-flight nodes
 * and 366 lease recoveries that way; runs that delivered had zero recoveries.
 *
 * The invocation suffix restores genuine mutual exclusion. Node-level fencing is
 * unaffected — claimReadyNodes, extendClaimedNodeLease and withActiveLease all
 * compare the same threaded value, paired with lease_generation. Callers that
 * need a stable identity for a run must not use this.
 */
export function buildWorkPlannerLeaseOwnerId(input: {
  tenantId: string
  runId: string
  invocationId?: string
}): string {
  const invocation = input.invocationId?.trim() || randomUUID()
  return `workplanner-owner-${workPlannerRunDigest(input.tenantId, input.runId)}-${invocation}`
}

export async function enqueueWorkPlannerQueueJob(input: {
  queue: WorkPlannerQueueLike
  data: WorkPlannerJobData
  delayMs?: number | null
}): Promise<WorkPlannerQueueEnqueueResult> {
  const continuationSequence = normalizeContinuationSequence(input.data.continuation_sequence)
  const jobId = buildWorkPlannerQueueJobId({
    tenantId: input.data.tenant_id,
    runId: input.data.run_id,
    continuationSequence,
    queueIntentId: input.data.queue_intent_id,
  })

  await input.queue.add(
    WORKPLANNER_QUEUE_JOB_NAME,
    { ...input.data, continuation_sequence: continuationSequence },
    {
      attempts: WORKPLANNER_QUEUE_ATTEMPTS,
      delay: normalizeDelayMs(input.delayMs),
      jobId,
      // Cleanup inherits the queue's existing count-and-age retention policy.
    }
  )

  return { enqueued: true, jobId, continuationSequence }
}

export async function scheduleWorkPlannerContinuation(input: {
  queue: WorkPlannerQueueLike
  currentJobData: WorkPlannerJobData
  processResult: ProcessWorkPlannerRunResult
}): Promise<WorkPlannerContinuationScheduleResult> {
  // A contended lease means another invocation is already advancing this run.
  // There is nothing for this one to do, but dropping the continuation would
  // strand the run if the holder dies before scheduling its own, so re-enqueue
  // after the retry delay and let the lease expiry resolve it.
  if (!input.processResult.shouldContinue && !input.processResult.leaseContended) {
    return { enqueued: false, reason: 'no_continuation' }
  }
  if (!CONTINUABLE_RUN_STATUSES.has(input.processResult.run.status)) {
    return { enqueued: false, reason: 'run_not_continuable' }
  }

  const currentSequence = normalizeContinuationSequence(input.currentJobData.continuation_sequence)
  return enqueueWorkPlannerQueueJob({
    queue: input.queue,
    data: {
      ...input.currentJobData,
      trigger: 'continue',
      continuation_sequence: currentSequence + 1,
    },
    delayMs: input.processResult.retryAfterMs,
  })
}

export async function scheduleWorkPlannerHandoffRetry(input: {
  queue: WorkPlannerQueueLike
  currentJobData: WorkPlannerJobData
}): Promise<WorkPlannerHandoffRetryScheduleResult> {
  const attempt = normalizeContinuationSequence(input.currentJobData.handoff_attempt)
  if (attempt >= WORKPLANNER_HANDOFF_MAX_ATTEMPTS) {
    return { enqueued: false, reason: 'handoff_retry_exhausted' }
  }
  const continuationSequence = normalizeContinuationSequence(
    input.currentJobData.continuation_sequence
  )
  return enqueueWorkPlannerQueueJob({
    queue: input.queue,
    data: {
      ...input.currentJobData,
      trigger: 'recover',
      continuation_sequence: continuationSequence + 1,
      handoff_attempt: attempt + 1,
    },
    delayMs: Math.min(1_000 * 2 ** attempt, 60_000),
  })
}
