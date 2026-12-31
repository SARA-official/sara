import type { Job } from 'bullmq'
import { getDatabase } from '../../config/database'
import { createHeartbeatConfig } from '../config'
import { calculateBackoff } from '../backoff'
import { createPipelineRunStore } from '../pipelineRunStore'
import {
  ACTIVITY_AGGREGATE_WORKER_KEY,
  activityAggregationService,
} from '../../services/ActivityAggregationService'

export interface ActivityAggregateJobData {
  tenant_id: string
  item_id?: string
  workspace_id?: string
  worker_id: string
  activity_run_key?: string
  checkpoint_worker_key?: string
}

export interface ActivityAggregateExecutorResult {
  success: boolean
  aggregated: boolean
  duration_ms: number
  processed_event_count: number
  affected_daily_metric_count: number
  affected_object_count: number
  affected_user_object_count: number
  error?: string
}

export async function executeActivityAggregate(
  job: Job<ActivityAggregateJobData>
): Promise<ActivityAggregateExecutorResult> {
  const startedAt = Date.now()
  const db = getDatabase()
  const config = createHeartbeatConfig(process.env as any)
  const store = createPipelineRunStore(db)

  const tenantId = job.data.tenant_id
  const workspaceId = job.data.workspace_id ?? job.data.item_id
  const workerId = job.data.worker_id
  const workerKey = job.data.checkpoint_worker_key ?? ACTIVITY_AGGREGATE_WORKER_KEY
  const runKey = job.data.activity_run_key ?? String(job.id ?? Date.now())

  if (!workspaceId) {
    throw new Error('Activity aggregate job missing workspace identifier')
  }

  const claimResult = await store.claimActivityAggregate({
    tenant_id: tenantId,
    workspace_id: workspaceId,
    run_key: runKey,
    worker_id: workerId,
    metadata: {
      checkpoint_worker_key: workerKey,
      queue_job_id: job.id ?? null,
    },
  })

  if (!claimResult.claimed && claimResult.reason === 'already_succeeded') {
    return {
      success: true,
      aggregated: true,
      duration_ms: 0,
      processed_event_count: 0,
      affected_daily_metric_count: 0,
      affected_object_count: 0,
      affected_user_object_count: 0,
    }
  }

  const runId = claimResult.run_id
  if (!runId) {
    throw new Error('Failed to claim pipeline run for activity aggregate lane')
  }

  const nextAttempt = claimResult.attempt + 1
  const backoff = calculateBackoff(nextAttempt, config.retryScheduleSeconds, config.maxAttempts)

  if (backoff.isPermanentError) {
    await store.markError(
      runId,
      {
        code: 'MAX_ATTEMPTS_EXCEEDED',
        message: `Exceeded maximum retry attempts (${config.maxAttempts})`,
      },
      { is_permanent: true }
    )

    await activityAggregationService.markCheckpointFailure({
      tenantId,
      workspaceId,
      leaseOwner: workerId,
      workerKey,
      error: {
        code: 'MAX_ATTEMPTS_EXCEEDED',
        message: 'Permanent error after max retry attempts',
      },
    })

    return {
      success: false,
      aggregated: false,
      duration_ms: Date.now() - startedAt,
      processed_event_count: 0,
      affected_daily_metric_count: 0,
      affected_object_count: 0,
      affected_user_object_count: 0,
      error: 'Max retry attempts exceeded',
    }
  }

  try {
    const result = await activityAggregationService.aggregateIncremental({
      tenantId,
      workspaceId,
      leaseOwner: workerId,
      workerKey,
      batchSize: config.batchSizes.activityAggregate,
    })

    await store.markSuccess(runId, Date.now() - startedAt)

    return {
      success: true,
      aggregated: true,
      duration_ms: Date.now() - startedAt,
      processed_event_count: result.processed_event_count,
      affected_daily_metric_count: result.affected_daily_metric_count,
      affected_object_count: result.affected_object_count,
      affected_user_object_count: result.affected_user_object_count,
    }
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error))

    await store.markError(
      runId,
      {
        code: 'ACTIVITY_AGGREGATE_ERROR',
        message: err.message,
      },
      { next_retry_at: backoff.nextRetryAt }
    )

    await activityAggregationService.markCheckpointFailure({
      tenantId,
      workspaceId,
      leaseOwner: workerId,
      workerKey,
      nextRetryAt: backoff.nextRetryAt,
      error: {
        code: 'ACTIVITY_AGGREGATE_ERROR',
        message: err.message,
      },
    })

    return {
      success: false,
      aggregated: false,
      duration_ms: Date.now() - startedAt,
      processed_event_count: 0,
      affected_daily_metric_count: 0,
      affected_object_count: 0,
      affected_user_object_count: 0,
      error: err.message,
    }
  }
}
