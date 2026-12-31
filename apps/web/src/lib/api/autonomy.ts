import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

type RuntimeMode = 'off' | 'propose' | 'auto'

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers: {
      ...(await getAuthHeaders()),
      ...(init?.headers || {}),
    },
    cache: 'no-store',
  })

  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(`Request failed (${response.status}): ${text || response.statusText}`)
  }
  return response.json()
}

export interface RuntimeValidationGate {
  key: string
  ok: boolean
  level: 'gate' | 'warning'
  message: string
}

export interface EffectiveRuntimeConfigResponse {
  effective_config: {
    version: string
    tenant_id: string
    hat_id: string
    autonomy: {
      mode: RuntimeMode
      max_items_per_tick: number
      tick_interval_sec: number
    }
    agent: {
      agent_id: string | null
      name: string | null
      role: string | null
      team: string[]
    }
    model: {
      provider: string | null
      model: string | null
      temperature: number | null
      max_output_tokens: number | null
    }
    policy: {
      policy_id: string | null
      allowed_tools: string[]
      data_scope: Record<string, unknown>
      approval_rules: Record<string, unknown>
      rate_limits: Record<string, unknown>
    }
    prompt: {
      system_base: string
      hat_fragment: string
      agent_fragment: string
      injections: Array<{
        id: string
        type: string
        title: string
        content: string
        created_at: string
      }>
    }
    integrations: {
      email: { available: boolean; accounts: number }
      calendar: { available: boolean; accounts: number }
    }
  }
  config_hash: string
}

export interface HatOption {
  id: string
  name: string
  description: string | null
}

export interface AgentOption {
  id: string
  name: string
  status: 'active' | 'disabled' | 'archived'
  role_name?: string | null
  role?: string | null
}

export interface PolicyOption {
  id: string
  name: string
  allowed_tools: string[]
  data_scope: Record<string, unknown>
  approval_rules: Record<string, unknown>
  rate_limits: Record<string, unknown>
}

export interface ToolOption {
  tool_key: string
  display_name: string
  description: string
  category: string
  risk_level: string
}

export interface FeedItem {
  tenant_id: string
  user_id: string
  hat_id: string
  source_type: 'email_message' | 'calendar_event' | 'task' | 'notes'
  source_id: string
  title: string
  summary: string
  rank_score: number
  urgency_score: number
  importance_score: number
  trust_score: number
  reasons: Array<Record<string, unknown>>
  suggested_actions: Array<Record<string, unknown>>
  prepared_at: string
  feed_state: 'ready' | 'stale'
  user_state: 'new' | 'seen' | 'pinned' | 'snoozed' | 'done' | 'ignored' | null
  state: 'new' | 'seen' | 'pinned' | 'snoozed' | 'done' | 'ignored' | 'stale'
  model_scores?: {
    rank: number
    urgency: number
    importance: number
    trust: number
  }
  profile_scores?: {
    rank: number
    urgency: number
    importance: number
    trust: number
  }
  override_scores?: {
    rank: number | null
    urgency: number | null
    importance: number | null
    trust: number | null
  }
  effective_scores?: {
    rank: number
    urgency: number
    importance: number
    trust: number
    priority: number
  }
  profile_version?: number | null
  weights_used?: {
    rank: number
    urgency: number
    importance: number
    trust: number
  }
  policy_source?: 'base_model' | 'learning_profile' | 'manual_override'
  score_contributions?: {
    rank: {
      base: number
      profile_delta: number
      profile: number
      override: number | null
      effective: number
    }
    urgency: {
      base: number
      profile_delta: number
      profile: number
      override: number | null
      effective: number
    }
    importance: {
      base: number
      profile_delta: number
      profile: number
      override: number | null
      effective: number
    }
    trust: {
      base: number
      profile_delta: number
      profile: number
      override: number | null
      effective: number
    }
  }
  last_feedback?: {
    feedback_id: string | null
    kind: string | null
    note: string | null
    created_at: string | null
    override_updated_at: string | null
    override_updated_by_user_id: string | null
  } | null
}

