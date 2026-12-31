import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export type EmailWorkspaceMode = 'feed' | 'table' | 'debug'
export type EmailWorkspaceSortPreset = 'all' | 'combined' | 'urgency' | 'importance' | 'received'
export type EmailWorkspaceTimeframe =
  | 'today'
  | 'yesterday'
  | 'last_7d'
  | 'last_30d'
  | 'last_90d'
  | 'custom'
  | 'all'

export type EmailProcessingState = 'pending' | 'processing' | 'completed' | 'failed' | 'skipped'

/** Sentinel understood by the `skip_reason` filter: skipped rows with no recorded reason. */
export const UNRECORDED_SKIP_REASON_FILTER = 'unrecorded'

/**
 * Derived by `summarizeEmailProcessing` in Core. — the enrich step skips thousands
 * of messages and this block is what makes that visible.
 */
export interface EmailWorkspaceProcessing {
  state: EmailProcessingState | null
  is_skipped: boolean
  skip_reason: string | null
  skip_reason_source: 'triage_step_status' | 'sender_policy' | 'none' | null
  skip_reason_label: string | null
  skip_reason_detail: string | null
  step_a_done: boolean | null
  step_b_done: boolean | null
  step_b_fallback_used: boolean | null
  step_b_fallback_reason: string | null
  sender_policy_action: string | null
  sender_policy_source: string | null
  sender_policy_reason: string | null
  status_generated_at: string | null
}

export interface EmailWorkspaceSenderContact {
  id: string
  first_name: string | null
  last_name: string | null
  display_name: string | null
  avatar_url: string | null
}

export interface EmailIntentPresentation {
  status:
    | 'complete'
    | 'unclear'
    | 'unavailable'
    | 'not_eligible'
    | 'not_started'
    | 'discarded'
    | 'unknown'
  intent:
    | 'wants_to_buy_from_us'
    | 'wants_to_sell_to_us'
    | 'spam'
    | 'automated'
    | 'newsletter'
    | 'payment'
    | 'other'
    | null
  probability: number | null
  excerpt_chars: number | null
  excerpt_incomplete: boolean | null
}

export type EmailMessageKind = 'received' | 'sent' | 'draft' | 'sara_draft'
export type MailLabel = 'spam' | 'drop' | 'quarantine'

