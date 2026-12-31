import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export type AutomationTriggerType = 'event' | 'schedule' | 'manual'
export type AutomationRunTrigger = 'manual' | 'schedule' | 'event' | 'resume' | null
export type AutomationActionType = 'ai_agent' | 'system'
export type AutomationDestinationType =
  | 'task'
  | 'note'
  | 'deal'
  | 'ticket'
  | 'slack'
  | 'email'
  | 'webhook'
  | 'audit_only'
export type AutomationGuardType =
  | 'permission_check'
  | 'rate_limit'
  | 'quiet_hours'
  | 'requires_approval'
  | 'dry_run_only'

export interface RoutineCadence {
  kind: 'daily' | 'weekly' | 'monthly_day' | 'monthly_first_workday' | 'hourly'
  time?: string
  weekdays?: number[]
  day?: number
}

export type RoutinePreparation =
  | { kind: 'off' }
  | { kind: 'minutes'; minutes: number }
  | { kind: 'previous_evening'; time: string }

export interface RoutineProjection {
  can_disable?: boolean
  routine_delete_request?: { id: string; reason: string } | null
  routine_sara_locked?: boolean
  is_deleted?: boolean
  holder_agent_id?: string | null
  holder_name?: string | null
  signoff_user_id?: string | null
  signoff_name?: string | null
  report_failures?: boolean
  origin?: 'acceptance' | 'lane_test' | null
  cycle_status?:
    | 'gelaufen'
    | 'läuft'
    | 'vorbereitet'
    | 'fällig'
    | 'verpasst'
    | 'gescheitert'
    | 'übersprungen'
  cycle_note?: string | null
  next_runs?: string[]
  preparation?: RoutinePreparation
  preparation_summary?: string | null
  preparation_finished_at?: string | null
  recent_failed_cycles?: number
  recent_cycle_count?: number
}

export interface RoutineInput {
  name: string
  text: string
  cadence: RoutineCadence
  schedule_timezone?: string
  holder_agent_id?: string | null
  preparation?: RoutinePreparation
  prepare_before_minutes?: number | null
  overlap_policy?: 'erlaubt' | 'zusammengeführt' | 'blockiert'
  misfire_policy?: 'auto' | 'überspringen' | 'nachholen' | 'gebündelt'
  report_failures?: boolean
  is_enabled?: boolean
  is_deleted?: boolean
  routine_sara_locked?: boolean
}

export interface AutomationTrigger {
  id: string
  automation_id: string
  trigger_type: AutomationTriggerType
  event_key: string | null
  schedule_cron: string | null
  schedule_timezone: string | null
  source_provider: string | null
  cadence?: RoutineCadence | null
  next_run_at?: string | null
  prepare_before_minutes?: number | null
  overlap_policy?: 'erlaubt' | 'zusammengeführt' | 'blockiert'
  misfire_policy?: 'auto' | 'überspringen' | 'nachholen' | 'gebündelt'
  created_at: string
}

export interface AutomationFilter {
  id: string
  automation_id: string
  entity_type: string
  conditions: Record<string, unknown>
  created_at: string
}

export interface AutomationAggregation {
  id: string
  automation_id: string
  mode: 'single' | 'batch'
  max_items: number | null
  window: string | null
  group_by: string | null
  dedup_key: string | null
  created_at: string
}

export interface AutomationAction {
  id: string
  automation_id: string
  action_type: AutomationActionType
  agent_id: string | null
  system_action_key: string | null
  inputs: Record<string, unknown>
  outputs: Record<string, unknown>
  created_at: string
}

export interface AutomationDestination {
  id: string
  automation_id: string
  destination_type: AutomationDestinationType
  destination_ref: Record<string, unknown>
  created_at: string
}

export interface AutomationGuard {
  id: string
  automation_id: string
  guard_type: AutomationGuardType
  config: Record<string, unknown>
  created_at: string
}

export interface AutomationRun {
  id: string
  tenant_id: string
  automation_id: string
  trace_id: string
  status: 'queued' | 'running' | 'success' | 'partial' | 'failed' | 'blocked'
  started_at: string
  finished_at: string | null
  input_count: number
  output_count: number
  error: Record<string, unknown> | null
  created_at: string
}

export interface AutomationRunHistoryItem extends AutomationRun {
  trigger: AutomationRunTrigger
}

export interface AutomationRunHistoryPage {
  items: AutomationRunHistoryItem[]
  total: number
  offset: number
  limit: number
  has_more: boolean
  next_offset: number | null
}

export interface AutomationPreflightResult {
  status: 'ok' | 'warning' | 'blocked'
  blocked_reason: string[]
  warnings: string[]
  required_permissions: string[]
  missing_permissions: string[]
  checked_at: string
}

