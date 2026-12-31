/**
 * Activity aggregate lane.
 *
 * Discovers tenant/workspace pairs with activity_events newer than their
 * aggregation checkpoint and dispatches checkpointed derived-state jobs.
 */

import { createHeartbeatConfig } from '../config'
import { heartbeatJobOptions } from '../jobOptions'
import {
  ACTIVITY_AGGREGATE_WORKER_KEY,
  ActivityAggregationService,
} from '../../services/ActivityAggregationService'
import type {
  ActivityAggregateItem,
  LaneClaimResult,
  LaneDiscoveryResult,
  LaneDispatchResult,
  LaneItem,
  LaneModule,
  LaneModuleOptions,
  LaneExecutorJobData,
} from './types'

export class ActivityAggregateLane implements LaneModule {
  readonly lane = 'activity.aggregate' as const

  async discover(options: LaneModuleOptions): Promise<LaneDiscoveryResult> {
    const config = createHeartbeatConfig(process.env as any)
    if (!config.activityAggregateEnabled) {
      return { items: [], has_more: false }
    }

    const service = new ActivityAggregationService(options.db)
    const rows = await service.discoverPendingWork({
      limit: options.batch_size + 10,
      intervalSeconds: config.activityAggregateIntervalSeconds,
      workerKey: ACTIVITY_AGGREGATE_WORKER_KEY,
    })

    const items: ActivityAggregateItem[] = rows.map((row) => ({
      tenant_id: row.tenant_id,
      id: row.workspace_id,
      lane: this.lane,
      workspace_id: row.workspace_id,
      checkpoint_id: row.checkpoint_id,
      newest_event_created_at: row.newest_event_created_at,
      newest_event_id: row.newest_event_id,
      new_event_count: row.new_event_count,
    }))

    return {
      items: items.slice(0, options.batch_size),
      has_more: items.length > options.batch_size,
    }
  }

  async claim(item: ActivityAggregateItem, options: LaneModuleOptions): Promise<LaneClaimResult> {
    const service = new ActivityAggregationService(options.db)
    const claim = await service.claimCheckpoint({
      tenantId: item.tenant_id,
      workspaceId: item.workspace_id,
      workerId: options.worker_id,
      leaseSeconds: options.lease_duration_seconds,
      workerKey: ACTIVITY_AGGREGATE_WORKER_KEY,
    })

    return {
      claimed: claim.claimed,
      item,
      lease_until: claim.lease_until ?? undefined,
    }
  }

  async dispatch(items: LaneItem[], options: LaneModuleOptions): Promise<LaneDispatchResult> {
    const { queue, worker_id } = options
    const errors: Array<{ item_id: string; error: string }> = []
    let dispatched = 0

    for (const item of items as ActivityAggregateItem[]) {
      try {
        const runKey = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
        const jobData: LaneExecutorJobData = {
          tenant_id: item.tenant_id,
          lane: this.lane,
          item_id: item.workspace_id,
          item_type: 'activity_aggregate',
          workspace_id: item.workspace_id,
          worker_id,
          claimed_at: new Date().toISOString(),
          lease_until: new Date(Date.now() + options.lease_duration_seconds * 1000).toISOString(),
          activity_run_key: runKey,
          checkpoint_worker_key: ACTIVITY_AGGREGATE_WORKER_KEY,
        }

        await queue.add(
          `${this.lane}:${item.workspace_id}`,
          jobData,
          heartbeatJobOptions({
            jobId: `${this.lane}-${item.workspace_id}-${runKey}`,
          })
        )

        dispatched++
      } catch (error) {
        errors.push({
          item_id: item.id,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    return {
      lane: this.lane,
      discovered: items.length,
      claimed: items.length,
      dispatched,
      errors,
    }
  }
}

let activityAggregateLaneInstance: ActivityAggregateLane | null = null

export function getActivityAggregateLane(): ActivityAggregateLane {
  if (!activityAggregateLaneInstance) {
    activityAggregateLaneInstance = new ActivityAggregateLane()
  }
  return activityAggregateLaneInstance
}
