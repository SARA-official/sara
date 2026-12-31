import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export type ProcessStatus =
  | 'healthy'
  | 'running'
  | 'waiting'
  | 'paused'
  | 'blocked'
  | 'failed'
  | 'partial'
  | 'completed'
  | 'disabled'
  | 'legacy'
  | 'stale'
  | 'unknown'

export type ProcessClassification =
  | 'required'
  | 'transitional'
  | 'legacy'
  | 'noisy'
  | 'stale'
  | 'broken'
  | 'duplicate'
  | 'unknown'

export type ProcessScope = 'platform' | 'tenant' | 'account' | 'object'

export interface ProcessCounts {
  total?: number
  waiting?: number
  active?: number
  delayed?: number
  failed?: number
  completed?: number
  paused?: number
  pending?: number
  running?: number
  blocked?: number
  stale?: number
  partial?: number
  disabled?: number
  legacy?: number
  unknown?: number
  [key: string]: number | undefined
}

export interface ProcessFutureAction {
  id: string
  label: string
  risk: 'low' | 'medium' | 'high' | 'critical'
  requiresApproval: boolean
  implemented: false
}

export interface ProcessRecoveryMetadata {
  lane_id: string | null
  dry_run_available: boolean
  dry_run_actions: string[]
  expired_lease_recovery: 'safe_reclaim_after_expiry' | 'manual_review' | 'not_applicable' | null
  lease_table: string | null
  lease_owner_field: string | null
  lease_until_field: string | null
  contract_notes: string | null
}

export interface ProcessOverviewItem {
  process_id: string
  family: string
  label: string
  scope: ProcessScope
  tenant_id: string | null
  tenant_name: string | null
  account_id: string | null
  account_label: string | null
  provider: string | null
  status: ProcessStatus
  classification: ProcessClassification
  source_statuses: Record<string, string | undefined>
  counts: ProcessCounts
  last_activity_at: string | null
  oldest_pending_at: string | null
  stale_reason: string | null
  last_error_class: string | null
  last_error_message_safe: string | null
  owner: {
    layer: string
    service: string
    queues: string[]
    dbLedgers: string[]
  }
  visibility: {
    hiddenByDefault: boolean
    apiSurfaces: string[]
    uiSurfaces: string[]
  }
  detail_links: {
    api?: string[]
    ui?: string[]
  }
  recovery: ProcessRecoveryMetadata
  future_actions: ProcessFutureAction[]
}

export interface ProcessOverviewSummary {
  total: number
  by_status: Record<ProcessStatus, number>
  by_classification: Record<ProcessClassification, number>
  stale_count: number
  failed_count: number
  blocked_count: number
  running_count: number
  waiting_count: number
}

export interface ProcessLaneOverview {
  lane: string
  label: string
  execution: 'queued' | 'inline_control' | 'scheduled_control' | 'no_contract'
  queue_name: string | null
  consumer_count: number | null
  waiting: number | null
  oldest_pending_at: string | null
  oldest_pending_complete: boolean
  no_consumer_pending: boolean
}

export interface ProcessOverviewResponse {
  generated_at: string
  source_freshness: {
    generated_at: string
    db: {
      ok: boolean
      latest_heartbeat_tick_at: string | null
    }
    redis: {
      ok: boolean
      queues_checked: number
    }
    registry: {
      entries: number
    }
  }
  summary: ProcessOverviewSummary
  items: ProcessOverviewItem[]
  lanes?: ProcessLaneOverview[]
  queues?: Array<{
    queue_name: string
    read_ok: boolean
    consumer_count: number | null
    no_consumer_pending: boolean
    counts: ProcessCounts
    oldest_pending_at: string | null
    oldest_pending_complete: boolean
    failed_retention?: string
    terminal_failures?: Array<{
      job_id: string; reason: string; raw_reason: string | null; attempts: number; max_attempts: number
    }>
    expected_outcomes?: Partial<
      Record<
        | 'no_match'
        | 'tenant_locked'
        | 'serialization_conflict_retried'
        | 'serialization_conflict_exhausted',
        number
      >
    > | null
  }>
  warnings: Array<{
    source: string
    message: string
  }>
}

