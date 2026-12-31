import type { Job } from 'bullmq'
import type { WorkPlannerJobData } from '../queues'
import type { WorkPlannerService } from './WorkPlannerService'
import type { WorkPlannerEnvironment } from './types'
import {
  buildWorkPlannerLeaseOwnerId,
  scheduleWorkPlannerHandoffRetry,
  scheduleWorkPlannerContinuation,
  type WorkPlannerQueueLike,
} from './WorkPlannerQueueTransport'
import {
  recoverWorkPlannerLeasesForInvocation,
  WORKPLANNER_RECOVERY_SCAN_LIMIT,
} from './WorkPlannerRecovery'

type WorkPlannerQueueJob = Pick<Job<WorkPlannerJobData>, 'data' | 'log' | 'updateProgress'>
type WorkPlannerQueueService = Pick<WorkPlannerService, 'processQueuedRun' | 'recoverExpiredLeases'>
type WorkPlannerHandoffService = {
  deliverForRun(input: { tenantId: string; runId: string }): Promise<{ kind: string }>
  recoverReadyHandoffs(input: {
    tenantId: string
    limit?: number
  }): Promise<{ scanned: number; delivered: number; failed?: number }>
}

export async function processWorkPlannerQueueJob(
  job: WorkPlannerQueueJob,
  dependencies: {
    service: WorkPlannerQueueService
    queue: WorkPlannerQueueLike
    handoff: WorkPlannerHandoffService
    workerEnvironment: WorkPlannerEnvironment
    workerReleaseSha: string
    inspectRuntimeHealth?: (input: {
      tenantId: string
      limit?: number
    }) => Promise<{ inspected_run_count: number; semantic_stall_count: number }>
    /**
     * R3 background watchdog, driven from here on purpose.
     *
     * Its canonical home is `recoverStuckChatRuns`, whose only call site is the
     * `ai_employee.runtime_reentry` heartbeat lane. Measured 2026-08-31 on this
     * host: that lane is absent from `sara-core-worker-dev`'s effective
     * `HEARTBEAT_ENABLED_LANES` (nine lanes enabled, reentry not among them),
     * and Demo Core runs `SARA_CORE_API_ONLY=true` with no worker sibling at
     * all -- so a guard wired only into that lane would ship dead. The
     * WorkPlanner queue worker is the process that demonstrably runs for Demo
     * traffic, on a shared database, and it already drives
     * `recoverReadyHandoffs` from exactly this spot.
     *
     * The sweep itself is neither WorkPlanner-specific nor tenant-scoped: it
     * scans every chat turn parked on a broker-run dependency, in every tenant,
     * whatever produced it. Deliberately not narrowed to this job's tenant --
     * a turn is stranded wherever it lives, and the two turns parked since
     * 2026-07-25 belong to a tenant that has run no WorkPlanner job since
     * 2026-08-21.
     */
    releaseStaleBackgroundDependencies?: (input: {
      limit?: number
      /** The queue has claimed this exact invocation; its first node lease is not acquired yet. */
      activeInvocation?: { tenantId: string; runId: string }
    }) => Promise<{ scanned: number; released: number }>
  }
) {
  const { tenant_id: tenantId, run_id: runId } = job.data
  const workerId = buildWorkPlannerLeaseOwnerId({ tenantId, runId })

  await job.updateProgress(5)
  await job.log(`Processing WorkPlanner run ${runId}`)
  const recovery = await recoverWorkPlannerLeasesForInvocation(dependencies.service, {
    tenantId,
    workerId,
    limit: WORKPLANNER_RECOVERY_SCAN_LIMIT,
  })
  const handoffRecovery = await dependencies.handoff.recoverReadyHandoffs({
    tenantId,
    limit: 8,
  })
  const runtimeHealth = dependencies.inspectRuntimeHealth
    ? await dependencies.inspectRuntimeHealth({ tenantId, limit: WORKPLANNER_RECOVERY_SCAN_LIMIT })
    : { inspected_run_count: 0, semantic_stall_count: 0 }
  // Never let a watchdog failure take down the run it was meant to protect.
  const backgroundWatchdog = dependencies.releaseStaleBackgroundDependencies
    ? await dependencies
        .releaseStaleBackgroundDependencies({ limit: 25, activeInvocation: { tenantId, runId } })
        .catch(() => ({ scanned: 0, released: 0 }))
    : { scanned: 0, released: 0 }
  const result = await dependencies.service.processQueuedRun({
    tenantId,
    runId,
    workerId,
    workerEnvironment: dependencies.workerEnvironment,
    workerReleaseSha: dependencies.workerReleaseSha,
  })
  const continuation = await scheduleWorkPlannerContinuation({
    queue: dependencies.queue,
    currentJobData: job.data,
    processResult: result,
  })
  let handoffKind: string | null = null
  let handoffRetryJobId: string | null = null
  if (!continuation.enqueued) {
    try {
      const handoff = await dependencies.handoff.deliverForRun({ tenantId, runId })
      handoffKind = handoff.kind
    } catch (error) {
      const retry = await scheduleWorkPlannerHandoffRetry({
        queue: dependencies.queue,
        currentJobData: job.data,
      })
      if (!retry.enqueued) throw error
      handoffKind = 'retry_scheduled'
      handoffRetryJobId = retry.jobId
      await job.log(`Scheduled WorkPlanner chat handoff retry ${retry.jobId}`)
    }
  }

  await job.updateProgress(100)
  return {
    run_id: result.run.id,
    status: result.run.status,
    should_continue: result.shouldContinue,
    continuation_enqueued: continuation.enqueued,
    continuation_job_id: continuation.enqueued ? continuation.jobId : null,
    recovered_node_count: recovery.recovered_node_count,
    recovered_handoff_count: handoffRecovery.delivered,
    failed_handoff_recovery_count: handoffRecovery.failed ?? 0,
    inspected_runtime_count: runtimeHealth.inspected_run_count,
    semantic_stall_count: runtimeHealth.semantic_stall_count,
    scanned_background_turn_count: backgroundWatchdog.scanned,
    released_background_turn_count: backgroundWatchdog.released,
    handoff: handoffKind,
    handoff_retry_job_id: handoffRetryJobId,
  }
}
