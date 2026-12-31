import {
  ActivityEventsDiagnosticsResponseSchema,
  CompanyPulseResponseSchema,
  ObjectContextGraphResponseSchema,
  type ActivityEventDiagnosticRow as ContractActivityEventDiagnosticRow,
  type ActivityEventsDiagnosticsResponse as ContractActivityEventsDiagnosticsResponse,
  type ActivityQualityDiagnostics as ContractActivityQualityDiagnostics,
  type ObjectContextGraphResponse,
  type ActivityDestinationType,
  type CompanyPulseResponse,
} from '@sara/contracts'
import { getApiBaseUrl } from '@/lib/api-config'
import { authFetch, getAuthHeaders } from '@/lib/auth-utils'

export class ActivityIntelligenceRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly payload: unknown = null
  ) {
    super(message)
    this.name = 'ActivityIntelligenceRequestError'
  }
}

export function isActivityIntelligenceForbidden(error: unknown): boolean {
  return (
    error instanceof ActivityIntelligenceRequestError &&
    (error.status === 401 || error.status === 403)
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readErrorMessage(payload: unknown, fallback: string): string {
  if (!isRecord(payload)) return fallback
  const error = isRecord(payload.error) ? payload.error : null
  const message = error?.message ?? payload.message ?? payload.error
  return typeof message === 'string' && message.trim() ? message.trim().slice(0, 240) : fallback
}

function readErrorCode(payload: unknown, fallback: string): string {
  if (!isRecord(payload)) return fallback
  const error = isRecord(payload.error) ? payload.error : null
  const code = error?.code ?? payload.error_code ?? payload.code
  return typeof code === 'string' && code.trim() ? code.trim().slice(0, 100) : fallback
}

export async function getCompanyPulse(
  input: {
    windowDays?: number
    linkLimit?: number
    signal?: AbortSignal
  } = {}
): Promise<CompanyPulseResponse> {
  const params = new URLSearchParams()
  if (typeof input.windowDays === 'number') params.set('window_days', String(input.windowDays))
  if (typeof input.linkLimit === 'number') params.set('link_limit', String(input.linkLimit))
  const suffix = params.toString()
  const response = await authFetch(
    `${getApiBaseUrl()}/api/activity-intelligence/company-pulse${suffix ? `?${suffix}` : ''}`,
    { cache: 'no-store', signal: input.signal }
  )
  const payload: unknown = await response.json().catch(() => null)

  if (!response.ok) {
    throw new ActivityIntelligenceRequestError(
      response.status,
      readErrorCode(payload, 'ACTIVITY_INTELLIGENCE_REQUEST_FAILED'),
      readErrorMessage(payload, `Company Pulse request failed: ${response.statusText}`),
      payload
    )
  }

  const parsed = CompanyPulseResponseSchema.safeParse(payload)
  if (!parsed.success) {
    throw new ActivityIntelligenceRequestError(
      502,
      'INVALID_COMPANY_PULSE_RESPONSE',
      'The Company Pulse response was invalid.',
      payload
    )
  }
  return parsed.data
}

export interface ActivityEventRow {
  id: string
  event_type: string
  event_version: number
  occurred_at: string
  received_at: string
  user_id: string | null
  hat_id: string | null
  actor_type: string
  session_id: string | null
  device_id: string | null
  client: string | null
  app_version: string | null
  route: string | null
  surface: string | null
  entry_point: string | null
  referrer_surface: string | null
  object_type: string | null
  object_id: string | null
  object_title: string | null
  parent_object_type: string | null
  parent_object_id: string | null
  action: string
  result: string | null
  duration_ms: number | null
  metadata: Record<string, unknown>
  created_at: string
}

export interface ActivityQualitySummary {
  total: number
  missing_object_id: number
  missing_surface: number
  event_type_count: number
}

export interface ActivityEventsDebugResponse {
  events: ActivityEventRow[]
  next_cursor: string | null
  quality: ActivityQualitySummary
}

export interface ActivityEventsDebugFilters {
  userId?: string
  eventType?: string
  objectType?: string
  objectId?: string
  sessionId?: string
  surface?: string
  from?: string
  to?: string
  limit?: number
  cursor?: string
}

export async function getActivityEventsDebug(
  filters: ActivityEventsDebugFilters = {}
): Promise<ActivityEventsDebugResponse> {
  const params = new URLSearchParams()
  if (filters.userId) params.set('user_id', filters.userId)
  if (filters.eventType) params.set('event_type', filters.eventType)
  if (filters.objectType) params.set('object_type', filters.objectType)
  if (filters.objectId) params.set('object_id', filters.objectId)
  if (filters.sessionId) params.set('session_id', filters.sessionId)
  if (filters.surface) params.set('surface', filters.surface)
  if (filters.from) params.set('from', filters.from)
  if (filters.to) params.set('to', filters.to)
  if (filters.limit) params.set('limit', String(filters.limit))
  if (filters.cursor) params.set('cursor', filters.cursor)

  const suffix = params.toString()
  const response = await fetch(
    `${getApiBaseUrl()}/api/activity-events/debug${suffix ? `?${suffix}` : ''}`,
    {
      headers: await getAuthHeaders(),
      cache: 'no-store',
    }
  )

  if (!response.ok) {
    throw new Error(`Failed to fetch activity events: ${response.status} ${response.statusText}`)
  }

  return response.json()
}

export interface RecentActivityItem {
  object_type: ActivityDestinationType
  object_id: string
  title: string
  href: string
  last_opened_at: string
  /** A short literal line, only for some types (mail excerpt). */
  detail?: string
}

export interface RecentActivityResponse {
  items: RecentActivityItem[]
  next_offset?: number | null
  remaining?: number
}

/** One page of the owner's own "where I was" list, mails included. */
export async function getActivityRecentsPage(input: {
  limit: number
  offset: number
  types?: readonly ActivityDestinationType[]
}): Promise<RecentActivityResponse> {
  const params = new URLSearchParams({ limit: String(input.limit), offset: String(input.offset), mail: '1' })
  if (input.types?.length) params.set('types', input.types.join(','))
  const response = await fetch(`${getApiBaseUrl()}/api/activity-intelligence/recents?${params}`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })
  if (!response.ok) {
    throw new Error(`Failed to fetch recent activity: ${response.status} ${response.statusText}`)
  }
  return (await response.json()) as RecentActivityResponse
}

export async function getActivityRecents(limit?: number): Promise<RecentActivityItem[]> {
  const params = new URLSearchParams()
  if (limit) params.set('limit', String(limit))

  const suffix = params.toString()
  const response = await fetch(
    `${getApiBaseUrl()}/api/activity-intelligence/recents${suffix ? `?${suffix}` : ''}`,
    {
      headers: await getAuthHeaders(),
      cache: 'no-store',
    }
  )

  if (!response.ok) {
    throw new Error(`Failed to fetch recent activity: ${response.status} ${response.statusText}`)
  }

  const data: RecentActivityResponse = await response.json()
  return data.items
}

/**
 * One row of `daily_user_metrics`, as returned by `GET /api/activity-intelligence/daily-metrics`
 * (`ActivityIntelligenceService.getDailyMetrics`, a plain `selectAll()`). `bigint` columns come
 * back as `string` under node-postgres' default type parsers (no `setTypeParser` is installed in
 * this repo); `integer` columns come back as `number`.
 */
export interface DailyUserMetric {
  id: string
  tenant_id: string
  workspace_id: string
  user_id: string
  hat_id: string | null
  metric_date: string
  timezone: string
  first_active_at: string | null
  last_active_at: string | null
  session_count: number
  total_duration_ms: string
  total_active_ms: string | number | null
  total_idle_ms: string | number | null
  surfaces_opened_count: number
  unique_surfaces_count: number
  unique_objects_touched_count: number
  todo_captured_count: number
  todo_converted_count: number
  todo_ignored_count: number
  task_created_count: number
  task_started_count: number
  task_completed_count: number
  task_postponed_count: number
  task_blocked_count: number
  task_unblocked_count: number
  task_reopened_count: number
  sprint_started_count: number
  sprint_completed_count: number
  sprint_abandoned_count: number
  sprint_total_planned_minutes: number
  sprint_total_actual_ms: string
  sara_suggestion_generated_count: number
  sara_suggestion_accepted_count: number
  sara_suggestion_rejected_count: number
  sara_suggestion_ignored_count: number
  permission_requested_count: number
  permission_approved_count: number
  permission_denied_count: number
  tool_execution_started_count: number
  tool_execution_completed_count: number
  tool_execution_failed_count: number
  open_task_count: number
  overdue_task_count: number
  blocked_task_count: number
  stale_task_count: number
  metadata: Record<string, unknown>
  calculated_at: string
  created_at: string
  updated_at: string
}

export interface DailyActivityMetricsResponse {
  ok: true
  metrics: DailyUserMetric[]
}

export interface DailyActivityMetricsFilters {
  from: string
  to: string
  timezone?: string
}

export async function getDailyActivityMetrics(
  filters: DailyActivityMetricsFilters
): Promise<DailyUserMetric[]> {
  const params = new URLSearchParams()
  params.set('from', filters.from)
  params.set('to', filters.to)
  if (filters.timezone) params.set('timezone', filters.timezone)

  const response = await fetch(
    `${getApiBaseUrl()}/api/activity-intelligence/daily-metrics?${params.toString()}`,
    {
      headers: await getAuthHeaders(),
      cache: 'no-store',
    }
  )

  if (!response.ok) {
    throw new Error(`Failed to fetch daily metrics: ${response.status} ${response.statusText}`)
  }

  const data: DailyActivityMetricsResponse = await response.json()
  return data.metrics
}

/**
 * One row of `object_behavior_profile`, as returned by
 * `GET /api/activity-intelligence/object-behavior` (`ActivityIntelligenceService.getObjectBehavior`,
 * falling back to `recalculateObjectProfile` on first read). `bigint` columns come back as `string`
 * under node-postgres' default type parsers (no `setTypeParser` is installed in this repo);
 * `integer` columns come back as `number`.
 */
export interface ObjectBehaviorScoreSummary {
  stale_score: number
  friction_score: number
  support_needed_score: number
  drift_score: number
}

export interface ObjectBehaviorProfile {
  id: string
  tenant_id: string
  workspace_id: string
  user_id: string | null
  hat_id: string | null
  object_type: string
  object_id: string
  object_title: string | null
  parent_object_type: string | null
  parent_object_id: string | null
  first_seen_at: string | null
  last_touched_at: string | null
  last_state_change_at: string | null
  open_count: number
  view_count: number
  update_count: number
  total_view_duration_ms: string
  total_active_duration_ms: string | number | null
  total_idle_duration_ms: string | number | null
  completed_count: number
  postponed_count: number
  blocked_count: number
  unblocked_count: number
  reopened_count: number
  sprint_started_count: number
  sprint_completed_count: number
  sprint_abandoned_count: number
  sara_suggestion_count: number
  sara_suggestion_accepted_count: number
  sara_suggestion_rejected_count: number
  current_status: string | null
  current_priority: string | null
  current_category: string | null
  known_friction_reason: string | null
  recommended_support_level: number | null
  recommended_next_action: string | null
  current_score_summary: ObjectBehaviorScoreSummary
  metadata: Record<string, unknown>
  calculated_at: string
  created_at: string
  updated_at: string
}

export interface ObjectBehaviorResponse {
  ok: true
  profile: ObjectBehaviorProfile | null
}

export async function getObjectBehavior(
  objectType: string,
  objectId: string
): Promise<ObjectBehaviorProfile | null> {
  const params = new URLSearchParams()
  params.set('object_type', objectType)
  params.set('object_id', objectId)

  const response = await fetch(
    `${getApiBaseUrl()}/api/activity-intelligence/object-behavior?${params.toString()}`,
    {
      headers: await getAuthHeaders(),
      cache: 'no-store',
    }
  )

  if (!response.ok) {
    throw new Error(`Failed to fetch object behavior: ${response.status} ${response.statusText}`)
  }

  const data: ObjectBehaviorResponse = await response.json()
  return data.profile
}

export interface SupportLevelTaskItem {
  object_type: 'task'
  object_id: string
  title: string
  href: string
  support_level: number
  friction_reason: string | null
  last_friction_check_at: string | null
}

export interface SupportLevelSummary {
  tasks_needing_support: number
  elevated_support_count: number
  most_common_friction_reason: string | null
}

export interface SupportLevelOverview {
  summary: SupportLevelSummary
  items: SupportLevelTaskItem[]
}

export async function getSupportLevelOverview(limit?: number): Promise<SupportLevelOverview> {
  const params = new URLSearchParams()
  if (limit) params.set('limit', String(limit))

  const suffix = params.toString()
  const response = await fetch(
    `${getApiBaseUrl()}/api/activity-intelligence/support-level${suffix ? `?${suffix}` : ''}`,
    {
      headers: await getAuthHeaders(),
      cache: 'no-store',
    }
  )

  if (!response.ok) {
    throw new Error(`Failed to fetch support level: ${response.status} ${response.statusText}`)
  }

  const data: SupportLevelOverview = await response.json()
  return data
}

export type ActivityEventDiagnosticRow = ContractActivityEventDiagnosticRow
export type ActivityQualityDiagnostics = ContractActivityQualityDiagnostics
export type ActivityEventsDiagnosticsResponse = ContractActivityEventsDiagnosticsResponse

type ActivityDiagnosticsFilters = ActivityEventsDebugFilters & { signal?: AbortSignal }

function activityDiagnosticsUrl(filters: ActivityDiagnosticsFilters): string {
  const params = new URLSearchParams()
  if (filters.userId) params.set('user_id', filters.userId)
  if (filters.eventType) params.set('event_type', filters.eventType)
  if (filters.objectType) params.set('object_type', filters.objectType)
  if (filters.objectId) params.set('object_id', filters.objectId)
  if (filters.sessionId) params.set('session_id', filters.sessionId)
  if (filters.surface) params.set('surface', filters.surface)
  if (filters.from) params.set('from', filters.from)
  if (filters.to) params.set('to', filters.to)
  if (filters.limit) params.set('limit', String(filters.limit))
  if (filters.cursor) params.set('cursor', filters.cursor)
  const suffix = params.toString()
  return `${getApiBaseUrl()}/api/activity-events/debug${suffix ? `?${suffix}` : ''}`
}

async function getActivityDiagnosticsPayload(url: string, signal?: AbortSignal): Promise<unknown> {
  const response = await authFetch(url, { cache: 'no-store', signal })
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    throw new ActivityIntelligenceRequestError(
      response.status,
      readErrorCode(payload, 'ACTIVITY_DIAGNOSTICS_REQUEST_FAILED'),
      readErrorMessage(payload, `Activity diagnostics request failed: ${response.statusText}`),
      payload
    )
  }
  return payload
}