export interface ProcessOverviewQuery {
  tenant_id?: string
  family?: string
  classification?: ProcessClassification
  status?: ProcessStatus
  include_legacy?: boolean
  include_test_tenants?: boolean
}

export type ActiveWorkSource =
  | 'chat_turn'
  | 'agent_session'
  | 'task'
  | 'evidence_research_run'
  | 'communication_rebuild_job'
  | 'asset_processing_jobs'
  | 'artifact_render_operation'

export type ActiveWorkStatus = 'queued' | 'running' | 'waiting'

export interface ActiveWorkCostAmount {
  currency: string | null
  amount_micros: string
  quality: 'estimated' | 'provider_reported' | 'reconciled' | 'unknown'
}

export interface ActiveWorkCost {
  status: 'available' | 'unknown'
  amounts: ActiveWorkCostAmount[]
}

export interface ActiveWorkStop {
  method: string
  path: string
  label: string
}

export interface ActiveWorkItem {
  id: string
  source: ActiveWorkSource
  status: ActiveWorkStatus
  who_label: string
  what_label: string
  href: string
  since_at: string | null
  cost: ActiveWorkCost
  stop: ActiveWorkStop | null
  reason?: string | null
}

export interface ActiveWorkPage {
  items: ActiveWorkItem[]
  next_cursor: string | null
  has_more: boolean
  generated_at: string
}

export interface CompletedWorkItem {
  background_outcome?: 'executed' | 'executed_no_effect' | 'prepared'
  /** Typed contract: only `withheld` means the source was withdrawn; `none` is a receipt without an object. */
  source_detail_state?: 'readable' | 'withheld' | 'none'
  id: string
  source: string
  title: string
  is_test?: boolean
  result: string | null
  company_label: string | null
  kind: string
  who_label: string | null
  closed_at: string
  href: string | null
  notification_ids: string[]
  held: boolean
  partial: boolean
}

export interface CompletedWorkPage {
  items: CompletedWorkItem[]
  next_cursor: string | null
  has_more: boolean
  generated_at: string
}

export async function getCompletedWorkPage(
  request: ActiveWorkPageRequest = {}
): Promise<CompletedWorkPage> {
  const params = new URLSearchParams({ view: 'completed', limit: String(request.limit ?? 20) })
  appendQueryParam(params, 'cursor', request.cursor)
  const response = await fetch(`${getApiBaseUrl()}/api/processes/active-work?${params}`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })
  if (!response.ok) {
    const body = await parseErrorBody(response)
    throw new ActiveWorkApiError(body.message, response.status, body.details)
  }
  return response.json() as Promise<CompletedWorkPage>
}

/** One audited all-tenant recovery call (24.5), as shown under "Verlauf" on the Prozesse page. */
export interface RecoveryAuditEntry {
  id: string
  created_at: string
  actor_id: string
  status: 'success' | 'conflict' | 'failed'
  route: string
  detail: {
    dry_run?: boolean
    force?: boolean
    outcome?: 'success' | 'guard_blocked_dry_run' | 'error'
    actor_label?: string | null
    affected_tenant_ids?: string[]
    affected_tenant_count?: number
    parameters?: Record<string, unknown>
  } | null
}

export interface RecoveryAuditPage {
  generated_at: string
  entries: RecoveryAuditEntry[]
}

