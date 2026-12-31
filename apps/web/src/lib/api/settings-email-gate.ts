import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'

async function requestJson<T>(input: RequestInfo, init?: RequestInit): Promise<T> {
  const authHeaders = await getAuthHeaders()
  const response = await fetch(input, {
    ...init,
    credentials: 'include',
    headers: {
      ...(authHeaders as Record<string, string>),
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  })

  if (!response.ok) {
    const text = await response.text()
    throw new Error(text || `Request failed with ${response.status}`)
  }

  return response.json() as Promise<T>
}

export interface EmailGateLaneASettings {
  enabled: boolean
  trust_drop_threshold: number
  trust_quarantine_threshold: number
  relevance_keep_high_threshold: number
  relevance_keep_normal_threshold: number
  salvage_min_relevance: number
  rspamd_score_multiplier: number
  rspamd_soft_reject_penalty: number
  rspamd_add_header_penalty: number
  rspamd_reject_penalty: number
  known_correspondent_trust_bonus: number
  reply_thread_relevance_bonus: number
  allow_salvage: boolean
  include_auto_generated: boolean
  bulk_band_enabled: boolean
  sender_policy_deny_decisive: boolean
  /** Days of mail history the processing lanes may discover; 0 = unlimited. */
  processing_lookback_days: number
  preview_limit: number
}

export interface EmailGateLaneASettingsResponse {
  settings: EmailGateLaneASettings
  effective_settings: EmailGateLaneASettings
  defaults: EmailGateLaneASettings
  config_version: string
  config_hash: string
}

export interface EmailGateLaneARuntimeResponse {
  enabled: boolean
  env_heartbeat_enabled: boolean
  queue_name?: string
  queue: {
    queue: string
    waiting: number
    active: number
    delayed: number
    failed: number
    oldest_waiting_age_ms: number | null
  } | null
  counts: {
    pending: number
    processing: number
    error: number
    done: number
  }
  recent_pipeline_runs: Array<Record<string, unknown>>
}

export interface EmailGateLaneAMetricsResponse {
  days: number
  total: number
  gate_decision: Record<string, number>
  extraction_status: Record<string, number>
  dedup_status: Record<string, number>
  language: Record<string, number>
  trust_status: Record<string, number>
  salvage_count: number
  semantic_status: string | null
  best_hat_score: number | null
  cluster_status: string | null
  bootstrap_readiness: string
  trust_relevance_matrix: Array<{
    trust_bucket: string
    relevance_bucket: string
    count: number
  }>
}

export interface EmailGateLaneAItem {
  id: string
  thread_id: string | null
  subject: string
  from_addr: unknown
  received_at: string | null
  direction: 'inbound' | 'outbound' | null
  source_provider: string | null
  source_account_id: string | null
  spam_state: string
  gate_state: string
  rspamd_score: number | null
  rspamd_action: string | null
  qualification: Record<string, unknown> | null
  legacy_triage: Record<string, unknown>
}

export interface EmailGateLaneAMetricDrilldownResponse {
  metric_type: 'gate_decision' | 'extraction_status' | 'dedup_status' | 'language'
  metric_value: string
  total: number
  items: EmailGateLaneAItem[]
}

export interface EmailGateLaneBSettings {
  enabled: boolean
  embedding_provider: string
  embedding_model: string
  embedding_version: string
  top_hat_count: number
  route_priority_threshold: number
  route_normal_threshold: number
  route_hold_threshold: number
  cluster_margin_threshold: number
  lane_a_keep_normal_bonus: number
  lane_a_keep_high_bonus: number
  known_sender_route_bonus: number
  reply_route_bonus: number
  invitation_route_bonus: number
  transactional_route_bonus: number
  assigned_cluster_bonus: number
  high_similarity_cluster_bonus: number
  high_similarity_threshold: number
  cold_outreach_penalty: number
  newsletter_penalty: number
  low_confidence_lane_a_penalty: number
  preview_limit: number
}

export interface EmailGateLaneBSettingsResponse {
  settings: EmailGateLaneBSettings
  effective_settings: EmailGateLaneBSettings
  defaults: EmailGateLaneBSettings
  config_version: string
  config_hash: string
}

export interface EmailGateLaneBItem {
  id: string
  subject: string
  received_at: string | null
  from_addr: unknown
  source_provider: string | null
  spam_state: string
  lane_a_decision: string | null
  semantic: Record<string, unknown> | null
}

export interface EmailGateLaneBMetricsResponse {
  days: number
  total: number
  semantic_status: Record<string, number>
  route_decision: Record<string, number>
  cluster_status: Record<string, number>
  best_hat_score_buckets: Record<string, number>
}

export interface EmailGateLaneBMetricDrilldownResponse {
  metric_type: 'semantic_status' | 'route_decision' | 'cluster_status' | 'best_hat_score_bucket'
  metric_value: string
  total: number
  items: EmailGateLaneBItem[]
}

export interface EmailGateLaneBRuntimeResponse {
  enabled: boolean
  env_heartbeat_enabled: boolean
  semantic_service: Record<string, unknown>
  published_model: Record<string, unknown> | null
  cluster_routing_enabled: boolean
  cluster_routing_reason: string
  queue: Record<string, unknown> | null
  counts: Record<string, number>
}

export interface EmailGateLaneCSettings {
  enabled: boolean
  topic_provider: string
  topic_model_name: string
  spacy_model: string
  language_mode: 'segmented' | 'mixed'
  min_total_docs: number
  min_docs_per_language: number
  min_mean_text_length: number
  max_duplicate_ratio: number
  cluster_margin_threshold: number
  corpus_preview_limit: number
}

export interface EmailGateLaneCSettingsResponse {
  settings: EmailGateLaneCSettings
  defaults: EmailGateLaneCSettings
  config_version: string
  config_hash: string
}

export interface EmailGateLaneDSettings {
  enabled: boolean
  preview_limit: number
  lane_a_relevance_weight: number
  lane_a_trust_weight: number
  lane_b_semantic_weight: number
  relationship_weight: number
  sent_volume_weight: number
  thread_reciprocity_weight: number
  exclusion_penalty_weight: number
  lane_a_drop_blocks: boolean
  lane_a_quarantine_blocks: boolean
  sent_reference_window: '7d' | '30d' | '90d' | '180d' | '365d' | 'all'
  relationship_count_cap?: number
  sent_reference_max_emails: 100 | 250 | 500 | 1000
  sent_reference_mailbox_mode: 'scope' | 'all' | 'selected'
  sent_reference_mailbox_id: string | null
  ai_takeover_enabled: boolean
  ai_takeover_min_confidence: number
}

export interface EmailGateLaneDSettingsResponse {
  settings: EmailGateLaneDSettings
  effective_settings: EmailGateLaneDSettings
  defaults: EmailGateLaneDSettings
  config_version: string
  config_hash: string
  options: {
    active_agents: Array<{
      id: string
      name: string
      display_name: string
      agent_key: string
      status: 'active' | 'disabled' | 'archived'
      hat_id: string | null
    }>
    sent_mailboxes: EmailGateMailboxOption[]
  }
}

export interface EmailGateLaneDItem {
  id: string
  subject: string
  received_at: string | null
  from_addr: unknown
  source_provider: string | null
  spam_state: string
  lane_a_decision: string | null
  lane_b_route_decision: string | null
  lane_d: Record<string, unknown> | null
}

export interface EmailGateLaneDMetricsResponse {
  total: number
  decision_status: Record<string, number>
  urgency_band: Record<string, number>
  importance_band: Record<string, number>
  takeover_status: Record<string, number>
  final_hat: Record<string, number>
}

export interface EmailGateLaneDMetricDrilldownResponse {
  metric_type:
    | 'decision_status'
    | 'urgency_band'
    | 'importance_band'
    | 'takeover_status'
    | 'final_hat'
  metric_value: string
  total: number
  items: EmailGateLaneDItem[]
}

export interface EmailGateLaneDRuntimeResponse {
  enabled: boolean
  env_heartbeat_enabled: boolean
  config_hash: string
  queue_name?: string
  active_agent_count: number
  queue: {
    queue: string
    waiting: number
    active: number
    delayed: number
    failed: number
    oldest_waiting_age_ms: number | null
  } | null
  counts: {
    pending: number
    processing: number
    error: number
    done: number
  }
  coverage: {
    lane_a_rows: number
    lane_b_complete_rows: number
    lane_d_complete_rows: number
    lane_d_skipped_rows: number
    lane_d_unavailable_rows: number
  }
  freshness: {
    latest_tick_at: string | null
    latest_tick_status: string | null
    tick_duration_ms: number | null
    last_success_at: string | null
    last_error_at: string | null
    oldest_waiting_age_ms: number | null
    stuck_gate_leases: number
  }
  recent_pipeline_runs: Array<Record<string, unknown>>
  sent_reference_defaults: Record<string, unknown>
  active_agents: Array<Record<string, unknown>>
  sent_mailboxes: EmailGateMailboxOption[]
}

export interface EmailGateScopeSettings {
  window: '7d' | '30d' | '90d' | '180d' | '365d' | 'all'
  max_emails: 100 | 250 | 500 | 1000
  provider: 'all' | 'google' | 'microsoft'
  mailbox_id: string
  direction: 'all' | 'inbound' | 'outbound'
  spam_state: 'all' | 'done' | 'pending' | 'error' | 'not_done'
  only_stale: boolean
}

export interface EmailGateMailboxOption {
  id: string
  provider: 'google' | 'microsoft' | 'imap' | 'sara' | 'telegram'
  account_label: string
  account_email: string | null
  is_primary: boolean
}

export interface EmailGateScopeResponse {
  scope: EmailGateScopeSettings
  defaults: EmailGateScopeSettings
  mailboxes: EmailGateMailboxOption[]
}

export interface EmailGateBatchReplayResponse {
  scope: EmailGateScopeSettings
  totals: Record<string, number>
  config_hash: string
}

export type EmailGateRunMode = 'lane_a' | 'lane_b' | 'lane_c' | 'lane_d' | 'all'
export type EmailGateRunStatus = 'idle' | 'running' | 'done' | 'error'
export type EmailGateLaneRunStatus = 'idle' | 'waiting' | 'running' | 'done' | 'error' | 'not_ready'

export interface EmailGateRunLaneState {
  status: EmailGateLaneRunStatus
  progress: number
  current_step: string | null
  started_at: string | null
  finished_at: string | null
  duration_ms: number
  config_hash: string | null
  totals: Record<string, number>
  message: string | null
}

export interface EmailGateRunState {
  run_id: string | null
  mode: EmailGateRunMode | null
  status: EmailGateRunStatus
  overall_progress: number
  started_at: string | null
  finished_at: string | null
  duration_ms: number
  current_lane: 'lane_a' | 'lane_b' | 'lane_c' | 'lane_d' | null
  current_step: string | null
  scope: EmailGateScopeSettings | null
  lane_a: EmailGateRunLaneState
  lane_b: EmailGateRunLaneState
  lane_c: EmailGateRunLaneState
  lane_d: EmailGateRunLaneState
  message: string | null
}

export interface EmailGateFullRunResponse {
  scope: EmailGateScopeSettings
  config_hashes: Record<string, string>
  totals: Record<string, number>
  lane_c: {
    action: 'skipped' | 'trained' | 'published' | 'not_ready'
    model_id: string | null
    readiness: Record<string, unknown>
  }
}

export interface EmailGateLaneCBatchReplayResponse {
  scope: EmailGateScopeSettings
  config_hash: string
  lane_c: {
    action: 'skipped' | 'trained' | 'published' | 'not_ready'
    model_id: string | null
    readiness: Record<string, unknown>
  }
}

export interface EmailGateLaneCRuntimeResponse {
  semantic_service: Record<string, unknown>
  readiness: Record<string, unknown>
  published_model: Record<string, unknown> | null
  model_count: number
}

export async function getEmailGateScope() {
  return requestJson<EmailGateScopeResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/scope`
  )
}

export async function getEmailGateRunStatus() {
  return requestJson<EmailGateRunState>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/run-status`
  )
}

