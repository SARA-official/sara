import { sql, type Kysely, type Transaction } from 'kysely'
import { getDatabase, type Database } from '../config/database'

type DbExecutor = Kysely<Database> | Transaction<Database>

export interface UserObjectEngagementKey {
  tenantId: string
  workspaceId: string
  userId: string
  objectType: string
  objectId: string
}

/**
 * Rebuildable per-user destination engagement projection.
 *
 * activity_events remains authoritative. Both synchronous ingestion and the
 * activity.aggregate reconciler call this same ledger-derived projection.
 */
export class ActivityEngagementProjectionService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async recalculateUserObjectEngagement(
    input: UserObjectEngagementKey,
    executor: DbExecutor = this.db
  ): Promise<void> {
    await sql`
      WITH lifecycle_events AS (
        SELECT *
        FROM activity_events
        WHERE tenant_id = ${input.tenantId}
          AND workspace_id = ${input.workspaceId}
          AND user_id = ${input.userId}
          AND object_type = ${input.objectType}
          AND object_id = ${input.objectId}
          AND event_type IN (
            ${`${input.objectType}.opened`},
            ${`${input.objectType}.closed`}
          )
      ),
      summary AS (
        SELECT
          tenant_id,
          workspace_id,
          user_id,
          object_type,
          object_id,
          (array_agg(object_title ORDER BY occurred_at DESC)
            FILTER (WHERE object_title IS NOT NULL))[1] AS object_title,
          (array_agg(destination_href ORDER BY occurred_at DESC)
            FILTER (WHERE destination_href IS NOT NULL))[1] AS destination_href,
          min(occurred_at) FILTER (WHERE event_type = ${`${input.objectType}.opened`}) AS first_opened_at,
          max(occurred_at) FILTER (WHERE event_type = ${`${input.objectType}.opened`}) AS last_opened_at,
          max(occurred_at) FILTER (WHERE event_type = ${`${input.objectType}.closed`}) AS last_closed_at,
          count(*) FILTER (WHERE event_type = ${`${input.objectType}.opened`})::integer AS open_count,
          count(DISTINCT session_id) FILTER (
            WHERE event_type = ${`${input.objectType}.opened`} AND session_id IS NOT NULL
          )::integer AS session_count,
          coalesce(sum(duration_ms) FILTER (
            WHERE event_type = ${`${input.objectType}.closed`}
          ), 0)::bigint AS total_view_duration_ms,
          coalesce(sum((metadata->>'active_duration_ms')::bigint) FILTER (
            WHERE event_type = ${`${input.objectType}.closed`}
              AND metadata->>'active_duration_ms' ~ '^[0-9]+$'
          ), 0)::bigint AS total_active_duration_ms,
          coalesce(sum((metadata->>'idle_duration_ms')::bigint) FILTER (
            WHERE event_type = ${`${input.objectType}.closed`}
              AND metadata->>'idle_duration_ms' ~ '^[0-9]+$'
          ), 0)::bigint AS total_idle_duration_ms,
          (array_agg(duration_ms ORDER BY occurred_at DESC)
            FILTER (WHERE event_type = ${`${input.objectType}.closed`}))[1] AS last_view_duration_ms,
          (array_agg((metadata->>'active_duration_ms')::bigint ORDER BY occurred_at DESC)
            FILTER (
              WHERE event_type = ${`${input.objectType}.closed`}
                AND metadata->>'active_duration_ms' ~ '^[0-9]+$'
            ))[1] AS last_active_duration_ms,
          (array_agg((metadata->>'idle_duration_ms')::bigint ORDER BY occurred_at DESC)
            FILTER (
              WHERE event_type = ${`${input.objectType}.closed`}
                AND metadata->>'idle_duration_ms' ~ '^[0-9]+$'
            ))[1] AS last_idle_duration_ms,
          (array_agg(surface ORDER BY occurred_at DESC)
            FILTER (WHERE surface IS NOT NULL))[1] AS last_surface,
          (array_agg(visit_id ORDER BY occurred_at DESC)
            FILTER (WHERE visit_id IS NOT NULL))[1] AS last_visit_id,
          (array_agg(hat_id ORDER BY occurred_at DESC)
            FILTER (WHERE hat_id IS NOT NULL))[1] AS last_hat_id
        FROM lifecycle_events
        GROUP BY tenant_id, workspace_id, user_id, object_type, object_id
      )
      INSERT INTO user_object_engagement (
        tenant_id,
        workspace_id,
        user_id,
        object_type,
        object_id,
        object_title,
        destination_href,
        first_opened_at,
        last_opened_at,
        last_closed_at,
        open_count,
        session_count,
        total_view_duration_ms,
        total_active_duration_ms,
        total_idle_duration_ms,
        last_view_duration_ms,
        last_active_duration_ms,
        last_idle_duration_ms,
        last_surface,
        last_visit_id,
        last_hat_id,
        calculated_at,
        updated_at
      )
      SELECT
        tenant_id,
        workspace_id,
        user_id,
        object_type,
        object_id,
        object_title,
        destination_href,
        first_opened_at,
        last_opened_at,
        last_closed_at,
        open_count,
        session_count,
        total_view_duration_ms,
        total_active_duration_ms,
        total_idle_duration_ms,
        last_view_duration_ms,
        last_active_duration_ms,
        last_idle_duration_ms,
        last_surface,
        last_visit_id,
        last_hat_id,
        now(),
        now()
      FROM summary
      WHERE open_count > 0
      ON CONFLICT (tenant_id, workspace_id, user_id, object_type, object_id)
      DO UPDATE SET
        object_title = EXCLUDED.object_title,
        destination_href = EXCLUDED.destination_href,
        first_opened_at = EXCLUDED.first_opened_at,
        last_opened_at = EXCLUDED.last_opened_at,
        last_closed_at = EXCLUDED.last_closed_at,
        open_count = EXCLUDED.open_count,
        session_count = EXCLUDED.session_count,
        total_view_duration_ms = EXCLUDED.total_view_duration_ms,
        total_active_duration_ms = EXCLUDED.total_active_duration_ms,
        total_idle_duration_ms = EXCLUDED.total_idle_duration_ms,
        last_view_duration_ms = EXCLUDED.last_view_duration_ms,
        last_active_duration_ms = EXCLUDED.last_active_duration_ms,
        last_idle_duration_ms = EXCLUDED.last_idle_duration_ms,
        last_surface = EXCLUDED.last_surface,
        last_visit_id = EXCLUDED.last_visit_id,
        last_hat_id = EXCLUDED.last_hat_id,
        calculated_at = now(),
        updated_at = now()
    `.execute(executor)
  }
}

export const activityEngagementProjectionService = new ActivityEngagementProjectionService()
