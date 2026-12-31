import { getAuthHeaders } from '@/lib/auth-utils'
import { getApiBaseUrl } from '@/lib/api-config'

export type SuggestionWindow = '6m' | '1y' | '2y' | '3y' | 'all'
export type AccountScope = 'primary' | 'all'
export type ProviderScope = 'google' | 'microsoft' | 'both'
export type SignalMode = 'sent_inbound' | 'sent_only'
export type AiMode = 'hybrid' | 'deterministic'

export type HatFilterProfile = {
  window_default: SuggestionWindow
  account_scope_default: AccountScope
  sender_include: string[]
  sender_exclude: string[]
  receiver_include: string[]
  receiver_exclude: string[]
  subject_include: string[]
  subject_exclude: string[]
  content_include: string[]
  content_exclude: string[]
}

export type HatSentMailOnboardingRunState = {
  run_id: string | null
  status: 'queued' | 'running' | 'success' | 'partial' | 'failed' | 'blocked' | 'unknown'
  message: string | null
  started_at: string | null
  finished_at: string | null
  diagnostics: Record<string, unknown> | null
  automation_id: string | null
  updated_at: string | null
}

export type HatSentMailOnboardingState = {
  version: 1
  settings: {
    window: SuggestionWindow
    account_scope: AccountScope
    sender_filter: string | null
    receiver_filter: string | null
    subject_filter: string | null
    content_filter: string | null
    automation_id: string | null
  }
  latest_run: HatSentMailOnboardingRunState | null
}

export type SuggestionCandidateStatus =
  | 'proposed'
  | 'applied'
  | 'applied_existing'
  | 'applied_new'
  | 'applied_private'
  | 'rejected'
export type DiscoveryConfidenceBand = 'high' | 'medium' | 'low'

export type HatSuggestionRun = {
  id: string
  tenant_id: string
  user_id: string
  status: 'queued' | 'running' | 'success' | 'partial' | 'failed'
  window_mode: SuggestionWindow
  account_scope: AccountScope
  provider_scope: ProviderScope
  signal_mode: SignalMode
  ai_mode: AiMode
  token_budget: number
  diagnostics_json: Record<string, unknown>
  created_at: string
  updated_at: string
  finished_at: string | null
}

export type HatSuggestionCandidate = {
  id: string
  run_id: string
  tenant_id: string
  user_id: string
  proposed_name: string
  resolved_name: string
  resolved_name_source: string | null
  confidence_band: DiscoveryConfidenceBand
  bundle_count: number
  bundle_share: number
  key_entities_json: Array<{ value: string; count: number }>
  key_counterparties_json: Array<{ value: string; count: number }>
  key_anchor_phrases_json: Array<{ value: string; count: number }>
  rationale: string | null
  ambiguity_notes_json: string[]
  candidate_quality_score: number
  relationship_coherence_score: number
  anchor_stability_score: number
  temporal_coherence_score: number
  automation_contamination_score: number
  existing_hat_alignment_score: number
  ambiguity_level: 'low' | 'medium' | 'high'
  name_quality: 'exact' | 'good' | 'weak'
  naming_source: string
  genericity_warning: boolean
  overlapping_existing_hat_ids_json: string[]
  residual_reason_json: string[]
  residual_flag: boolean
  communication_community_score: number
  seed_type: 'communication_community' | 'outbound_partner_cluster' | 'anchor_fallback' | 'residual'
  primary_support_view: 'graph' | 'anchor' | 'behavior' | 'temporal'
  dominant_domain_ratio: number
  dominant_counterparty_ratio: number
  outbound_continuity_score: number
  graph_node_count: number
  graph_edge_count_proxy: number
  organizational_owner_candidate: string | null
  organizational_owner_confidence: number
  suspicion_class:
    | 'vendor_like'
    | 'payment_like'
    | 'infra_like'
    | 'system_like'
    | 'marketing_like'
    | 'generic_like'
    | 'ambiguous'
    | null
  shared_counterparty_overlap_score: number
  multi_hat_support_notes_json: string[]
  ai_candidate_adjudication_json: Record<string, unknown> | null
  ai_owner_extraction_json: Record<string, unknown> | null
  suppression_notes_json: string[]
  contamination_notes_json: string[]
  // compatibility aliases for older UI paths
  cluster_key: string
  proposed_hat_name: string
  proposed_existing_hat_id: string | null
  applied_hat_id: string | null
  applied_mode: 'existing' | 'new' | 'private' | null
  applied_at: string | null
  display_name: string | null
  name_source: string | null
  rename_reason: string | null
  apply_notes_json: Record<string, unknown> | null
  confidence: number
  deterministic_score: number
  ai_delta_score: number
  match_count: number
  signals_json: Record<string, unknown>
  filter_profile_json: HatFilterProfile
  evidence_json: Array<Record<string, unknown>>
  ai_meta_json: Record<string, unknown>
  status: SuggestionCandidateStatus
  created_at: string
  updated_at: string
}

