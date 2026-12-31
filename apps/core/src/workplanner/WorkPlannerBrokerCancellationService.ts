import type { Kysely } from 'kysely'

import { getDatabase } from '../config/database'
import { WorkPlannerService } from './WorkPlannerService'

type PlannerCancellation = Pick<WorkPlannerService, 'requestCancellation'>

export interface WorkPlannerBrokerCancellationResult {
  matched_run_count: number
  cancelled_run_count: number
}

/**
 * Propagates one tenant-scoped Broker cancellation into every non-terminal
 * durable child DAG. Broker status remains the user-facing owner; WorkPlanner
 * owns node cancellation and terminalization.
 */
export async function cancelWorkPlannerRunsForBrokerRun(
  input: { tenantId: string; brokerRunId: string },
  db: Kysely<any> = getDatabase() as any,
  planner: PlannerCancellation = new WorkPlannerService(db as any)
): Promise<WorkPlannerBrokerCancellationResult> {
  const rows = await (db as any)
    .selectFrom('workplanner_run')
    .select(['id'])
    .where('tenant_id', '=', input.tenantId)
    .where('parent_broker_run_id', '=', input.brokerRunId)
    .where('status', 'not in', ['completed', 'failed', 'cancelled', 'timed_out'])
    .execute()

  let cancelled = 0
  for (const row of rows) {
    await planner.requestCancellation(input.tenantId, row.id)
    cancelled += 1
  }
  return { matched_run_count: rows.length, cancelled_run_count: cancelled }
}