export interface EmailWorkspaceRow {
  intent?: EmailIntentPresentation
  [key: string]: unknown
  id: string
  mail_labels?: readonly MailLabel[]
  subject: string | null
  snippet: string | null
  source_provider: string | null
  account_email: string | null
  from_email_norm: string | null
  to_addrs?: Array<{ name?: string | null; email: string }> | null
  direction: 'inbound' | 'outbound' | null
  message_kind?: EmailMessageKind | null
  /** false unread, true read, null unknown (never shown as unread). */
  is_read?: boolean | null
  /** Core's list DTO carries the attachment flag here (there is no top level `has_attachments` on list rows). */
  flags?: { has_attachments?: boolean; [key: string]: unknown } | null
  /** SARA has prepared a draft for this mail (Core derives it from SARA drafts). Not "handled". */
  prepared?: boolean
  provider_state?: string | null
  folder_role?: string | null
  sent_at?: string | null
  source_last_modified_at?: string | null
  received_at: string | null
  ingested_at: string | null
  spam_state: string | null
  rspamd_action: string | null
  rspamd_score: number | null
  spam_attempts: number | null
  sender_contact: EmailWorkspaceSenderContact | null
  processing: EmailWorkspaceProcessing
  lane_a: {
    gate_decision: string | null
    bulk_band?: string | null
    trust_score: number | null
    trust_status: string | null
    relevance_hint_score: number | null
    priority_hint: string | null
    extraction_status: string | null
    dedup_status: string | null
    language: string | null
    salvage_candidate_flag: boolean | null
    rspamd_score: number | null
    rspamd_action: string | null
    processed_at: string | null
    config_hash: string | null
    reasons: unknown
  } | null
  lane_b: {
    semantic_status: string | null
    semantic_relevance_score: number | null
    route_decision: string | null
    best_hat_id: string | null
    best_hat_name: string | null
    best_hat_score: number | null
    cluster_status: string | null
    assigned_cluster_uuid: string | null
    cluster_similarity: number | null
    topic_model_version_id: string | null
    processed_at: string | null
    config_hash: string | null
    semantic_tags: unknown
    semantic_tags_count: number
    components: unknown
  } | null
  lane_d: {
    decision_status: string | null
    final_hat_id: string | null
    final_hat_name: string | null
    final_hat_score: number | null
    urgency_score: number | null
    urgency_band: string | null
    importance_score: number | null
    importance_band: string | null
    recommended_agent_id: string | null
    recommended_agent_name: string | null
    takeover_status: string | null
    takeover_confidence: number | null
    processed_at: string | null
    config_hash: string | null
    relationship_score: number | null
    prior_inbound_count?: number | null
    prior_outbound_count: number | null
    sender_domain?: string | null
    domain_inbound_count?: number | null
    domain_outbound_count?: number | null
    reciprocal_thread_count: number | null
    sender_known: boolean | null
    current_thread_has_prior_outbound: boolean | null
    relationship_signals: unknown
    decision_trace: unknown
    top_hat_candidates: Array<Record<string, unknown>>
    takeover_reasons: Array<Record<string, unknown>>
  } | null
  effective_importance?: {
    score: number | null
    band: 'low' | 'normal' | 'high' | null
    source: EmailClassificationSource
  }
  effective_urgency?: {
    score: number | null
    band: EmailClassificationBand | null
    source: EmailClassificationSource
  }
  lane_e?: {
    id: string
    decision_status: 'complete' | 'unclear' | 'unavailable'
    intent:
      | 'wants_to_buy_from_us'
      | 'wants_to_sell_to_us'
      | 'spam'
      | 'automated'
      | 'newsletter'
      | 'payment'
      | 'other'
      | null
    probability: number | null
    importance_override: 'low' | 'high' | null
    processed_at: string
    excerpt_chars: number
    available_text_chars: number
    total_text_chars: number | null
    excerpt_incomplete: boolean
    text_source: 'body_clean_text' | 'snippet' | 'none'
    evaluation_scope: 'first_600_cleaned_stored_text_characters'
    full_mail_negative_claims_allowed: false
  } | null
  reason_chips: string[]
}

export interface EmailWorkspaceResponse {
  meta: {
    /** null while the exact total is deferred (total_status 'pending'); never read as 0. */
    total: number | null
    /** Only present on a read: 'pending' for an opt-in deferred page, 'ready' once exact. */
    total_status?: 'pending' | 'ready'
    /** Exact page-level "more rows exist" answer; the paging truth while total is null. */
    has_more?: boolean
    limit: number
    offset: number
    returned: number
    day: string | null
    timeframe: EmailWorkspaceTimeframe
    date_from: string
    date_to: string
    period_label: string
    mode: EmailWorkspaceMode
    sort_preset: EmailWorkspaceSortPreset
    query: string | null
  }
  /** null while the total is deferred; the exact object arrives from getEmailWorkspaceMetrics. */
  metrics: {
    total_rows: number
    effective_importance_high?: number
    /** Mails with a SARA draft / mails that need you, both within the other active filters. */
    prepared_total?: number
    /** Unread (is_read false) and with attachment, within the other active filters. is_read null rows are neither read nor unread. */
    unread_total?: number
    attachments_total?: number
    actionable_total?: number
    /** What the list does not show and why (Core's own account; never implies completeness). */
    visibility?: {
      source_total: number
      visible_total: number
      hidden_total: number
      hidden_by_reason: {
        soft_deleted?: number
        superseded?: number
        provider_deleted?: number
        draft?: number
        non_correspondence?: number
        direction?: number
        workspace_filters?: number
      }
      time_window?: { timeframe?: string } | null
    }
    processing: {
      pending: number
      processing: number
      completed: number
      failed: number
      skipped: number
      unknown_state: number
      skipped_without_reason: number
      skip_reasons: Array<{ reason: string; label: string; count: number }>
    }
    lane_a: { keep: number; quarantine: number; drop: number }
    lane_b: { priority: number; normal: number; hold: number; suppress: number }
    lane_d: {
      importance_high: number
      urgency_high: number
      takeover_suggested: number
      decision_complete: number
    }
    top_hats: Array<{ hat_name: string; count: number }>
  } | null
  rows: EmailWorkspaceRow[]
}

