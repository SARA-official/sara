import { sql, type Kysely, type Transaction } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { ActivityIntelligenceService } from './ActivityIntelligenceService'
import { ActivityEngagementProjectionService } from './ActivityEngagementProjectionService'

export const ACTIVITY_AGGREGATE_WORKER_KEY = 'activity.aggregate.v1'

interface ActivityAggregateEvent {
  id: string
  tenant_id: string
  workspace_id: string
  user_id: string | null
  object_type: string | null
  object_id: string | null
  timezone: string | null
  metric_date: string
  occurred_at: Date
  received_at: Date
  created_at: Date
}

export interface ActivityAggregateWorkItem {
  tenant_id: string
  workspace_id: string
  checkpoint_id: string | null
  newest_event_created_at: string | null
  newest_event_id: string | null
  new_event_count: number
}

/** Unbounded work inventory query shared with read-only pipeline monitoring. */
export function buildActivityPendingWorkQuery(input: {
  workerKey?: string
  intervalSeconds: number
  oldestOnly?: boolean
}) {
  const workerKey = input.workerKey ?? ACTIVITY_AGGREGATE_WORKER_KEY
  const eligibleEvents = sql<boolean>`(
        c.last_processed_event_created_at IS NULL
        OR e.created_at > c.last_processed_event_created_at
        OR (
          e.created_at = c.last_processed_event_created_at
          AND (c.last_processed_event_id IS NULL OR e.id > c.last_processed_event_id)
        )
      )
      AND (
        c.id IS NULL
        OR c.lease_until IS NULL
        OR c.lease_until < now()
      )
      AND (
        c.id IS NULL
        OR c.next_retry_at IS NULL
        OR c.next_retry_at <= now()
      )
      AND (
        c.id IS NULL
        OR c.last_success_at IS NULL
        OR c.last_success_at <= now() - (${input.intervalSeconds}::integer * interval '1 second')
      )`
  if (input.oldestOnly) {
    // Enumerate every visible scope through its existing index. LIMIT 1 advances to the next
    // distinct pair until exhaustion; it does not cap scopes or pending work. Within each pair
    // only the oldest eligible event is needed for a count of pending scopes and their oldest age.
    return sql<{ tenant_id: string; workspace_id: string; oldest_event_created_at: string }>`
    WITH RECURSIVE event_scopes AS (
     (SELECT tenant_id, workspace_id FROM activity_events
      ORDER BY tenant_id, workspace_id LIMIT 1)
     UNION ALL
     SELECT following.tenant_id, following.workspace_id
     FROM event_scopes prior
     CROSS JOIN LATERAL (
      SELECT tenant_id, workspace_id FROM activity_events
      WHERE (tenant_id, workspace_id) > (prior.tenant_id, prior.workspace_id)
      ORDER BY tenant_id, workspace_id LIMIT 1
     ) following
    )
    SELECT scope.tenant_id, scope.workspace_id, events.oldest_event_created_at
    FROM event_scopes scope
    LEFT JOIN aggregation_checkpoints c
     ON c.tenant_id=scope.tenant_id AND c.workspace_id=scope.workspace_id AND c.worker_key=${workerKey}
    CROSS JOIN LATERAL (
     SELECT e.created_at::text AS oldest_event_created_at
     FROM activity_events e
     WHERE e.tenant_id=scope.tenant_id AND e.workspace_id=scope.workspace_id
     AND e.created_at >= COALESCE(c.last_processed_event_created_at,'-infinity'::timestamptz)
     AND ${eligibleEvents}
     ORDER BY e.created_at,e.id LIMIT 1
    ) events
    ORDER BY events.oldest_event_created_at::timestamptz ASC
    `
  }
  return sql<ActivityAggregateWorkItem & { oldest_event_created_at: string }>`
    SELECT
      e.tenant_id,
      e.workspace_id,
      c.id AS checkpoint_id,
      max(e.created_at)::text AS newest_event_created_at,
      min(e.created_at)::text AS oldest_event_created_at,
      (array_agg(e.id ORDER BY e.created_at DESC, e.id DESC))[1]::text AS newest_event_id,
      count(*)::integer AS new_event_count
    FROM activity_events e
    LEFT JOIN aggregation_checkpoints c
      ON c.tenant_id = e.tenant_id
     AND c.workspace_id = e.workspace_id
     AND c.worker_key = ${workerKey}
    WHERE ${eligibleEvents}
    GROUP BY e.tenant_id, e.workspace_id, c.id
    ORDER BY min(e.created_at) ASC
  `
}

