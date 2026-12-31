import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export interface EmailTriageSettings {
  enabled: boolean
  ai_step_enabled: boolean
  rspamd_enabled: boolean
  ai_employee_id: string | null
  ai_model_mode: 'employee_default' | 'workspace_default' | 'custom'
  ai_model: string
  step_b_system_prompt: string
  step_b_user_prompt_template: string
  sender_suggestion_enabled: boolean
  sender_suggestion_min_confidence: number
  sender_suggestion_keywords: string[]
  sender_suggestion_blacklist_keywords: string[]
  sender_suggestion_whitelist_keywords: string[]
  sender_suggestion_match_fields: Array<
    'subject' | 'snippet' | 'body' | 'category' | 'intent' | 'reasoning'
  >
  sender_suggestion_match_mode: 'any' | 'all'
  lexical_scoring_enabled: boolean
  lexical_terms_marketing: string[]
  lexical_terms_noreply: string[]
  lexical_terms_action_pressure: string[]
  spam_threshold: number
  urgent_threshold: number
  important_threshold: number
  feed_limit: number
}

export interface EmailTriageSettingsResponse {
  settings: EmailTriageSettings
  effective_settings: EmailTriageSettings
  defaults: EmailTriageSettings
  step_b_options?: {
    workspace_default_model: string | null
    model_modes: Array<'employee_default' | 'workspace_default' | 'custom'>
    employees: Array<{
      id: string
      name: string
      agent_key: string
      status: 'active' | 'disabled' | 'archived'
      default_model: string | null
    }>
  }
  runtime: {
    env_email_triage_enabled: boolean
    env_ai_step_enabled: boolean
    env_rspamd_enabled: boolean
    env_trace_verbose?: boolean
    rspamd_url?: string
    spam_worker_concurrency?: number
  }
}

export interface EmailTriagePreviewItem {
  id: string
  subject: string
  received_at: string | null
  direction: string | null
  spam_state: string | null
  rspamd_score?: number | null
  rspamd_required_score?: number | null
  rspamd_action?: string | null
  rspamd_scanned_at?: string | null
  ai_processing_state: string | null
  error?: string | null
  triage: {
    sender_known: boolean
    spam_score: number
    keyword_score: number
    attachment_score: number
    urgent_score: number
    important_score: number
    triage_score: number
    route: 'ignore' | 'spam' | 'needs_ai' | 'needs_human'
    reasons: Array<{ signal: string; weight: number; value: string | number | boolean }>
    sender_policy: {
      action: 'allow' | 'deny' | 'review' | null
      scope: 'sender' | 'domain' | null
      selector: string | null
      source: string | null
      reason: string | null
    }
    lexical_signals: string[]
  }
  triage_ai?: {
    urgent_score: number
    important_score: number
    category: string
    intent: string
    suggested_owner_hat: string | null
    suggested_next_action: 'reply' | 'task' | 'calendar' | 'delegate' | 'none'
    confidence: number
    reasoning: string
    model: string
    provider?: string | null
    key_source?: string | null
    model_source?: 'employee_default' | 'workspace_default' | 'custom' | 'fallback_custom'
    generated_at: string
    trace?: {
      system_prompt: string
      user_prompt: string
      rendered_at: string
      raw_output: string
      parsed_output: Record<string, unknown> | null
      fallback_used: boolean
      fallback_reason: string | null
      db_write_targets: string[]
    }
  } | null
}

export interface EmailTriagePreviewResponse {
  settings: EmailTriageSettings
  effective_settings: EmailTriageSettings
  applied_limit?: number
  preview: EmailTriagePreviewItem[]
  generated_at: string
}

export interface EmailTriageExecutionTrace {
  id: string
  subject: string
  deterministic: EmailTriagePreviewItem['triage']
  trace: {
    request_id: string
    generated_at: string
    step_a: Record<string, unknown> | null
    step_b: Record<string, unknown> | null
    step_status: Record<string, unknown> | null
    prompt_templates: {
      system: string
      user: string
    }
    prompt_preview: {
      system_prompt: string
      user_prompt_template: string
      variables: Record<string, string>
      user_prompt_rendered: string
    }
    db_state: {
      ai_processing_state: string | null
      ai_last_processed_at: string | null
      ai_error: unknown
      updated_at: string | null
    }
    state_timeline: Array<{
      at: string
      phase: string
      state: string
      source: string
      details?: Record<string, unknown>
    }>
    pipeline_runs: Array<{
      id: string
      lane: string
      step_name: string
      step_version: string
      status: string
      attempt: number
      worker_id: string | null
      last_started_at: string | null
      last_finished_at: string | null
      duration_ms: number | null
      last_error_code: string | null
      last_error_message: string | null
      updated_at: string
    }>
    pipeline_runs_error?: string | null
    warnings?: string[]
    trace_verbose?: boolean
    db_write_targets: string[]
  }
}