export interface FeedDiagnostics {
  total_items: number
  state_counts: Record<string, number>
  user_state_counts: Record<string, number>
  visible_counts: {
    ready: number
    stale: number
    total: number
  }
  top_stale_reasons: Array<{
    key: string
    value: string
    count: number
  }>
  reason_facets: Array<{
    key: string
    value: string
    count: number
  }>
}

export interface FeedFeedbackHistoryItem {
  id: string
  feedback_kind: 'override' | 'thumbs_up' | 'thumbs_down' | 'note' | 'reset'
  rank_override: number | null
  urgency_override: number | null
  importance_override: number | null
  trust_override: number | null
  note: string | null
  context_json: Record<string, unknown>
  user_id: string
  created_at: string
}

export interface FeedLearningProfile {
  id: string
  tenant_id: string
  hat_id: string
  profile_type: 'feed_ranking'
  version: number
  status: 'draft' | 'active' | 'archived'
  source_event_count: number
  weights_json: Record<string, unknown>
  calibration_json: Record<string, unknown>
  metrics_json: Record<string, unknown>
  trained_at: string
  activated_at: string | null
  created_by_user_id: string | null
  created_at: string
}

export interface ApprovalItem {
  id: string
  hat_id: string
  status: 'success' | 'error' | 'queued'
  approval_state: 'none' | 'pending' | 'approved' | 'rejected'
  intent_json: Record<string, unknown>
  plan_json: Record<string, unknown>
  result_json: Record<string, unknown> | null
  error: Record<string, unknown> | null
  created_at: string
  updated_at: string
  approval_revision_token?: string
  approval_source_hash?: string
}

export interface AutonomyRun {
  id: string
  content_restricted?: boolean
  duration_ms: number
  tenant_id: string
  status: string
  hat_id: string | null
  acting_agent_id: string | null
  config_hash: string | null
  input_hash: string | null
  replay_of_run_id: string | null
  inputs_snapshot: Record<string, unknown>
  outputs_summary: Record<string, unknown>
  created_at: string
  updated_at: string
}

export interface RuntimeBindingHistoryItem {
  id: string
  trace_id: string
  actor_type: 'user' | 'ai_employee' | 'system'
  actor_id: string
  source: string
  status: 'success' | 'conflict' | 'failed'
  created_at: string
  changed_fields: string[]
  patch: Record<string, unknown>
}

export interface LearningItem {
  id: string
  tenant_id: string
  hat_id: string
  fields: string[]
  proposal_json: Record<string, unknown>
  status: 'proposed' | 'applied' | 'discarded'
  created_by: string | null
  created_at: string
  applied_at: string | null
}

export async function getRuntimeEffective(hatId: string): Promise<EffectiveRuntimeConfigResponse> {
  return request(`/api/runtime/effective?hat_id=${encodeURIComponent(hatId)}`)
}

export async function getRuntimeBindingHistory(payload: {
  hat_id: string
  limit?: number
}): Promise<{ items: RuntimeBindingHistoryItem[] }> {
  const params = new URLSearchParams({
    hat_id: payload.hat_id,
    ...(payload.limit ? { limit: String(payload.limit) } : {}),
  })
  return request(`/api/runtime/effective/history?${params.toString()}`)
}

export async function getHats(): Promise<HatOption[]> {
  return request('/api/hats')
}

export async function getAgents(): Promise<AgentOption[]> {
  return request('/api/agents')
}

export async function getPolicies(): Promise<PolicyOption[]> {
  return request('/api/policies')
}

