import { notInProjectInbox } from './work/orderRules'
import { randomUUID } from 'node:crypto'

import { sql, type Kysely } from 'kysely'
import {
  CompanyPulseResponseSchema,
  ACTIVITY_DESTINATION_TYPES,
  isActivityDestinationType,
  type ActivityDestinationType,
  type CompanyPulseResponse,
} from '@sara/contracts'
import { getDatabase, type Database } from '../config/database'
import { TASK_OPEN_STATUSES } from '../config/workspaceTaskReadLimits'
import {
  ActivityDestinationResolver,
  destinationHref,
  openedActivityTitles,
  type ResolvedActivityDestination,
} from './ActivityDestinationResolver'
import { activityEventService, type ActivityEventService } from './ActivityEventService'
import { TaskSupportService } from './TaskSupportService'

function jsonb(value: unknown) {
  return sql`CAST(${JSON.stringify(value ?? {})} AS jsonb)`
}

const SCORE_VERSION = 'v1_rule_based'
const COMPANY_PULSE_MAX_LINKS = 10
const COMPANY_PULSE_FRESH_SECONDS = 24 * 60 * 60
const ACTIVITY_AGGREGATE_WORKER_KEY = 'activity.aggregate.v1'

function recordedCloseDurationCoverage(
  basis: 'recorded_surface_closes' | 'recorded_destination_closes',
  recorded: unknown,
  instrumented: unknown,
  active: unknown,
  idle: unknown
) {
  const recordedCount = Number(recorded)
  const instrumentedCount = Number(instrumented)
  const countsKnown =
    recorded !== null &&
    recorded !== undefined &&
    instrumented !== null &&
    instrumented !== undefined &&
    Number.isSafeInteger(recordedCount) &&
    Number.isSafeInteger(instrumentedCount) &&
    recordedCount >= 0 &&
    instrumentedCount >= 0 &&
    instrumentedCount <= recordedCount
  const activeMs = Number(active)
  const idleMs = Number(idle)
  const measured =
    countsKnown &&
    instrumentedCount > 0 &&
    active !== null &&
    active !== undefined &&
    idle !== null &&
    idle !== undefined &&
    Number.isSafeInteger(activeMs) &&
    Number.isSafeInteger(idleMs) &&
    activeMs >= 0 &&
    idleMs >= 0
  return {
    state: !measured
      ? ('unavailable' as const)
      : instrumentedCount === recordedCount
        ? ('complete' as const)
        : ('partial' as const),
    basis,
    recorded_close_count: countsKnown ? recordedCount : null,
    instrumented_close_count: countsKnown ? instrumentedCount : null,
    active_duration_ms: measured ? activeMs : null,
    idle_duration_ms: measured ? idleMs : null,
  }
}

function hasRecordedCloseDurationPair(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== 'object') return false
  const values = metadata as Record<string, unknown>
  return ['active_duration_ms', 'idle_duration_ms'].every((key) => {
    const value = values[key]
    return (
      (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) ||
      (typeof value === 'string' && /^[0-9]+$/.test(value))
    )
  })
}

interface ActivityIntelligenceServiceOptions {
  clock?: () => Date
  destinationResolver?: Pick<ActivityDestinationResolver, 'resolve'>
  activityEventService?: Pick<ActivityEventService, 'getQualitySummary'>
  taskSupportService?: Pick<TaskSupportService, 'getSupportOverview'>
}