export interface AvailableModel {
  id: string
  name: string
  provider: string
  description?: string
}

export interface IntegrationsStatusResponse {
  integrations: {
    google: {
      provider: 'google'
      connected: boolean
      syncEnabled: { calendar: boolean; contacts: boolean; email: boolean }
      lastSyncAt?: string | null
      accounts: Array<{ id: string; label: string; email: string | null; status: string }>
    }
    microsoft: {
      provider: 'microsoft'
      connected: boolean
      syncEnabled: { calendar: boolean; contacts: boolean; email: boolean }
      lastSyncAt?: string | null
      accounts: Array<{ id: string; label: string; email: string | null; status: string }>
    }
    imap: {
      provider: 'imap'
      connected: boolean
      syncEnabled: { calendar: boolean; contacts: boolean; email: boolean }
      lastSyncAt?: string | null
      accounts: Array<{ id: string; label: string; email: string | null; status: string }>
    }
  }
}

export interface EmailSenderPolicy {
  id: string
  tenant_id: string
  sender_email_norm: string
  action: 'allow' | 'deny' | 'review'
  source: 'manual' | 'ai_suggested' | 'system'
  reason: string | null
  is_active: boolean
  created_by: string | null
  created_at: string
  updated_at: string
}

export interface EmailSenderDomainPolicy {
  id: string
  tenant_id: string
  domain_norm: string
  action: 'allow' | 'deny' | 'review'
  source: 'manual' | 'ai_suggested' | 'system'
  reason: string | null
  is_active: boolean
  created_by: string | null
  created_at: string
  updated_at: string
}

export interface EmailSenderPolicySuggestion {
  id: string
  tenant_id: string
  email_message_id: string | null
  sender_email_norm: string
  sender_display: string | null
  subject: string | null
  snippet: string | null
  ai_category: string | null
  ai_intent: string | null
  ai_confidence: number | null
  ai_reasoning: string | null
  suggested_action: 'deny' | 'review'
  status: 'pending' | 'approved' | 'rejected'
  reviewed_by: string | null
  reviewed_at: string | null
  created_at: string
  updated_at: string
  inbox_email_count?: number
}

export async function getEmailTriageSettings(): Promise<EmailTriageSettingsResponse> {
  const response = await fetch(`${getApiBaseUrl()}/api/users/settings/email-triage`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })

  if (!response.ok) {
    throw new Error(
      `Failed to fetch email triage settings: ${response.status} ${response.statusText}`
    )
  }

  return response.json()
}

export async function updateEmailTriageSettings(
  patch: Partial<EmailTriageSettings>
): Promise<{ success: boolean; settings: EmailTriageSettings }> {
  const response = await fetch(`${getApiBaseUrl()}/api/users/settings/email-triage`, {
    method: 'PATCH',
    headers: await getAuthHeaders(),
    body: JSON.stringify(patch),
  })

  if (!response.ok) {
    throw new Error(
      `Failed to update email triage settings: ${response.status} ${response.statusText}`
    )
  }

  return response.json()
}

export async function getEmailTriagePreview(limit = 20): Promise<EmailTriagePreviewResponse> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/users/settings/email-triage/preview?limit=${limit}`,
    {
      headers: await getAuthHeaders(),
      cache: 'no-store',
    }
  )

  if (!response.ok) {
    throw new Error(
      `Failed to fetch email triage preview: ${response.status} ${response.statusText}`
    )
  }

  return response.json()
}

export async function runEmailTriageStepBOnce(emailId: string): Promise<{
  id: string
  triage: EmailTriagePreviewItem['triage']
  triage_ai: NonNullable<EmailTriagePreviewItem['triage_ai']>
  warnings?: string[]
  generated_at: string
}> {
  const authHeaders = (await getAuthHeaders()) as Record<string, string>
  const headers: Record<string, string> = { ...authHeaders }
  // Fastify rejects empty JSON bodies when content-type is application/json.
  delete headers['Content-Type']
  delete headers['content-type']

  const response = await fetch(
    `${getApiBaseUrl()}/api/users/settings/email-triage/preview/${encodeURIComponent(emailId)}/step-b-once`,
    {
      method: 'POST',
      headers,
    }
  )

  if (!response.ok) {
    const details = await response.text().catch(() => '')
    throw new Error(
      `Failed to run Step B once: ${response.status} ${response.statusText}${details ? ` - ${details}` : ''}`
    )
  }

  return response.json()
}

export async function getEmailTriageExecutionTrace(
  emailId: string
): Promise<EmailTriageExecutionTrace> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/users/settings/email-triage/preview/${encodeURIComponent(emailId)}/trace`,
    {
      headers: await getAuthHeaders(),
      cache: 'no-store',
    }
  )

  if (!response.ok) {
    const details = await response.text().catch(() => '')
    throw new Error(
      `Failed to fetch execution trace: ${response.status} ${response.statusText}${details ? ` - ${details}` : ''}`
    )
  }

  return response.json()
}