export type EmailWorkspaceMetricsResponse = {
  meta: { total: number }
  metrics: NonNullable<EmailWorkspaceResponse['metrics']>
}

export interface EmailWorkspaceAttachment {
  id: string
  email_message_id: string
  filename: string | null
  mime_type: string | null
  size_bytes: number | null
  asset_id: string | null
  asset_version_id: string | null
  dam_ingest_status: 'pending' | 'ingesting' | 'ready' | 'failed' | 'skipped' | null
  is_inline: boolean
  content_id: string | null
  disposition: 'attachment' | 'inline' | null
  provider_part_id: string | null
  provider_message_id: string | null
  provider_attachment_id: string | null
  fetch_hint: unknown
  raw: unknown
}

export interface EmailWorkspaceDetail extends EmailWorkspaceRow {
  sent_at: string | null
  body_text: string | null
  body_html: string | null
  body_clean_text: string | null
  cc_addrs: unknown
  bcc_addrs: unknown
  reply_to_addrs: unknown
  has_attachments: boolean
  ai_summary: string | null
  ai_action_items: unknown
  raw: unknown
  attachments: EmailWorkspaceAttachment[]
  /** The user's persisted per-mail choice to load this mail's remote images. */
  remote_images_allowed?: boolean
}

export type EmailWorkspaceOptions = {
  mode?: EmailWorkspaceMode
  timeframe?: EmailWorkspaceTimeframe
  date?: string
  date_from?: string
  date_to?: string
  search?: string
  limit?: number
  offset?: number
  direction?: 'inbound' | 'outbound' | 'all'
  folder?: 'inbox' | 'archive'
  lane_a_decision?: string
  lane_b_route?: string
  importance_band?: 'low' | 'normal' | 'high'
  urgency_band?: 'low' | 'normal' | 'high'
  takeover_status?: string
  hat_id?: string
  known_sender?: boolean
  actionable_only?: boolean
  prepared_only?: boolean
  unread?: boolean
  has_attachments?: boolean
  not_sorted_out?: boolean
  include_skipped?: boolean
  include_deleted?: boolean
  processing_state?: EmailProcessingState
  skip_reason?: string
  sort_preset?: EmailWorkspaceSortPreset
  /** Mailbox filter: absent or empty means all mailboxes. Sent as one comma separated list. */
  source_account_ids?: readonly string[]
  /** Opt-in: the page returns at once with meta.total null (total_status 'pending'); the exact total comes from getEmailWorkspaceMetrics. */
  defer_totals?: boolean
  compact?: boolean
}