export interface Automation extends RoutineProjection {
  id: string
  tenant_id: string
  name: string
  description: string | null
  is_enabled: boolean
  dry_run_only: boolean
  enable_writes: boolean
  write_protected: boolean
  write_protected_at: string | null
  write_protected_by: string | null
  created_by: string | null
  updated_by: string | null
  created_at: string
  updated_at: string
  trigger: AutomationTrigger | null
  filters: AutomationFilter[]
  aggregation: AutomationAggregation | null
  actions: AutomationAction[]
  destinations: AutomationDestination[]
  guards: AutomationGuard[]
  recent_runs: AutomationRun[]
}

export interface AutomationListItem extends RoutineProjection {
  id: string
  tenant_id: string
  name: string
  description: string | null
  is_enabled: boolean
  dry_run_only: boolean
  enable_writes: boolean
  write_protected: boolean
  write_protected_at: string | null
  write_protected_by: string | null
  created_by: string | null
  updated_by: string | null
  created_at: string
  updated_at: string
  trigger: {
    trigger_type: AutomationTriggerType
    event_key: string | null
    source_provider: string | null
    cadence?: RoutineCadence | null
    schedule_cron?: string | null
    schedule_timezone?: string | null
    next_run_at?: string | null
    prepare_before_minutes?: number | null
    overlap_policy?: 'erlaubt' | 'zusammengeführt' | 'blockiert'
    misfire_policy?: 'auto' | 'überspringen' | 'nachholen' | 'gebündelt'
  } | null
  last_run: {
    id: string
    status: AutomationRun['status']
    started_at: string
    finished_at: string | null
    input_count: number
    output_count: number
    trace_id: string
    trigger: AutomationRunTrigger
  } | null
  consecutive_successful_scheduled_runs: number | null
}

export interface AutomationUpsertInput {
  name: string
  description?: string | null
  is_enabled?: boolean
  dry_run_only?: boolean
  enable_writes?: boolean
  trigger: {
    trigger_type: AutomationTriggerType
    event_key?: string | null
    schedule_cron?: string | null
    schedule_timezone?: string | null
    source_provider?: string | null
  }
  filters?: Array<{
    entity_type: string
    conditions?: Record<string, unknown>
  }>
  aggregation?: {
    mode: 'single' | 'batch'
    max_items?: number | null
    window?: string | null
    group_by?: string | null
    dedup_key?: string | null
  }
  actions: Array<{
    action_type: AutomationActionType
    agent_id?: string | null
    system_action_key?: string | null
    inputs?: Record<string, unknown>
    outputs?: Record<string, unknown>
  }>
  destinations?: Array<{
    destination_type: AutomationDestinationType
    destination_ref?: Record<string, unknown>
  }>
  guards?: Array<{
    guard_type: AutomationGuardType
    config?: Record<string, unknown>
  }>
}

export interface AutomationExportPayload {
  format: 'sara.automation.v1'
  exported_at: string
  source: {
    automation_id: string
    tenant_id: string
    name: string
  }
  automation: AutomationUpsertInput & {
    is_enabled?: boolean
  }
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const url = typeof window === 'undefined' ? `${getApiBaseUrl()}${path}` : path

  try {
    const authHeaders = (await getAuthHeaders()) as Record<string, string>
    const mergedHeaders: Record<string, string> = {
      ...authHeaders,
      ...((init?.headers as Record<string, string> | undefined) || {}),
    }

    // Fastify rejects empty JSON bodies when content-type is application/json.
    // For body-less requests (e.g. POST preflight/enable/disable), remove content-type.
    if (init?.body === undefined || init?.body === null) {
      delete mergedHeaders['Content-Type']
      delete mergedHeaders['content-type']
    }

    const response = await fetch(url, {
      ...init,
      headers: mergedHeaders,
      credentials: 'include',
      cache: 'no-store',
    })

    if (!response.ok) {
      let message = `${response.status} ${response.statusText}`
      try {
        const payload = await response.json()
        message = payload?.error?.message || payload?.error || message
      } catch {
        // Keep default message.
      }
      throw new Error(message)
    }

    return response.json()
  } catch (error) {
    if (error instanceof Error) {
      throw new Error(`Automation API request failed for ${path}: ${error.message}`)
    }
    throw new Error(`Automation API request failed for ${path}`)
  }
}

export async function getAutomations(): Promise<AutomationListItem[]> {
  return requestJson<AutomationListItem[]>('/api/automations')
}

export async function getAutomationById(id: string): Promise<Automation> {
  return requestJson<Automation>(`/api/automations/${id}`)
}