export async function startEmailGateRun(mode: EmailGateRunMode) {
  return requestJson<EmailGateRunState>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/run-start`,
    {
      method: 'POST',
      body: JSON.stringify({ mode }),
    }
  )
}

export async function updateEmailGateScope(payload: Partial<EmailGateScopeSettings>) {
  return requestJson<EmailGateScopeResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/scope`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }
  )
}

export async function getEmailGateLaneASettings() {
  return requestJson<EmailGateLaneASettingsResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-a`
  )
}

export async function updateEmailGateLaneASettings(payload: Partial<EmailGateLaneASettings>) {
  return requestJson<EmailGateLaneASettingsResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-a`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }
  )
}

export async function getEmailGateLaneARuntime() {
  return requestJson<EmailGateLaneARuntimeResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-a/runtime`
  )
}

export async function getEmailGateLaneAMetrics(days = 30) {
  return requestJson<EmailGateLaneAMetricsResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-a/metrics?days=${days}`
  )
}

export async function getEmailGateLaneAItems(limit = 50) {
  return requestJson<{ items: EmailGateLaneAItem[] }>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-a/items?limit=${limit}`
  )
}

export async function getEmailGateLaneAMetricDrilldown(input: {
  metricType: 'gate_decision' | 'extraction_status' | 'dedup_status' | 'language'
  metricValue: string
  days?: number
  limit?: number
}) {
  const params = new URLSearchParams({
    metric_type: input.metricType,
    metric_value: input.metricValue,
    days: String(input.days ?? 30),
    limit: String(input.limit ?? 200),
  })
  return requestJson<EmailGateLaneAMetricDrilldownResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-a/drilldown?${params.toString()}`
  )
}