function buildEmailWorkspaceParams(options?: EmailWorkspaceOptions): URLSearchParams {
  const params = new URLSearchParams()
  if (options?.mode) params.set('mode', options.mode)
  if (options?.timeframe) params.set('timeframe', options.timeframe)
  if (options?.date) params.set('date', options.date)
  if (options?.date_from) params.set('date_from', options.date_from)
  if (options?.date_to) params.set('date_to', options.date_to)
  if (options?.search) params.set('search', options.search)
  if (typeof options?.limit === 'number') params.set('limit', String(options.limit))
  if (typeof options?.offset === 'number') params.set('offset', String(options.offset))
  if (options?.direction) params.set('direction', options.direction)
  if (options?.folder) params.set('folder', options.folder)
  if (options?.lane_a_decision) params.set('lane_a_decision', options.lane_a_decision)
  if (options?.lane_b_route) params.set('lane_b_route', options.lane_b_route)
  if (options?.importance_band) params.set('importance_band', options.importance_band)
  if (options?.urgency_band) params.set('urgency_band', options.urgency_band)
  if (options?.takeover_status) params.set('takeover_status', options.takeover_status)
  if (options?.hat_id) params.set('hat_id', options.hat_id)
  if (typeof options?.known_sender === 'boolean') {
    params.set('known_sender', String(options.known_sender))
  }
  if (typeof options?.actionable_only === 'boolean') {
    params.set('actionable_only', String(options.actionable_only))
  }
  if (typeof options?.prepared_only === 'boolean') {
    params.set('prepared_only', String(options.prepared_only))
  }
  if (typeof options?.unread === 'boolean') params.set('unread', String(options.unread))
  if (typeof options?.has_attachments === 'boolean') params.set('has_attachments', String(options.has_attachments))
  if (typeof options?.not_sorted_out === 'boolean') params.set('not_sorted_out', String(options.not_sorted_out))
  if (typeof options?.include_skipped === 'boolean') {
    params.set('include_skipped', String(options.include_skipped))
  }
  if (typeof options?.include_deleted === 'boolean') {
    params.set('include_deleted', String(options.include_deleted))
  }
  if (options?.processing_state) params.set('processing_state', options.processing_state)
  if (options?.skip_reason) params.set('skip_reason', options.skip_reason)
  if (options?.sort_preset) params.set('sort_preset', options.sort_preset)
  if (options?.defer_totals === true) params.set('defer_totals', 'true')
  if (options?.compact === true) params.set('compact', '1')
  if (options?.source_account_ids?.length) {
    params.set('source_account_ids', options.source_account_ids.join(','))
  }

  return params
}

export async function getEmailWorkspace(options?: EmailWorkspaceOptions): Promise<EmailWorkspaceResponse> {
  const params = buildEmailWorkspaceParams(options)
  const query = params.toString()
  const url = `${getApiBaseUrl()}/api/users/email-gate/emails${query ? `?${query}` : ''}`
  const response = await fetch(url, { headers: await getAuthHeaders(), cache: 'no-store' })
  if (!response.ok) {
    throw new Error('Die Mailliste konnte nicht geladen werden. Bitte versuche es erneut.')
  }
  return response.json()
}

/**
 * Exact total and metrics for the SAME selectors as a deferred page (the metrics route always takes the
 * exact path). limit, offset and defer_totals are not selectors and are left out.
 */
export async function getEmailWorkspaceMetrics(options?: EmailWorkspaceOptions): Promise<EmailWorkspaceMetricsResponse> {
  const params = buildEmailWorkspaceParams({ ...options, limit: undefined, offset: undefined, defer_totals: undefined })
  const query = params.toString()
  const url = `${getApiBaseUrl()}/api/users/email-gate/emails/metrics${query ? `?${query}` : ''}`
  const response = await fetch(url, { headers: await getAuthHeaders(), cache: 'no-store' })
  if (!response.ok) {
    throw new Error('Die Gesamtzahl konnte nicht geladen werden.')
  }
  return response.json()
}

export type EmailMailAction =
  | 'set_read'
  | 'set_flag'
  | 'archive'
  | 'trash'
  | 'restore'
  | 'move'
  | 'label'
  | 'draft_to_sent'
  | 'send'

/**
 * Who performs a mail action for one account: the provider, SARA itself, or nobody.
 * `unavailable` carries a stable API reason code; the reading view translates it.
 */
export interface EmailActionCapability {
  state: 'provider' | 'sara' | 'unavailable'
  reason?: string
}

export interface EmailMailboxOption {
  id: string
  provider: string
  email: string
  label: string | null
  status: string
  unread_count?: number | null
  /** Per action support of this account, read from account metadata (no provider call). */
  action_capabilities?: Partial<Record<EmailMailAction, EmailActionCapability>>
}

/** The user's connected mailboxes (an account metadata read; it neither scans mails nor calls a provider). */
export async function getEmailMailboxes(): Promise<EmailMailboxOption[]> {
  const url = `${getApiBaseUrl()}/api/users/email-gate/mailboxes`
  const response = await fetch(url, { headers: await getAuthHeaders(), cache: 'no-store' })
  if (!response.ok) {
    throw new Error('Die Postfächer konnten nicht geladen werden. Bitte versuche es erneut.')
  }
  const body = (await response.json()) as { items?: EmailMailboxOption[] }
  return Array.isArray(body.items) ? body.items : []
}

