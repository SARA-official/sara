import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

/**
 * Client for `GET /api/processes/catalog`: the built-in processes SARA runs, composed by Core at
 * request time from the owners that hold each value. `null` always means "not known" and is shown
 * as a bare question mark; `adjust.mode` says how a field can be changed today.
 */

export type ProcessCatalogGroup =
  | 'guardrails'
  | 'proposals'
  | 'functions'
  | 'background'
  | 'automations'

export type ProcessCatalogAdjust =
  | {
      mode: 'control'
      write: {
        method: 'PATCH'
        path: '/api/users/settings/proposals'
        document: 'proposal_automation'
        feature: string
      }
    }
  | {
      mode: 'control'
      write: { method: 'PATCH'; path: string; document: string }
    }
  | {
      /** One stored settings document behind one endpoint; see `processSettingsControl`. */
      mode: 'control'
      write: { method: 'PUT'; path: string; document: string }
    }
  | { mode: 'link'; href: string }
  | { mode: 'code' }
  | { mode: 'platform' }
  | { mode: 'none' }

export interface ProcessCatalogEntry {
  id: string
  group: ProcessCatalogGroup
  label: string
  purpose: string
  availability: 'live' | 'not_released'
  defined_in: string
  state: { value: 'on' | 'off' | null; source: string | null; adjust: ProcessCatalogAdjust }
  trigger: {
    kind: 'manual' | 'event' | 'schedule' | 'heartbeat' | null
    detail: string | null
    adjust: ProcessCatalogAdjust
  }
  executor: {
    kind: 'ai_employee' | 'worker' | 'request' | 'caller' | null
    route_key: string | null
    agents: Array<{ id: string; name: string }>
    queue: string | null
    adjust: ProcessCatalogAdjust
  }
  model: {
    workload: string | null
    provider: string | null
    model: string | null
    /** Which account pays: the Token Plan, TypeSafe, or a provider key of the workspace. */
    route?: 'token_plan' | 'typesafe' | 'direct' | null
    adjust: ProcessCatalogAdjust
  }
  instruction: {
    source: 'code' | 'task_prompt' | 'stored_setting' | 'graph' | 'caller' | 'none' | null
    adjust: ProcessCatalogAdjust
    /** Present only where the instruction is a stored, editable text. */
    effective_text?: string
    is_default?: boolean
    editor_location?: string
  }
  /** Fixed code-owned voice rules. There is deliberately no write control. */
  shared_voice?: string
  /** The stored settings document of a process, where it has one. */
  configuration?: {
    revision: number
    sources: Record<string, boolean>
    writes: Record<string, boolean>
  }
  sources: string[] | null
  writes: 'direct' | 'proposes' | 'direct_and_proposes' | 'per_policy' | 'none' | null
  writes_adjust: ProcessCatalogAdjust
  limits: { daily_limit: number; global_daily_limit: number; adjust: ProcessCatalogAdjust } | null
  counts: { total: number; enabled: number } | null
  last_run_at: string | null
  /** Absent where Core does not report run results for the process. */
  last_run_result?: 'queued' | 'running' | 'completed' | 'partial' | 'failed' | 'cancelled' | null
  /** Last successful calendar sync run of one account (only on the `calendar.sync.*` rows). */
  calendar_sync?: {
    provider: 'google' | 'microsoft'
    account: string | null
    last_success_at: string | null
    changed: number | null
    deleted: number | null
    errors: number | null
    last_error_at: string | null
    last_error: string | null
  }
  /** Facts of "Audio → Präsentation" that its card states in plain words. */
  audio_presentation?: {
    transcription?: {
      ready: boolean | null
      provider: string | null
      model: string | null
      fallback_model: string | null
    }
    limits?: {
      stalled_after_minutes: number
      max_attempts: number
      max_parallel_jobs_per_worker: number
    }
  }
}

export interface YouTubeIntelligenceSettings {
  enabled: boolean
  chat_delay_seconds: [number, number]
  background_delay_seconds: [number, number]
  audio_fallback: boolean
  audio_download_max_bytes: number
  caption_max_bytes: number
  player_max_bytes: number
  network_timeout_ms: number
  acquisition_deadline_ms: number
  audio_download_deadline_ms: number
  circuit_cooldown_ms: number
  source_cache_max_age_seconds: number | null
  analysis_chunk_chars: number
  analysis_page_chars: number
  language_preferences: string[]
  analysis_outputs: Array<'summary' | 'details' | 'list' | 'checklist' | 'task_candidates' | 'comparison'>
}