export interface ActivityAggregateResult {
  tenant_id: string
  workspace_id: string
  processed_event_count: number
  affected_daily_metric_count: number
  affected_object_count: number
  affected_user_object_count: number
  late_event_count: number
  latest_event_occurred_at: string | null
  latest_event_received_at: string | null
  max_ingestion_lag_ms: number | null
  last_processed_event_created_at: string | null
  last_processed_event_id: string | null
  has_more: boolean
}

export class ActivityAggregationLeaseLostError extends Error {
  constructor() {
    super('Activity aggregation checkpoint lease is no longer owned by this worker')
    this.name = 'ActivityAggregationLeaseLostError'
  }
}

function jsonb(value: unknown) {
  return sql`CAST(${JSON.stringify(value ?? {})} AS jsonb)`
}

function metadataDate(metadata: Record<string, unknown> | null | undefined, key: string) {
  const value = metadata?.[key]
  if (typeof value !== 'string') return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function metadataNonNegativeNumber(
  metadata: Record<string, unknown> | null | undefined,
  key: string
) {
  const value = metadata?.[key]
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function laterDate(left: Date | null, right: Date | null): Date | null {
  if (!left) return right
  if (!right) return left
  return left.getTime() >= right.getTime() ? left : right
}

export class ActivityAggregationService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async discoverPendingWork(input: {
    workerKey?: string
    limit: number
    intervalSeconds: number
  }): Promise<ActivityAggregateWorkItem[]> {
    const workerKey = input.workerKey ?? ACTIVITY_AGGREGATE_WORKER_KEY
    const query = buildActivityPendingWorkQuery({ workerKey, intervalSeconds: input.intervalSeconds })
    const result = await sql<ActivityAggregateWorkItem & { oldest_event_created_at: string }>`
      ${query} LIMIT ${input.limit}
    `.execute(this.db)

    return result.rows.map((row) => ({
      tenant_id: row.tenant_id,
      workspace_id: row.workspace_id,
      checkpoint_id: row.checkpoint_id,
      newest_event_created_at: row.newest_event_created_at,
      newest_event_id: row.newest_event_id,
      new_event_count: Number(row.new_event_count ?? 0),
    }))
  }

  async claimCheckpoint(input: {
    tenantId: string
    workspaceId: string
    workerId: string
    leaseSeconds: number
    workerKey?: string
  }) {
    const workerKey = input.workerKey ?? ACTIVITY_AGGREGATE_WORKER_KEY

    await this.db
      .insertInto('aggregation_checkpoints')
      .values({
        tenant_id: input.tenantId,
        workspace_id: input.workspaceId,
        worker_key: workerKey,
        metadata: {},
      } as any)
      .onConflict((oc) => oc.columns(['tenant_id', 'workspace_id', 'worker_key']).doNothing())
      .execute()

    const result = await sql<{
      id: string
      lease_until: Date
    }>`
      UPDATE aggregation_checkpoints
      SET
        lease_owner = ${input.workerId},
        lease_until = now() + (${input.leaseSeconds}::integer * interval '1 second'),
        state = 'running',
        attempt = attempt + 1,
        next_retry_at = NULL,
        updated_at = now()
      WHERE tenant_id = ${input.tenantId}
        AND workspace_id = ${input.workspaceId}
        AND worker_key = ${workerKey}
        AND (
          lease_until IS NULL
          OR lease_until < now()
          OR lease_owner = ${input.workerId}
        )
        AND (
          next_retry_at IS NULL
          OR next_retry_at <= now()
        )
      RETURNING id, lease_until
    `.execute(this.db)

    const row = result.rows[0]
    return {
      claimed: Boolean(row),
      checkpoint_id: row?.id ?? null,
      lease_until: row?.lease_until ?? null,
    }
  }

  async aggregateIncremental(input: {
    tenantId: string
    workspaceId: string
    leaseOwner: string
    workerKey?: string
    batchSize: number
  }): Promise<ActivityAggregateResult> {
    return this.db
      .transaction()
      .execute((trx) => this.aggregateIncrementalInTransaction(input, trx))
  }

  private async aggregateIncrementalInTransaction(
    input: {
      tenantId: string
      workspaceId: string
      leaseOwner: string
      workerKey?: string
      batchSize: number
    },
    trx: Transaction<Database>
  ): Promise<ActivityAggregateResult> {
    const workerKey = input.workerKey ?? ACTIVITY_AGGREGATE_WORKER_KEY
    const checkpoint = await trx
      .selectFrom('aggregation_checkpoints')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('workspace_id', '=', input.workspaceId)
      .where('worker_key', '=', workerKey)
      .forUpdate()
      .executeTakeFirst()

    if (
      !checkpoint ||
      checkpoint.lease_owner !== input.leaseOwner ||
      !checkpoint.lease_until ||
      checkpoint.lease_until <= new Date()
    ) {
      throw new ActivityAggregationLeaseLostError()
    }

    const intelligence = new ActivityIntelligenceService(trx)
    const engagementProjection = new ActivityEngagementProjectionService(trx)

    const events = await sql<ActivityAggregateEvent>`
      SELECT
        id,
        tenant_id,
        workspace_id,
        user_id,
        object_type,
        object_id,
        timezone,
        (
          occurred_at AT TIME ZONE coalesce(nullif(timezone, ''), 'UTC')
        )::date::text AS metric_date,
        occurred_at,
        received_at,
        created_at
      FROM activity_events
      WHERE tenant_id = ${input.tenantId}
        AND workspace_id = ${input.workspaceId}
        AND (
          ${checkpoint?.last_processed_event_created_at ?? null}::timestamptz IS NULL
          OR created_at > ${checkpoint?.last_processed_event_created_at ?? null}::timestamptz
          OR (
            created_at = ${checkpoint?.last_processed_event_created_at ?? null}::timestamptz
            AND (
              ${checkpoint?.last_processed_event_id ?? null}::uuid IS NULL
              OR id > ${checkpoint?.last_processed_event_id ?? null}::uuid
            )
          )
        )
      ORDER BY created_at ASC, id ASC
      LIMIT ${input.batchSize}
    `.execute(trx)

    if (events.rows.length === 0) {
      const latestEventOccurredAt = metadataDate(checkpoint?.metadata, 'latest_event_occurred_at')
      const latestEventReceivedAt = metadataDate(checkpoint?.metadata, 'latest_event_received_at')
      const maxIngestionLagMs = metadataNonNegativeNumber(
        checkpoint?.metadata,
        'max_ingestion_lag_ms'
      )
      await this.markCheckpointSuccess(
        {
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          leaseOwner: input.leaseOwner,
          workerKey,
          metadata: {
            processed_event_count: 0,
            reason: 'no_new_events',
          },
        },
        trx
      )

      return {
        tenant_id: input.tenantId,
        workspace_id: input.workspaceId,
        processed_event_count: 0,
        affected_daily_metric_count: 0,
        affected_object_count: 0,
        affected_user_object_count: 0,
        late_event_count: 0,
        latest_event_occurred_at: latestEventOccurredAt?.toISOString() ?? null,
        latest_event_received_at: latestEventReceivedAt?.toISOString() ?? null,
        max_ingestion_lag_ms: maxIngestionLagMs,
        last_processed_event_created_at:
          checkpoint?.last_processed_event_created_at?.toISOString() ?? null,
        last_processed_event_id: checkpoint?.last_processed_event_id ?? null,
        has_more: false,
      }
    }

    const affectedDailyMetrics = new Map<
      string,
      { userId: string; metricDate: string; from: Date; to: Date }
    >()
    const affectedObjects = new Map<string, { objectType: string; objectId: string }>()
    const affectedUserObjects = new Map<
      string,
      { userId: string; objectType: string; objectId: string }
    >()
    const priorLatestEventOccurredAt = metadataDate(
      checkpoint?.metadata,
      'latest_event_occurred_at'
    )
    const priorLatestEventReceivedAt = metadataDate(
      checkpoint?.metadata,
      'latest_event_received_at'
    )
    const priorMaxIngestionLagMs = metadataNonNegativeNumber(
      checkpoint?.metadata,
      'max_ingestion_lag_ms'
    )
    const priorLateEventCount =
      metadataNonNegativeNumber(checkpoint?.metadata, 'late_event_count') ?? 0
    let occurredAtHighWater = priorLatestEventOccurredAt
    let batchLatestEventReceivedAt: Date | null = null
    let batchMaxIngestionLagMs = 0
    let lateEventCount = 0

    for (const event of events.rows) {
      batchLatestEventReceivedAt = laterDate(batchLatestEventReceivedAt, event.received_at)
      batchMaxIngestionLagMs = Math.max(
        batchMaxIngestionLagMs,
        Math.max(0, event.received_at.getTime() - event.occurred_at.getTime())
      )
      if (occurredAtHighWater && event.occurred_at.getTime() < occurredAtHighWater.getTime()) {
        lateEventCount += 1
      }
      occurredAtHighWater = laterDate(occurredAtHighWater, event.occurred_at)

      if (event.user_id) {
        const key = `${event.user_id}:${event.metric_date}`
        affectedDailyMetrics.set(key, {
          userId: event.user_id,
          metricDate: event.metric_date,
          from: new Date(event.occurred_at.getTime() - 36 * 60 * 60 * 1000),
          to: new Date(event.occurred_at.getTime() + 36 * 60 * 60 * 1000),
        })
      }

      if (event.object_type && event.object_id) {
        affectedObjects.set(`${event.object_type}:${event.object_id}`, {
          objectType: event.object_type,
          objectId: event.object_id,
        })
        if (event.user_id) {
          affectedUserObjects.set(`${event.user_id}:${event.object_type}:${event.object_id}`, {
            userId: event.user_id,
            objectType: event.object_type,
            objectId: event.object_id,
          })
        }
      }
    }

    for (const metric of affectedDailyMetrics.values()) {
      await intelligence.recalculateDailyMetrics({
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        userId: metric.userId,
        from: metric.from,
        to: metric.to,
        metricDate: metric.metricDate,
      })
    }

    for (const object of affectedObjects.values()) {
      await intelligence.recalculateObjectProfile({
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        objectType: object.objectType,
        objectId: object.objectId,
      })
    }

    for (const object of affectedUserObjects.values()) {
      await engagementProjection.recalculateUserObjectEngagement({
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        userId: object.userId,
        objectType: object.objectType,
        objectId: object.objectId,
      })
    }

    const last = events.rows[events.rows.length - 1]
    const latestEventOccurredAt = occurredAtHighWater
    const latestEventReceivedAt = laterDate(priorLatestEventReceivedAt, batchLatestEventReceivedAt)
    const maxIngestionLagMs = Math.max(priorMaxIngestionLagMs ?? 0, batchMaxIngestionLagMs)
    await this.markCheckpointSuccess(
      {
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        leaseOwner: input.leaseOwner,
        workerKey,
        lastProcessedEventCreatedAt: last.created_at,
        lastProcessedEventId: last.id,
        metadata: {
          processed_event_count: events.rows.length,
          affected_daily_metric_count: affectedDailyMetrics.size,
          affected_object_count: affectedObjects.size,
          affected_user_object_count: affectedUserObjects.size,
          late_event_count: priorLateEventCount + lateEventCount,
          last_batch_late_event_count: lateEventCount,
          latest_event_occurred_at: latestEventOccurredAt?.toISOString() ?? null,
          latest_event_received_at: latestEventReceivedAt?.toISOString() ?? null,
          max_ingestion_lag_ms: maxIngestionLagMs,
          last_batch_max_ingestion_lag_ms: batchMaxIngestionLagMs,
        },
      },
      trx
    )

    return {
      tenant_id: input.tenantId,
      workspace_id: input.workspaceId,
      processed_event_count: events.rows.length,
      affected_daily_metric_count: affectedDailyMetrics.size,
      affected_object_count: affectedObjects.size,
      affected_user_object_count: affectedUserObjects.size,
      late_event_count: lateEventCount,
      latest_event_occurred_at: latestEventOccurredAt?.toISOString() ?? null,
      latest_event_received_at: latestEventReceivedAt?.toISOString() ?? null,
      max_ingestion_lag_ms: maxIngestionLagMs,
      last_processed_event_created_at: last.created_at.toISOString(),
      last_processed_event_id: last.id,
      has_more: events.rows.length >= input.batchSize,
    }
  }

  async markCheckpointSuccess(
    input: {
      tenantId: string
      workspaceId: string
      leaseOwner: string
      workerKey?: string
      lastProcessedEventCreatedAt?: Date | null
      lastProcessedEventId?: string | null
      metadata?: Record<string, unknown>
    },
    executor: Kysely<Database> = this.db
  ) {
    const workerKey = input.workerKey ?? ACTIVITY_AGGREGATE_WORKER_KEY
    const nextCreatedAt = input.lastProcessedEventCreatedAt ?? null
    const nextEventId = input.lastProcessedEventId ?? null
    const result = await sql<{ id: string }>`
      UPDATE aggregation_checkpoints
      SET
        last_processed_event_created_at = CASE
          WHEN ${nextCreatedAt}::timestamptz IS NULL OR ${nextEventId}::uuid IS NULL
            THEN last_processed_event_created_at
          WHEN last_processed_event_created_at IS NULL
            OR (
              ${nextCreatedAt}::timestamptz,
              ${nextEventId}::uuid
            ) > (
              last_processed_event_created_at,
              coalesce(last_processed_event_id, '00000000-0000-0000-0000-000000000000'::uuid)
            )
            THEN ${nextCreatedAt}::timestamptz
          ELSE last_processed_event_created_at
        END,
        last_processed_event_id = CASE
          WHEN ${nextCreatedAt}::timestamptz IS NULL OR ${nextEventId}::uuid IS NULL
            THEN last_processed_event_id
          WHEN last_processed_event_created_at IS NULL
            OR (
              ${nextCreatedAt}::timestamptz,
              ${nextEventId}::uuid
            ) > (
              last_processed_event_created_at,
              coalesce(last_processed_event_id, '00000000-0000-0000-0000-000000000000'::uuid)
            )
            THEN ${nextEventId}::uuid
          ELSE last_processed_event_id
        END,
        lease_owner = NULL,
        lease_until = NULL,
        state = 'idle',
        attempt = 0,
        next_retry_at = NULL,
        last_error = NULL,
        last_success_at = now(),
        metadata = metadata || ${jsonb(input.metadata ?? {})},
        updated_at = now()
      WHERE tenant_id = ${input.tenantId}
        AND workspace_id = ${input.workspaceId}
        AND worker_key = ${workerKey}
        AND lease_owner = ${input.leaseOwner}
        AND lease_until IS NOT NULL
        AND lease_until > now()
      RETURNING id
    `.execute(executor)

    if (!result.rows[0]) throw new ActivityAggregationLeaseLostError()
  }

  async markCheckpointFailure(input: {
    tenantId: string
    workspaceId: string
    leaseOwner: string
    workerKey?: string
    nextRetryAt?: Date | null
    error: Record<string, unknown>
  }) {
    const workerKey = input.workerKey ?? ACTIVITY_AGGREGATE_WORKER_KEY
    const result = await sql<{ id: string }>`
      UPDATE aggregation_checkpoints
      SET
        lease_owner = NULL,
        lease_until = NULL,
        state = 'error',
        next_retry_at = ${input.nextRetryAt ?? null}::timestamptz,
        last_error = ${jsonb(input.error)},
        updated_at = now()
      WHERE tenant_id = ${input.tenantId}
        AND workspace_id = ${input.workspaceId}
        AND worker_key = ${workerKey}
        AND lease_owner = ${input.leaseOwner}
        AND lease_until IS NOT NULL
        AND lease_until > now()
      RETURNING id
    `.execute(this.db)

    return Boolean(result.rows[0])
  }
}

export const activityAggregationService = new ActivityAggregationService()