export type SuggestionMappingHatOption = {
  id: string
  name: string
  icon: string
  color: string
  is_default: boolean
  is_system: boolean
}

export type HatSuggestionPreflight = {
  generated_at: string
  window: SuggestionWindow
  account_scope: AccountScope
  provider_scope: ProviderScope
  signal_mode: SignalMode
  can_run: boolean
  blocking_reason: string | null
  summary: {
    selected_accounts: number
    messages_total: number
    messages_outbound: number
    messages_inbound: number
    messages_eligible: number
  }
  accounts: Array<{
    id: string
    provider: 'google' | 'microsoft'
    email: string | null
    is_primary: boolean
    messages_total: number
    messages_outbound: number
    messages_inbound: number
    messages_eligible: number
    sync_status: 'success' | 'partial' | 'error' | 'unknown'
    sync_run_id: string | null
    sync_processed_items: number
    sync_fetched_total: number | null
    last_sync_started_at: string | null
    last_sync_finished_at: string | null
    sync_error: string | null
  }>
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = await getAuthHeaders()
  const response = await fetch(url, {
    ...init,
    headers: {
      ...headers,
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers || {}),
    },
  })

  const text = await response.text()
  const payload = text.length > 0 ? JSON.parse(text) : null

  if (!response.ok) {
    const message =
      payload?.error?.message || payload?.error || `${response.status} ${response.statusText}`
    throw new Error(String(message))
  }

  return payload as T
}

const DEFAULT_FILTER_PROFILE: HatFilterProfile = {
  window_default: '6m',
  account_scope_default: 'primary',
  sender_include: [],
  sender_exclude: [],
  receiver_include: [],
  receiver_exclude: [],
  subject_include: [],
  subject_exclude: [],
  content_include: [],
  content_exclude: [],
}

function toConfidenceScore(band: DiscoveryConfidenceBand): number {
  if (band === 'high') return 88
  if (band === 'medium') return 64
  return 38
}

function asEntryList(value: unknown): Array<{ value: string; count: number }> {
  if (!Array.isArray(value)) return []
  return value
    .map((entry) => {
      const row = entry as Record<string, unknown>
      const v = typeof row.value === 'string' ? row.value : ''
      const c = Number(row.count)
      return {
        value: v,
        count: Number.isFinite(c) ? c : 0,
      }
    })
    .filter((entry) => entry.value.length > 0)
}