export async function getAvailableModelsForUser(): Promise<AvailableModel[]> {
  const response = await fetch(`${getApiBaseUrl()}/api/user/available-models`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })
  if (!response.ok) {
    throw new Error(`Failed to fetch available models: ${response.status} ${response.statusText}`)
  }
  const body = (await response.json()) as { data?: AvailableModel[] }
  return Array.isArray(body.data) ? body.data : []
}

export async function getIntegrationPipelineStatus(): Promise<IntegrationsStatusResponse> {
  const response = await fetch(`${getApiBaseUrl()}/api/integrations/status`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })
  if (!response.ok) {
    throw new Error(`Failed to fetch integration status: ${response.status} ${response.statusText}`)
  }
  return response.json() as Promise<IntegrationsStatusResponse>
}

export async function getEmailSenderPolicies(params?: {
  search?: string
  page?: number
  page_size?: number
  unpaginated?: boolean
}): Promise<{
  policies: EmailSenderPolicy[]
  pagination: { page: number; page_size: number; total: number; total_pages: number }
  generated_at: string
}> {
  const search = params?.search ? `&search=${encodeURIComponent(params.search)}` : ''
  const page = params?.page ? `&page=${params.page}` : ''
  const pageSize = params?.page_size ? `&page_size=${params.page_size}` : ''
  const unpaginated = params?.unpaginated ? '&unpaginated=true' : ''
  const response = await fetch(
    `${getApiBaseUrl()}/api/users/settings/email-triage/sender-policies?${`x=1${search}${page}${pageSize}${unpaginated}`}`,
    {
      headers: await getAuthHeaders(),
      cache: 'no-store',
    }
  )
  if (!response.ok) {
    throw new Error(`Failed to fetch sender policies: ${response.status} ${response.statusText}`)
  }
  return response.json()
}

export async function upsertEmailSenderPolicy(input: {
  sender_email: string
  action: 'allow' | 'deny' | 'review'
  reason?: string | null
  is_active?: boolean
}): Promise<{ success: boolean; id: string | null; sender_email_norm: string }> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/users/settings/email-triage/sender-policies`,
    {
      method: 'POST',
      headers: await getAuthHeaders(),
      body: JSON.stringify(input),
    }
  )
  if (!response.ok) {
    const details = await response.text().catch(() => '')
    throw new Error(
      `Failed to upsert sender policy: ${response.status} ${response.statusText}${details ? ` - ${details}` : ''}`
    )
  }
  return response.json()
}

export async function deleteEmailSenderPolicy(policyId: string): Promise<{ success: boolean }> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/users/settings/email-triage/sender-policies/${encodeURIComponent(policyId)}`,
    {
      method: 'DELETE',
      headers: await getAuthHeaders(),
    }
  )
  if (!response.ok) {
    const details = await response.text().catch(() => '')
    throw new Error(
      `Failed to delete sender policy: ${response.status} ${response.statusText}${details ? ` - ${details}` : ''}`
    )
  }
  return response.json()
}

export async function getEmailSenderPolicySuggestions(params?: {
  status?: 'pending' | 'approved' | 'rejected'
  page?: number
  page_size?: number
  auto_backfill?: boolean
  limit?: number
}): Promise<{
  suggestions: EmailSenderPolicySuggestion[]
  pagination: { page: number; page_size: number; total: number; total_pages: number }
  status_counts: { pending: number; approved: number; rejected: number }
  generated_at: string
}> {
  const status = params?.status ? `&status=${params.status}` : ''
  const page = params?.page ? `&page=${params.page}` : ''
  const pageSize = params?.page_size ? `&page_size=${params.page_size}` : ''
  const autoBackfill = params?.auto_backfill ? '&auto_backfill=true' : ''
  const limit = params?.limit ? `&limit=${params.limit}` : ''
  const response = await fetch(
    `${getApiBaseUrl()}/api/users/settings/email-triage/sender-policy-suggestions?${`x=1${status}${page}${pageSize}${autoBackfill}${limit}`}`,
    {
      headers: await getAuthHeaders(),
      cache: 'no-store',
    }
  )
  if (!response.ok) {
    throw new Error(
      `Failed to fetch sender policy suggestions: ${response.status} ${response.statusText}`
    )
  }
  return response.json()
}

export type EmailSenderPolicySuggestionOrigin = 'keyword_rule' | 'llm_classification' | 'unknown'

