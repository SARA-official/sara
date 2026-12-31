import { z } from 'zod'

import { isActivityDestinationType, type ActivityDestinationType } from './activity-destination-types'

export * from './activity-destination-types'

/**
 * Activity event names are open to new domains and actions, while destination lifecycle names are
 * derived from the registry above. Web and Core can therefore share one wire type without keeping
 * independent exhaustive event lists.
 */
export type ActivityEventType<
  Domain extends string = string,
  Action extends string = string,
> = `${Domain}.${Action}`

export const ACTIVITY_ACTOR_TYPES = [
  'human_user',
  'sara_ai',
  'system',
  'automation',
  'integration',
] as const
export type ActivityActorType = (typeof ACTIVITY_ACTOR_TYPES)[number]

export const ACTIVITY_CLIENTS = ['web', 'mobile', 'backend', 'worker', 'integration'] as const
export type ActivityClient = (typeof ACTIVITY_CLIENTS)[number]

export const ACTIVITY_RESULTS = [
  'success',
  'failure',
  'cancelled',
  'ignored',
  'accepted',
  'rejected',
  'snoozed',
  'unknown',
] as const
export type ActivityResult = (typeof ACTIVITY_RESULTS)[number]

export const ACTIVITY_DESTINATION_CLOSE_REASONS = [
  'object_switch',
  'surface_leave',
  'pagehide',
  'session_rollover',
  'object_deleted',
] as const
export type ActivityDestinationCloseReason = (typeof ACTIVITY_DESTINATION_CLOSE_REASONS)[number]

export interface ActivityDestination {
  objectType: ActivityDestinationType
  objectId: string
  objectTitle?: string | null
  canonicalHref: string
  surface: string
  parentObjectType?: string | null
  parentObjectId?: string | null
}

/**
 * Daily projection rows retain their legacy numeric backlog columns for wire compatibility, but
 * the event projection does not materialize historical backlog snapshots. Consumers must not
 * interpret those numeric columns as trustworthy historical facts.
 */
export const DAILY_METRICS_HISTORICAL_BACKLOG_UNAVAILABLE = Object.freeze({
  state: 'unavailable' as const,
  reason: 'HISTORICAL_BACKLOG_NOT_MATERIALIZED' as const,
})

export interface ActivityEventContext {
  route?: string | null
  surface?: string | null
  entry_point?: string | null
  referrer_surface?: string | null
}

export interface ActivityEventObject {
  object_type?: string | null
  object_id?: string | null
  object_title?: string | null
  parent_object_type?: string | null
  parent_object_id?: string | null
}

export interface ActivityEventSession {
  session_id?: string | null
  device_id?: string | null
  client?: ActivityClient | null
  app_version?: string | null
}

/**
 * Version-one ingestion wire contract. Destination fields stay optional so clients predating
 * Activity Intelligence v2 remain valid while destination-aware clients can send stable event and
 * visit identities.
 */
export interface ActivityEventPayload {
  client_event_id?: string | null
  visit_id?: string | null
  timezone?: string | null
  destination_href?: string | null
  event_type: ActivityEventType
  event_version?: number
  occurred_at: string
  actor_type?: ActivityActorType
  hat_id?: string | null
  action: string
  result?: ActivityResult | null
  duration_ms?: number | null
  context?: ActivityEventContext
  object?: ActivityEventObject
  session?: ActivityEventSession
  metadata?: Record<string, unknown>
}

const activityDestinationTypeSchema = z
  .string()
  .refine(isActivityDestinationType, 'Unrecognized activity destination type')
  .transform((value) => value as ActivityDestinationType)

const measuredTimestampSchema = z.string().datetime({ offset: true })

export const CompanyPulseBlockScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('workspace'),
    tenant_id: z.string().uuid(),
    workspace_id: z.string().uuid(),
    user_id: z.null(),
  }),
  z.strictObject({
    kind: z.literal('partial'),
    tenant_id: z.string().uuid(),
    workspace_id: z.string().uuid(),
    user_id: z.null(),
  }),
  z.strictObject({
    kind: z.literal('tenant'),
    tenant_id: z.string().uuid(),
    workspace_id: z.null(),
    user_id: z.null(),
  }),
  z.strictObject({
    kind: z.literal('viewer'),
    tenant_id: z.string().uuid(),
    workspace_id: z.string().uuid(),
    user_id: z.string().uuid(),
  }),
])

export type CompanyPulseBlockScope = z.infer<typeof CompanyPulseBlockScopeSchema>