export class ActivityIntelligenceService {
  private readonly destinationResolver: Pick<ActivityDestinationResolver, 'resolve'>
  private readonly activityEventService: Pick<ActivityEventService, 'getQualitySummary'>
  private readonly taskSupportService: Pick<TaskSupportService, 'getSupportOverview'>
  private readonly clock: () => Date

  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    options: ActivityIntelligenceServiceOptions = {}
  ) {
    this.destinationResolver = options.destinationResolver ?? new ActivityDestinationResolver(db)
    this.activityEventService = options.activityEventService ?? activityEventService
    this.taskSupportService = options.taskSupportService ?? new TaskSupportService(db)
    this.clock = options.clock ?? (() => new Date())
  }

  async recalculateDailyMetrics(input: {
    tenantId: string
    workspaceId?: string
    userId: string
    from: Date
    to: Date
    timezone?: string
    metricDate?: string
  }) {
    await sql`
      WITH dated_events AS (
        SELECT
          *,
          coalesce(nullif(timezone, ''), nullif(${input.timezone ?? null}, ''), 'UTC')
            AS effective_timezone,
          (
            occurred_at AT TIME ZONE
              coalesce(nullif(timezone, ''), nullif(${input.timezone ?? null}, ''), 'UTC')
          )::date AS metric_date
        FROM activity_events
        WHERE tenant_id = ${input.tenantId}
          AND (${input.workspaceId ?? null}::uuid IS NULL OR workspace_id = ${input.workspaceId ?? null}::uuid)
          AND user_id = ${input.userId}
          AND occurred_at >= ${input.from}
          AND occurred_at <= ${input.to}
      ),
      scoped_events AS (
        SELECT *
        FROM dated_events
        WHERE ${input.metricDate ?? null}::date IS NULL
          OR metric_date = ${input.metricDate ?? null}::date
      )
      INSERT INTO daily_user_metrics (
        tenant_id,
        workspace_id,
        user_id,
        hat_id,
        metric_date,
        timezone,
        first_active_at,
        last_active_at,
        session_count,
        total_duration_ms,
        total_active_ms,
        total_idle_ms,
        surfaces_opened_count,
        unique_surfaces_count,
        unique_objects_touched_count,
        todo_captured_count,
        todo_converted_count,
        todo_ignored_count,
        task_created_count,
        task_started_count,
        task_completed_count,
        task_postponed_count,
        task_blocked_count,
        task_unblocked_count,
        task_reopened_count,
        sprint_started_count,
        sprint_completed_count,
        sprint_abandoned_count,
        sprint_total_planned_minutes,
        sprint_total_actual_ms,
        sara_suggestion_generated_count,
        sara_suggestion_accepted_count,
        sara_suggestion_rejected_count,
        sara_suggestion_ignored_count,
        permission_requested_count,
        permission_approved_count,
        permission_denied_count,
        tool_execution_started_count,
        tool_execution_completed_count,
        tool_execution_failed_count,
        metadata,
        calculated_at,
        updated_at
      )
      SELECT
        tenant_id,
        workspace_id,
        user_id,
        NULL::uuid AS hat_id,
        metric_date,
        (array_agg(effective_timezone ORDER BY occurred_at DESC))[1] AS timezone,
        min(occurred_at) AS first_active_at,
        max(occurred_at) AS last_active_at,
        count(DISTINCT session_id) FILTER (WHERE event_type = 'session.started')::integer AS session_count,
        coalesce(sum(duration_ms) FILTER (WHERE event_type = 'surface.closed'), 0)::bigint
          AS total_duration_ms,
        coalesce(sum((metadata->>'active_duration_ms')::bigint) FILTER (
          WHERE event_type = 'surface.closed'
            AND metadata->>'active_duration_ms' ~ '^[0-9]+$'
            AND metadata->>'idle_duration_ms' ~ '^[0-9]+$'
        ), 0)::bigint AS total_active_ms,
        coalesce(sum((metadata->>'idle_duration_ms')::bigint) FILTER (
          WHERE event_type = 'surface.closed'
            AND metadata->>'active_duration_ms' ~ '^[0-9]+$'
            AND metadata->>'idle_duration_ms' ~ '^[0-9]+$'
        ), 0)::bigint AS total_idle_ms,
        count(*) FILTER (WHERE event_type = 'surface.opened')::integer AS surfaces_opened_count,
        count(DISTINCT surface)::integer AS unique_surfaces_count,
        count(DISTINCT object_type || ':' || object_id::text) FILTER (
          WHERE actor_type = 'human_user'
            AND object_type IS NOT NULL
            AND object_id IS NOT NULL
        )::integer AS unique_objects_touched_count,
        count(*) FILTER (WHERE event_type = 'todo.captured')::integer AS todo_captured_count,
        count(*) FILTER (WHERE event_type = 'todo.converted')::integer AS todo_converted_count,
        count(*) FILTER (WHERE event_type = 'todo.ignored')::integer AS todo_ignored_count,
        count(*) FILTER (WHERE event_type = 'task.created')::integer AS task_created_count,
        count(*) FILTER (WHERE event_type = 'task.started')::integer AS task_started_count,
        count(*) FILTER (WHERE event_type = 'task.completed')::integer AS task_completed_count,
        count(*) FILTER (WHERE event_type = 'task.postponed')::integer AS task_postponed_count,
        count(*) FILTER (WHERE event_type = 'task.blocked')::integer AS task_blocked_count,
        count(*) FILTER (WHERE event_type = 'task.unblocked')::integer AS task_unblocked_count,
        count(*) FILTER (WHERE event_type = 'task.reopened')::integer AS task_reopened_count,
        count(*) FILTER (WHERE event_type = 'sprint.started')::integer AS sprint_started_count,
        count(*) FILTER (WHERE event_type = 'sprint.completed')::integer AS sprint_completed_count,
        count(*) FILTER (WHERE event_type = 'sprint.abandoned')::integer AS sprint_abandoned_count,
        coalesce(sum((metadata->>'planned_duration_minutes')::integer) FILTER (WHERE event_type LIKE 'sprint.%'), 0)::integer AS sprint_total_planned_minutes,
        coalesce(sum(duration_ms) FILTER (WHERE event_type LIKE 'sprint.%'), 0)::bigint AS sprint_total_actual_ms,
        count(*) FILTER (WHERE event_type = 'sara.suggestion.generated')::integer AS sara_suggestion_generated_count,
        count(*) FILTER (WHERE event_type = 'sara.suggestion.accepted')::integer AS sara_suggestion_accepted_count,
        count(*) FILTER (WHERE event_type = 'sara.suggestion.rejected')::integer AS sara_suggestion_rejected_count,
        count(*) FILTER (WHERE event_type = 'sara.suggestion.ignored')::integer AS sara_suggestion_ignored_count,
        count(*) FILTER (WHERE event_type = 'sara.permission.requested')::integer AS permission_requested_count,
        count(*) FILTER (WHERE event_type = 'sara.permission.approved')::integer AS permission_approved_count,
        count(*) FILTER (WHERE event_type = 'sara.permission.denied')::integer AS permission_denied_count,
        count(*) FILTER (WHERE event_type = 'tool.execution.started')::integer AS tool_execution_started_count,
        count(*) FILTER (WHERE event_type = 'tool.execution.completed')::integer AS tool_execution_completed_count,
        count(*) FILTER (WHERE event_type = 'tool.execution.failed')::integer AS tool_execution_failed_count,
        jsonb_build_object(
          'duration_coverage', jsonb_build_object(
            'recorded_close_count', count(*) FILTER (WHERE event_type = 'surface.closed'),
            'instrumented_close_count', count(*) FILTER (
              WHERE event_type = 'surface.closed'
                AND metadata->>'active_duration_ms' ~ '^[0-9]+$'
                AND metadata->>'idle_duration_ms' ~ '^[0-9]+$'
            ),
            'paired_active_duration_ms', coalesce(sum((metadata->>'active_duration_ms')::bigint) FILTER (
              WHERE event_type = 'surface.closed'
                AND metadata->>'active_duration_ms' ~ '^[0-9]+$'
                AND metadata->>'idle_duration_ms' ~ '^[0-9]+$'
            ), 0),
            'paired_idle_duration_ms', coalesce(sum((metadata->>'idle_duration_ms')::bigint) FILTER (
              WHERE event_type = 'surface.closed'
                AND metadata->>'active_duration_ms' ~ '^[0-9]+$'
                AND metadata->>'idle_duration_ms' ~ '^[0-9]+$'
            ), 0)
          )
        ) AS metadata,
        now() AS calculated_at,
        now() AS updated_at
      FROM scoped_events
      GROUP BY tenant_id, workspace_id, user_id, metric_date
      ON CONFLICT (tenant_id, workspace_id, user_id, hat_id, metric_date)
      DO UPDATE SET
        first_active_at = EXCLUDED.first_active_at,
        last_active_at = EXCLUDED.last_active_at,
        session_count = EXCLUDED.session_count,
        total_duration_ms = EXCLUDED.total_duration_ms,
        total_active_ms = EXCLUDED.total_active_ms,
        total_idle_ms = EXCLUDED.total_idle_ms,
        surfaces_opened_count = EXCLUDED.surfaces_opened_count,
        unique_surfaces_count = EXCLUDED.unique_surfaces_count,
        unique_objects_touched_count = EXCLUDED.unique_objects_touched_count,
        todo_captured_count = EXCLUDED.todo_captured_count,
        todo_converted_count = EXCLUDED.todo_converted_count,
        todo_ignored_count = EXCLUDED.todo_ignored_count,
        task_created_count = EXCLUDED.task_created_count,
        task_started_count = EXCLUDED.task_started_count,
        task_completed_count = EXCLUDED.task_completed_count,
        task_postponed_count = EXCLUDED.task_postponed_count,
        task_blocked_count = EXCLUDED.task_blocked_count,
        task_unblocked_count = EXCLUDED.task_unblocked_count,
        task_reopened_count = EXCLUDED.task_reopened_count,
        sprint_started_count = EXCLUDED.sprint_started_count,
        sprint_completed_count = EXCLUDED.sprint_completed_count,
        sprint_abandoned_count = EXCLUDED.sprint_abandoned_count,
        sprint_total_planned_minutes = EXCLUDED.sprint_total_planned_minutes,
        sprint_total_actual_ms = EXCLUDED.sprint_total_actual_ms,
        sara_suggestion_generated_count = EXCLUDED.sara_suggestion_generated_count,
        sara_suggestion_accepted_count = EXCLUDED.sara_suggestion_accepted_count,
        sara_suggestion_rejected_count = EXCLUDED.sara_suggestion_rejected_count,
        sara_suggestion_ignored_count = EXCLUDED.sara_suggestion_ignored_count,
        permission_requested_count = EXCLUDED.permission_requested_count,
        permission_approved_count = EXCLUDED.permission_approved_count,
        permission_denied_count = EXCLUDED.permission_denied_count,
        tool_execution_started_count = EXCLUDED.tool_execution_started_count,
        tool_execution_completed_count = EXCLUDED.tool_execution_completed_count,
        tool_execution_failed_count = EXCLUDED.tool_execution_failed_count,
        metadata = EXCLUDED.metadata,
        calculated_at = now(),
        updated_at = now()
    `.execute(this.db)

    return this.getDailyMetrics(
      input.tenantId,
      input.userId,
      input.from,
      input.to,
      input.workspaceId ?? input.tenantId
    )
  }

  async recalculateObjectProfile(input: {
    tenantId: string
    workspaceId?: string
    objectType: string
    objectId: string
  }) {
    let query = this.db
      .selectFrom('activity_events')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('object_type', '=', input.objectType)
      .where('object_id', '=', input.objectId)

    if (input.workspaceId) {
      query = query.where('workspace_id', '=', input.workspaceId)
    }

    const events = await query.orderBy('occurred_at', 'asc').execute()

    if (!events.length) return null

    const first = events[0]
    const last = events[events.length - 1]
    const count = (eventType: string) =>
      events.filter((event) => event.event_type === eventType).length
    const openCount = count(`${input.objectType}.opened`)
    const closeEvents = events.filter((event) => event.event_type === `${input.objectType}.closed`)
    const instrumentedCloseEvents = closeEvents.filter((event) =>
      hasRecordedCloseDurationPair(event.metadata)
    )
    const durationCoverage = recordedCloseDurationCoverage(
      'recorded_destination_closes',
      closeEvents.length,
      instrumentedCloseEvents.length,
      instrumentedCloseEvents.reduce(
        (sum, event) =>
          sum + Number((event.metadata as Record<string, unknown>).active_duration_ms),
        0
      ),
      instrumentedCloseEvents.reduce(
        (sum, event) => sum + Number((event.metadata as Record<string, unknown>).idle_duration_ms),
        0
      )
    )
    const scoreSummary = this.calculateScoreSummary(events)
    const now = this.clock()

    const profile = await this.db
      .insertInto('object_behavior_profile')
      .values({
        tenant_id: input.tenantId,
        workspace_id: first.workspace_id,
        user_id: null,
        hat_id: last.hat_id,
        object_type: input.objectType,
        object_id: input.objectId,
        object_title: last.object_title,
        parent_object_type: last.parent_object_type,
        parent_object_id: last.parent_object_id,
        first_seen_at: first.occurred_at,
        last_touched_at: last.occurred_at,
        last_state_change_at:
          [...events]
            .reverse()
            .find((event) =>
              /\.(created|updated|completed|blocked|unblocked|reopened|archived)$/.test(
                event.event_type
              )
            )?.occurred_at ?? null,
        open_count: openCount,
        view_count: openCount,
        update_count: count(`${input.objectType}.updated`),
        total_view_duration_ms: closeEvents.reduce(
          (sum, event) => sum + Number(event.duration_ms ?? 0),
          0
        ),
        // `object_behavior_profile.total_active_duration_ms` and `total_idle_duration_ms` are
        // `bigint NOT NULL DEFAULT 0` (database/schema-v1/schema.sql), so "the coverage could not
        // measure this" has no representation in these two columns and the `?? 0` cannot be
        // removed without a migration. The column is therefore NOT the authority on whether a
        // duration was measured: `metadata.duration_coverage` is, it keeps `null` for an
        // unmeasured duration, and `getObjectBehavior` overlays both fields from it on every read
        // (see below). Nothing serves these persisted zeroes to a client directly.
        total_active_duration_ms: durationCoverage.active_duration_ms ?? 0,
        total_idle_duration_ms: durationCoverage.idle_duration_ms ?? 0,
        completed_count: count(`${input.objectType}.completed`),
        postponed_count: count(`${input.objectType}.postponed`),
        blocked_count: count(`${input.objectType}.blocked`),
        unblocked_count: count(`${input.objectType}.unblocked`),
        reopened_count: count(`${input.objectType}.reopened`),
        sprint_started_count: events.filter((event) => event.event_type === 'sprint.started')
          .length,
        sprint_completed_count: events.filter((event) => event.event_type === 'sprint.completed')
          .length,
        sprint_abandoned_count: events.filter((event) => event.event_type === 'sprint.abandoned')
          .length,
        sara_suggestion_count: events.filter((event) =>
          event.event_type.startsWith('sara.suggestion.')
        ).length,
        sara_suggestion_accepted_count: count('sara.suggestion.accepted'),
        sara_suggestion_rejected_count: count('sara.suggestion.rejected'),
        known_friction_reason: null,
        recommended_support_level: Number(
          scoreSummary.support_needed_score >= 0.75
            ? 4
            : scoreSummary.support_needed_score >= 0.5
              ? 2
              : 0
        ),
        current_score_summary: jsonb(scoreSummary) as any,
        metadata: jsonb({ event_count: events.length, duration_coverage: durationCoverage }) as any,
        calculated_at: now,
        updated_at: now,
      } as any)
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'workspace_id', 'object_type', 'object_id']).doUpdateSet({
          user_id: null,
          hat_id: last.hat_id,
          object_title: last.object_title,
          parent_object_type: last.parent_object_type,
          parent_object_id: last.parent_object_id,
          first_seen_at: first.occurred_at,
          last_touched_at: last.occurred_at,
          last_state_change_at:
            [...events]
              .reverse()
              .find((event) =>
                /\.(created|updated|completed|blocked|unblocked|reopened|archived)$/.test(
                  event.event_type
                )
              )?.occurred_at ?? null,
          open_count: openCount,
          view_count: openCount,
          update_count: count(`${input.objectType}.updated`),
          total_view_duration_ms: closeEvents.reduce(
            (sum, event) => sum + Number(event.duration_ms ?? 0),
            0
          ),
          // Same NOT NULL columns as the insert above, same reason for the `?? 0`, same overlay
          // from `metadata.duration_coverage` on the way back out.
          total_active_duration_ms: durationCoverage.active_duration_ms ?? 0,
          total_idle_duration_ms: durationCoverage.idle_duration_ms ?? 0,
          completed_count: count(`${input.objectType}.completed`),
          postponed_count: count(`${input.objectType}.postponed`),
          blocked_count: count(`${input.objectType}.blocked`),
          unblocked_count: count(`${input.objectType}.unblocked`),
          reopened_count: count(`${input.objectType}.reopened`),
          sprint_started_count: events.filter((event) => event.event_type === 'sprint.started')
            .length,
          sprint_completed_count: events.filter((event) => event.event_type === 'sprint.completed')
            .length,
          sprint_abandoned_count: events.filter((event) => event.event_type === 'sprint.abandoned')
            .length,
          sara_suggestion_count: events.filter((event) =>
            event.event_type.startsWith('sara.suggestion.')
          ).length,
          sara_suggestion_accepted_count: count('sara.suggestion.accepted'),
          sara_suggestion_rejected_count: count('sara.suggestion.rejected'),
          recommended_support_level: Number(
            scoreSummary.support_needed_score >= 0.75
              ? 4
              : scoreSummary.support_needed_score >= 0.5
                ? 2
                : 0
          ),
          current_score_summary: jsonb(scoreSummary) as any,
          metadata: jsonb({
            event_count: events.length,
            duration_coverage: durationCoverage,
          }) as any,
          calculated_at: now,
          updated_at: now,
        })
      )
      .returningAll()
      .executeTakeFirstOrThrow()

    await this.upsertScores({
      tenantId: input.tenantId,
      workspaceId: first.workspace_id,
      userId: null,
      hatId: last.hat_id,
      objectType: input.objectType,
      objectId: input.objectId,
      scores: scoreSummary,
    })

    return profile
  }

  async getDailyMetrics(
    tenantId: string,
    userId: string,
    from: Date,
    to: Date,
    workspaceId: string = tenantId
  ) {
    const rows = await this.db
      .selectFrom('daily_user_metrics')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('workspace_id', '=', workspaceId)
      .where('user_id', '=', userId)
      .where('metric_date', '>=', from.toISOString().slice(0, 10))
      .where('metric_date', '<=', to.toISOString().slice(0, 10))
      .orderBy('metric_date', 'desc')
      .execute()
    return rows.map((row) => {
      const coverage = row.metadata?.duration_coverage as
        | {
            recorded_close_count?: unknown
            instrumented_close_count?: unknown
            paired_active_duration_ms?: unknown
            paired_idle_duration_ms?: unknown
          }
        | undefined
      const durationCoverage = recordedCloseDurationCoverage(
        'recorded_surface_closes',
        coverage?.recorded_close_count,
        coverage?.instrumented_close_count,
        coverage?.paired_active_duration_ms,
        coverage?.paired_idle_duration_ms
      )
      return {
        ...row,
        total_active_ms: durationCoverage.active_duration_ms,
        total_idle_ms: durationCoverage.idle_duration_ms,
        metadata: {
          ...row.metadata,
          duration_coverage: durationCoverage,
        },
      }
    })
  }

  async getRecents(input: {
    tenantId: string
    workspaceId: string
    userId: string
    limit: number
  }): Promise<
    Array<{
      object_type: ActivityDestinationType
      object_id: string
      title: string
      href: string
      last_opened_at: string
    }>
  > {
    return (await this.getRecentsPage({ ...input, offset: 0 })).items
  }

  /**
   * One page of the recently opened objects. Nothing is cut off silently: `next_offset` continues
   * where this page stopped and `remaining` counts the stored visits not looked at yet.
   */
  async getRecentsPage(input: {
    tenantId: string
    workspaceId: string
    userId: string
    limit: number
    offset: number
    types?: readonly ActivityDestinationType[]
    /** Owner screen only; see ActivityDestinationResolutionInput.includeMail. */
    includeMail?: boolean
  }): Promise<{
    items: Array<{
      object_type: ActivityDestinationType
      object_id: string
      title: string
      href: string
      last_opened_at: string
      detail?: string
    }>
    next_offset: number | null
    remaining: number
  }> {
    const limit = Math.max(1, Math.min(20, input.limit))
    const offset = Math.max(0, input.offset)
    const window = Math.min(80, limit * 4)
    const wanted = input.types?.length ? input.types : ACTIVITY_DESTINATION_TYPES
    const types = wanted.filter((type) => input.includeMail || type !== 'email_message')
    if (types.length === 0) return { items: [], next_offset: null, remaining: 0 }
    const candidates = await sql<{
      object_type: ActivityDestinationType
      object_id: string
      last_opened_at: Date
      total: string | number
    }>`
      SELECT object_type, object_id, last_opened_at, count(*) OVER () AS total
      FROM (
        SELECT DISTINCT ON (object_type, object_id)
          object_type,
          object_id,
          last_opened_at
        FROM user_object_engagement
        WHERE tenant_id = ${input.tenantId}
          AND workspace_id = ${input.workspaceId}
          AND user_id = ${input.userId}
          AND object_type IN (${sql.join(types)})
          AND last_opened_at IS NOT NULL
        ORDER BY object_type, object_id, last_opened_at DESC
      ) deduplicated
      ORDER BY last_opened_at DESC, object_id
      LIMIT ${window} OFFSET ${offset}
    `.execute(this.db)

    const ordered = [...candidates.rows].sort(
      (left, right) => right.last_opened_at.getTime() - left.last_opened_at.getTime()
    )
    // Each candidate costs its own reads, so resolve no more than the page still lacks.
    const items: Awaited<ReturnType<ActivityIntelligenceService['getRecentsPage']>>['items'] = []
    let consumed = 0
    while (items.length < limit && consumed < ordered.length) {
      const slice = ordered.slice(consumed, consumed + (limit - items.length))
      const resolved = await Promise.all(
        slice.map((candidate) =>
          this.destinationResolver.resolve({
            tenantId: input.tenantId,
            userId: input.userId,
            objectType: candidate.object_type,
            objectId: candidate.object_id,
            includeMail: input.includeMail,
          })
        )
      )
      resolved.forEach((destination, index) => {
        const candidate = slice[index]!
        consumed += 1
        if (!destination) return
        items.push({
          object_type: destination.objectType,
          object_id: destination.objectId,
          title: destination.title,
          href: destination.href,
          last_opened_at: candidate.last_opened_at.toISOString(),
          ...(destination.detail ? { detail: destination.detail } : {}),
        })
      })
    }
    const total = Number(candidates.rows[0]?.total ?? 0)
    const remaining = Math.max(0, total - offset - consumed)
    return { items, next_offset: remaining > 0 ? offset + consumed : null, remaining }
  }

  /** Search the caller's current, visible titles. Cursor positions count opened identities as on getRecentsPage. */
  async searchRecents(input: {
    tenantId: string; workspaceId: string; userId: string; name: string
    from?: string; to?: string; offset: number; limit: number
  }) {
    // The adapter and the old recency projection compare milliseconds, inclusive at both ends.
    const { rows } = await sql<{
      object_type: ActivityDestinationType | null; object_id: string; title: string; hat_id: string | null
      last_opened_at: Date; position: string; examined: string; withheld: string; matches: string; shown: string
    }>`
      WITH ${openedActivityTitles(this.db, input)},
      checked AS MATERIALIZED (
        SELECT *, CASE WHEN NOT closed THEN strpos(lower(normalize(title)), ${input.name.normalize('NFC').toLowerCase()}) > 0 END AS matched
        FROM destinations
        WHERE true ${input.from ? sql`AND last_opened_at>=${input.from}::timestamptz` : sql``}
          ${input.to ? sql`AND last_opened_at<${input.to}::timestamptz + interval '1 millisecond'` : sql``}
      )
      SELECT counts.*, page.* FROM (
        SELECT count(matched) AS examined, count(*) FILTER (WHERE closed) AS withheld,
          count(*) FILTER (WHERE matched) AS matches,
          count(*) FILTER (WHERE matched AND position<=${input.offset}) AS shown
        FROM checked
      ) counts LEFT JOIN (
        SELECT object_type, object_id, title, hat_id, last_opened_at, position FROM checked
        WHERE matched AND position>${input.offset} ORDER BY position LIMIT ${input.limit}
      ) page ON true ORDER BY page.position
    `.execute(this.db)
    const counts = rows[0]!
    const items = rows.flatMap(row => row.object_type ? [{
      object_type: row.object_type, object_id: row.object_id, title: row.title,
      href: destinationHref(row.object_type, row.object_id, row.hat_id),
      last_opened_at: row.last_opened_at.toISOString(),
    }] : [])
    const remaining = Number(counts.matches) - Number(counts.shown) - items.length
    return { items, examined: Number(counts.examined), withheld: Number(counts.withheld),
      matches: Number(counts.matches), shown: Number(counts.shown), remaining,
      nextOffset: remaining ? Number(rows.at(-1)!.position) : null }
  }

  async getObjectBehavior(
    tenantId: string,
    objectType: string,
    objectId: string,
    userId: string,
    workspaceId: string = tenantId
  ) {
    if (!isActivityDestinationType(objectType)) return null
    const destination = await this.destinationResolver.resolve({
      tenantId,
      userId,
      objectType,
      objectId,
    })
    if (!destination) return null

    const profile = await this.db
      .selectFrom('object_behavior_profile')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('workspace_id', '=', workspaceId)
      .where('object_type', '=', objectType)
      .where('object_id', '=', objectId)
      .executeTakeFirst()
    if (!profile) return profile
    const coverage = profile.metadata?.duration_coverage as
      | {
          recorded_close_count?: unknown
          instrumented_close_count?: unknown
          active_duration_ms?: unknown
          idle_duration_ms?: unknown
        }
      | undefined
    const durationCoverage = recordedCloseDurationCoverage(
      'recorded_destination_closes',
      coverage?.recorded_close_count,
      coverage?.instrumented_close_count,
      coverage?.active_duration_ms,
      coverage?.idle_duration_ms
    )
    return {
      ...profile,
      total_active_duration_ms: durationCoverage.active_duration_ms,
      total_idle_duration_ms: durationCoverage.idle_duration_ms,
      metadata: {
        ...profile.metadata,
        duration_coverage: durationCoverage,
      },
    }
  }

  async getCompanyPulse(input: {
    tenantId: string
    workspaceId: string
    userId: string
    windowDays: number
    linkLimit: number
  }): Promise<CompanyPulseResponse> {
    const windowDays = Math.max(1, Math.min(30, Math.trunc(input.windowDays)))
    const linkLimit = Math.max(1, Math.min(COMPANY_PULSE_MAX_LINKS, Math.trunc(input.linkLimit)))
    const asOf = this.clock()
    const from = new Date(asOf.getTime() - windowDays * 86_400_000)
    const openStatuses = sql.join(TASK_OPEN_STATUSES.map((status) => sql`${status}`))

    const [
      eventResult,
      dailyResult,
      backlogResult,
      projectionResult,
      support,
      links,
      qualityResult,
      aggregationResult,
    ] = await Promise.all([
      sql<{
        event_count: number | string
        active_user_count: number | string
        active_day_count: number | string
        unique_object_count: number | string
        task_created_count: number | string
        task_completed_count: number | string
        task_blocked_count: number | string
        sprint_started_count: number | string
        sprint_completed_count: number | string
        suggestion_generated_count: number | string
        suggestion_accepted_count: number | string
        approval_requested_count: number | string
        approval_approved_count: number | string
        approval_denied_count: number | string
        latest_event_occurred_at: Date | null
        latest_event_received_at: Date | null
        recorded_close_count: number | string
        instrumented_close_count: number | string
        instrumented_active_duration_ms: number | string
        instrumented_idle_duration_ms: number | string
      }>`
        SELECT
          count(*)::integer AS event_count,
          count(DISTINCT user_id) FILTER (WHERE user_id IS NOT NULL)::integer
            AS active_user_count,
          count(DISTINCT (occurred_at AT TIME ZONE 'UTC')::date)::integer
            AS active_day_count,
          count(DISTINCT (object_type, object_id)) FILTER (
            WHERE object_type IS NOT NULL AND object_id IS NOT NULL
          )::integer AS unique_object_count,
          count(*) FILTER (WHERE event_type = 'task.created')::integer
            AS task_created_count,
          count(*) FILTER (WHERE event_type = 'task.completed')::integer
            AS task_completed_count,
          count(*) FILTER (WHERE event_type = 'task.blocked')::integer
            AS task_blocked_count,
          count(*) FILTER (WHERE event_type = 'sprint.started')::integer
            AS sprint_started_count,
          count(*) FILTER (WHERE event_type = 'sprint.completed')::integer
            AS sprint_completed_count,
          count(*) FILTER (WHERE event_type = 'sara.suggestion.generated')::integer
            AS suggestion_generated_count,
          count(*) FILTER (WHERE event_type = 'sara.suggestion.accepted')::integer
            AS suggestion_accepted_count,
          count(*) FILTER (WHERE event_type = 'sara.permission.requested')::integer
            AS approval_requested_count,
          count(*) FILTER (WHERE event_type = 'sara.permission.approved')::integer
            AS approval_approved_count,
          count(*) FILTER (WHERE event_type = 'sara.permission.denied')::integer
            AS approval_denied_count,
          max(occurred_at) AS latest_event_occurred_at,
          max(received_at) AS latest_event_received_at,
          count(*) FILTER (
            WHERE object_type IS NOT NULL AND event_type = object_type || '.closed'
          )::integer AS recorded_close_count,
          count(*) FILTER (
            WHERE object_type IS NOT NULL AND event_type = object_type || '.closed'
              AND metadata->>'active_duration_ms' ~ '^[0-9]+$'
              AND metadata->>'idle_duration_ms' ~ '^[0-9]+$'
          )::integer AS instrumented_close_count,
          coalesce(sum((metadata->>'active_duration_ms')::bigint) FILTER (
            WHERE object_type IS NOT NULL AND event_type = object_type || '.closed'
              AND metadata->>'active_duration_ms' ~ '^[0-9]+$'
              AND metadata->>'idle_duration_ms' ~ '^[0-9]+$'
          ), 0)::bigint AS instrumented_active_duration_ms,
          coalesce(sum((metadata->>'idle_duration_ms')::bigint) FILTER (
            WHERE object_type IS NOT NULL AND event_type = object_type || '.closed'
              AND metadata->>'active_duration_ms' ~ '^[0-9]+$'
              AND metadata->>'idle_duration_ms' ~ '^[0-9]+$'
          ), 0)::bigint AS instrumented_idle_duration_ms
        FROM activity_events
        WHERE tenant_id = ${input.tenantId}
          AND workspace_id = ${input.workspaceId}
          AND occurred_at >= ${from}
          AND occurred_at <= ${asOf}
          AND received_at <= ${asOf}
      `.execute(this.db),
      sql<{
        metric_date: string
        event_count: number | string
        active_user_count: number | string
        unique_object_count: number | string
        task_created_count: number | string
        task_completed_count: number | string
        task_blocked_count: number | string
        sprint_started_count: number | string
        sprint_completed_count: number | string
        suggestion_generated_count: number | string
        suggestion_accepted_count: number | string
        approval_requested_count: number | string
        approval_approved_count: number | string
        approval_denied_count: number | string
        latest_event_occurred_at: Date | null
        latest_event_received_at: Date | null
      }>`
        SELECT
          (occurred_at AT TIME ZONE 'UTC')::date::text AS metric_date,
          count(*)::integer AS event_count,
          count(DISTINCT user_id) FILTER (WHERE user_id IS NOT NULL)::integer
            AS active_user_count,
          count(DISTINCT (object_type, object_id)) FILTER (
            WHERE object_type IS NOT NULL AND object_id IS NOT NULL
          )::integer AS unique_object_count,
          count(*) FILTER (WHERE event_type = 'task.created')::integer
            AS task_created_count,
          count(*) FILTER (WHERE event_type = 'task.completed')::integer
            AS task_completed_count,
          count(*) FILTER (WHERE event_type = 'task.blocked')::integer
            AS task_blocked_count,
          count(*) FILTER (WHERE event_type = 'sprint.started')::integer
            AS sprint_started_count,
          count(*) FILTER (WHERE event_type = 'sprint.completed')::integer
            AS sprint_completed_count,
          count(*) FILTER (WHERE event_type = 'sara.suggestion.generated')::integer
            AS suggestion_generated_count,
          count(*) FILTER (WHERE event_type = 'sara.suggestion.accepted')::integer
            AS suggestion_accepted_count,
          count(*) FILTER (WHERE event_type = 'sara.permission.requested')::integer
            AS approval_requested_count,
          count(*) FILTER (WHERE event_type = 'sara.permission.approved')::integer
            AS approval_approved_count,
          count(*) FILTER (WHERE event_type = 'sara.permission.denied')::integer
            AS approval_denied_count,
          max(occurred_at) AS latest_event_occurred_at,
          max(received_at) AS latest_event_received_at
        FROM activity_events
        WHERE tenant_id = ${input.tenantId}
          AND workspace_id = ${input.workspaceId}
          AND occurred_at >= ${from}
          AND occurred_at <= ${asOf}
          AND received_at <= ${asOf}
        GROUP BY (occurred_at AT TIME ZONE 'UTC')::date
        ORDER BY metric_date ASC
      `.execute(this.db),
      sql<{
        open_count: number | string
        overdue_count: number | string
        blocked_count: number | string
      }>`
        SELECT
          count(*) FILTER (WHERE status IN (${openStatuses}))::integer AS open_count,
          count(*) FILTER (
            WHERE status IN (${openStatuses})
              AND due_date IS NOT NULL
              AND due_date < ${asOf}
          )::integer AS overdue_count,
          count(*) FILTER (
            WHERE status IN (${openStatuses})
              AND blocked_reason IS NOT NULL
          )::integer AS blocked_count
        FROM task
        WHERE tenant_id = ${input.tenantId}
          AND deleted_at IS NULL
          AND ${notInProjectInbox('task')}
      `.execute(this.db),
      sql<{ latest_projection_calculated_at: Date | null }>`
        SELECT max(calculated_at) AS latest_projection_calculated_at
        FROM daily_user_metrics
        WHERE tenant_id = ${input.tenantId}
          AND workspace_id = ${input.workspaceId}
      `.execute(this.db),
      this.taskSupportService.getSupportOverview({
        tenantId: input.tenantId,
        limit: linkLimit,
      }),
      this.getRecents({
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        userId: input.userId,
        limit: linkLimit,
      }),
      this.activityEventService
        .getQualitySummary({
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          from,
          to: asOf,
        })
        .catch(() => undefined),
      sql<{
        state: 'idle' | 'running' | 'error'
        last_processed_event_created_at: Date | null
        last_processed_event_id: string | null
        last_success_at: Date | null
        next_retry_at: Date | null
        has_error: boolean
        pending_event_count: number | string
        latest_event_created_at: Date | null
      }>`
        SELECT
          c.state,
          c.last_processed_event_created_at,
          c.last_processed_event_id,
          c.last_success_at,
          c.next_retry_at,
          (c.last_error IS NOT NULL) AS has_error,
          count(e.id)::integer AS pending_event_count,
          max(e.created_at) AS latest_event_created_at
        FROM aggregation_checkpoints c
        LEFT JOIN activity_events e
          ON e.tenant_id = c.tenant_id
         AND e.workspace_id = c.workspace_id
         AND e.created_at <= ${asOf}
         AND (
           c.last_processed_event_created_at IS NULL
           OR e.created_at > c.last_processed_event_created_at
           OR (
             e.created_at = c.last_processed_event_created_at
             AND (
               c.last_processed_event_id IS NULL
               OR e.id > c.last_processed_event_id
             )
           )
         )
        WHERE c.tenant_id = ${input.tenantId}
          AND c.workspace_id = ${input.workspaceId}
          AND c.worker_key = ${ACTIVITY_AGGREGATE_WORKER_KEY}
        GROUP BY
          c.state,
          c.last_processed_event_created_at,
          c.last_processed_event_id,
          c.last_success_at,
          c.next_retry_at,
          c.last_error
      `.execute(this.db),
    ])

    const events = eventResult.rows[0]!
    const dailyRows = dailyResult.rows
    const backlog = backlogResult.rows[0]!
    const projection = projectionResult.rows[0]?.latest_projection_calculated_at ?? null
    const latestReceived = events.latest_event_received_at
    const lagSeconds = latestReceived
      ? Math.max(0, Math.floor((asOf.getTime() - latestReceived.getTime()) / 1000))
      : null
    const freshnessState =
      lagSeconds === null
        ? ('unavailable' as const)
        : lagSeconds <= COMPANY_PULSE_FRESH_SECONDS
          ? ('current' as const)
          : ('stale' as const)
    const qualityNumber = (key: string) => Number(qualityResult?.[key] ?? 0)
    const qualityMayIncludeUnattributableAttempts = input.workspaceId === input.tenantId
    const quality = qualityResult
      ? {
          state: qualityMayIncludeUnattributableAttempts
            ? ('partial' as const)
            : ('available' as const),
          attribution: qualityMayIncludeUnattributableAttempts
            ? ('partial' as const)
            : ('workspace' as const),
          basis: 'activity_events.occurred_at' as const,
          measured_at: asOf.toISOString(),
          diagnostics: {
            total: qualityNumber('total'),
            missing_object_id: qualityNumber('missing_object_id'),
            missing_surface: qualityNumber('missing_surface'),
            event_type_count: qualityNumber('event_type_count'),
            destination_open_count: qualityNumber('destination_open_count'),
            destination_close_count: qualityNumber('destination_close_count'),
            missing_visit_id: qualityNumber('missing_visit_id'),
            missing_destination_href: qualityNumber('missing_destination_href'),
            missing_object_title: qualityNumber('missing_object_title'),
            orphan_close_count: qualityNumber('orphan_close_count'),
            stale_open_visit_count: qualityNumber('stale_open_visit_count'),
            duplicate_client_event_attempt_count: qualityNumber(
              'duplicate_client_event_attempt_count'
            ),
            invalid_event_count: qualityNumber('invalid_event_count'),
            active_duration_ms: qualityNumber('active_duration_ms'),
            idle_duration_ms: qualityNumber('idle_duration_ms'),
            visible_duration_ms: qualityNumber('visible_duration_ms'),
          },
          duration_coverage: recordedCloseDurationCoverage(
            'recorded_destination_closes',
            events.recorded_close_count,
            events.instrumented_close_count,
            events.instrumented_active_duration_ms,
            events.instrumented_idle_duration_ms
          ),
          limitations: qualityMayIncludeUnattributableAttempts
            ? [
                'Canonical quality diagnostics may include legacy NULL-workspace and other-workspace attempts that cannot be attributed to this workspace.',
              ]
            : [],
        }
      : {
          state: 'unavailable' as const,
          attribution: 'unattributed' as const,
          basis: 'activity_events.occurred_at' as const,
          measured_at: asOf.toISOString(),
          diagnostics: null,
          duration_coverage: recordedCloseDurationCoverage(
            'recorded_destination_closes',
            events.recorded_close_count,
            events.instrumented_close_count,
            events.instrumented_active_duration_ms,
            events.instrumented_idle_duration_ms
          ),
          limitations: ['Activity quality diagnostics are unavailable for this bounded read.'],
        }
    const checkpoint = aggregationResult.rows[0] ?? null
    const pendingEventCount = checkpoint ? Number(checkpoint.pending_event_count ?? 0) : null
    const aggregationLagSeconds = checkpoint?.last_success_at
      ? Math.max(0, Math.floor((asOf.getTime() - checkpoint.last_success_at.getTime()) / 1000))
      : null
    const aggregationBacklogState = !checkpoint
      ? ('unavailable' as const)
      : pendingEventCount && pendingEventCount > 0
        ? ('stale' as const)
        : ('current' as const)
    const aggregationProcessingState = !checkpoint
      ? ('unavailable' as const)
      : aggregationLagSeconds === null
        ? ('unavailable' as const)
        : aggregationLagSeconds <= COMPANY_PULSE_FRESH_SECONDS
          ? ('current' as const)
          : ('stale' as const)
    const aggregationState = !checkpoint
      ? ('unavailable' as const)
      : checkpoint.state === 'error'
        ? ('error' as const)
        : checkpoint.state === 'running'
          ? ('running' as const)
          : aggregationBacklogState === 'stale'
            ? ('stale' as const)
            : aggregationProcessingState === 'unavailable'
              ? ('unavailable' as const)
              : ('current' as const)
    const aggregationLimitations = !checkpoint
      ? ['No activity aggregation checkpoint exists for this workspace.']
      : checkpoint.state === 'error'
        ? ['The activity aggregation checkpoint is in an error state.']
        : pendingEventCount && pendingEventCount > 0
          ? [`${pendingEventCount} activity events are awaiting aggregation.`]
          : aggregationProcessingState === 'stale'
            ? ['The aggregation processor is old, but its checkpoint has no pending events.']
            : []
    const dailySeries = {
      state: 'available' as const,
      basis: 'activity_events.occurred_at' as const,
      timezone: 'UTC' as const,
      from: from.toISOString(),
      to: asOf.toISOString(),
      points: dailyRows.map((row) => ({
        date: row.metric_date,
        event_count: Number(row.event_count ?? 0),
        active_user_count: Number(row.active_user_count ?? 0),
        unique_object_count: Number(row.unique_object_count ?? 0),
        task_created_count: Number(row.task_created_count ?? 0),
        task_completed_count: Number(row.task_completed_count ?? 0),
        task_blocked_count: Number(row.task_blocked_count ?? 0),
        sprint_started_count: Number(row.sprint_started_count ?? 0),
        sprint_completed_count: Number(row.sprint_completed_count ?? 0),
        suggestion_generated_count: Number(row.suggestion_generated_count ?? 0),
        suggestion_accepted_count: Number(row.suggestion_accepted_count ?? 0),
        approval_requested_count: Number(row.approval_requested_count ?? 0),
        approval_approved_count: Number(row.approval_approved_count ?? 0),
        approval_denied_count: Number(row.approval_denied_count ?? 0),
        latest_event_occurred_at: row.latest_event_occurred_at?.toISOString() ?? null,
        latest_event_received_at: row.latest_event_received_at?.toISOString() ?? null,
      })),
      limitations: [],
    }
    const workspaceScope = {
      kind: 'workspace' as const,
      tenant_id: input.tenantId,
      workspace_id: input.workspaceId,
      user_id: null,
    }
    const limitations = [
      `Authorized links are bounded to the ${linkLimit} most recent resolvable destinations.`,
      'Stale backlog is unavailable because no canonical task staleness predicate exists.',
    ]
    if (!projection) limitations.push('No daily activity projection has been calculated yet.')
    if (freshnessState === 'unavailable') {
      limitations.push('Event freshness is unavailable because the bounded window has no events.')
    }

    return CompanyPulseResponseSchema.parse({
      schema: 'sara.activity-intelligence.company-pulse.v1',
      scope: {
        kind: 'workspace',
        tenant_id: input.tenantId,
        workspace_id: input.workspaceId,
        user_id: input.userId,
      },
      as_of: asOf.toISOString(),
      window: {
        basis: 'activity_events.occurred_at',
        days: windowDays,
        from: from.toISOString(),
        to: asOf.toISOString(),
      },
      block_scopes: {
        activity: workspaceScope,
        backlog: {
          kind: 'tenant',
          tenant_id: input.tenantId,
          workspace_id: null,
          user_id: null,
        },
        friction_support: {
          kind: 'tenant',
          tenant_id: input.tenantId,
          workspace_id: null,
          user_id: null,
        },
        links: {
          kind: 'viewer',
          tenant_id: input.tenantId,
          workspace_id: input.workspaceId,
          user_id: input.userId,
        },
        daily_series: workspaceScope,
        quality: qualityMayIncludeUnattributableAttempts
          ? {
              kind: 'partial' as const,
              tenant_id: input.tenantId,
              workspace_id: input.workspaceId,
              user_id: null,
            }
          : workspaceScope,
        freshness: workspaceScope,
        aggregation: workspaceScope,
      },
      daily_series: dailySeries,
      quality,
      aggregation: {
        state: aggregationState,
        processing_state: aggregationProcessingState,
        backlog_state: aggregationBacklogState,
        worker_key: ACTIVITY_AGGREGATE_WORKER_KEY,
        measured_at: asOf.toISOString(),
        last_processed_event_created_at:
          checkpoint?.last_processed_event_created_at?.toISOString() ?? null,
        last_processed_event_id: checkpoint?.last_processed_event_id ?? null,
        latest_event_created_at: checkpoint?.latest_event_created_at?.toISOString() ?? null,
        pending_event_count: pendingEventCount,
        last_success_at: checkpoint?.last_success_at?.toISOString() ?? null,
        lag_seconds: aggregationLagSeconds,
        next_retry_at: checkpoint?.next_retry_at?.toISOString() ?? null,
        limitations: aggregationLimitations,
      },
      freshness: {
        state: freshnessState,
        measured_at: asOf.toISOString(),
        current_within_seconds: COMPANY_PULSE_FRESH_SECONDS,
        lag_seconds: lagSeconds,
        latest_event_occurred_at: events.latest_event_occurred_at?.toISOString() ?? null,
        latest_event_received_at: latestReceived?.toISOString() ?? null,
        latest_projection_calculated_at: projection?.toISOString() ?? null,
      },
      coverage: {
        state: 'partial',
        sources: {
          activity_events: 'complete',
          current_tasks: 'complete',
          friction_support: 'complete',
          authorized_links: 'partial',
          daily_projection: projection ? 'available' : 'unavailable',
          quality: quality.state,
          aggregation: aggregationState,
        },
        limitations,
      },
      activity: {
        state: 'available',
        event_count: Number(events.event_count ?? 0),
        active_user_count: Number(events.active_user_count ?? 0),
        active_day_count: Number(events.active_day_count ?? 0),
        unique_object_count: Number(events.unique_object_count ?? 0),
        task_created_count: Number(events.task_created_count ?? 0),
        task_completed_count: Number(events.task_completed_count ?? 0),
        task_blocked_count: Number(events.task_blocked_count ?? 0),
        sprint_started_count: Number(events.sprint_started_count ?? 0),
        sprint_completed_count: Number(events.sprint_completed_count ?? 0),
        suggestion_generated_count: Number(events.suggestion_generated_count ?? 0),
        suggestion_accepted_count: Number(events.suggestion_accepted_count ?? 0),
        approval_requested_count: Number(events.approval_requested_count ?? 0),
        approval_approved_count: Number(events.approval_approved_count ?? 0),
        approval_denied_count: Number(events.approval_denied_count ?? 0),
      },
      backlog: {
        state: 'available',
        basis: 'current_task_rows',
        measured_at: asOf.toISOString(),
        open_count: Number(backlog.open_count ?? 0),
        overdue_count: Number(backlog.overdue_count ?? 0),
        blocked_count: Number(backlog.blocked_count ?? 0),
        stale: {
          state: 'unavailable',
          count: null,
          reason: 'CANONICAL_STALE_PREDICATE_UNAVAILABLE',
        },
      },
      friction_support: {
        state: 'available',
        measured_at: asOf.toISOString(),
        tasks_needing_support: support.summary.tasks_needing_support,
        elevated_support_count: support.summary.elevated_support_count,
        most_common_friction_reason: support.summary.most_common_friction_reason,
      },
      links: links.map((link) => ({
        object_type: link.object_type,
        object_id: link.object_id,
        title: link.title,
        href: link.href,
        last_activity_at: link.last_opened_at,
      })),
    })
  }

  private calculateScoreSummary(events: Array<{ event_type: string; occurred_at: Date }>) {
    const now = this.clock()
    const last = events[events.length - 1]?.occurred_at ?? now
    const daysSinceTouched = Math.max(0, (now.getTime() - last.getTime()) / 86_400_000)
    const postponedCount = events.filter((event) => event.event_type.endsWith('.postponed')).length
    const blockedCount = events.filter((event) => event.event_type.endsWith('.blocked')).length
    const reopenedCount = events.filter((event) => event.event_type.endsWith('.reopened')).length
    const openCount = events.filter((event) => event.event_type.endsWith('.opened')).length
    const completedCount = events.filter((event) => event.event_type.endsWith('.completed')).length
    const staleScore = Math.min(1, daysSinceTouched / 14)
    const frictionScore = Math.min(
      1,
      postponedCount * 0.22 + blockedCount * 0.35 + reopenedCount * 0.18
    )
    const supportNeededScore = Math.min(1, frictionScore * 0.65 + staleScore * 0.35)
    const driftScore = Math.min(1, openCount > 0 && completedCount === 0 ? openCount / 8 : 0)
    return {
      stale_score: Number(staleScore.toFixed(4)),
      friction_score: Number(frictionScore.toFixed(4)),
      support_needed_score: Number(supportNeededScore.toFixed(4)),
      drift_score: Number(driftScore.toFixed(4)),
    }
  }

  private async upsertScores(input: {
    tenantId: string
    workspaceId: string
    userId: string | null
    hatId: string | null
    objectType: string
    objectId: string
    scores: Record<string, number>
  }) {
    const calculatedAt = this.clock()
    const rows = Object.entries(input.scores).map(([scoreType, scoreValue]) => ({
      id: randomUUID(),
      tenant_id: input.tenantId,
      workspace_id: input.workspaceId,
      user_id: input.userId,
      hat_id: input.hatId,
      object_type: input.objectType,
      object_id: input.objectId,
      score_type: scoreType,
      score_value: scoreValue,
      score_version: SCORE_VERSION,
      score_evidence: jsonb({ source: 'activity_events_v1' }) as any,
      calculated_at: calculatedAt,
      created_at: calculatedAt,
    }))

    if (!rows.length) return
    await this.db
      .insertInto('object_behavior_scores')
      .values(rows)
      .onConflict((oc) =>
        oc
          .columns([
            'tenant_id',
            'workspace_id',
            'object_type',
            'object_id',
            'score_type',
            'score_version',
          ])
          .doUpdateSet((eb) => ({
            score_value: eb.ref('excluded.score_value'),
            score_evidence: eb.ref('excluded.score_evidence'),
            calculated_at: eb.ref('excluded.calculated_at'),
          }))
      )
      .execute()
  }
}

export const activityIntelligenceService = new ActivityIntelligenceService()
