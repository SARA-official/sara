import { Kysely, sql } from 'kysely'
import type { Database } from '../../config/database'
import { PREPARATION_LANE_REGISTRY_HASH, resolvePreparationLane } from './PreparationLaneRegistry'

export interface PreparedWorkLaneOperationsSnapshot {
  lane: string
  queued_count: number
  running_count: number
  retry_scheduled_count: number
  completed_count: number
  permanent_error_count: number
  cancelled_count: number
  skipped_count: number
  expired_lease_count: number
  oldest_queue_age_seconds: number
  oldest_interactive_age_seconds: number
  completion_latency_p95_seconds: number | null
  estimated_cost_units: number
  actual_cost_units: number
  stale_requirement_count: number
  retry_classes: Record<string, number>
}

export interface PreparedWorkOperationsSnapshot {
  schema: 'sara.prepared-work.operations.v1'
  registry_hash: string
  generated_at: string
  tenant_scoped: boolean
  lanes: PreparedWorkLaneOperationsSnapshot[]
}

export class PreparedWorkObservabilityService {
  constructor(private readonly db: Kysely<Database>) {}

  async snapshot(
    input: {
      tenantId?: string | null
      lanes?: string[]
      now?: Date
    } = {}
  ): Promise<PreparedWorkOperationsSnapshot> {
    const now = input.now ?? new Date()
    const lanes = [
      ...new Set((input.lanes ?? []).map((lane) => resolvePreparationLane(lane)?.id ?? lane)),
    ]
    const tenantPredicate = input.tenantId
      ? sql`AND job.tenant_id = ${input.tenantId}::uuid`
      : sql``
    const lanePredicate = lanes.length
      ? sql`AND job.lane IN (${sql.join(lanes.map((lane) => sql`${lane}`))})`
      : sql``

    const aggregates = await sql<{
      lane: string
      queued_count: string
      running_count: string
      retry_scheduled_count: string
      completed_count: string
      permanent_error_count: string
      cancelled_count: string
      skipped_count: string
      expired_lease_count: string
      oldest_queue_age_seconds: string
      oldest_interactive_age_seconds: string
      completion_latency_p95_seconds: string | null
      estimated_cost_units: string
      actual_cost_units: string
      stale_requirement_count: string
    }>`
      SELECT
        job.lane,
        count(*) FILTER (WHERE job.status IN ('pending', 'retry_scheduled'))::text
          AS queued_count,
        count(*) FILTER (WHERE job.status = 'running')::text AS running_count,
        count(*) FILTER (WHERE job.status = 'retry_scheduled')::text AS retry_scheduled_count,
        count(*) FILTER (WHERE job.status = 'completed')::text AS completed_count,
        count(*) FILTER (WHERE job.status = 'permanent_error')::text AS permanent_error_count,
        count(*) FILTER (WHERE job.status = 'cancelled')::text AS cancelled_count,
        count(*) FILTER (WHERE job.status = 'skipped')::text AS skipped_count,
        count(*) FILTER (
          WHERE job.status = 'running'
            AND job.lease_until IS NOT NULL
            AND job.lease_until < ${now}
        )::text AS expired_lease_count,
        COALESCE(
          EXTRACT(EPOCH FROM (${now} - MIN(job.created_at) FILTER (
            WHERE job.status IN ('pending', 'retry_scheduled')
          ))),
          0
        )::text AS oldest_queue_age_seconds,
        COALESCE(
          EXTRACT(EPOCH FROM (${now} - MIN(job.created_at) FILTER (
            WHERE job.status IN ('pending', 'retry_scheduled')
              AND job.priority_class IN ('p0', 'p1')
          ))),
          0
        )::text AS oldest_interactive_age_seconds,
        percentile_cont(0.95) WITHIN GROUP (
          ORDER BY EXTRACT(EPOCH FROM (job.updated_at - job.created_at))
        ) FILTER (WHERE job.status = 'completed')::text AS completion_latency_p95_seconds,
        COALESCE(SUM(requirement.estimated_cost_units), 0)::text AS estimated_cost_units,
        COALESCE(SUM(requirement.actual_cost_units), 0)::text AS actual_cost_units,
        count(*) FILTER (
          WHERE requirement.state IN ('stale', 'tombstoned', 'blocked_policy')
        )::text AS stale_requirement_count
      FROM public.prepared_job AS job
      LEFT JOIN public.prepared_object_requirement AS requirement
        ON requirement.tenant_id = job.tenant_id
       AND requirement.id = job.requirement_id
      WHERE job.requirement_id IS NOT NULL
        AND job.lane_registry_hash = ${PREPARATION_LANE_REGISTRY_HASH}
        ${tenantPredicate}
        ${lanePredicate}
      GROUP BY job.lane
      ORDER BY job.lane
    `.execute(this.db)

    const retryRows = await sql<{
      lane: string
      error_class: string
      count: string
    }>`
      SELECT
        job.lane,
        COALESCE(NULLIF(job.error_json->>'class', ''), 'unclassified') AS error_class,
        count(*)::text AS count
      FROM public.prepared_job AS job
      WHERE job.requirement_id IS NOT NULL
        AND job.lane_registry_hash = ${PREPARATION_LANE_REGISTRY_HASH}
        AND job.status IN ('retry_scheduled', 'permanent_error')
        ${tenantPredicate}
        ${lanePredicate}
      GROUP BY job.lane, error_class
      ORDER BY job.lane, error_class
    `.execute(this.db)

    const retryClasses = new Map<string, Record<string, number>>()
    for (const row of retryRows.rows) {
      const laneClasses = retryClasses.get(row.lane) ?? {}
      laneClasses[row.error_class] = Number(row.count)
      retryClasses.set(row.lane, laneClasses)
    }

    return {
      schema: 'sara.prepared-work.operations.v1',
      registry_hash: PREPARATION_LANE_REGISTRY_HASH,
      generated_at: now.toISOString(),
      tenant_scoped: Boolean(input.tenantId),
      lanes: aggregates.rows.map((row) => ({
        lane: row.lane,
        queued_count: Number(row.queued_count),
        running_count: Number(row.running_count),
        retry_scheduled_count: Number(row.retry_scheduled_count),
        completed_count: Number(row.completed_count),
        permanent_error_count: Number(row.permanent_error_count),
        cancelled_count: Number(row.cancelled_count),
        skipped_count: Number(row.skipped_count),
        expired_lease_count: Number(row.expired_lease_count),
        oldest_queue_age_seconds: Math.max(0, Number(row.oldest_queue_age_seconds)),
        oldest_interactive_age_seconds: Math.max(0, Number(row.oldest_interactive_age_seconds)),
        completion_latency_p95_seconds:
          row.completion_latency_p95_seconds == null
            ? null
            : Number(row.completion_latency_p95_seconds),
        estimated_cost_units: Number(row.estimated_cost_units),
        actual_cost_units: Number(row.actual_cost_units),
        stale_requirement_count: Number(row.stale_requirement_count),
        retry_classes: retryClasses.get(row.lane) ?? {},
      })),
    }
  }
}
