import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const authHeaders = await getAuthHeaders()
  const headers = {
    ...authHeaders,
    ...(init?.headers || {}),
  } as Record<string, string>

  const method = (init?.method || 'GET').toUpperCase()
  const hasBody =
    typeof init?.body !== 'undefined' && init.body !== null && String(init.body).length > 0

  if (!hasBody && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    delete headers['Content-Type']
  }

  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers,
    cache: 'no-store',
  })

  if (!response.ok) {
    let message = 'Request failed'
    let code: string | null = null
    try {
      const body = await response.json()
      code = typeof body?.code === 'string' ? body.code : null
      message =
        typeof body?.error === 'string'
          ? body.error
          : typeof body?.error?.message === 'string'
            ? body.error.message
            : message
    } catch {
      // ignore
    }
    throw new AgentRuntimeRequestError(response.status, code, message)
  }

  return response.json()
}

export class AgentRuntimeRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string
  ) {
    super(message)
    this.name = 'AgentRuntimeRequestError'
  }
}

export interface AgentRuntimeSessionPreview {
  content_restricted?: boolean
  id: string
  session_type: string
  source_entity_type: string
  source_entity_id: string
  source_label?: string | null
  source_summary?: string | null
  source_principal_label?: string | null
  source_href?: string | null
  agent_id: string
  model_id: string | null
  agent_label: string
  status: string
  decision_state: string | null
  awaiting_input: boolean
  next_recheck_at: string | null
  lock_status: string
  active_run_id: string | null
  last_forced_yield_reason: string | null
  focus_subtask_id: string | null
  focus_subtask_title: string | null
  created_at?: string
  updated_at: string
}

export interface AgentRuntimeRun {
  id: string
  session_id: string
  tenant_id: string
  run_type: string
  execution_mode: string
  decision_state_before: string | null
  decision_state_after: string | null
  stop_reason: string | null
  prompt_hash: string | null
  policy_id: string | null
  model_id: string | null
  tool_scope_hash: string | null
  tool_scope_snapshot_json?: Record<string, unknown> | null
  action_log_id: string | null
  cumulative_prompt_tokens: number
  cumulative_completion_tokens: number
  executed_action_count: number
  error_json: Record<string, unknown> | null
  started_at: string
  finished_at: string | null
  created_at: string
  updated_at: string
}

export type AgentRuntimeRunListStatus = 'running' | 'ended' | 'failed' | 'abandoned'

export interface AgentRuntimeRunListRow {
  content_restricted?: boolean
  id: string
  session_id: string
  source: string
  source_entity_type: string
  source_entity_id: string
  source_href: string | null
  started_at: string
  finished_at: string | null
  duration_ms: number
  status: AgentRuntimeRunListStatus
  decision_state_after: string | null
  stop_reason: string | null
  models: string[]
  model_source: 'provider_attempt' | 'run' | 'unknown'
  cost: {
    status: 'unknown' | 'incomplete' | 'known'
    amounts: Array<{
      currency: string | null
      amount_micros: string
      quality: 'estimated' | 'provider_reported' | 'reconciled'
    }>
    attempt_count: number
    unknown_event_count: string
  }
}

export interface AgentRuntimeRunListPage {
  runs: AgentRuntimeRunListRow[]
  next_cursor: string | null
  has_more: boolean
}

export interface AgentRuntimeRunListFilters {
  source?: string
  status?: AgentRuntimeRunListStatus
  cursor?: string
  limit?: number
}

export interface AgentRuntimeStep {
  id: string
  session_id: string
  run_id: string
  tenant_id: string
  step_index: number
  tool_call_id: string
  tool_key: string
  handler_kind: string
  input_json: Record<string, unknown>
  normalized_input_json: Record<string, unknown>
  result_json: Record<string, unknown>
  result_status: string
  latency_ms: number
  action_log_id: string | null
  error_json: Record<string, unknown> | null
  created_at: string
}

export interface AgentRuntimeToolCatalogItem {
  tool_key: string
  status: string
  display_name: string
  description: string
  category: string
  tier_default: string
  risk_level: string
  intent_family: string
  schema_json: Record<string, unknown> | null
  schema_hash: string
  keywords: string[]
  negative_keywords: string[]
  requires: Record<string, unknown> | null
  search_vector: unknown
  created_at: string
  updated_at: string
}

export interface AgentRuntimePromptPreview {
  resolved: {
    system_core_prompt: string
    task_global_prompt: string | null
    task_protocol_overlay: string | null
    user_overlay_prompt: string | null
    hat_prompt_injection: string | null
    hat_agent_overlay: string | null
    final_prompt: string
  }
  injection_hash: string
  hat_injection_hash: string
  prompt_segments: Array<{ slot: string; text: string }>
  effective_policy_id: string | null
  effective_model_config_id: string | null
  effective_capabilities: Record<string, unknown> | null
}

export interface AgentSubprocessTreeNode {
  kind: 'subprocess'
  subprocessRef: string
  ownerEmployeeId: string
  workRef: string
  state: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'delivery_blocked'
  resultRef: string | null
  deliveryState: 'not_ready' | 'pending' | 'delivering' | 'delivered' | 'delivery_blocked'
  deliveryBlockedReasonCode: string | null
  children: AgentSubprocessTreeNode[]
}

export interface AgentSubprocessDetail {
  schemaVersion: 'team_coordination_read.v1'
  tenantId: string
  subprocess: AgentSubprocessTreeNode
  requesterEmployeeId: string
  responseOwnerEmployeeId: string
  reportingLine: Array<
    | { kind: 'subprocess'; ref: string }
    | { kind: 'employee'; employeeId: string }
    | { kind: 'response_owner'; employeeId: string }
  >
}