export async function getToolCatalogOptions(query = ''): Promise<ToolOption[]> {
  const params = new URLSearchParams()
  params.set('q', query || 'task email calendar proposal')
  params.set('limit', '20')
  const result = await request<{ results: Array<Record<string, unknown>> }>(
    `/api/tools/search?${params.toString()}`
  )
  return result.results.map((row) => ({
    tool_key: String(row.tool_key ?? ''),
    display_name: String(row.display_name ?? row.tool_key ?? ''),
    description: String(row.description ?? ''),
    category: String(row.category ?? ''),
    risk_level: String(row.risk_level ?? ''),
  }))
}

export async function validateRuntime(hatId: string): Promise<{
  ok: boolean
  gates: RuntimeValidationGate[]
  warnings: RuntimeValidationGate[]
}> {
  return request('/api/runtime/effective/validate', {
    method: 'POST',
    body: JSON.stringify({ hat_id: hatId }),
  })
}

export async function saveRuntimeBindings(payload: {
  hat_id: string
  agent_id?: string | null
  autonomy?: {
    mode?: RuntimeMode
    max_items_per_tick?: number
    tick_interval_sec?: number
  }
  policy?: {
    policy_id?: string | null
    name?: string | null
    allowed_tools?: string[]
    data_scope?: Record<string, unknown>
    approval_rules?: Record<string, unknown>
    rate_limits?: Record<string, unknown>
  }
  model?: {
    provider?: string | null
    model?: string | null
    temperature?: number | null
    max_output_tokens?: number | null
  }
}): Promise<EffectiveRuntimeConfigResponse> {
  return request('/api/runtime/effective', {
    method: 'PATCH',
    body: JSON.stringify(payload),
  })
}