/** Records the human open command and returns its stored state, including an immediate terminal failure. */
export async function markEmailOpened(accountId: string, messageId: string): Promise<EmailReadState> {
  const url = `${getApiBaseUrl()}/api/users/email-gate/mailboxes/${encodeURIComponent(accountId)}/messages/${encodeURIComponent(messageId)}/open`
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...(await getAuthHeaders()), 'Content-Type': 'application/json' },
    body: JSON.stringify({ request_id: crypto.randomUUID() }),
  })
  if (!response.ok) throw new Error('MAIL_READ_COMMAND_OUTCOME_UNAVAILABLE')
  const body = await response.json() as {
    message_id: string; is_read: boolean | null; command_id: string
    command_status: NonNullable<EmailReadState['command']>['status']
    last_error_code: string | null; updated_at: string
  }
  return { message_id: body.message_id, is_read: body.is_read, command: {
    id: body.command_id, status: body.command_status, last_error_code: body.last_error_code,
    updated_at: body.updated_at,
  } }
}

/** Records mail action intent; provider writes are owned by the durable command consumer. */
export type EmailActionCommand = 'archive' | 'trash' | 'restore' | 'move' | 'set_read' | 'set_flag' | 'label_add' | 'label_remove'

export async function submitEmailAction(
  accountId: string,
  messageId: string,
  action: EmailActionCommand,
  requestId: string,
  desired?: boolean,
  params?: Record<string, unknown>,
): Promise<EmailReadState> {
  const url = `${getApiBaseUrl()}/api/users/email-gate/mailboxes/${encodeURIComponent(accountId)}/messages/${encodeURIComponent(messageId)}/actions`
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...(await getAuthHeaders()), 'Content-Type': 'application/json' },
    body: JSON.stringify({ request_id: requestId, action,
      ...(action === 'set_read' ? { desired_is_read: desired } : {}),
      ...(action === 'set_flag' ? { params: { flagged: desired } } : {}),
      ...(params ? { params } : {}),
    }),
  })
  if (!response.ok) throw new Error('MAIL_ACTION_COMMAND_OUTCOME_UNAVAILABLE')
  const body = await response.json() as {
    message_id: string; is_read: boolean | null; command_id: string
    command_status: NonNullable<EmailReadState['command']>['status']
    last_error_code: string | null; updated_at: string
  }
  return { message_id: body.message_id, is_read: body.is_read, command: {
    id: body.command_id, action, request_id: requestId, status: body.command_status,
    last_error_code: body.last_error_code, updated_at: body.updated_at,
  } }
}

export interface EmailActionOptions {
  message_id: string
  provider: 'google' | 'microsoft' | 'imap'
  move_targets: { id: string; name: string; role: string | null }[]
  labels: { available: boolean; reason: string | null; items: { name: string; active: boolean }[] }
}

/** Stored folders for every call; provider label lists only when the label menu asks for them. */
export async function getEmailActionOptions(
  accountId: string,
  messageId: string,
  includeLabels = false,
  signal?: AbortSignal,
): Promise<EmailActionOptions> {
  const url = `${getApiBaseUrl()}/api/users/email-gate/mailboxes/${encodeURIComponent(accountId)}/messages/${encodeURIComponent(messageId)}/action-options` +
    (includeLabels ? '?labels=true' : '')
  const response = await fetch(url, { headers: await getAuthHeaders(), cache: 'no-store', signal })
  if (!response.ok) throw new Error('MAIL_ACTION_OPTIONS_UNAVAILABLE')
  return response.json() as Promise<EmailActionOptions>
}

export interface EmailReadState {
  message_id: string
  is_read: boolean | null
  command: {
    id: string
    action?: 'set_read' | 'set_flag' | 'archive' | 'trash' | 'restore' | 'move' | 'label_add' | 'label_remove'
    request_id?: string
    status: 'queued' | 'processing' | 'succeeded' | 'failed' | 'cancelled'
    last_error_code: string | null
    updated_at: string
  } | null
}