function normalizeCandidate(raw: any): HatSuggestionCandidate {
  const confidenceBand: DiscoveryConfidenceBand =
    raw?.confidence_band === 'high' || raw?.confidence_band === 'medium'
      ? raw.confidence_band
      : 'low'
  const entities = asEntryList(raw?.key_entities_json)
  const counterparties = asEntryList(raw?.key_counterparties_json)
  const anchors = asEntryList(raw?.key_anchor_phrases_json)
  const fallbackClusterKey = entities[0]?.value || anchors[0]?.value || raw?.id || 'candidate'
  const proposedName =
    typeof raw?.proposed_name === 'string' && raw.proposed_name.trim().length > 0
      ? raw.proposed_name.trim()
      : 'Work Context'
  const resolvedName =
    typeof raw?.display_name === 'string' && raw.display_name.trim().length > 0
      ? raw.display_name.trim()
      : typeof raw?.organizational_owner_candidate === 'string' &&
          raw.organizational_owner_candidate.trim().length > 0
        ? raw.organizational_owner_candidate.trim()
        : proposedName

  const candidateStatus: SuggestionCandidateStatus =
    raw?.status === 'applied' ||
    raw?.status === 'applied_existing' ||
    raw?.status === 'applied_new' ||
    raw?.status === 'applied_private' ||
    raw?.status === 'rejected'
      ? raw.status
      : 'proposed'

  const appliedMode =
    raw?.applied_mode === 'existing' ||
    raw?.applied_mode === 'new' ||
    raw?.applied_mode === 'private'
      ? raw.applied_mode
      : null

  return {
    id: String(raw?.id || ''),
    run_id: String(raw?.run_id || ''),
    tenant_id: String(raw?.tenant_id || ''),
    user_id: String(raw?.user_id || ''),
    proposed_name: proposedName,
    resolved_name: resolvedName,
    resolved_name_source:
      typeof raw?.name_source === 'string' && raw.name_source.trim().length > 0
        ? raw.name_source
        : null,
    confidence_band: confidenceBand,
    bundle_count: Number(raw?.bundle_count || 0),
    bundle_share: Number(raw?.bundle_share || 0),
    key_entities_json: entities,
    key_counterparties_json: counterparties,
    key_anchor_phrases_json: anchors,
    rationale: typeof raw?.rationale === 'string' ? raw.rationale : null,
    ambiguity_notes_json: Array.isArray(raw?.ambiguity_notes_json)
      ? raw.ambiguity_notes_json.filter((v: unknown) => typeof v === 'string')
      : [],
    candidate_quality_score: Number(raw?.candidate_quality_score || 0),
    relationship_coherence_score: Number(raw?.relationship_coherence_score || 0),
    anchor_stability_score: Number(raw?.anchor_stability_score || 0),
    temporal_coherence_score: Number(raw?.temporal_coherence_score || 0),
    automation_contamination_score: Number(raw?.automation_contamination_score || 0),
    existing_hat_alignment_score: Number(raw?.existing_hat_alignment_score || 0),
    ambiguity_level:
      raw?.ambiguity_level === 'high' || raw?.ambiguity_level === 'medium'
        ? raw.ambiguity_level
        : 'low',
    name_quality:
      raw?.name_quality === 'exact' || raw?.name_quality === 'good' ? raw.name_quality : 'weak',
    naming_source: typeof raw?.naming_source === 'string' ? raw.naming_source : 'fallback',
    genericity_warning: Boolean(raw?.genericity_warning),
    overlapping_existing_hat_ids_json: Array.isArray(raw?.overlapping_existing_hat_ids_json)
      ? raw.overlapping_existing_hat_ids_json.filter((v: unknown) => typeof v === 'string')
      : [],
    residual_reason_json: Array.isArray(raw?.residual_reason_json)
      ? raw.residual_reason_json.filter((v: unknown) => typeof v === 'string')
      : [],
    residual_flag: Boolean(raw?.residual_flag),
    communication_community_score: Number(raw?.communication_community_score || 0),
    seed_type:
      raw?.seed_type === 'communication_community' ||
      raw?.seed_type === 'outbound_partner_cluster' ||
      raw?.seed_type === 'anchor_fallback'
        ? raw.seed_type
        : 'residual',
    primary_support_view:
      raw?.primary_support_view === 'anchor' ||
      raw?.primary_support_view === 'behavior' ||
      raw?.primary_support_view === 'temporal'
        ? raw.primary_support_view
        : 'graph',
    dominant_domain_ratio: Number(raw?.dominant_domain_ratio || 0),
    dominant_counterparty_ratio: Number(raw?.dominant_counterparty_ratio || 0),
    outbound_continuity_score: Number(raw?.outbound_continuity_score || 0),
    graph_node_count: Number(raw?.graph_node_count || 0),
    graph_edge_count_proxy: Number(raw?.graph_edge_count_proxy || 0),
    organizational_owner_candidate:
      typeof raw?.organizational_owner_candidate === 'string' &&
      raw.organizational_owner_candidate.trim().length > 0
        ? raw.organizational_owner_candidate.trim()
        : null,
    organizational_owner_confidence: Number(raw?.organizational_owner_confidence || 0),
    suspicion_class:
      raw?.suspicion_class === 'vendor_like' ||
      raw?.suspicion_class === 'payment_like' ||
      raw?.suspicion_class === 'infra_like' ||
      raw?.suspicion_class === 'system_like' ||
      raw?.suspicion_class === 'marketing_like' ||
      raw?.suspicion_class === 'generic_like' ||
      raw?.suspicion_class === 'ambiguous'
        ? raw.suspicion_class
        : null,
    shared_counterparty_overlap_score: Number(raw?.shared_counterparty_overlap_score || 0),
    multi_hat_support_notes_json: Array.isArray(raw?.multi_hat_support_notes_json)
      ? raw.multi_hat_support_notes_json.filter((v: unknown) => typeof v === 'string')
      : [],
    ai_candidate_adjudication_json:
      raw?.ai_candidate_adjudication_json &&
      typeof raw.ai_candidate_adjudication_json === 'object' &&
      !Array.isArray(raw.ai_candidate_adjudication_json)
        ? (raw.ai_candidate_adjudication_json as Record<string, unknown>)
        : null,
    ai_owner_extraction_json:
      raw?.ai_owner_extraction_json &&
      typeof raw.ai_owner_extraction_json === 'object' &&
      !Array.isArray(raw.ai_owner_extraction_json)
        ? (raw.ai_owner_extraction_json as Record<string, unknown>)
        : null,
    suppression_notes_json: Array.isArray(raw?.suppression_notes_json)
      ? raw.suppression_notes_json.filter((v: unknown) => typeof v === 'string')
      : [],
    contamination_notes_json: Array.isArray(raw?.contamination_notes_json)
      ? raw.contamination_notes_json.filter((v: unknown) => typeof v === 'string')
      : [],
    cluster_key: String(raw?.cluster_key || fallbackClusterKey),
    proposed_hat_name: proposedName,
    proposed_existing_hat_id:
      typeof raw?.proposed_existing_hat_id === 'string' ? raw.proposed_existing_hat_id : null,
    applied_hat_id: typeof raw?.applied_hat_id === 'string' ? raw.applied_hat_id : null,
    applied_mode: appliedMode,
    applied_at: typeof raw?.applied_at === 'string' ? raw.applied_at : null,
    display_name:
      typeof raw?.display_name === 'string' && raw.display_name.trim().length > 0
        ? raw.display_name.trim()
        : null,
    name_source: typeof raw?.name_source === 'string' ? raw.name_source : null,
    rename_reason: typeof raw?.rename_reason === 'string' ? raw.rename_reason : null,
    apply_notes_json:
      raw?.apply_notes_json && typeof raw.apply_notes_json === 'object'
        ? (raw.apply_notes_json as Record<string, unknown>)
        : null,
    confidence: Number(raw?.candidate_quality_score || toConfidenceScore(confidenceBand)),
    deterministic_score: Number(raw?.candidate_quality_score || toConfidenceScore(confidenceBand)),
    ai_delta_score: 0,
    match_count: Number(raw?.bundle_count || 0),
    signals_json: {
      entities,
      counterparties,
      anchors,
    },
    filter_profile_json: DEFAULT_FILTER_PROFILE,
    evidence_json: [
      {
        type: 'cluster',
        summary:
          typeof raw?.rationale === 'string' && raw.rationale.trim().length > 0
            ? raw.rationale
            : `Detected from ${Number(raw?.bundle_count || 0)} retained conversation bundles.`,
      },
    ],
    ai_meta_json: {},
    status: candidateStatus,
    created_at: typeof raw?.created_at === 'string' ? raw.created_at : new Date().toISOString(),
    updated_at: typeof raw?.updated_at === 'string' ? raw.updated_at : new Date().toISOString(),
  }
}