export interface ProcessCatalogResponse {
  generated_at: string
  entries: ProcessCatalogEntry[]
  warnings: Array<{ source: string }>
}

export class ProcessCatalogError extends Error {
  constructor(readonly status: number) {
    super(`Process catalogue request failed with status ${status}`)
    this.name = 'ProcessCatalogError'
  }
}

export async function getProcessCatalog(signal?: AbortSignal): Promise<ProcessCatalogResponse> {
  const response = await fetch(`${getApiBaseUrl()}/api/processes/catalog`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
    signal,
  })

  if (!response.ok) {
    throw new ProcessCatalogError(response.status)
  }

  return response.json()
}

export interface YouTubeProcessSettingsResponse {
  revision: number
  effective: YouTubeIntelligenceSettings
  editable: boolean
  module_enabled: boolean
}

export type YouTubeProcessSettingsUpdateResponse = Pick<
  YouTubeProcessSettingsResponse,
  'revision' | 'effective'
>

export class YouTubeProcessSettingsError extends Error {
  constructor(readonly status: number, readonly conflict: boolean) {
    super(`YouTube settings request failed with status ${status}`)
    this.name = 'YouTubeProcessSettingsError'
  }
}

export async function getYouTubeProcessSettings(
  signal?: AbortSignal
): Promise<YouTubeProcessSettingsResponse> {
  const response = await fetch(`${getApiBaseUrl()}/api/youtube/settings`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
    signal,
  })
  if (!response.ok) throw new YouTubeProcessSettingsError(response.status, false)
  return response.json()
}

export async function saveYouTubeProcessSettings(
  revision: number,
  patch: Partial<YouTubeIntelligenceSettings>
): Promise<YouTubeProcessSettingsUpdateResponse> {
  const response = await fetch(`${getApiBaseUrl()}/api/youtube/settings`, {
    method: 'PATCH',
    headers: await getAuthHeaders(),
    body: JSON.stringify({ expected_revision: revision, patch }),
  })
  if (response.ok) return response.json()
  const payload = (await response.json().catch(() => null)) as {
    code?: unknown
    error?: { code?: unknown } | null
  } | null
  const code = [payload?.code, payload?.error?.code]
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
  throw new YouTubeProcessSettingsError(
    response.status,
    response.status === 409 || response.status === 412 || /REVISION|CONFLICT/i.test(code)
  )
}

export interface ProcessSettingsControl {
  path: string
  revision: number
  instruction: string
  isDefault: boolean
  sources: Record<string, boolean>
  writes: Record<string, boolean>
}

function booleanRecord(value: unknown): Record<string, boolean> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const entries = Object.entries(value as Record<string, unknown>)
  if (!entries.every(([, flag]) => typeof flag === 'boolean')) return null
  return Object.fromEntries(entries) as Record<string, boolean>
}

/**
 * The editable settings document of an entry, or `null` when the entry does not carry one in full.
 * Deliberately strict: an entry from a Core that does not send these fields yet, or sends them
 * half, keeps its plain read-only rows instead of an editor that would save a guessed document.
 */
export function processSettingsControl(entry: ProcessCatalogEntry): ProcessSettingsControl | null {
  const adjust = entry.instruction?.adjust
  if (!adjust || adjust.mode !== 'control' || adjust.write.method !== 'PUT') return null
  const path = adjust.write.path
  if (typeof path !== 'string' || !/^\/api\/[A-Za-z0-9/_-]+$/.test(path)) return null
  const configuration = entry.configuration
  const sources = booleanRecord(configuration?.sources)
  const writes = booleanRecord(configuration?.writes)
  if (
    !configuration ||
    !Number.isInteger(configuration.revision) ||
    typeof entry.instruction.effective_text !== 'string' ||
    !sources ||
    !writes
  ) {
    return null
  }
  return {
    path,
    revision: configuration.revision,
    instruction: entry.instruction.effective_text,
    isDefault: entry.instruction.is_default === true,
    sources,
    writes,
  }
}

export class ProcessSettingsError extends Error {
  constructor(
    readonly status: number,
    /** The stored document moved on since it was read. */
    readonly conflict: boolean
  ) {
    super(`Process settings request failed with status ${status}`)
    this.name = 'ProcessSettingsError'
  }
}