/** Latest stored mail action for the authenticated owner; this GET never changes provider state. */
export async function getEmailReadState(accountId: string, messageId: string, signal?: AbortSignal): Promise<EmailReadState> {
  const url = `${getApiBaseUrl()}/api/users/email-gate/mailboxes/${encodeURIComponent(accountId)}/messages/${encodeURIComponent(messageId)}/read-state`
  const response = await fetch(url, { headers: await getAuthHeaders(), cache: 'no-store', signal })
  if (!response.ok) throw new Error('MAIL_READ_STATE_UNAVAILABLE')
  return response.json() as Promise<EmailReadState>
}

/** Persists, for this user, the choice to load this mail's remote images. Resolves true when stored. */
export async function allowEmailRemoteImages(emailId: string): Promise<boolean> {
  const url = `${getApiBaseUrl()}/api/users/email-gate/emails/${encodeURIComponent(emailId)}/remote-images`
  const response = await fetch(url, { method: 'POST', headers: await getAuthHeaders() })
  return response.ok
}

export interface EmailSummarizeResult {
  status: 'completed' | 'existing' | 'processing' | 'error'
  ai_summary: string | null
  code?: string
  error?: string
  httpStatus: number
}

/**
 * Asks Core for a human requested summary. Only a network failure throws: 202 (still processing) and the
 * documented error bodies come back as a typed result. One request_id is one attempt; a repeat of the SAME id
 * never costs a second model call, an intentional retry after a terminal error needs a NEW id.
 */
export async function summarizeEmail(emailId: string, requestId: string): Promise<EmailSummarizeResult> {
  const url = `${getApiBaseUrl()}/api/users/email-gate/emails/${encodeURIComponent(emailId)}/summary`
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...(await getAuthHeaders()), 'Content-Type': 'application/json' },
    body: JSON.stringify({ request_id: requestId }),
  })
  const body = (await response.json().catch(() => null)) as {
    ai_summary?: string | null
    status?: string
    code?: string
    error?: string
  } | null
  const httpStatus = response.status
  if ((httpStatus === 200 || httpStatus === 202) && body) {
    if (body.status === 'processing' || httpStatus === 202) {
      return { status: 'processing', ai_summary: null, httpStatus }
    }
    if (body.status === 'completed' || body.status === 'existing') {
      return { status: body.status, ai_summary: body.ai_summary ?? null, httpStatus }
    }
  }
  return {
    status: 'error',
    ai_summary: null,
    code: body?.code ?? (httpStatus === 401 ? 'UNAUTHENTICATED' : undefined),
    error: body?.error,
    httpStatus,
  }
}

export async function getEmailWorkspaceDetail(emailId: string): Promise<EmailWorkspaceDetail> {
  const url = `${getApiBaseUrl()}/api/users/email-gate/emails/${emailId}`
  const response = await fetch(url, { headers: await getAuthHeaders(), cache: 'no-store' })
  if (!response.ok) {
    throw new Error(response.status === 403 || response.status === 404
      ? 'Diese Mail ist nicht verfügbar oder du hast keinen Zugriff darauf.'
      : 'Die Mail konnte nicht geladen werden. Bitte versuche es erneut.')
  }
  return response.json()
}

interface EmailCorrespondenceScope {
  window?: string
  mailbox_id?: string
  provider?: string
  counts_complete?: boolean
  excludes_current_message?: boolean
}

function getEmailCorrespondenceScope(row: EmailWorkspaceRow): EmailCorrespondenceScope | undefined {
  return (
    row.lane_d?.relationship_signals as {
      sent_reference_scope?: EmailCorrespondenceScope
    } | null
  )?.sent_reference_scope
}

/** Older rows contain sampled outbound totals; only display exact counts after re-rating. */
export function emailCorrespondenceLabel(row: EmailWorkspaceRow): string {
  const signals = getEmailCorrespondenceScope(row)?.counts_complete === true ? row.lane_d : null
  return `Absender: ${signals?.prior_inbound_count ?? '–'} von ihm, ${signals?.prior_outbound_count ?? '–'} an ihn`
}