export async function activateAutonomy(payload: {
  hat_id: string
  mode: RuntimeMode
}): Promise<Record<string, unknown>> {
  return request('/api/autonomy/activate', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export async function runAutonomyTick(payload: {
  hat_id: string
  dry_run?: boolean
}): Promise<Record<string, unknown>> {
  return request('/api/autonomy/tick', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export async function getFeed(payload: {
  hat_id?: string
  limit?: number
  include_stale?: boolean
  feed_state?: 'ready' | 'stale'
  source_type?: 'email_message' | 'calendar_event' | 'task' | 'notes'
  start_at_from?: string
  start_at_to?: string
  sort_by?: 'priority' | 'rank' | 'urgency' | 'importance' | 'trust'
  sort_dir?: 'asc' | 'desc'
  reason_filters?: Array<{ key: string; value?: string }>
  reason_match?: 'any' | 'all'
  refresh?: boolean
}): Promise<{
  items: FeedItem[]
  count: number
  generated_at: string
  diagnostics: FeedDiagnostics
}> {
  const params = new URLSearchParams({
    ...(payload.hat_id ? { hat_id: payload.hat_id } : {}),
    ...(payload.limit ? { limit: String(payload.limit) } : {}),
    ...(payload.include_stale ? { include_stale: '1' } : {}),
    ...(payload.feed_state ? { feed_state: payload.feed_state } : {}),
    ...(payload.source_type ? { source_type: payload.source_type } : {}),
    ...(payload.start_at_from ? { start_at_from: payload.start_at_from } : {}),
    ...(payload.start_at_to ? { start_at_to: payload.start_at_to } : {}),
    ...(payload.sort_by ? { sort_by: payload.sort_by } : {}),
    ...(payload.sort_dir ? { sort_dir: payload.sort_dir } : {}),
    ...(payload.reason_filters?.length
      ? { reason_filters: JSON.stringify(payload.reason_filters) }
      : {}),
    ...(payload.reason_match ? { reason_match: payload.reason_match } : {}),
    ...(payload.refresh ? { refresh: '1' } : {}),
  })
  return request(`/api/feed?${params.toString()}`)
}

export async function setFeedItemState(payload: {
  hat_id: string
  source_type: 'email_message' | 'calendar_event' | 'task' | 'notes'
  source_id: string
  state: 'new' | 'seen' | 'pinned' | 'snoozed' | 'done' | 'ignored'
  snooze_until?: string | null
}): Promise<{ success: boolean }> {
  return request('/api/feed/item-state', {
    method: 'PATCH',
    body: JSON.stringify(payload),
  })
}

export async function saveFeedItemFeedback(payload: {
  hat_id: string
  source_type: 'email_message' | 'calendar_event' | 'task' | 'notes'
  source_id: string
  feedback_kind: 'override' | 'thumbs_up' | 'thumbs_down' | 'note' | 'reset'
  overrides?: {
    rank?: number
    urgency?: number
    importance?: number
    trust?: number
  }
  note?: string | null
  context_json?: Record<string, unknown>
}): Promise<{
  success: true
  feedback_id: string
  learning_event_id: string
  effective_scores: {
    rank: number
    urgency: number
    importance: number
    trust: number
    priority: number
  }
}> {
  return request('/api/feed/item-feedback', {
    method: 'PATCH',
    body: JSON.stringify(payload),
  })
}

export async function getFeedItemFeedback(payload: {
  hat_id: string
  source_type: 'email_message' | 'calendar_event' | 'task' | 'notes'
  source_id: string
  limit?: number
}): Promise<{ items: FeedFeedbackHistoryItem[]; count: number }> {
  const params = new URLSearchParams({
    hat_id: payload.hat_id,
    source_type: payload.source_type,
    source_id: payload.source_id,
    ...(payload.limit ? { limit: String(payload.limit) } : {}),
  })
  return request(`/api/feed/item-feedback?${params.toString()}`)
}

export async function getFeedLearningEvents(payload: {
  hat_id?: string
  event_family?: string
  limit?: number
  page?: number
}): Promise<{
  items: Array<Record<string, unknown>>
  total: number
  page: number
  limit: number
  has_more: boolean
}> {
  const params = new URLSearchParams({
    ...(payload.hat_id ? { hat_id: payload.hat_id } : {}),
    ...(payload.event_family ? { event_family: payload.event_family } : {}),
    ...(payload.limit ? { limit: String(payload.limit) } : {}),
    ...(payload.page ? { page: String(payload.page) } : {}),
  })
  return request(`/api/feed/learning/events?${params.toString()}`)
}

export async function getFeedLearningProfile(payload: { hat_id: string; limit?: number }): Promise<{
  active_profile: FeedLearningProfile | null
  profiles: FeedLearningProfile[]
  count: number
}> {
  const params = new URLSearchParams({
    hat_id: payload.hat_id,
    ...(payload.limit ? { limit: String(payload.limit) } : {}),
  })
  return request(`/api/feed/learning/profile?${params.toString()}`)
}

export async function retrainFeedLearningProfile(payload: {
  hat_id: string
  min_events?: number
  lookback_days?: number
  auto_activate?: boolean
}): Promise<{
  profile: FeedLearningProfile
  activated: boolean
  source_event_count: number
  event_counts: {
    feed_feedback: number
    proposal_outcome: number
    proposal_positive: number
    proposal_negative: number
  }
}> {
  return request('/api/feed/learning/retrain', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export async function activateFeedLearningProfile(payload: {
  id: string
  hat_id: string
}): Promise<{ success: boolean; profile: FeedLearningProfile }> {
  return request(`/api/feed/learning/profile/${payload.id}/activate`, {
    method: 'POST',
    body: JSON.stringify({ hat_id: payload.hat_id }),
  })
}

export async function getApprovals(payload: {
  background_only?: boolean
  hat_id?: string
  approval_id?: string
  status?: 'pending' | 'approved' | 'rejected'
  limit?: number
}): Promise<{ approvals: ApprovalItem[] }> {
  const params = new URLSearchParams({
    ...(payload.background_only !== undefined ? { background_only: String(payload.background_only) } : {}),
    ...(payload.hat_id ? { hat_id: payload.hat_id } : {}),
    ...(payload.approval_id ? { approval_id: payload.approval_id } : {}),
    ...(payload.status ? { status: payload.status } : {}),
    ...(payload.limit ? { limit: String(payload.limit) } : {}),
  })
  return request(`/api/approvals?${params.toString()}`)
}

export async function approvePendingAction(payload: {
  id: string
  approval_revision_token: string
  approval_source_hash: string
  comment?: string
  modified_payload?: Record<string, unknown>
  execution_mode?: 'execute_now' | 'resume_only' | 'record_only'
}): Promise<Record<string, unknown>> {
  return request(`/api/approvals/${payload.id}/approve`, {
    method: 'POST',
    body: JSON.stringify({
      comment: payload.comment,
      approval_revision_token: payload.approval_revision_token,
      approval_source_hash: payload.approval_source_hash,
      modified_payload: payload.modified_payload,
      execution_mode: payload.execution_mode,
    }),
  })
}

export async function rejectPendingAction(payload: {
  id: string
  approval_revision_token: string
  approval_source_hash: string
  comment?: string
}): Promise<{ success: boolean }> {
  return request(`/api/approvals/${payload.id}/reject`, {
    method: 'POST',
    body: JSON.stringify({
      comment: payload.comment,
      approval_revision_token: payload.approval_revision_token,
      approval_source_hash: payload.approval_source_hash,
    }),
  })
}

export async function getAutonomyRuns(payload: {
  hat_id?: string
  limit?: number
}): Promise<{ runs: AutonomyRun[] }> {
  const params = new URLSearchParams({
    ...(payload.hat_id ? { hat_id: payload.hat_id } : {}),
    ...(payload.limit ? { limit: String(payload.limit) } : {}),
  })
  return request(`/api/autonomy/runs?${params.toString()}`)
}

export async function getAutonomyRunEvents(payload: {
  id: string
  limit?: number
}): Promise<{ events: Array<Record<string, unknown>> }> {
  const params = new URLSearchParams({
    ...(payload.limit ? { limit: String(payload.limit) } : {}),
  })
  return request(`/api/autonomy/runs/${payload.id}/events?${params.toString()}`)
}

export async function replayAutonomyRun(payload: { id: string }): Promise<Record<string, unknown>> {
  return request(`/api/autonomy/runs/${payload.id}/replay`, {
    method: 'POST',
  })
}

export async function getAutonomyProposals(payload: {
  hat_id?: string
  status?: 'draft' | 'proposed' | 'accepted' | 'rejected' | 'executed' | 'cancelled' | 'failed'
  limit?: number
}): Promise<{ proposals: Array<Record<string, unknown>> }> {
  const params = new URLSearchParams({
    ...(payload.hat_id ? { hat_id: payload.hat_id } : {}),
    ...(payload.status ? { status: payload.status } : {}),
    ...(payload.limit ? { limit: String(payload.limit) } : {}),
  })
  return request(`/api/autonomy/proposals?${params.toString()}`)
}

export async function getAutonomyLearnings(payload: {
  hat_id?: string
  status?: 'proposed' | 'applied' | 'discarded'
  limit?: number
}): Promise<{ learnings: LearningItem[] }> {
  const params = new URLSearchParams({
    ...(payload.hat_id ? { hat_id: payload.hat_id } : {}),
    ...(payload.status ? { status: payload.status } : {}),
    ...(payload.limit ? { limit: String(payload.limit) } : {}),
  })
  return request(`/api/autonomy/learnings?${params.toString()}`)
}

export async function approveAutonomyLearning(payload: {
  id: string
  publish_to_forum?: boolean
}): Promise<Record<string, unknown>> {
  return request(`/api/autonomy/learnings/${payload.id}/approve`, {
    method: 'POST',
    body: JSON.stringify({
      publish_to_forum: payload.publish_to_forum ?? false,
    }),
  })
}

export async function rejectAutonomyLearning(payload: {
  id: string
}): Promise<{ success: boolean }> {
  return request(`/api/autonomy/learnings/${payload.id}/reject`, {
    method: 'POST',
  })
}