export const CompanyPulseBlockScopesSchema = z.strictObject({
  activity: CompanyPulseBlockScopeSchema,
  backlog: CompanyPulseBlockScopeSchema,
  friction_support: CompanyPulseBlockScopeSchema,
  links: CompanyPulseBlockScopeSchema,
  daily_series: CompanyPulseBlockScopeSchema,
  quality: CompanyPulseBlockScopeSchema,
  freshness: CompanyPulseBlockScopeSchema,
  aggregation: CompanyPulseBlockScopeSchema,
})

export type CompanyPulseBlockScopes = z.infer<typeof CompanyPulseBlockScopesSchema>

const companyPulseDailyDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

export const CompanyPulseDailySeriesPointSchema = z.strictObject({
  date: companyPulseDailyDateSchema,
  event_count: z.number().int().nonnegative(),
  active_user_count: z.number().int().nonnegative(),
  unique_object_count: z.number().int().nonnegative(),
  task_created_count: z.number().int().nonnegative(),
  task_completed_count: z.number().int().nonnegative(),
  task_blocked_count: z.number().int().nonnegative(),
  sprint_started_count: z.number().int().nonnegative(),
  sprint_completed_count: z.number().int().nonnegative(),
  suggestion_generated_count: z.number().int().nonnegative(),
  suggestion_accepted_count: z.number().int().nonnegative(),
  approval_requested_count: z.number().int().nonnegative(),
  approval_approved_count: z.number().int().nonnegative(),
  approval_denied_count: z.number().int().nonnegative(),
  latest_event_occurred_at: measuredTimestampSchema.nullable(),
  latest_event_received_at: measuredTimestampSchema.nullable(),
})

export type CompanyPulseDailySeriesPoint = z.infer<typeof CompanyPulseDailySeriesPointSchema>

export const CompanyPulseDailySeriesSchema = z.strictObject({
  state: z.enum(['available', 'partial', 'unavailable']),
  basis: z.literal('activity_events.occurred_at'),
  timezone: z.literal('UTC'),
  from: measuredTimestampSchema,
  to: measuredTimestampSchema,
  points: z.array(CompanyPulseDailySeriesPointSchema).max(31),
  limitations: z.array(z.string().min(1)),
})

export type CompanyPulseDailySeries = z.infer<typeof CompanyPulseDailySeriesSchema>

/** Coverage is limited to recorded close events in this read's existing scope. */
const recordedCloseDurationCoverageSchema = z.strictObject({
  state: z.enum(['complete', 'partial', 'unavailable']),
  basis: z.enum(['recorded_surface_closes', 'recorded_destination_closes']),
  recorded_close_count: z.number().int().nonnegative().nullable(),
  instrumented_close_count: z.number().int().nonnegative().nullable(),
  active_duration_ms: z.number().int().nonnegative().nullable(),
  idle_duration_ms: z.number().int().nonnegative().nullable(),
})

export const CompanyPulseQualitySchema = z.strictObject({
  state: z.enum(['available', 'partial', 'unavailable']),
  attribution: z.enum(['workspace', 'partial', 'unattributed']).optional(),
  basis: z.literal('activity_events.occurred_at'),
  measured_at: measuredTimestampSchema,
  diagnostics: z.lazy(() => ActivityQualityDiagnosticsSchema).nullable(),
  duration_coverage: recordedCloseDurationCoverageSchema.optional(),
  limitations: z.array(z.string().min(1)),
})

export type CompanyPulseQuality = z.infer<typeof CompanyPulseQualitySchema>

export const CompanyPulseAggregationSchema = z.strictObject({
  state: z.enum(['current', 'stale', 'running', 'error', 'unavailable']),
  processing_state: z.enum(['current', 'stale', 'unavailable']),
  backlog_state: z.enum(['current', 'stale', 'unavailable']),
  worker_key: z.literal('activity.aggregate.v1'),
  measured_at: measuredTimestampSchema,
  last_processed_event_created_at: measuredTimestampSchema.nullable(),
  last_processed_event_id: z.string().uuid().nullable(),
  latest_event_created_at: measuredTimestampSchema.nullable(),
  pending_event_count: z.number().int().nonnegative().nullable(),
  last_success_at: measuredTimestampSchema.nullable(),
  lag_seconds: z.number().int().nonnegative().nullable(),
  next_retry_at: measuredTimestampSchema.nullable(),
  limitations: z.array(z.string().min(1)),
})

export type CompanyPulseAggregation = z.infer<typeof CompanyPulseAggregationSchema>