export async function analyzeMailboxHatSuggestions(payload: {
  window?: SuggestionWindow
  account_scope?: AccountScope
  provider_scope?: ProviderScope
  signal_mode?: SignalMode
  ai_mode?: AiMode
  token_budget?: number
}): Promise<{
  run_id: string
  status: 'queued' | 'running' | 'success' | 'partial' | 'failed'
  diagnostics: Record<string, unknown>
}> {
  return requestJson(`${getApiBaseUrl()}/api/hats/suggestions/analyze`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export async function getMailboxSuggestionRun(runId: string): Promise<HatSuggestionRun> {
  return requestJson(`${getApiBaseUrl()}/api/hats/suggestions/runs/${runId}`)
}

export async function getMailboxSuggestionPreflight(input: {
  window?: SuggestionWindow
  account_scope?: AccountScope
  provider_scope?: ProviderScope
  signal_mode?: SignalMode
}): Promise<HatSuggestionPreflight> {
  const search = new URLSearchParams()
  if (input.window) search.set('window', input.window)
  if (input.account_scope) search.set('account_scope', input.account_scope)
  if (input.provider_scope) search.set('provider_scope', input.provider_scope)
  if (input.signal_mode) search.set('signal_mode', input.signal_mode)
  const suffix = search.toString().length > 0 ? `?${search.toString()}` : ''
  return requestJson(`${getApiBaseUrl()}/api/hats/suggestions/preflight${suffix}`)
}

export async function listMailboxSuggestionRuns(limit = 10): Promise<{
  items: HatSuggestionRun[]
  limit: number
}> {
  const suffix = `?limit=${encodeURIComponent(String(limit))}`
  return requestJson(`${getApiBaseUrl()}/api/hats/suggestions/runs${suffix}`)
}

export async function listMailboxSuggestionCandidates(input: {
  runId: string
  limit?: number
  offset?: number
  min_confidence?: number
  status?: SuggestionCandidateStatus
}): Promise<{ items: HatSuggestionCandidate[]; limit: number; offset: number }> {
  const search = new URLSearchParams()
  if (typeof input.limit === 'number') search.set('limit', String(input.limit))
  if (typeof input.offset === 'number') search.set('offset', String(input.offset))
  if (typeof input.min_confidence === 'number') {
    search.set('min_confidence', String(input.min_confidence))
  }
  if (input.status) search.set('status', input.status)

  const suffix = search.toString().length > 0 ? `?${search.toString()}` : ''
  const payload = await requestJson<{ items: any[]; limit: number; offset: number }>(
    `${getApiBaseUrl()}/api/hats/suggestions/runs/${input.runId}/candidates${suffix}`
  )
  return {
    items: Array.isArray(payload.items)
      ? payload.items.map((item) => normalizeCandidate(item))
      : [],
    limit: payload.limit,
    offset: payload.offset,
  }
}

export async function applyMailboxSuggestionCandidate(
  candidateId: string,
  payload: {
    target_mode: 'existing' | 'new' | 'private'
    existing_hat_id?: string | null
    new_hat_payload?: {
      name?: string | null
      description?: string | null
      icon?: string | null
      color?: string | null
    } | null
    filter_profile?: Partial<HatFilterProfile> | null
  }
): Promise<{
  candidate: HatSuggestionCandidate
  target_hat_id: string
  filter_profile: HatFilterProfile
}> {
  const payloadResult = await requestJson<{
    candidate: any
    target_hat_id: string
    filter_profile: HatFilterProfile
  }>(`${getApiBaseUrl()}/api/hats/suggestions/candidates/${candidateId}/apply`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
  return {
    candidate: normalizeCandidate(payloadResult.candidate),
    target_hat_id: payloadResult.target_hat_id,
    filter_profile: payloadResult.filter_profile || DEFAULT_FILTER_PROFILE,
  }
}

export async function rejectMailboxSuggestionCandidate(candidateId: string): Promise<{
  item: HatSuggestionCandidate | null
}> {
  const payloadResult = await requestJson<{ item: any | null }>(
    `${getApiBaseUrl()}/api/hats/suggestions/candidates/${candidateId}/reject`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    }
  )
  return {
    item: payloadResult.item ? normalizeCandidate(payloadResult.item) : null,
  }
}

export async function listSuggestionMappingHats(): Promise<SuggestionMappingHatOption[]> {
  const hats = await requestJson<any[]>(`${getApiBaseUrl()}/api/hats`)
  return (Array.isArray(hats) ? hats : [])
    .map((hat) => ({
      id: String(hat?.id || ''),
      name: String(hat?.name || ''),
      icon: typeof hat?.icon === 'string' ? hat.icon : 'Briefcase',
      color: typeof hat?.color === 'string' ? hat.color : 'blue',
      is_default: Boolean(hat?.is_default),
      is_system: Boolean(hat?.is_system),
    }))
    .filter((hat) => hat.id.length > 0 && hat.name.length > 0 && !hat.is_system)
}

export async function getHatFilterProfile(hatId: string): Promise<HatFilterProfile> {
  const data = await requestJson<{ hat_id: string; profile: HatFilterProfile }>(
    `${getApiBaseUrl()}/api/hats/${hatId}/filter-profile`
  )
  return data.profile
}

export async function updateHatFilterProfile(
  hatId: string,
  patch: Partial<HatFilterProfile>
): Promise<HatFilterProfile> {
  const data = await requestJson<{ hat_id: string; profile: HatFilterProfile }>(
    `${getApiBaseUrl()}/api/hats/${hatId}/filter-profile`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }
  )
  return data.profile
}

export async function getHatSentMailOnboardingState(
  hatId: string
): Promise<HatSentMailOnboardingState | null> {
  const data = await requestJson<{
    hat_id: string
    state: HatSentMailOnboardingState | null
  }>(`${getApiBaseUrl()}/api/hats/${hatId}/sent-mail-onboarding-state`)
  return data.state
}

export async function updateHatSentMailOnboardingState(
  hatId: string,
  state: HatSentMailOnboardingState
): Promise<HatSentMailOnboardingState> {
  const data = await requestJson<{
    hat_id: string
    state: HatSentMailOnboardingState
  }>(`${getApiBaseUrl()}/api/hats/${hatId}/sent-mail-onboarding-state`, {
    method: 'PATCH',
    body: JSON.stringify(state),
  })
  return data.state
}

export async function listHatSuggestionCandidates(input: {
  hatId: string
  status?: SuggestionCandidateStatus
  limit?: number
}): Promise<HatSuggestionCandidate[]> {
  const search = new URLSearchParams()
  if (input.status) search.set('status', input.status)
  if (typeof input.limit === 'number') search.set('limit', String(input.limit))
  const suffix = search.toString().length > 0 ? `?${search.toString()}` : ''
  const data = await requestJson<{ items: any[] }>(
    `${getApiBaseUrl()}/api/hats/${input.hatId}/suggestions${suffix}`
  )
  return Array.isArray(data.items) ? data.items.map((item) => normalizeCandidate(item)) : []
}
