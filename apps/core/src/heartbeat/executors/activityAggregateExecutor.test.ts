import type { Job } from 'bullmq'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const database = vi.hoisted(() => ({}))
const claimActivityAggregate = vi.hoisted(() => vi.fn())
const markSuccess = vi.hoisted(() => vi.fn())
const markError = vi.hoisted(() => vi.fn())
const aggregateIncremental = vi.hoisted(() => vi.fn())
const markCheckpointFailure = vi.hoisted(() => vi.fn())

vi.mock('../../config/database', () => ({
  getDatabase: () => database,
}))

vi.mock('../config', () => ({
  createHeartbeatConfig: () => ({
    retryScheduleSeconds: [1, 5, 30],
    maxAttempts: 3,
    batchSizes: { activityAggregate: 25 },
  }),
}))

vi.mock('../backoff', () => ({
  calculateBackoff: () => ({
    isPermanentError: false,
    nextRetryAt: new Date('2026-09-20T12:00:00.000Z'),
  }),
}))

vi.mock('../pipelineRunStore', () => ({
  createPipelineRunStore: () => ({
    claimActivityAggregate,
    markSuccess,
    markError,
  }),
}))

vi.mock('../../services/ActivityAggregationService', () => ({
  ACTIVITY_AGGREGATE_WORKER_KEY: 'activity.aggregate.v1',
  activityAggregationService: {
    aggregateIncremental,
    markCheckpointFailure,
  },
}))

import {
  executeActivityAggregate,
  type ActivityAggregateJobData,
} from './activityAggregateExecutor'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222'
const WORKER_ID = 'activity-worker-1'

function job(): Job<ActivityAggregateJobData> {
  return {
    id: 'activity-job-1',
    data: {
      tenant_id: TENANT_ID,
      workspace_id: WORKSPACE_ID,
      worker_id: WORKER_ID,
      activity_run_key: 'activity-run-1',
      checkpoint_worker_key: 'activity.aggregate.v1',
    },
  } as Job<ActivityAggregateJobData>
}

describe('activity aggregate executor checkpoint lease fencing', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    claimActivityAggregate.mockResolvedValue({
      claimed: true,
      run_id: '33333333-3333-4333-8333-333333333333',
      attempt: 0,
    })
    aggregateIncremental.mockResolvedValue({
      processed_event_count: 2,
      affected_daily_metric_count: 1,
      affected_object_count: 1,
      affected_user_object_count: 1,
    })
    markSuccess.mockResolvedValue(true)
    markError.mockResolvedValue(true)
    markCheckpointFailure.mockResolvedValue(true)
  })

  it('carries the claimed checkpoint owner into aggregation', async () => {
    await expect(executeActivityAggregate(job())).resolves.toMatchObject({
      success: true,
      aggregated: true,
      processed_event_count: 2,
    })

    expect(aggregateIncremental).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      workspaceId: WORKSPACE_ID,
      leaseOwner: WORKER_ID,
      workerKey: 'activity.aggregate.v1',
      batchSize: 25,
    })
  })

  it('uses the same lease owner when recording an aggregation failure', async () => {
    aggregateIncremental.mockRejectedValueOnce(new Error('checkpoint lease lost'))

    await expect(executeActivityAggregate(job())).resolves.toMatchObject({
      success: false,
      aggregated: false,
      error: 'checkpoint lease lost',
    })

    expect(markCheckpointFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        workspaceId: WORKSPACE_ID,
        leaseOwner: WORKER_ID,
        workerKey: 'activity.aggregate.v1',
      })
    )
  })
})