/**
 * A bounded, read-only workspace pulse. Activity counts are derived directly from immutable
 * activity events inside `window`; backlog and support counts are current snapshots measured at
 * `as_of`. They are intentionally separate so current task state is never presented as history.
 */
export const CompanyPulseResponseSchema = z.strictObject({
  schema: z.literal('sara.activity-intelligence.company-pulse.v1'),
  scope: z.strictObject({
    kind: z.literal('workspace'),
    tenant_id: z.string().uuid(),
    workspace_id: z.string().uuid(),
    user_id: z.string().uuid(),
  }),
  as_of: measuredTimestampSchema,
  window: z.strictObject({
    basis: z.literal('activity_events.occurred_at'),
    days: z.number().int().min(1).max(30),
    from: measuredTimestampSchema,
    to: measuredTimestampSchema,
  }),
  freshness: z.strictObject({
    state: z.enum(['current', 'stale', 'unavailable']),
    measured_at: measuredTimestampSchema,
    current_within_seconds: z.number().int().positive(),
    lag_seconds: z.number().int().nonnegative().nullable(),
    latest_event_occurred_at: measuredTimestampSchema.nullable(),
    latest_event_received_at: measuredTimestampSchema.nullable(),
    latest_projection_calculated_at: measuredTimestampSchema.nullable(),
  }),
  block_scopes: CompanyPulseBlockScopesSchema.optional(),
  daily_series: CompanyPulseDailySeriesSchema.optional(),
  quality: CompanyPulseQualitySchema.optional(),
  aggregation: CompanyPulseAggregationSchema.optional(),
  coverage: z.strictObject({
    state: z.enum(['complete', 'partial']),
    sources: z.strictObject({
      activity_events: z.literal('complete'),
      current_tasks: z.literal('complete'),
      friction_support: z.literal('complete'),
      authorized_links: z.enum(['complete', 'partial']),
      daily_projection: z.enum(['available', 'unavailable']),
      quality: z.enum(['available', 'partial', 'unavailable']).optional(),
      aggregation: z.enum(['current', 'stale', 'running', 'error', 'unavailable']).optional(),
    }),
    limitations: z.array(z.string().min(1)),
  }),
  activity: z.strictObject({
    state: z.literal('available'),
    event_count: z.number().int().nonnegative(),
    active_user_count: z.number().int().nonnegative(),
    active_day_count: z.number().int().nonnegative(),
    unique_object_count: z.number().int().nonnegative(),
    task_created_count: z.number().int().nonnegative(),
    task_completed_count: z.number().int().nonnegative(),
    task_blocked_count: z.number().int().nonnegative(),
    sprint_started_count: z.number().int().nonnegative(),
    sprint_completed_count: z.number().int().nonnegative(),
    suggestion_generated_count: z.number().int().nonnegative(),
    suggestion_accepted_count: z.number().int().nonnegative(),
    approval_requested_count: z.number().int().nonnegative(),
    approval_approved_count: z.number().int().nonnegative(),
    approval_denied_count: z.number().int().nonnegative(),
  }),
  backlog: z.strictObject({
    state: z.literal('available'),
    basis: z.literal('current_task_rows'),
    measured_at: measuredTimestampSchema,
    open_count: z.number().int().nonnegative(),
    overdue_count: z.number().int().nonnegative(),
    blocked_count: z.number().int().nonnegative(),
    stale: z.strictObject({
      state: z.literal('unavailable'),
      count: z.null(),
      reason: z.literal('CANONICAL_STALE_PREDICATE_UNAVAILABLE'),
    }),
  }),
  friction_support: z.strictObject({
    state: z.literal('available'),
    measured_at: measuredTimestampSchema,
    tasks_needing_support: z.number().int().nonnegative(),
    elevated_support_count: z.number().int().nonnegative(),
    most_common_friction_reason: z.string().nullable(),
  }),
  links: z
    .array(
      z.strictObject({
        object_type: activityDestinationTypeSchema,
        object_id: z.string().uuid(),
        title: z.string().min(1),
        href: z.string().startsWith('/'),
        last_activity_at: measuredTimestampSchema,
      })
    )
    .max(10),
})

export type CompanyPulseResponse = z.infer<typeof CompanyPulseResponseSchema>

const activityDiagnosticTimestampSchema = z.string().datetime({ offset: true })