export function emailDomainCorrespondenceLabel(row: EmailWorkspaceRow): string | null {
  const signals = getEmailCorrespondenceScope(row)?.counts_complete === true ? row.lane_d : null
  return signals?.sender_domain
    ? `Domain ${signals.sender_domain}: ${signals.domain_inbound_count ?? '–'} von ihr, ${signals.domain_outbound_count ?? '–'} an sie`
    : null
}

export function emailCorrespondenceScopeLabel(row: EmailWorkspaceRow): string {
  const scope = getEmailCorrespondenceScope(row)
  if (!scope?.window || scope.counts_complete !== true)
    return 'Korrespondenz noch nicht vollständig ausgewertet'
  const windowLabel =
    scope.window === 'all' ? 'gesamter Zeitraum' : `letzte ${scope.window.replace('d', '')} Tage`
  const mailbox =
    scope.mailbox_id === 'all' ? 'alle eigenen Postfächer' : 'ausgewähltes eigenes Postfach'
  const provider = scope.provider === 'all' ? '' : ` · ${scope.provider || ''}`
  return `${windowLabel} · ${mailbox}${provider}${scope.excludes_current_message ? ' · ohne diese Mail' : ''}`
}

export function emailImportanceLabel(row: EmailWorkspaceRow): string {
  const labels: Record<string, string> = { high: 'hoch', normal: 'normal', low: 'niedrig' }
  return `Wichtigkeit: ${labels[emailEffectiveImportanceBand(row) || ''] || 'noch nicht bewertet'}`
}

export function emailEffectiveImportanceBand(row: EmailWorkspaceRow): string | null {
  return row.effective_importance?.band ?? row.lane_d?.importance_band ?? null
}
export function emailEffectiveImportanceScore(row: EmailWorkspaceRow): number | null {
  return row.effective_importance?.score ?? row.lane_d?.importance_score ?? null
}
type EmailIntentPresentationLabelOptions = {
  locale?: string
  newsletterLabel?: string
  paymentLabel?: string
}

export function emailIntentPresentationLabel(
  result?: EmailIntentPresentation,
  options: EmailIntentPresentationLabelOptions = {}
): string {
  if (!result) return 'Noch kein gespeichertes Urteil'
  const reasons: Partial<Record<EmailIntentPresentation['status'], string>> = {
    not_eligible: 'Nicht berechtigt: Voraussetzungen nicht erfüllt',
    not_started: 'Noch nicht gestartet',
    discarded: 'Verworfen: Urteil passt nicht mehr zum aktuellen Stand',
    unknown: 'Noch kein Urteil; Start nicht dokumentiert',
    unavailable: 'Derzeit nicht verfügbar',
  }
  if (reasons[result.status]) return reasons[result.status]!
  if (result.probability === null) return 'Noch kein gespeichertes Urteil'
  const probability = result.probability.toLocaleString(options.locale ?? 'de-AT', {
    maximumFractionDigits: 2,
  })
  if (result.status === 'unclear') return `unklar (${probability})`
  const labels = {
    wants_to_buy_from_us: 'will von uns kaufen',
    wants_to_sell_to_us: 'will uns etwas verkaufen',
    spam: 'Spam',
    automated: 'automatisch',
    newsletter: options.newsletterLabel ?? 'Newsletter',
    payment: options.paymentLabel ?? 'Zahlung oder Rechnung',
    other: 'andere Absicht',
  }
  return `${result.intent ? labels[result.intent] : 'unklar'} (${probability})`
}

export function emailIntentPresentationScopeLabel(result?: EmailIntentPresentation): string {
  if (result?.intent && result.excerpt_chars == null) return ''
  if (result?.excerpt_chars === null || result?.excerpt_chars === undefined)
    return 'Kein aktuelles gespeichertes Urteil; keine Aussage über den Mailinhalt'
  return `${result.excerpt_chars} Zeichen${result.excerpt_incomplete ? ' · nur Auszug' : ''}; kein Urteil über nicht gelesene Inhalte`
}