export async function getEmailGateLaneAItemDetail(emailId: string) {
  return requestJson<Record<string, unknown>>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-a/items/${encodeURIComponent(emailId)}`
  )
}

export async function previewEmailGateLaneA(
  emailId: string,
  payload?: Partial<EmailGateLaneASettings>
) {
  return requestJson<{ preview: Record<string, unknown> }>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-a/preview/${encodeURIComponent(emailId)}`,
    {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }
  )
}

export async function replayEmailGateSpamCheck(emailId: string) {
  return requestJson<{ updated: Record<string, unknown> }>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-a/spam-check/${encodeURIComponent(emailId)}`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    }
  )
}

export async function replayEmailGateLaneA(emailId: string) {
  return requestJson<{ persisted: Record<string, unknown> }>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-a/replay/${encodeURIComponent(emailId)}`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    }
  )
}

export async function replayEmailGateLaneABatch() {
  return requestJson<EmailGateBatchReplayResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-a/replay-batch`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    }
  )
}

export async function getEmailGateLaneBSettings() {
  return requestJson<EmailGateLaneBSettingsResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-b`
  )
}

export async function updateEmailGateLaneBSettings(payload: Partial<EmailGateLaneBSettings>) {
  return requestJson<EmailGateLaneBSettingsResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-b`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }
  )
}

export async function getEmailGateLaneBRuntime() {
  return requestJson<EmailGateLaneBRuntimeResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-b/runtime`
  )
}

