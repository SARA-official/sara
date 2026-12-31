import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export interface DebugEmailRow {
  [key: string]: unknown
  id: string
  tenant_id?: string
  user_id: string
  subject: string
  snippet: string | null
  source_provider: string
  account_email: string | null
  direction: 'inbound' | 'outbound' | null
  received_at: string | null
  ingested_at: string
  sync_state: string
  spam_state: 'pending' | 'processing' | 'done' | 'error'
  ai_processing_state: 'pending' | 'processing' | 'completed' | 'failed' | 'skipped'
  feed_state: 'pending' | 'processing' | 'done' | 'error'
  flags: Record<string, unknown> | null
  lane_a?: {
    gate_decision: string
    bulk_band?: string | null
    trust_score: number
    trust_status: string
    relevance_hint_score: number
    priority_hint: string
    extraction_status: string
    dedup_status: string
    language: string | null
    salvage_candidate_flag: boolean
    rspamd_score: number | null
    rspamd_action: string | null
    processed_at: string
    config_hash: string
    reasons: unknown
  } | null
  lane_b?: {
    semantic_status: string
    semantic_relevance_score: number | null
    route_decision: string | null
    best_hat_id: string | null
    best_hat_name: string | null
    best_hat_score: number | null
    cluster_status: string
    assigned_cluster_uuid: string | null
    cluster_similarity: number | null
    topic_model_version_id: string | null
    processed_at: string | null
    config_hash: string | null
    semantic_tags: unknown
    components: unknown
  } | null
  lane_d?: {
    decision_status: string
    final_hat_id: string | null
    final_hat_name: string | null
    final_hat_score: number | null
    urgency_score: number | null
    urgency_band: string | null
    importance_score: number | null
    importance_band: string | null
    recommended_agent_id: string | null
    recommended_agent_name: string | null
    takeover_status: string
    takeover_confidence: number | null
    processed_at: string | null
    config_hash: string
    relationship_score: number | null
    prior_outbound_count: number | null
    reciprocal_thread_count: number | null
    sender_known: boolean | null
    relationship_signals: unknown
    decision_trace: unknown
    top_hat_candidates: unknown
    takeover_reasons: unknown
  } | null
}

export interface DebugEmailsResponse {
  meta: {
    total: number
    limit: number
    offset: number
    returned: number
    include_deleted: boolean
    include_body: boolean
    include_raw: boolean
    query: string | null
  }
  rows: DebugEmailRow[]
}

export async function getDebugEmails(options?: {
  limit?: number
  offset?: number
  q?: string
  includeDeleted?: boolean
  includeBody?: boolean
  includeRaw?: boolean
}): Promise<DebugEmailsResponse> {
  const params = new URLSearchParams()
  if (typeof options?.limit === 'number') params.set('limit', String(options.limit))
  if (typeof options?.offset === 'number') params.set('offset', String(options.offset))
  if (options?.q) params.set('q', options.q)
  if (typeof options?.includeDeleted === 'boolean') {
    params.set('include_deleted', String(options.includeDeleted))
  }
  if (typeof options?.includeBody === 'boolean') {
    params.set('include_body', String(options.includeBody))
  }
  if (typeof options?.includeRaw === 'boolean') {
    params.set('include_raw', String(options.includeRaw))
  }

  const query = params.toString()
  const url = `${getApiBaseUrl()}/api/debug/emails${query ? `?${query}` : ''}`
  const response = await fetch(url, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })

  if (!response.ok) {
    throw new Error(`Failed to fetch email debug table: ${response.status} ${response.statusText}`)
  }

  return response.json()
}
