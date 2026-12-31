import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

/**
 * Client for `GET /api/processes/run-inventory`: one row per AI run type and background process,
 * with three separate layers (configured, bound on the worker, observed from finished rows).
 * `null` always means "not known" and is shown as a question mark, never as zero.
 */

export type RunInventoryKind =
  | 'agent_run'
  | 'ai_workload'
  | 'heartbeat_lane'
  | 'scheduled_job'
  | 'prepared_lane'
  | 'queue_worker'
  | 'tool_run'
  | 'automation'

export type RunInventoryVerdict = 'active' | 'waiting' | 'not_running' | 'off' | 'unknown'

export interface RunInventoryReason {
  code: string
  detail: string | null
}

export interface RunInventoryBreakdownRow {
  key: string
  status: string | null
  count: number
  count_24h: number | null
  count_7d: number | null
  last_at: string | null
  oldest_at: string | null
}

export interface RunInventoryEntry {
  id: string
  kind: RunInventoryKind
  key: string
  label: string
  description: string | null
  parent_key: string | null
  in_registry: boolean
  defined_in: string | null
  trigger: { kind: string | null; detail: string | null }
  executor: {
    queue: string | null
    workload: string | null
    provider: string | null
    model: string | null
    requires_ai: boolean | null
  }
  configured: { value: boolean | null; source: string | null; detail: string | null }
  rendered: { value: boolean | null; source: string | null; detail: string | null }
  observed: {
    measured: boolean
    source: string | null
    scope: 'tenant' | 'worker' | null
    window_days: number | null
    last_success_at: string | null
    last_failure_at: string | null
    last_activity_at: string | null
    count_24h: number | null
    count_7d: number | null
    failed_7d: number | null
    pending: number | null
    never_started: number | null
    stale_in_progress: number | null
    oldest_pending_at: string | null
  }
  cost: {
    amount_micros_24h: number | null
    amount_micros_7d: number | null
    currency: 'USD' | null
    quality: 'estimated' | 'partial' | 'unknown'
  }
  verdict: RunInventoryVerdict
  reasons: RunInventoryReason[]
  output: { state: 'route' | 'none' | 'unknown'; route: string | null }
  control: {
    scope: 'owner' | 'platform' | 'worker_env' | 'code' | 'none' | 'unknown'
    where: string | null
  }
  breakdown: RunInventoryBreakdownRow[]
}

export interface RunInventoryProbe {
  source: string
  ok: boolean
  ms: number | null
  measured_at: string | null
  cached: boolean
  pending: boolean
}

export interface RunInventoryMonitoring {
  status: 'ok' | 'stalled' | 'unknown'
  checked_at: string | null
  worker: 'running' | 'stalled' | 'off' | 'unknown'
  stalled_count: number
  measurement_complete: boolean
  thresholds: {
    heartbeat_seconds: number
    cadence_seconds: number
    initial_delay_seconds: number
    coverage_percent: number
    coverage_window_days: number
    lease_stale_seconds: number
    consecutive_lease_checks: number
    failure_count_24h: number
  }
  owner_text: {
    state: 'unmeasured' | 'partial'
    attempts_24h: number
    verified_traces_24h: number
    missing_traces_24h: number
  }
  findings: Array<{ code: string; title: string; href: '/automations' }>
  /** Confirm-before-bell: waits (platform runtime settings) and errors not yet in the bell. */
  confirmation?: {
    waits_minutes: { provider_outage: number; integration_sync: number; pipeline_finding: number }
    immediate: string[]
    pending: Array<{
      source: 'provider_outage' | 'integration_sync' | 'pipeline_finding'
      state: 'pending' | 'cleared'
      title: string
      title_en: string | null
      href: string
      wait_minutes: number
      first_seen_at: string
      last_seen_at: string
      seen_count: number
      cleared_at: string | null
    }>
  }
}

/** Owner-scoped current Jev outage; historical recovery remains in workload Details. */
export interface RunInventoryJevState {
  checked_at: string
  last_success_at: string | null
  last_failure_at: string | null
  errors_since: string | null
  errors_since_count: number
  outage_started_at: string | null
  rejudge_paused: boolean
  pause_reason: 'http_402' | 'outage_over_1h' | null
  status: 'ok' | 'outage' | 'unknown'
}

export interface RunInventoryResponse {
  generated_at: string
  catalog_version: string
  /** Missing on older servers or failed read means unknown, never healthy. */
  jev?: RunInventoryJevState | null
  worker: {
    seen: boolean
    process_name: string | null
    status: string | null
    started_at: string | null
    last_seen_at: string | null
    build_commit: string | null
    runtime_environment: string | null
    settings_updated_at: string | null
    queue_keys: string[] | null
    heartbeat_lanes: string[] | null
    prepared_work_lanes: string[] | null
    prepared_work_tenant_allowed: boolean | null
    heartbeat_interval_seconds: number | null
  }
  /** Absent on an older server means unknown, never healthy. */
  monitoring?: RunInventoryMonitoring
  entries: RunInventoryEntry[]
  counts: { total: number; by_verdict: Record<RunInventoryVerdict, number> }
  probes: RunInventoryProbe[]
}

export class RunInventoryError extends Error {
  constructor(readonly status: number) {
    super(`Run inventory request failed with status ${status}`)
    this.name = 'RunInventoryError'
  }
}

export async function getRunInventory(signal?: AbortSignal): Promise<RunInventoryResponse> {
  const response = await fetch(`${getApiBaseUrl()}/api/processes/run-inventory`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
    signal,
  })

  if (!response.ok) {
    throw new RunInventoryError(response.status)
  }

  return response.json()
}

export interface EmailExtractionLimitationsPage {
  jobs: Array<{
    id: string
    completed_at: string
    source_type: 'email_message' | 'email_thread'
    source_title: string | null
    status: 'available' | 'unavailable'
    statement_count: number | null
    statements: string[]
  }>
  examined_count: number
  next_cursor: string | null
}

export async function getEmailExtractionLimitations(input: {
  variant?: string
  cursor?: string
  signal?: AbortSignal
}): Promise<EmailExtractionLimitationsPage> {
  const query = new URLSearchParams()
  if (input.variant) query.set('variant', input.variant)
  if (input.cursor) query.set('cursor', input.cursor)
  const response = await fetch(`${getApiBaseUrl()}/api/processes/email-extraction-limitations?${query}`, {
    headers: await getAuthHeaders(), cache: 'no-store', signal: input.signal,
  })
  if (!response.ok) throw new RunInventoryError(response.status)
  return response.json()
}
