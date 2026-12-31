import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export interface WorkflowNodeDefinition {
  type_key: string
  display_name: string
  category: string
  input_ports: string[]
  output_ports: string[]
  params_schema_json: Record<string, unknown>
  compile_rule: string
}

export interface WorkflowGraphNode {
  id: string
  type: string
  label?: string | null
  position?: { x: number; y: number } | null
  data?: Record<string, unknown> | null
}

export interface WorkflowGraphEdge {
  id: string
  source: string
  target: string
  sourceHandle?: string | null
  targetHandle?: string | null
  data?: Record<string, unknown> | null
}

export interface WorkflowGraph {
  nodes: WorkflowGraphNode[]
  edges: WorkflowGraphEdge[]
  viewport?: Record<string, unknown> | null
  metadata?: Record<string, unknown> | null
}

export interface WorkflowCompileResponse {
  success: boolean
  graph_hash: string
  compiled_hash: string
  compiler_meta: Record<string, unknown>
  compiled_ir: Record<string, unknown>
}

export interface WorkflowRunDetails {
  run: Record<string, unknown>
  items: Array<Record<string, unknown>>
  proposals: Array<Record<string, unknown>>
  action_logs: Array<Record<string, unknown>>
  trace_events: Array<Record<string, unknown>>
  compiled: Record<string, unknown> | null
  graph: Record<string, unknown> | null
  run_result_snapshot: {
    status: string
    updated_at: string
    result_json: Record<string, unknown>
  } | null
  research_result?: {
    artifact: Record<string, unknown> | null
    report: Record<string, unknown> | null
    evidence: Array<Record<string, unknown>>
    stages?: Array<Record<string, unknown>>
  } | null
}

export interface WorkflowRunTraceResponse {
  run_id: string
  trace_id: string
  status: string
  count: number
  trace_events: Array<Record<string, unknown>>
}

export interface WorkflowRunResponse {
  run: Record<string, unknown>
  preflight: Record<string, unknown>
  queued?: boolean
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const url = typeof window === 'undefined' ? `${getApiBaseUrl()}${path}` : path

  const authHeaders = (await getAuthHeaders()) as Record<string, string>
  const mergedHeaders: Record<string, string> = {
    ...authHeaders,
    ...((init?.headers as Record<string, string> | undefined) || {}),
  }

  if (init?.body === undefined || init?.body === null) {
    delete mergedHeaders['Content-Type']
    delete mergedHeaders['content-type']
  }

  const response = await fetch(url, {
    ...init,
    headers: mergedHeaders,
    cache: 'no-store',
  })
  const payload = await response.text()
  const parsed = payload.length > 0 ? JSON.parse(payload) : null
  if (!response.ok) {
    const message =
      parsed?.error?.message ||
      parsed?.message ||
      parsed?.error ||
      `Request failed (${response.status})`
    throw new Error(typeof message === 'string' ? message : JSON.stringify(message))
  }
  return parsed as T
}

export async function getWorkflowNodes(): Promise<WorkflowNodeDefinition[]> {
  const response = await requestJson<{ nodes: WorkflowNodeDefinition[] }>('/api/workflow/nodes')
  return response.nodes || []
}

export async function ensureHatOnboardingResearchV2Template(): Promise<{
  success: boolean
  automation_id: string
  created: boolean
}> {
  return requestJson('/api/workflow/templates/hat-onboarding-research-v2/ensure', {
    method: 'POST',
  })
}

export async function ensureHatSentMailOnboardingV1Template(): Promise<{
  success: boolean
  automation_id: string
  created: boolean
}> {
  return requestJson('/api/workflow/templates/hat-sent-mail-onboarding-v1/ensure', {
    method: 'POST',
  })
}

export async function ensureHatSentContactIntelligenceV1Template(): Promise<{
  success: boolean
  automation_id: string
  created: boolean
}> {
  return requestJson('/api/workflow/templates/hat-sent-contact-intelligence-v1/ensure', {
    method: 'POST',
  })
}

export async function getWorkflowGraph(automationId: string): Promise<{
  graph: WorkflowGraph
  graph_hash: string
  source: 'stored' | 'derived_default'
}> {
  return requestJson(`/api/automations/${automationId}/graph`)
}

export async function saveWorkflowGraph(automationId: string, graph: WorkflowGraph) {
  return requestJson<{ success: boolean; graph_hash: string; warnings: string[] }>(
    `/api/automations/${automationId}/graph`,
    {
      method: 'PUT',
      body: JSON.stringify({ graph }),
    }
  )
}

export async function compileWorkflow(automationId: string): Promise<WorkflowCompileResponse> {
  return requestJson<WorkflowCompileResponse>(`/api/automations/${automationId}/compile`, {
    method: 'POST',
  })
}

export async function publishWorkflow(
  automationId: string,
  payload: {
    is_enabled?: boolean
    dry_run_only?: boolean
    enable_writes?: boolean
  }
) {
  return requestJson<{ success: boolean; automation: Record<string, unknown> | null }>(
    `/api/automations/${automationId}/publish`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  )
}

export async function runWorkflow(
  automationId: string,
  options?: {
    dryRunOverride?: boolean
    trigger?: 'manual' | 'schedule' | 'event' | 'resume'
    triggerContext?: Record<string, unknown>
  }
) {
  const payload: Record<string, unknown> = {}
  if (typeof options?.dryRunOverride === 'boolean')
    payload.dry_run_override = options.dryRunOverride
  if (options?.trigger) payload.trigger = options.trigger
  if (options?.triggerContext && typeof options.triggerContext === 'object') {
    payload.trigger_context = options.triggerContext
  }
  return requestJson<WorkflowRunResponse>(`/api/automations/${automationId}/run`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export async function getWorkflowRunDetails(runId: string): Promise<WorkflowRunDetails> {
  return requestJson<WorkflowRunDetails>(`/api/automation-runs/${runId}`)
}

export async function getWorkflowRunTrace(runId: string): Promise<WorkflowRunTraceResponse> {
  return requestJson<WorkflowRunTraceResponse>(`/api/automations/runs/${runId}/trace`)
}