/** Full Quality/event contract for the new Activity Overview without changing the legacy client. */
export async function getActivityEventsDiagnostics(
  filters: ActivityDiagnosticsFilters = {}
): Promise<ActivityEventsDiagnosticsResponse> {
  const payload = await getActivityDiagnosticsPayload(
    activityDiagnosticsUrl(filters),
    filters.signal
  )
  const parsed = ActivityEventsDiagnosticsResponseSchema.safeParse(payload)
  if (!parsed.success) {
    throw new ActivityIntelligenceRequestError(
      502,
      'INVALID_ACTIVITY_DIAGNOSTICS_RESPONSE',
      'The activity diagnostics response was invalid.',
      payload
    )
  }
  return parsed.data
}

export async function getObjectContextGraph(
  objectType: string,
  objectId: string,
  depth = 1,
  signal?: AbortSignal
): Promise<ObjectContextGraphResponse> {
  const params = new URLSearchParams({
    object_type: objectType,
    object_id: objectId,
    depth: String(depth),
  })
  const payload = await getActivityDiagnosticsPayload(
    `${getApiBaseUrl()}/api/activity-intelligence/object-graph?${params.toString()}`,
    signal
  )
  const parsed = ObjectContextGraphResponseSchema.safeParse(payload)
  if (!parsed.success) {
    throw new ActivityIntelligenceRequestError(
      502,
      'INVALID_OBJECT_CONTEXT_GRAPH_RESPONSE',
      'The object context graph response was invalid.',
      payload
    )
  }
  return parsed.data
}