export function emailIntentLabel(
  row: EmailWorkspaceRow,
  options: EmailIntentPresentationLabelOptions = {}
): string {
  return emailIntentPresentationLabel(
    row.intent ??
      (row.lane_e
        ? {
            status: row.lane_e.decision_status,
            intent: row.lane_e.intent,
            probability: row.lane_e.probability,
            excerpt_chars: row.lane_e.excerpt_chars,
            excerpt_incomplete: row.lane_e.excerpt_incomplete,
          }
        : undefined),
    options
  )
}
export function emailIntentScopeLabel(row: EmailWorkspaceRow): string {
  const result = row.lane_e
  if (!result) return emailIntentPresentationScopeLabel(row.intent)
  const source = result.text_source === 'snippet' ? 'Vorschautext' : 'gespeichertem Mailtext'
  return `${result.excerpt_chars} Zeichen aus ${source}${result.excerpt_incomplete ? ' · nur Auszug' : ''}; kein Urteil über nicht gelesene Inhalte`
}

export type EmailClassificationBand = 'high' | 'normal' | 'low'
export type EmailClassificationField = 'importance' | 'urgency'
export type EmailClassificationSource = 'user_correction' | 'user_rule' | 'lane_e' | 'lane_d'
export interface EmailClassificationReason {
  id: string
  label: string
  sort_order: number
  archived_at: string | null
  created_at: string
  updated_at: string
}
export interface EmailClassificationRule {
  id: string
  sender_email_norm: string
  scope: 'sender' | 'domain'
  match_value: string
  field: EmailClassificationField
  value: EmailClassificationBand
  status: 'pending' | 'active' | 'declined' | 'revoked'
  created_at: string
  answered_at: string | null
  revoked_at: string | null
}
export interface EmailClassificationCorrection {
  id: string
  email_id: string
  field: EmailClassificationField
  action: 'correct' | 'confirm'
  previous_value: EmailClassificationBand | null
  value: EmailClassificationBand
  reason_ids: string[]
  reasons: Array<{ id: string; label: string; archived_at: string | null; missing?: true }>
  free_text: string | null
  created_at: string
}
export interface EmailClassificationPage<T> {
  rows: T[]
  total: number
  limit: number
  offset: number
  has_more: boolean
}
export interface EmailClassificationFeedback {
  can_write: boolean
  reasons: EmailClassificationReason[]
  history: EmailClassificationPage<EmailClassificationCorrection>
  pending_question: EmailClassificationRule | null
}
export interface EmailClassificationMutationResponse {
  mail: EmailWorkspaceDetail
  classification: EmailClassificationFeedback
}
export type EmailClassificationChange = {
  reason_ids?: string[]
  free_text?: string | null
} & (
  | { action: 'correct'; field: EmailClassificationField; value: EmailClassificationBand }
  | { action: 'confirm' }
)

export class EmailClassificationRequestError extends Error {
  constructor(readonly status: number) {
    super(`Classification request failed: ${status}`)
    this.name = 'EmailClassificationRequestError'
  }
}

async function classificationRequest<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}/api/users/email-gate/emails/${path}`, {
    headers: {
      ...(await getAuthHeaders()),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    cache: 'no-store',
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  })
  if (!response.ok) throw new EmailClassificationRequestError(response.status)
  return response.json()
}
export function getEmailClassification(
  emailId: string,
  offset = 0
): Promise<EmailClassificationFeedback> {
  return classificationRequest(
    `${encodeURIComponent(emailId)}/classification?limit=50&offset=${offset}`
  )
}
export function changeEmailClassification(
  emailId: string,
  body: EmailClassificationChange
): Promise<EmailClassificationMutationResponse> {
  return classificationRequest(`${encodeURIComponent(emailId)}/classification`, body)
}
export function answerEmailClassificationRule(
  emailId: string,
  body: { rule_id: string; answer: 'yes' | 'no'; scope?: 'sender' | 'domain' }
): Promise<EmailClassificationMutationResponse> {
  return classificationRequest(`${encodeURIComponent(emailId)}/classification/rule`, body)
}