export async function getRecoveryAuditPage(limit = 25): Promise<RecoveryAuditPage> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/processes/recovery/audit?${new URLSearchParams({ limit: String(limit) })}`,
    { headers: await getAuthHeaders(), cache: 'no-store' }
  )
  if (!response.ok) {
    const body = await parseErrorBody(response)
    throw new ActiveWorkApiError(body.message, response.status, body.details)
  }
  return response.json() as Promise<RecoveryAuditPage>
}

export interface ActiveWorkPageRequest {
  limit?: number
  cursor?: string
}

export class ProcessOverviewApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly details?: unknown
  ) {
    super(message)
    this.name = 'ProcessOverviewApiError'
  }
}

export class ActiveWorkApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly details?: unknown
  ) {
    super(message)
    this.name = 'ActiveWorkApiError'
  }
}

function appendQueryParam(
  params: URLSearchParams,
  key: string,
  value: string | boolean | undefined
) {
  if (value === undefined || value === '') return
  params.set(key, String(value))
}

async function parseErrorBody(response: Response): Promise<{ message: string; details?: unknown }> {
  const text = await response.text().catch(() => '')
  if (!text) {
    return { message: `Request failed (${response.status}): ${response.statusText}` }
  }

  try {
    const json = JSON.parse(text) as { error?: unknown; message?: unknown; details?: unknown }
    const message =
      typeof json.error === 'string'
        ? json.error
        : typeof json.message === 'string'
          ? json.message
          : `Request failed (${response.status}): ${response.statusText}`
    return { message, details: json.details }
  } catch {
    return { message: text.slice(0, 240) }
  }
}

export async function getProcessOverview(
  query: ProcessOverviewQuery = {}
): Promise<ProcessOverviewResponse> {
  const params = new URLSearchParams()
  appendQueryParam(params, 'tenant_id', query.tenant_id)
  appendQueryParam(params, 'family', query.family)
  appendQueryParam(params, 'classification', query.classification)
  appendQueryParam(params, 'status', query.status)
  appendQueryParam(params, 'include_legacy', query.include_legacy)
  appendQueryParam(params, 'include_test_tenants', query.include_test_tenants)

  const suffix = params.toString() ? `?${params.toString()}` : ''
  const response = await fetch(`${getApiBaseUrl()}/api/processes/overview${suffix}`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })

  if (!response.ok) {
    const body = await parseErrorBody(response)
    throw new ProcessOverviewApiError(body.message, response.status, body.details)
  }

  return response.json() as Promise<ProcessOverviewResponse>
}

export async function getActiveWorkPage(
  request: ActiveWorkPageRequest = {}
): Promise<ActiveWorkPage> {
  const params = new URLSearchParams()
  params.set('limit', String(request.limit ?? 20))
  appendQueryParam(params, 'cursor', request.cursor)

  const response = await fetch(`${getApiBaseUrl()}/api/processes/active-work?${params}`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })

  if (!response.ok) {
    const body = await parseErrorBody(response)
    throw new ActiveWorkApiError(body.message, response.status, body.details)
  }

  return response.json() as Promise<ActiveWorkPage>
}

function isCoreApiPath(path: string): boolean {
  const containsControlCharacter = Array.from(path).some((character) => {
    const code = character.charCodeAt(0)
    return code < 0x20 || code === 0x7f
  })

  return (
    path.startsWith('/api/') &&
    !path.startsWith('//') &&
    !path.includes('\\') &&
    !path.includes('?') &&
    !path.includes('#') &&
    !containsControlCharacter
  )
}

export async function stopActiveWorkItem(stop: ActiveWorkStop): Promise<{ cancelled: boolean }> {
  if (stop.method.toUpperCase() !== 'POST' || !isCoreApiPath(stop.path)) {
    throw new Error('This active-work action is not supported.')
  }

  const response = await fetch(`${getApiBaseUrl()}${stop.path}`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })

  if (!response.ok) {
    const body = await parseErrorBody(response)
    throw new ActiveWorkApiError(body.message, response.status, body.details)
  }

  if (response.status === 204 || response.status === 205) {
    return { cancelled: false }
  }

  const body: unknown = await response.json().catch(() => null)
  return {
    cancelled:
      typeof body === 'object' && body !== null && 'cancelled' in body && body.cancelled === true,
  }
}