export async function listAgentRuntimeSessions(query?: {
  sessionType?: string
  sourceEntityId?: string
  agentId?: string
  limit?: number
}): Promise<{ sessions: AgentRuntimeSessionPreview[] }> {
  const params = new URLSearchParams()
  if (query?.sessionType) params.set('sessionType', query.sessionType)
  if (query?.sourceEntityId) params.set('sourceEntityId', query.sourceEntityId)
  if (query?.agentId) params.set('agentId', query.agentId)
  if (query?.limit) params.set('limit', String(query.limit))
  const suffix = params.toString() ? `?${params.toString()}` : ''
  return requestJson(`/api/system/agent-runtime/session-preview${suffix}`)
}

export async function getAgentRuntimeSubprocessDetail(
  subprocessId: string,
  signal?: AbortSignal
): Promise<AgentSubprocessDetail> {
  return requestJson<AgentSubprocessDetail>(
    `/api/system/agent-runtime/subprocesses/${encodeURIComponent(subprocessId)}`,
    { signal }
  )
}

export async function getAgentRuntimePromptPreview(sessionId: string) {
  return requestJson<AgentRuntimePromptPreview>(
    `/api/system/agent-runtime/prompt-preview?sessionId=${encodeURIComponent(sessionId)}`
  )
}

export async function getGeneralAgentRuntimePromptPreview(input: {
  agentId: string
  hatId?: string | null
}) {
  const params = new URLSearchParams()
  params.set('agentId', input.agentId)
  if (input.hatId) {
    params.set('hatId', input.hatId)
  }
  return requestJson<AgentRuntimePromptPreview>(
    `/api/system/agent-runtime/prompt-preview?${params.toString()}`
  )
}

export async function getAgentRuntimeTools(sessionId: string) {
  return requestJson<{
    tools: Array<{
      tool_key: string
      label: string
      category: string
      status: string
      reason: string
      read_only: boolean
      requires_approval: boolean
    }>
  }>(`/api/system/agent-runtime/tools?sessionId=${encodeURIComponent(sessionId)}`)
}

export async function getAgentRuntimeCapabilities(sessionId: string) {
  return requestJson<{
    effective_policy_id: string | null
    effective_model_config_id: string | null
    effective_capabilities: Record<string, unknown> | null
    tool_matrix: Array<Record<string, unknown>>
  }>(`/api/system/agent-runtime/capabilities?sessionId=${encodeURIComponent(sessionId)}`)
}

interface AgentRuntimeTrace {
  content_restricted?: boolean
  session: Record<string, unknown>
  events: Array<Record<string, unknown>>
  context_blocks: Array<Record<string, unknown>>
  context_blocks_total?: number | null
  asks: Array<Record<string, unknown>>
  runs: AgentRuntimeRun[]
  steps: AgentRuntimeStep[]
}

interface AgentRuntimeNoteTrace {
  context_blocks: Array<{ id: string; content: string }>
}

export function getAgentRuntimeTrace(sessionId: string): Promise<AgentRuntimeTrace>
export function getAgentRuntimeTrace(
  sessionId: string,
  selection: { contextBlockId: string }
): Promise<AgentRuntimeNoteTrace>
export async function getAgentRuntimeTrace(sessionId: string, selection?: { contextBlockId: string }) {
  const path = `/api/system/agent-runtime/trace/${encodeURIComponent(sessionId)}`
  const query = selection ? `?contextBlockId=${encodeURIComponent(selection.contextBlockId)}` : ''
  return requestJson<AgentRuntimeTrace | AgentRuntimeNoteTrace>(`${path}${query}`)
}

export async function getAgentRuntimeRuns(sessionId: string) {
  return requestJson<{ runs: AgentRuntimeRun[] }>(
    `/api/system/agent-runtime/runs?sessionId=${encodeURIComponent(sessionId)}`
  )
}

export async function getAgentRuntimeRunsPage(filters: AgentRuntimeRunListFilters = {}) {
  const params = new URLSearchParams()
  if (filters.source) params.set('source', filters.source)
  if (filters.status) params.set('status', filters.status)
  if (filters.cursor) params.set('cursor', filters.cursor)
  if (typeof filters.limit === 'number') params.set('limit', String(filters.limit))
  const suffix = params.size ? `?${params.toString()}` : ''
  return requestJson<AgentRuntimeRunListPage>(`/api/system/agent-runtime/runs${suffix}`)
}

export async function getAgentRuntimeSteps(sessionId: string, runId?: string) {
  const suffix = runId ? `&runId=${encodeURIComponent(runId)}` : ''
  return requestJson<{ steps: AgentRuntimeStep[] }>(
    `/api/system/agent-runtime/steps?sessionId=${encodeURIComponent(sessionId)}${suffix}`
  )
}

export async function getAgentRuntimeToolRegistry(sessionId: string) {
  return requestJson<{
    catalog: AgentRuntimeToolCatalogItem[]
    session_tools: Array<Record<string, unknown>>
    current_surface?: Array<Record<string, unknown>>
    latest_run_tool_snapshot?: Record<string, unknown> | null
    used_step_tools?: string[]
    diagnostics?: Record<string, unknown>
  }>(`/api/system/agent-runtime/tool-registry?sessionId=${encodeURIComponent(sessionId)}`)
}

export async function processAgentRuntimeSession(sessionId: string) {
  return requestJson<{ result: Record<string, unknown> | null }>(
    `/api/system/agent-runtime/process/${encodeURIComponent(sessionId)}`,
    {
      method: 'POST',
    }
  )
}