/** One PUT with the whole document and the revision it was read at, or a reset to the default. */
export async function saveProcessSettings(
  control: ProcessSettingsControl,
  change:
    | { operation: 'reset' }
    | {
        operation: 'set'
        instruction: string
        sources: Record<string, boolean>
        writes: Record<string, boolean>
      }
): Promise<void> {
  const response = await fetch(`${getApiBaseUrl()}${control.path}`, {
    method: 'PUT',
    headers: await getAuthHeaders(),
    body: JSON.stringify({ expected_revision: control.revision, ...change }),
  })
  if (response.ok) return
  const payload = (await response.json().catch(() => null)) as {
    code?: unknown
    error?: unknown
  } | null
  const code = [payload?.code, (payload?.error as { code?: unknown } | null)?.code]
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
  throw new ProcessSettingsError(
    response.status,
    response.status === 409 || response.status === 412 || /REVISION|CONFLICT/i.test(code)
  )
}

/** Physical prompt fragments, read-only and scoped to the authenticated chat owner. */
export interface ChatPromptView {
  request_json: string
  prompt_version: string
  byte_count: number
  message_count: number
  tool_count: number
  owner: Array<{ version: number; included_md5: string; active: boolean | null; included_bytes: number }>
  blocks: Array<{ position: number; kind: 'system' | 'developer' | 'history' | 'turn_context' | 'tools'; bytes: number; placeholder: boolean; content: string | null }>
  limits: Record<string, string | number | boolean | null>
  tools: Array<{ name: string; description: string }>
  withheld_tools: Array<{ name: string; reason: string }>
}

export interface ChatPromptPreviewResult {
  runs: Array<{ id: string; thread_title: string; started_at: string }>
  next_cursor: string | null
  selected_run_id: string | null
  preview: ChatPromptView | null
  last_request: ChatPromptView | null
  state: 'available' | 'no_recorded_wire' | 'unavailable'
  reason: string | null
}

export async function getChatPromptPreview(query: { run_id?: string; cursor?: string } = {}): Promise<ChatPromptPreviewResult> {
  const params = new URLSearchParams()
  if (query.run_id) params.set('run_id', query.run_id)
  if (query.cursor) params.set('cursor', query.cursor)
  const response = await fetch(`${getApiBaseUrl()}/api/processes/chat-prompt-preview?${params}`, {
    headers: await getAuthHeaders(), cache: 'no-store',
  })
  if (!response.ok) throw Object.assign(new Error('Prompt preview could not be read'), { status: response.status })
  return response.json() as Promise<ChatPromptPreviewResult>
}

/** `GET /api/processes/result-delivery`: where each producer's stored results went (W1 step 7). */
export interface ResultDeliveryProducer {
  producer_kind: string
  produced: number
  placed: number
  pushed: number
  handed_over: number
  retained_no_delivery_planned: number
  pending: number
  overdue: number
  oldest_pending_at: string | null
  targets: { today: number; notification: number; a_context: number }
}

export interface ResultDeliveryResponse {
  enabled: boolean
  generated_at: string
  scope: string
  producers: ResultDeliveryProducer[]
  pending_results?: PendingResultPage
}

export interface PendingResultPage {
  items: Array<{
    id: string; producer_kind: string; result_kind: string; title: string; original_sentence: string
    state: 'neu' | 'eingeordnet' | 'angezeigt' | 'an_A_uebergeben' | 'erledigt'
    urgency: string; source_ref: string; source_label: string; run_id: string | null; created_at: string
  }>
  has_more: boolean
  next_cursor: string | null
}

/** Explicit human read; the regular counter poll never loads original texts. */
export async function getPendingResults(cursor?: string, signal?: AbortSignal): Promise<PendingResultPage> {
  const query = new URLSearchParams({ pending: 'true', ...(cursor ? { cursor } : {}) })
  const response = await fetch(`${getApiBaseUrl()}/api/processes/result-delivery?${query}`, {
    headers: await getAuthHeaders(), cache: 'no-store', signal,
  })
  if (!response.ok) throw new Error('Result read failed')
  const result = await response.json() as ResultDeliveryResponse
  if (!result.pending_results) throw new Error('Result continuation unavailable')
  return result.pending_results
}

/** `null` = not known (request failed); the caller then renders nothing new. */
export async function getResultDelivery(signal?: AbortSignal): Promise<ResultDeliveryResponse | null> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/processes/result-delivery`, {
      headers: await getAuthHeaders(),
      cache: 'no-store',
      signal,
    })
    return response.ok ? ((await response.json()) as ResultDeliveryResponse) : null
  } catch {
    return null
  }
}