export async function getEmailGateLaneBMetrics(days = 30) {
  return requestJson<EmailGateLaneBMetricsResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-b/metrics?days=${days}`
  )
}

export async function getEmailGateLaneBMetricDrilldown(input: {
  metricType: 'semantic_status' | 'route_decision' | 'cluster_status' | 'best_hat_score_bucket'
  metricValue: string
  limit?: number
}) {
  const params = new URLSearchParams({
    metric_type: input.metricType,
    metric_value: input.metricValue,
    limit: String(input.limit ?? 200),
  })
  return requestJson<EmailGateLaneBMetricDrilldownResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-b/drilldown?${params.toString()}`
  )
}

export async function getEmailGateLaneBItems(limit = 50) {
  return requestJson<{ items: EmailGateLaneBItem[] }>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-b/items?limit=${limit}`
  )
}

export async function getEmailGateLaneBItemDetail(emailId: string) {
  return requestJson<Record<string, unknown>>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-b/items/${encodeURIComponent(emailId)}`
  )
}

export async function previewEmailGateLaneB(
  emailId: string,
  payload?: Partial<EmailGateLaneBSettings>
) {
  return requestJson<{ preview: Record<string, unknown> }>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-b/preview/${encodeURIComponent(emailId)}`,
    {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }
  )
}

export async function replayEmailGateLaneB(emailId: string) {
  return requestJson<{ persisted: Record<string, unknown> }>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-b/replay/${encodeURIComponent(emailId)}`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    }
  )
}

export async function replayEmailGateLaneBBatch() {
  return requestJson<EmailGateBatchReplayResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-b/replay-batch`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    }
  )
}

export async function runEmailGateFullScopeReplay() {
  return requestJson<EmailGateFullRunResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/full-run`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    }
  )
}

