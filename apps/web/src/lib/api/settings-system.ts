import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export type WorkerRuntimeSettingSource = 'override' | 'env' | 'default'
export type WorkerRuntimeRestartTarget = 'worker' | 'core' | 'core_and_worker'
export type WorkerRuntimeSettingValue = boolean | number | string[]

export interface WorkerRuntimeFieldState {
  key: string
  label: string
  category: 'worker' | 'heartbeat' | 'heavy_lanes' | 'dam' | 'chat_search' | 'chat_runtime'
  type: 'boolean' | 'number' | 'string_array'
  restart_target: WorkerRuntimeRestartTarget
  min?: number
  max?: number
  options?: string[]
  source: WorkerRuntimeSettingSource
  effective_value: WorkerRuntimeSettingValue
  override_value: WorkerRuntimeSettingValue | null
  env_value: WorkerRuntimeSettingValue | null
  default_value: WorkerRuntimeSettingValue
}

export interface WorkerRuntimeInstanceState {
  process_name: string | null
  status: string | null
  started_at: string | null
  last_seen_at: string | null
  restart_required: boolean
}

export type WorkerRuntimePressureWarningSeverity = 'info' | 'warning' | 'critical'

export interface WorkerRuntimePressureWarning {
  code: string
  severity: WorkerRuntimePressureWarningSeverity
  message: string
  settings: string[]
}

export type WorkerRuntimeStateWarningSeverity = WorkerRuntimePressureWarningSeverity

export interface WorkerRuntimeStateWarning {
  code: string
  severity: WorkerRuntimeStateWarningSeverity
  message: string
  settings: string[]
}

export interface WorkerRuntimeSettingsResponse {
  key: 'worker_runtime'
  version: 1
  revision: number
  settings: Record<string, WorkerRuntimeSettingValue>
  limited_safe_profile_label?: string
  limited_safe_profile?: Record<string, WorkerRuntimeSettingValue>
  effective_settings: Record<string, WorkerRuntimeSettingValue>
  effective_env: Record<string, string | undefined>
  fields: WorkerRuntimeFieldState[]
  pressure_warnings?: WorkerRuntimePressureWarning[]
  runtime_warnings?: WorkerRuntimeStateWarning[]
  updated_at: string | null
  runtime: {
    worker: WorkerRuntimeInstanceState | null
    core: WorkerRuntimeInstanceState | null
  }
}

export type WorkerRuntimeSettingsPatch = Record<string, WorkerRuntimeSettingValue | null>

export interface WorkerRuntimeSettingsMutation {
  values: WorkerRuntimeSettingsPatch
  expectedRevision: number
  reason: string
}

export const WORKER_RUNTIME_LIMITED_SAFE_PROFILE: Record<string, WorkerRuntimeSettingValue> = {
  SARA_WORKER_ENABLED_QUEUES: ['heartbeat_tick', 'connector', 'ai_employee', 'evidence_research'],
  HEARTBEAT_ENABLED: true,
  HEARTBEAT_ENABLED_LANES: ['connector.fetch'],
  HEARTBEAT_ASSET_EXTRACT_ENABLED: false,
  HEARTBEAT_ACTIVITY_AGGREGATE_ENABLED: false,
  HEARTBEAT_OBJECT_ENRICH_ENABLED: false,
  DAM_JOB_RUNNER_ENABLED: false,
}

export interface HeartbeatQueueMetric {
  queue: string
  waiting: number
  active: number
  delayed: number
  failed: number
  oldest_waiting_age_ms: number | null
}

export interface HeartbeatSystemDiagnostics {
  enabled: boolean
  rollout: {
    tools_prepared_enabled: boolean
    chat_prepared_reads_enabled: boolean
    canary_tenant_ids: string[]
    legacy_sync_queue_enabled: boolean
    legacy_sync_queue_emergency_enabled: boolean
  }
  config: {
    interval_seconds: number
    lease_seconds: number
    max_attempts: number
    retry_schedule_seconds: number[]
    batch_sizes: {
      connector: number
      spam: number
      enrich: number
      feed: number
    }
    worker_id: string
  }
  latest_tick: Record<string, unknown> | null
  queues: HeartbeatQueueMetric[]
  stuck_leases: {
    connector_fetch: number
    email_spam_scan: number
    email_enrich: number
    feed_materialize: number
  }
  communication_rebuild: {
    queue: HeartbeatQueueMetric | null
    summary: {
      total: number
      pending: number
      running: number
      completed: number
      failed: number
      latest_updated_at: string | null
    }
    recent_jobs?: Array<Record<string, unknown>>
  }
  recent_ticks: Array<Record<string, unknown>>
  recent_pipeline_runs: Array<Record<string, unknown>>
  generated_at: string
}

export async function getHeartbeatSystemDiagnostics(
  limit = 15
): Promise<HeartbeatSystemDiagnostics> {
  const params = new URLSearchParams({ limit: String(limit) })
  const response = await fetch(`${getApiBaseUrl()}/api/heartbeat/system?${params.toString()}`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })

  if (!response.ok) {
    throw new Error(
      `Failed to fetch heartbeat system diagnostics: ${response.status} ${response.statusText}`
    )
  }

  return response.json()
}

async function parseError(response: Response, fallback: string): Promise<Error> {
  const text = await response.text().catch(() => '')
  if (!text) return new Error(`${fallback}: ${response.status} ${response.statusText}`)
  try {
    const json = JSON.parse(text) as { error?: unknown; details?: unknown }
    const detail = typeof json.details === 'string' ? ` (${json.details})` : ''
    return new Error(`${typeof json.error === 'string' ? json.error : fallback}${detail}`)
  } catch {
    return new Error(text.slice(0, 300))
  }
}

export async function getWorkerRuntimeSettings(): Promise<WorkerRuntimeSettingsResponse> {
  const response = await fetch(`${getApiBaseUrl()}/api/admin/runtime-settings/worker`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })

  if (!response.ok) {
    throw await parseError(response, 'Failed to fetch worker runtime settings')
  }

  return response.json() as Promise<WorkerRuntimeSettingsResponse>
}

export async function updateWorkerRuntimeSettings(
  input: WorkerRuntimeSettingsMutation
): Promise<WorkerRuntimeSettingsResponse> {
  const response = await fetch(`${getApiBaseUrl()}/api/admin/runtime-settings/worker`, {
    method: 'PATCH',
    headers: {
      ...(await getAuthHeaders()),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      values: input.values,
      expected_revision: input.expectedRevision,
      reason: input.reason,
    }),
  })

  if (!response.ok) {
    throw await parseError(response, 'Failed to update worker runtime settings')
  }

  return response.json() as Promise<WorkerRuntimeSettingsResponse>
}