/** Full diagnostic event row returned by the workspace runtime-diagnostics debug endpoint. */
export const ActivityEventDiagnosticRowSchema = z
  .object({
    id: z.string().uuid(),
    client_event_id: z.string().uuid().nullable(),
    visit_id: z.string().uuid().nullable(),
    timezone: z.string().nullable(),
    destination_href: z.string().nullable(),
    event_type: z.string().min(1),
    event_version: z.number().int().positive(),
    occurred_at: activityDiagnosticTimestampSchema,
    received_at: activityDiagnosticTimestampSchema,
    workspace_id: z.string().uuid(),
    tenant_id: z.string().uuid(),
    user_id: z.string().uuid().nullable(),
    hat_id: z.string().uuid().nullable(),
    actor_type: z.string().min(1),
    session_id: z.string().uuid().nullable(),
    device_id: z.string().nullable(),
    client: z.string().nullable(),
    app_version: z.string().nullable(),
    route: z.string().nullable(),
    surface: z.string().nullable(),
    entry_point: z.string().nullable(),
    referrer_surface: z.string().nullable(),
    object_type: z.string().nullable(),
    object_id: z.string().uuid().nullable(),
    object_title: z.string().nullable(),
    parent_object_type: z.string().nullable(),
    parent_object_id: z.string().uuid().nullable(),
    action: z.string().min(1),
    result: z.string().nullable(),
    duration_ms: z.number().int().nonnegative().nullable(),
    metadata: z.record(z.string(), z.unknown()),
    created_at: activityDiagnosticTimestampSchema,
  })
  .passthrough()

export type ActivityEventDiagnosticRow = z.infer<typeof ActivityEventDiagnosticRowSchema>

/**
 * Quality fields are optional beyond the original four so an older compatible Core can still be
 * read safely. The current Core implementation returns every field listed here, including durable
 * invalid-attempt counts from activity_event_quality_attempt.
 */
export const ActivityQualityDiagnosticsSchema = z
  .object({
    total: z.number().int().nonnegative(),
    missing_object_id: z.number().int().nonnegative(),
    missing_surface: z.number().int().nonnegative(),
    event_type_count: z.number().int().nonnegative(),
    destination_open_count: z.number().int().nonnegative().optional(),
    destination_close_count: z.number().int().nonnegative().optional(),
    missing_visit_id: z.number().int().nonnegative().optional(),
    missing_destination_href: z.number().int().nonnegative().optional(),
    missing_object_title: z.number().int().nonnegative().optional(),
    orphan_close_count: z.number().int().nonnegative().optional(),
    stale_open_visit_count: z.number().int().nonnegative().optional(),
    duplicate_client_event_attempt_count: z.number().int().nonnegative().optional(),
    invalid_event_count: z.number().int().nonnegative().optional(),
    active_duration_ms: z.number().int().nonnegative().optional(),
    idle_duration_ms: z.number().int().nonnegative().optional(),
    visible_duration_ms: z.number().int().nonnegative().optional(),
  })
  .passthrough()

export type ActivityQualityDiagnostics = z.infer<typeof ActivityQualityDiagnosticsSchema>

export const ActivityEventsDiagnosticsResponseSchema = z.object({
  events: z.array(ActivityEventDiagnosticRowSchema),
  next_cursor: z.string().nullable(),
  quality: ActivityQualityDiagnosticsSchema,
})

export type ActivityEventsDiagnosticsResponse = z.infer<
  typeof ActivityEventsDiagnosticsResponseSchema
>

export const ObjectRelationshipSchema = z.object({
  id: z.string().uuid(),
  tenant_id: z.string().uuid(),
  workspace_id: z.string().uuid(),
  user_id: z.string().uuid().nullable(),
  hat_id: z.string().uuid().nullable(),
  source_object_type: z.string().min(1),
  source_object_id: z.string().uuid(),
  relationship_type: z.string().min(1),
  target_object_type: z.string().min(1),
  target_object_id: z.string().uuid(),
  confidence: z.coerce.number().min(0).max(1),
  source: z.string().min(1),
  confirmed_by_user: z.boolean(),
  created_by_actor_type: z.string().min(1),
  created_by_user_id: z.string().uuid().nullable(),
  metadata: z.record(z.string(), z.unknown()),
  created_at: activityDiagnosticTimestampSchema,
  updated_at: activityDiagnosticTimestampSchema,
  deleted_at: activityDiagnosticTimestampSchema.nullable(),
})

export type ObjectRelationship = z.infer<typeof ObjectRelationshipSchema>

export const ObjectContextGraphResponseSchema = z.object({
  ok: z.literal(true),
  graph: z.object({
    depth: z.union([z.literal(1), z.literal(2)]),
    relationships: z.array(ObjectRelationshipSchema),
  }),
})

export type ObjectContextGraphResponse = z.infer<typeof ObjectContextGraphResponseSchema>