export async function replayEmailGateLaneCBatch() {
  return requestJson<EmailGateLaneCBatchReplayResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-c/replay-batch`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    }
  )
}

export async function getEmailGateLaneCSettings() {
  return requestJson<EmailGateLaneCSettingsResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-c`
  )
}

export async function updateEmailGateLaneCSettings(payload: Partial<EmailGateLaneCSettings>) {
  return requestJson<EmailGateLaneCSettingsResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-c`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }
  )
}

export async function getEmailGateLaneCRuntime() {
  return requestJson<EmailGateLaneCRuntimeResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-c/runtime`
  )
}

export async function getEmailGateLaneCReadiness() {
  return requestJson<Record<string, unknown>>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-c/readiness`
  )
}

export async function getEmailGateLaneCModels() {
  return requestJson<{ models: Record<string, unknown>[] }>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-c/models`
  )
}

export async function getEmailGateLaneCModelDetail(modelId: string) {
  return requestJson<{ model: Record<string, unknown> }>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-c/models/${encodeURIComponent(modelId)}`
  )
}

export async function previewEmailGateLaneCCorpus() {
  return requestJson<Record<string, unknown>>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-c/corpus-preview`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    }
  )
}

export async function trainEmailGateLaneCModel() {
  return requestJson<{ model: Record<string, unknown> }>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-c/train`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    }
  )
}

export async function validateEmailGateLaneCModel(modelId: string) {
  return requestJson<{ model: Record<string, unknown> }>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-c/models/${encodeURIComponent(modelId)}/validate`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    }
  )
}

export async function publishEmailGateLaneCModel(modelId: string) {
  return requestJson<{ model: Record<string, unknown> }>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-c/models/${encodeURIComponent(modelId)}/publish`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    }
  )
}

export async function archiveEmailGateLaneCModel(modelId: string) {
  return requestJson<{ model: Record<string, unknown> }>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-c/models/${encodeURIComponent(modelId)}/archive`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    }
  )
}

export async function getEmailGateLaneDSettings() {
  return requestJson<EmailGateLaneDSettingsResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-d`
  )
}

export async function updateEmailGateLaneDSettings(payload: Partial<EmailGateLaneDSettings>) {
  return requestJson<EmailGateLaneDSettingsResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-d`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }
  )
}

export async function getEmailGateLaneDRuntime() {
  return requestJson<EmailGateLaneDRuntimeResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-d/runtime`
  )
}

export async function getEmailGateLaneDMetrics() {
  return requestJson<EmailGateLaneDMetricsResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-d/metrics`
  )
}

export async function getEmailGateLaneDMetricDrilldown(input: {
  metricType:
    | 'decision_status'
    | 'urgency_band'
    | 'importance_band'
    | 'takeover_status'
    | 'final_hat'
  metricValue: string
  limit?: number
}) {
  const params = new URLSearchParams({
    metric_type: input.metricType,
    metric_value: input.metricValue,
    limit: String(input.limit ?? 200),
  })
  return requestJson<EmailGateLaneDMetricDrilldownResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-d/drilldown?${params.toString()}`
  )
}

export async function getEmailGateLaneDItems(limit = 50) {
  return requestJson<{ items: EmailGateLaneDItem[] }>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-d/items?limit=${limit}`
  )
}

export async function getEmailGateLaneDItemDetail(emailId: string) {
  return requestJson<Record<string, unknown>>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-d/items/${encodeURIComponent(emailId)}`
  )
}

export async function previewEmailGateLaneD(
  emailId: string,
  payload?: Partial<EmailGateLaneDSettings>
) {
  return requestJson<{ preview: Record<string, unknown> }>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-d/preview/${encodeURIComponent(emailId)}`,
    {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }
  )
}

export async function replayEmailGateLaneD(emailId: string) {
  return requestJson<{ result: Record<string, unknown> }>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-d/replay/${encodeURIComponent(emailId)}`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    }
  )
}

export async function replayEmailGateLaneDBatch() {
  return requestJson<EmailGateBatchReplayResponse>(
    `${getApiBaseUrl()}/api/users/settings/email-gate/lane-d/replay-batch`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    }
  )
}