export interface TaskSupportOption {
  support_type: string
  label: string
  support_level: number
  recommended: boolean
}

export interface TaskSupportState {
  id: string
  tenant_id: string
  hat_id: string
  title: string
  status: string
  priority: string
  energy_required: string
  cognitive_load: string
  emotional_friction: string
  support_level: number
  support_source: string | null
  friction_reason: string | null
  friction_source: string | null
  friction_reason_details: string | null
  blocked_reason: string | null
  blocked_by_text: string | null
  waiting_for_object_type: string | null
  waiting_for_object_id: string | null
  waiting_for_person_name: string | null
  waiting_since: string | null
  follow_up_at: string | null
  definition_of_done: string | null
  next_action: string | null
  last_friction_check_at: string | null
  last_support_offered_at: string | null
  last_support_accepted_at: string | null
  last_support_rejected_at: string | null
  support_options: TaskSupportOption[]
}

export async function getTaskSupport(
  taskId: string,
  signal?: AbortSignal
): Promise<TaskSupportState> {
  const response = await authFetch(
    `${getApiBaseUrl()}/api/activity-intelligence/tasks/${encodeURIComponent(taskId)}/support`,
    { cache: 'no-store', signal }
  )
  const payload: unknown = await response.json().catch(() => null)

  if (!response.ok) {
    throw new ActivityIntelligenceRequestError(
      response.status,
      readErrorCode(payload, 'TASK_SUPPORT_REQUEST_FAILED'),
      readErrorMessage(payload, `Task support request failed: ${response.statusText}`),
      payload
    )
  }

  if (!isRecord(payload) || !isRecord(payload.state)) {
    throw new ActivityIntelligenceRequestError(
      502,
      'INVALID_TASK_SUPPORT_RESPONSE',
      'The task support response was invalid.',
      payload
    )
  }

  return payload.state as unknown as TaskSupportState
}