export async function createAutomation(input: AutomationUpsertInput) {
  return requestJson<{ automation: Automation; preflight?: AutomationPreflightResult }>(
    '/api/automations',
    {
      method: 'POST',
      body: JSON.stringify(input),
    }
  )
}

export async function updateAutomation(id: string, input: Partial<AutomationUpsertInput>) {
  return requestJson<{ automation: Automation; preflight?: AutomationPreflightResult }>(
    `/api/automations/${id}`,
    {
      method: 'PATCH',
      body: JSON.stringify(input),
    }
  )
}

export async function preflightAutomation(id: string): Promise<AutomationPreflightResult> {
  return requestJson<AutomationPreflightResult>(`/api/automations/${id}/preflight`, {
    method: 'POST',
  })
}

export async function enableAutomation(id: string) {
  return requestJson<{ automation: Automation; preflight: AutomationPreflightResult }>(
    `/api/automations/${id}/enable`,
    {
      method: 'POST',
    }
  )
}

export async function disableAutomation(id: string) {
  return requestJson<{ automation: Automation; preflight: AutomationPreflightResult }>(
    `/api/automations/${id}/disable`,
    {
      method: 'POST',
    }
  )
}

export async function setAutomationWriteProtect(id: string, enabled: boolean) {
  return requestJson<{ success: boolean; automation: Automation | null }>(
    `/api/automations/${id}/write-protect`,
    {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }
  )
}

export async function runAutomationNow(id: string, dryRunOverride?: boolean) {
  return requestJson<{ run: AutomationRun; preflight: AutomationPreflightResult }>(
    `/api/automations/${id}/run-now`,
    {
      method: 'POST',
      body: JSON.stringify(
        dryRunOverride === undefined
          ? {}
          : {
              dry_run_override: dryRunOverride,
            }
      ),
    }
  )
}

export async function getAutomationRuns(id: string, limit = 20): Promise<AutomationRun[]> {
  return requestJson<AutomationRun[]>(`/api/automations/${id}/runs?limit=${limit}`)
}

export async function getAutomationRunsPage(
  id: string,
  limit = 20,
  offset = 0
): Promise<AutomationRunHistoryPage> {
  return requestJson<AutomationRunHistoryPage>(
    `/api/automations/${id}/runs?limit=${limit}&offset=${offset}`
  )
}

export async function exportAutomation(id: string): Promise<AutomationExportPayload> {
  return requestJson<AutomationExportPayload>(`/api/automations/${id}/export`)
}

export async function importAutomation(
  payload: AutomationExportPayload,
  options?: {
    overwrite_automation_id?: string | null
    enable_after_import?: boolean
  }
) {
  return requestJson<{ automation: Automation; preflight: AutomationPreflightResult }>(
    '/api/automations/import',
    {
      method: 'POST',
      body: JSON.stringify({
        payload,
        overwrite_automation_id: options?.overwrite_automation_id ?? null,
        enable_after_import: options?.enable_after_import ?? false,
      }),
    }
  )
}

export interface AutomationAgentOption {
  id: string
  name: string
  status: 'active' | 'disabled' | 'archived'
  policy_id: string | null
}

export async function getAutomationAgents(): Promise<AutomationAgentOption[]> {
  return requestJson<AutomationAgentOption[]>(`/api/agents`)
}

export async function createRoutine(input: RoutineInput): Promise<Automation> {
  return requestJson<Automation>('/api/automations/routines', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export async function updateRoutine(id: string, input: Partial<RoutineInput>): Promise<Automation> {
  return requestJson<Automation>(`/api/automations/${encodeURIComponent(id)}/routine`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  })
}

export async function decideRoutineDeletion(
  routineId: string, requestId: string, decision: 'accept' | 'reject'
): Promise<Automation> {
  return requestJson<Automation>(`/api/automations/${encodeURIComponent(routineId)}/routine`, {
    method: 'PATCH',
    body: JSON.stringify({ delete_request: { id: requestId, decision } }),
  })
}

export interface HolidayRegionList {
  countries: Array<{ code: string; name: string; regions: Array<{ code: string; name: string }> }>
}

export interface HolidayPreview {
  regions: string[]
  derived_from_timezone: boolean
  timezone: string
  holidays: Array<{ date: string; name: string; regions: string[] }>
}

export function getAutomationHolidayRegions(): Promise<HolidayRegionList> {
  return requestJson<HolidayRegionList>('/api/automations/holidays/regions')
}

export function getAutomationHolidayPreview(regions?: string[]): Promise<HolidayPreview> {
  const query = regions === undefined ? '' : `?regions=${encodeURIComponent(regions.join(','))}`
  return requestJson<HolidayPreview>(`/api/automations/holidays/preview${query}`)
}