export interface EmailSenderPolicySuggestionBacklogRow {
  id: string
  sender_email_norm: string
  sender_display: string | null
  domain_norm: string | null
  suggested_action: string
  status: string
  origin: EmailSenderPolicySuggestionOrigin
  ai_category: string | null
  ai_intent: string | null
  ai_confidence: number | null
  ai_reasoning: string | null
  sample_subject: string | null
  message_count: number
  domain_message_count: number
  created_at: string | null
}

export async function getEmailSenderPolicySuggestionBacklog(params?: {
  status?: 'pending' | 'approved' | 'rejected'
  page?: number
  page_size?: number
}): Promise<{
  suggestions: EmailSenderPolicySuggestionBacklogRow[]
  pagination: { page: number; page_size: number; total: number; total_pages: number }
  status_counts: { pending: number; approved: number; rejected: number }
  generated_at: string
}> {
  const status = params?.status ? `&status=${params.status}` : ''
  const page = params?.page ? `&page=${params.page}` : ''
  const pageSize = params?.page_size ? `&page_size=${params.page_size}` : ''
  const response = await fetch(
    `${getApiBaseUrl()}/api/users/settings/email-triage/sender-policy-suggestions/backlog?${`x=1${status}${page}${pageSize}`}`,
    {
      headers: await getAuthHeaders(),
      cache: 'no-store',
    }
  )
  if (!response.ok) {
    throw new Error(
      `Failed to fetch the sender policy suggestion backlog: ${response.status} ${response.statusText}`
    )
  }
  return response.json()
}

export async function getEmailSenderDomainPolicies(params?: {
  search?: string
  limit?: number
}): Promise<{ policies: EmailSenderDomainPolicy[]; generated_at: string }> {
  const search = params?.search ? `&search=${encodeURIComponent(params.search)}` : ''
  const limit = params?.limit ? `&limit=${params.limit}` : ''
  const response = await fetch(
    `${getApiBaseUrl()}/api/users/settings/email-triage/sender-domain-policies?${`x=1${search}${limit}`}`,
    {
      headers: await getAuthHeaders(),
      cache: 'no-store',
    }
  )
  if (!response.ok) {
    throw new Error(
      `Failed to fetch sender domain policies: ${response.status} ${response.statusText}`
    )
  }
  return response.json()
}

export async function upsertEmailSenderDomainPolicy(input: {
  domain: string
  action: 'allow' | 'deny' | 'review'
  reason?: string | null
  is_active?: boolean
}): Promise<{ success: boolean; id: string | null; domain_norm: string }> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/users/settings/email-triage/sender-domain-policies`,
    {
      method: 'POST',
      headers: await getAuthHeaders(),
      body: JSON.stringify(input),
    }
  )
  if (!response.ok) {
    const details = await response.text().catch(() => '')
    throw new Error(
      `Failed to upsert sender domain policy: ${response.status} ${response.statusText}${details ? ` - ${details}` : ''}`
    )
  }
  return response.json()
}

export async function deleteEmailSenderDomainPolicy(
  policyId: string
): Promise<{ success: boolean }> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/users/settings/email-triage/sender-domain-policies/${encodeURIComponent(policyId)}`,
    {
      method: 'DELETE',
      headers: await getAuthHeaders(),
    }
  )
  if (!response.ok) {
    const details = await response.text().catch(() => '')
    throw new Error(
      `Failed to delete sender domain policy: ${response.status} ${response.statusText}${details ? ` - ${details}` : ''}`
    )
  }
  return response.json()
}

export async function bulkEmailSenderDomainPolicies(input: {
  domains: string[]
  decision: 'block' | 'unblock'
  reason?: string | null
}): Promise<{ success: boolean; result: { affected: number; domains: string[] } }> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/users/settings/email-triage/sender-domain-policies/bulk`,
    {
      method: 'POST',
      headers: await getAuthHeaders(),
      body: JSON.stringify(input),
    }
  )
  if (!response.ok) {
    const details = await response.text().catch(() => '')
    throw new Error(
      `Failed to bulk update sender domain policies: ${response.status} ${response.statusText}${details ? ` - ${details}` : ''}`
    )
  }
  return response.json()
}

export async function reviewEmailSenderPolicySuggestions(input: {
  suggestion_ids: string[]
  decision: 'approve' | 'reject'
}): Promise<{
  success: boolean
  result: { reviewed: number; approved: number; rejected: number }
}> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/users/settings/email-triage/sender-policy-suggestions/review`,
    {
      method: 'POST',
      headers: await getAuthHeaders(),
      body: JSON.stringify(input),
    }
  )
  if (!response.ok) {
    const details = await response.text().catch(() => '')
    throw new Error(
      `Failed to review sender policy suggestions: ${response.status} ${response.statusText}${details ? ` - ${details}` : ''}`
    )
  }
  return response.json()
}
