import type { Kysely } from 'kysely'

import type { WorkPlannerService } from './WorkPlannerService'
import { classifyWorkPlannerRuntimeHealth } from './WorkPlannerRuntimeHealth'

export const WORKPLANNER_RECOVERY_SCAN_LIMIT = 32

type WorkPlannerRecoveryService = Pick<WorkPlannerService, 'recoverExpiredLeases'>

function boundedRecoveryLimit(value: number | undefined): number {
  if (!Number.isFinite(value)) return WORKPLANNER_RECOVERY_SCAN_LIMIT
  return Math.min(Math.max(Math.floor(value as number), 1), WORKPLANNER_RECOVERY_SCAN_LIMIT)
}

export function recoverWorkPlannerLeasesForInvocation(
  service: WorkPlannerRecoveryService,
  input: {
    tenantId: string
    workerId: string
    limit?: number
  }
) {
  if (!input.tenantId.trim()) {
    throw new Error('WorkPlanner lease recovery requires a tenant id.')
  }
  return service.recoverExpiredLeases({
    tenantId: input.tenantId,
    workerId: input.workerId,
    limit: boundedRecoveryLimit(input.limit),
  })
}

export async function inspectWorkPlannerRuntimeHealthForInvocation(
  service: WorkPlannerRecoveryService,
  db: Kysely<any>,
  input: {
    tenantId: string
    limit?: number
    now?: Date
  }
): Promise<{ inspected_run_count: number; semantic_stall_count: number }> {
  void service
  if (!input.tenantId.trim()) {
    throw new Error('WorkPlanner runtime health inspection requires a tenant id.')
  }
  const now = input.now ?? new Date()
  const rows = await (db as any)
    .selectFrom('workplanner_run')
    .select([
      'id',
      'status',
      'updated_at',
      'semantic_progress_at',
      'lease_owner',
      'lease_until',
      'started_at',
      'created_at',
    ])
    .where('tenant_id', '=', input.tenantId)
    .where('status', 'in', [
      'queued',
      'planning',
      'running',
      'waiting_for_background',
      'waiting_for_user',
      'cancel_requested',
    ])
    .orderBy('updated_at', 'asc')
    .limit(boundedRecoveryLimit(input.limit))
    .execute()

  let semanticStallCount = 0
  for (const row of rows) {
    const health = classifyWorkPlannerRuntimeHealth({ ...row, now })
    if (health.semantic_progress.state !== 'stale') continue
    semanticStallCount += 1
    const latest = await (db as any)
      .selectFrom('workplanner_event')
      .select(['created_at'])
      .where('tenant_id', '=', input.tenantId)
      .where('run_id', '=', row.id)
      .where('event_type', '=', 'workplanner.semantic_progress.stale')
      .orderBy('created_at', 'desc')
      .executeTakeFirst()
    const baselineAt = health.semantic_progress.baseline_at
      ? new Date(health.semantic_progress.baseline_at)
      : null
    if (latest?.created_at && (!baselineAt || latest.created_at >= baselineAt)) continue

    await db
      .insertInto('workplanner_event')
      .values({
        tenant_id: input.tenantId,
        run_id: row.id,
        node_id: null,
        category: 'diagnostic',
        event_type: 'workplanner.semantic_progress.stale',
        status: 'stale',
        safe_detail_json: {
          technical_liveness: health.technical_liveness.state,
          semantic_progress: health.semantic_progress.state,
          semantic_age_ms: health.semantic_progress.age_ms,
          recovery_recommendations: health.recovery_recommendations.map((item) => item.code),
        },
        coverage_json: {},
      })
      .execute()
  }
  return { inspected_run_count: rows.length, semantic_stall_count: semanticStallCount }
}
