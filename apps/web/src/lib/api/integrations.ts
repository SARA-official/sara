/**
 * Integrations API Client
 *
 * Provides methods for interacting with the integrations API.
 * Supports Google, Microsoft, IMAP, and Telegram integrations.
 */

import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'

function getIntegrationsApiBaseUrl(): string {
  if (typeof window !== 'undefined') {
    return '/api/integrations'
  }

  return `${getApiBaseUrl()}/api/integrations`
}

// Integration types
export type IntegrationProvider = 'google' | 'microsoft' | 'imap' | 'telegram'
export type OAuthConfigProvider = 'google' | 'microsoft'
export type OAuthApplicationProvider = OAuthConfigProvider | 'pipedrive' | 'hubspot'
export type SyncProfileProvider = 'google' | 'microsoft' | 'imap'
export type SyncProduct = 'calendar' | 'contacts' | 'email'
export type TimeRangeMode = 'months' | 'all' | 'future'
export type ContactsLimitMode = 'number' | 'all'

export interface CalendarSyncPreferences {
  range_mode: TimeRangeMode
  months_back: number | null
}

export interface ContactsSyncPreferences {
  limit_mode: ContactsLimitMode
  limit: number | null
}

export interface EmailSyncPreferences {
  range_mode: TimeRangeMode
  months_back: number | null
  max_results: number | null
  folder_mode?: 'default' | 'selected' | 'all'
  selected_folder_source_ids?: string[]
  include_sent?: boolean
  include_excluded_folder_roles?: Array<'trash' | 'junk' | 'drafts'>
  resume_mode?: 'continue' | 'restart'
  download_attachments?: boolean
  max_attachment_bytes?: number | null
  thread_refresh?: 'inline' | 'defer'
}

export interface IntegrationSyncProfile {
  id?: string | null
  provider: SyncProfileProvider
  default_account_scope: 'primary' | 'all'
  initial_sync_products: SyncProduct[]
  periodic_sync_products: SyncProduct[]
  calendar_preferences: CalendarSyncPreferences
  contacts_preferences: ContactsSyncPreferences
  email_preferences: EmailSyncPreferences
}

export interface MailFolderSummary {
  source_id: string
  path: string
  name: string
  role: string
  /** Mailbox inventory from the last folder check; distinct from the selected import window. */
  messages: number | null
}

export interface IntegrationStatus {
  connected: boolean
  status_access?: 'available' | 'authorization_limited' | 'unavailable'
  primary_account_id?: string | null
  primary_account_email?: string | null
  future_sync_enabled_count?: number
  futureSyncEnabledCount?: number
  credentialHealth?: {
    state: 'healthy' | 'reconnect_required' | 'attention_required'
    action: 'reconnect' | 'review_config' | null
    message: string | null
    checkedAt: string
  } | null
  accounts?: Array<{
    id: string
    label?: string | null
    email?: string | null
    status?: string
    is_primary?: boolean
    host?: string | null
    port?: number | null
    secure?: boolean | null
    username?: string | null
    mail_import?: import('@/components/settings/integration-sync-status').MailImportRun | null
    mail_import_preferences?: { range_mode?: 'months' | 'all' | 'future'; months_back?: number | null; [key: string]: unknown }
    mail_folders?: MailFolderSummary[]
    folder_count?: number
    future_sync_enabled?: boolean
    auto_sync_products?: SyncProduct[]
    active_mail_sync?: import('@/components/settings/integration-sync-status').ActiveMailSync | null
    heartbeat_sync_enabled?: boolean
    last_delta_sync_at?: string | null
    last_full_sync_at?: string | null
    processing_attempts?: number
    next_sync_at?: string | null
    last_heartbeat_error?: unknown
    last_error?: unknown
    last_calendar_sync?: string | null
    last_contacts_sync?: string | null
    last_email_sync?: string | null
    last_mail_sync?: string | null
  }>
  calendar_sync_enabled?: boolean
  contacts_sync_enabled?: boolean
  email_sync_enabled?: boolean
  last_calendar_sync?: string
  last_contacts_sync?: string
  last_email_sync?: string
  sync_profile?: IntegrationSyncProfile
}

export interface IntegrationSettings {
  calendar_sync_enabled?: boolean
  contacts_sync_enabled?: boolean
  email_sync_enabled?: boolean
  primary_account_id?: string | null
}

export interface OAuthClientConfigSnapshot {
  provider: OAuthApplicationProvider
  source: 'tenant' | 'none'
  configured: boolean
  can_edit_tenant_override: boolean
  client_id?: string | null
  client_id_invalid?: boolean
  redirect_uri?: string
  oauth_tenant_id?: string | null
  tenant_id: string
  credential_id: string | null
  scope: 'tenant' | null
  version: number | null
  fingerprint: string | null
  rotated_at: string | null
  updated_at: string | null
}

export interface IntegrationVisibilityResponse {
  generated_at: string
  tenant_id: string
  user_id: string
  tables: {
    required: string[]
    available: string[]
    missing: string[]
  }
  totals: {
    accounts: number
    contacts: number
    calendar_events: number
    calendar_attendees: number
    email_threads: number
    email_messages: number
    email_attachments: number
    sync_runs: number
    sync_item_errors: number
  }
  providers: Array<{
    provider: string
    accounts_count: number
    contacts: number
    calendar_events: number
    calendar_attendees: number
    email_threads: number
    email_messages: number
    email_attachments: number
    sync_runs: number
    sync_item_errors: number
  }>
  accounts: Array<{
    id: string
    provider: string
    email: string | null
    label: string
    provider_account_id: string
    status: string
    enabled_products: Record<string, unknown>
    last_full_sync_at: string | null
    last_delta_sync_at: string | null
    last_sync_started_at: string | null
    last_sync_finished_at: string | null
    counts: {
      contacts: number
      calendar_events: number
      calendar_attendees: number
      email_threads: number
      email_messages: number
      email_attachments: number
      sync_runs: number
      sync_item_errors: number
    }
    created_at: string | null
    updated_at: string | null
  }>
  recent: {
    contacts: Array<{
      id: string
      source_provider: string
      source_account_id: string
      account_label: string | null
      account_email: string | null
      display_name: string | null
      org_name: string | null
      job_title: string | null
      emails: unknown
      phones: unknown
      sync_state: string
      ingested_at: string | null
      updated_at: string | null
    }>
    calendar_events: Array<{
      id: string
      source_provider: string
      source_account_id: string
      account_label: string | null
      account_email: string | null
      title: string | null
      location: string | null
      is_all_day: boolean
      start_time: string | null
      end_time: string | null
      start_date: string | null
      end_date: string | null
      status: string
      visibility: string
      sync_state: string
      attendee_count: number
      attendees: unknown
      ingested_at: string | null
    }>
    emails: Array<{
      id: string
      source_provider: string
      source_account_id: string
      account_label: string | null
      account_email: string | null
      thread_id: string | null
      thread_subject: string | null
      subject: string
      snippet: string | null
      direction: string | null
      from_addr: unknown
      to_addrs: unknown
      sent_at: string | null
      received_at: string | null
      sync_state: string
      attachment_count: number
    }>
    attachments: Array<{
      id: string
      source_provider: string
      source_account_id: string
      account_label: string | null
      account_email: string | null
      email_message_id: string
      message_subject: string | null
      filename: string | null
      mime_type: string | null
      size_bytes: number
      dam_ingest_status: string
      sync_state: string
      created_at: string | null
      ingested_at: string | null
    }>
    sync_runs: Array<{
      id: string
      integration_account_id: string
      source_provider: string | null
      account_label: string | null
      account_email: string | null
      product: string
      mode: string
      status: string | null
      counters: unknown
      error: unknown
      request_profile: unknown
      started_at: string | null
      finished_at: string | null
      sync_item_count: number
      sync_item_error_count: number
    }>
    sync_item_errors: Array<{
      id: string
      sync_run_id: string
      integration_account_id: string
      source_provider: string | null
      account_label: string | null
      account_email: string | null
      product: string
      entity_type: string
      source_object_id: string
      action: string
      error: unknown
      created_at: string | null
    }>
  }
  query_errors: Array<{
    target: string
    message: string
  }>
}

export type ImportOverviewRunStatus = 'running' | 'success' | 'partial' | 'failed'
export type ImportProductStatus =
  | 'importing'
  | 'import_complete_processing_pending'
  | 'processing'
  | 'delayed'
  | 'stuck'
  | 'partial_needs_continuation'
  | 'complete'
  | 'support_required'

export type ImportReadinessPhaseStatus =
  | 'complete'
  | 'processing'
  | 'waiting'
  | 'stuck'
  | 'support_required'
  | 'not_applicable'

export interface ImportReadinessPhaseSummary {
  key:
    | 'mail_fetch'
    | 'spam_scan'
    | 'gate'
    | 'enrich'
    | 'feed'
    | 'attachments'
    | 'asset_extract'
    | 'intelligence'
  label: string
  status: ImportReadinessPhaseStatus
  total: number
  completed: number
  pending: number
  running: number
  failed: number
  stale: number
}

export type ImportOverviewProvider = IntegrationProvider | 'mail_import'

export interface ImportOverviewRun {
  id: string
  provider: ImportOverviewProvider
  provider_label: string
  product: 'calendar' | 'contacts' | 'mail'
  type: SyncProduct
  mode: string
  status: ImportOverviewRunStatus
  backend_status: string | null
  phase: string | null
  account_id: string
  account_label: string | null
  account_email: string | null
  account_name: string
  scope_label: string | null
  range_label: string | null
  started_at: string | null
  finished_at: string | null
  processed_total: number
  expected_total: number
  discovered_total: number
  progress_percent: number
  newly_imported: number
  already_present: number
  failed_messages: number
  failed_attachments: number
  retryable_message_errors: number
  retryable_attachment_errors: number
  attachment_metadata_count: number
  attachment_ingest_queued: number
  attachment_files_failed: number
  attachment_repair_queued: number
  rate_per_minute: number
  eta_seconds: number
  counters: Record<string, unknown>
  error: unknown
  sync_item_count: number
  sync_item_error_count: number
  can_continue: boolean
  continue_payload: Record<string, unknown> | null
  product_status?: ImportProductStatus
  product_status_label?: string
  product_status_detail?: string
  next_action?: string | null
  downstream_pending?: number
  downstream_running?: number
  downstream_failed?: number
  downstream_stale?: number
  phase_summaries?: ImportReadinessPhaseSummary[]
  summary: string
}

export interface ImportOverviewResponse {
  generated_at: string
  tenant_id: string
  user_id: string
  active_runs: ImportOverviewRun[]
  latest_runs: ImportOverviewRun[]
  recoverable_runs: ImportOverviewRun[]
  account_summaries: Array<{
    id: string
    provider: ImportOverviewProvider
    provider_label: string
    account_label: string | null
    account_email: string | null
    account_name: string
    status: string
    email_messages: number
    email_attachments: number
    attachments: {
      pending: number
      ingesting: number
      ready: number
      failed: number
      skipped: number
    }
    latest_mail_run: {
      id: string | null
      counters: Record<string, unknown>
      error: unknown
      mail_import_job_id: string | null
      status: string | null
      started_at: string | null
      finished_at: string | null
    }
    product_status?: ImportProductStatus
    product_status_label?: string
    product_status_detail?: string
    next_action?: string | null
    downstream_pending?: number
    downstream_running?: number
    downstream_failed?: number
    downstream_stale?: number
    phase_summaries?: ImportReadinessPhaseSummary[]
  }>
}

export interface ImportIntegrationContactsRequest {
  mode: 'selected' | 'all'
  external_contact_ids?: string[]
  dry_run?: boolean
}

export interface ImportIntegrationContactsResponse {
  success: boolean
  mode: 'selected' | 'all'
  dry_run: boolean
  requested: number
  matched: number
  imported: number
  skipped: number
  failed: number
  imported_person_ids: string[]
  skipped_items: Array<{
    external_contact_id: string
    reason: string
    existing_person_id?: string
  }>
  errors: Array<{
    external_contact_id: string
    message: string
  }>
}

async function extractOAuthUrl(response: Response): Promise<string> {
  // Backward compatibility with older redirect-based contract.
  if (response.status === 301 || response.status === 302) {
    return response.headers.get('location') || ''
  }

  const data = await response.json().catch(() => ({}) as Record<string, string>)
  const url = data.url || data.authUrl

  if (!response.ok || !url) {
    if (data.code === 'OAUTH_APPLICATION_MISSING') {
      throw Object.assign(new Error('OAuth application missing'), { code: data.code })
    }
    const details = data.error || data.details || response.statusText
    throw new Error(`Failed to initiate OAuth flow: ${details}`)
  }

  return url
}

/**
 * Get all integration statuses
 */
export async function getIntegrationsStatus(): Promise<{
  google: IntegrationStatus
  microsoft: IntegrationStatus
  imap: IntegrationStatus
  telegram: IntegrationStatus
}> {
  const [googleStatus, microsoftStatus, imapStatus, telegramStatus] = await Promise.all([
    getGoogleStatus()
      .then((status) => ({ ...status, status_access: 'available' as const }))
      .catch(() => ({ connected: false, status_access: 'unavailable' as const })),
    getMicrosoftStatus()
      .then((status) => ({ ...status, status_access: 'available' as const }))
      .catch(() => ({ connected: false, status_access: 'unavailable' as const })),
    getImapStatus()
      .then((status) => ({ ...status, status_access: 'available' as const }))
      .catch(() => ({ connected: false, status_access: 'unavailable' as const })),
    fetch(`${getIntegrationsApiBaseUrl()}/telegram/status`, {
      headers: await getAuthHeaders(),
      cache: 'no-store',
    })
      .then(async (res) => {
        if (res.ok) {
          return {
            ...((await res.json()) as IntegrationStatus),
            status_access: 'available' as const,
          }
        }
        return {
          connected: false,
          status_access:
            res.status === 401 || res.status === 403
              ? ('authorization_limited' as const)
              : ('unavailable' as const),
        }
      })
      .catch(() => ({ connected: false, status_access: 'unavailable' as const })),
  ])

  return {
    google: googleStatus,
    microsoft: microsoftStatus,
    imap: imapStatus,
    telegram: telegramStatus,
  }
}

export async function getIntegrationsVisibility(
  limit = 25,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<IntegrationVisibilityResponse> {
  if (options.signal?.aborted) {
    throw new DOMException('The request was cancelled.', 'AbortError')
  }
  const controller = new AbortController()
  let timedOut = false
  const timeoutId = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, options.timeoutMs ?? 8_000)
  const abortFromCaller = () => controller.abort()
  options.signal?.addEventListener('abort', abortFromCaller, { once: true })

  try {
    const aborted = new Promise<never>((_, reject) => {
      const rejectForAbort = () =>
        reject(
          timedOut
            ? new Error('Loading integration visibility timed out. Please try again.')
            : new DOMException('The request was cancelled.', 'AbortError')
        )
      if (controller.signal.aborted) rejectForAbort()
      else controller.signal.addEventListener('abort', rejectForAbort, { once: true })
    })
    const headers = await Promise.race([getAuthHeaders(), aborted])
    const query = new URLSearchParams({ limit: String(limit) })
    const response = await fetch(`${getIntegrationsApiBaseUrl()}/visibility?${query.toString()}`, {
      headers,
      cache: 'no-store',
      signal: controller.signal,
    })

    if (!response.ok) {
      const fallbackMessage = `Failed to load integration visibility: ${response.status}`
      let message = fallbackMessage
      try {
        const errorBody = (await response.json()) as { error?: string; message?: string }
        message = errorBody.error || errorBody.message || fallbackMessage
      } catch {
        // Preserve the status-based fallback when the response is not JSON.
      }
      throw new Error(message)
    }

    return (await response.json()) as IntegrationVisibilityResponse
  } catch (error) {
    if (timedOut) throw new Error('Loading integration visibility timed out. Please try again.')
    throw error
  } finally {
    clearTimeout(timeoutId)
    options.signal?.removeEventListener('abort', abortFromCaller)
  }
}

export async function getImportOverview(limit = 40): Promise<ImportOverviewResponse> {
  const query = new URLSearchParams({ limit: String(limit) })
  const response = await fetch(
    `${getIntegrationsApiBaseUrl()}/imports/overview?${query.toString()}`,
    {
      headers: await getAuthHeaders(),
      cache: 'no-store',
    }
  )

  if (!response.ok) {
    const fallbackMessage = `Failed to load import overview: ${response.status}`
    try {
      const errorBody = (await response.json()) as { error?: string; message?: string }
      throw new Error(errorBody.error || errorBody.message || fallbackMessage)
    } catch {
      throw new Error(fallbackMessage)
    }
  }

  return (await response.json()) as ImportOverviewResponse
}

export async function importIntegrationContacts(
  payload: ImportIntegrationContactsRequest
): Promise<ImportIntegrationContactsResponse> {
  const response = await fetch(`${getIntegrationsApiBaseUrl()}/contacts/import`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify(payload),
  })

  if (!response.ok) {
    const fallbackMessage = `Failed to import contacts: ${response.status}`
    try {
      const errorBody = (await response.json()) as { error?: string; message?: string }
      throw new Error(errorBody.error || errorBody.message || fallbackMessage)
    } catch {
      throw new Error(fallbackMessage)
    }
  }

  return (await response.json()) as ImportIntegrationContactsResponse
}

/**
 * Get Google integration status
 */
export async function getGoogleStatus(): Promise<IntegrationStatus> {
  const response = await fetch(`${getIntegrationsApiBaseUrl()}/google/status`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })

  if (!response.ok) {
    const details = await response.text().catch(() => response.statusText)
    throw new Error(
      `Failed to fetch Google status (${response.status}): ${details || response.statusText}`
    )
  }

  return response.json()
}

/**
 * Get Microsoft integration status
 */
export async function getMicrosoftStatus(): Promise<IntegrationStatus> {
  const response = await fetch(`${getIntegrationsApiBaseUrl()}/microsoft/status`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })

  if (!response.ok) {
    throw new Error(`Failed to fetch Microsoft status: ${response.statusText}`)
  }

  return response.json()
}

export async function getImapStatus(): Promise<IntegrationStatus> {
  const response = await fetch(`${getIntegrationsApiBaseUrl()}/imap/status`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })

  if (!response.ok) {
    const details = await response.text().catch(() => response.statusText)
    throw new Error(
      `Failed to fetch IMAP status (${response.status}): ${details || response.statusText}`
    )
  }

  return response.json()
}

/** Re-enable one stopped account through the same settings path as the Integrations screen. */
export async function restartIntegrationAccountSync(
  provider: 'imap' | 'google' | 'microsoft',
  accountId: string
): Promise<void> {
  let patch: { email_sync_enabled: true } | { auto_sync_products: SyncProduct[] }
  if (provider === 'imap') {
    patch = { email_sync_enabled: true }
  } else {
    const status = await (provider === 'google' ? getGoogleStatus() : getMicrosoftStatus())
    const account = status.accounts?.find((item) => item.id === accountId)
    // Restore the configured products, never silently enable a different set of products.
    if (!account) throw new Error('ACCOUNT_SYNC_UNAVAILABLE')
    if (!account.auto_sync_products?.length) throw new Error('ACCOUNT_SYNC_PRODUCTS_UNAVAILABLE')
    patch = { auto_sync_products: account.auto_sync_products }
  }
  const response = await fetch(`${getIntegrationsApiBaseUrl()}/${provider}/accounts/${encodeURIComponent(accountId)}/settings`, {
    method: 'PATCH',
    headers: await getAuthHeaders(),
    body: JSON.stringify(patch),
  })
  if (response.status === 404) throw new Error('ACCOUNT_SYNC_UNAVAILABLE')
  if (!response.ok) throw new Error('ACCOUNT_SYNC_RESTART_FAILED')
}

/**
 * Initiate Google OAuth flow
 */
export async function initiateGoogleAuth(redirectUrl?: string): Promise<string> {
  return initiateOAuth('google', redirectUrl)
}

/**
 * Initiate Microsoft OAuth flow
 */
export async function initiateMicrosoftAuth(redirectUrl?: string): Promise<string> {
  return initiateOAuth('microsoft', redirectUrl)
}

async function initiateOAuth(
  provider: OAuthConfigProvider,
  redirectUrl?: string,
  connectIntentId?: string,
  reconnectAccountId?: string
): Promise<string> {
  const params = new URLSearchParams()
  if (redirectUrl) {
    params.set('redirect', redirectUrl)
  }
  if (connectIntentId) {
    params.set('connect_intent_id', connectIntentId)
  }
  if (reconnectAccountId) {
    params.set('account_id', reconnectAccountId)
  }
  const suffix = params.toString().length > 0 ? `?${params.toString()}` : ''
  const response = await fetch(`${getIntegrationsApiBaseUrl()}/${provider}/auth${suffix}`, {
    headers: await getAuthHeaders(),
  })
  return extractOAuthUrl(response)
}

export async function initiateGoogleAuthWithIntent(
  redirectUrl?: string,
  connectIntentId?: string
): Promise<string> {
  return initiateOAuth('google', redirectUrl, connectIntentId)
}

export async function initiateMicrosoftAuthWithIntent(
  redirectUrl?: string,
  connectIntentId?: string
): Promise<string> {
  return initiateOAuth('microsoft', redirectUrl, connectIntentId)
}

export async function initiateOAuthReconnect(
  provider: OAuthConfigProvider,
  accountId: string,
  redirectUrl?: string
): Promise<string> {
  return initiateOAuth(provider, redirectUrl, undefined, accountId)
}

export async function getIntegrationSyncProfile(
  provider: SyncProfileProvider
): Promise<IntegrationSyncProfile> {
  const response = await fetch(`${getIntegrationsApiBaseUrl()}/${provider}/sync-profile`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })

  if (!response.ok) {
    const details = await response.text().catch(() => response.statusText)
    throw new Error(
      `Failed to fetch ${provider} sync profile (${response.status}): ${details || response.statusText}`
    )
  }

  const data = (await response.json()) as { profile?: IntegrationSyncProfile }
  if (!data?.profile) {
    throw new Error(`Invalid ${provider} sync profile response`)
  }
  return data.profile
}

export async function updateIntegrationSyncProfile(
  provider: SyncProfileProvider,
  payload: Partial<IntegrationSyncProfile>
): Promise<IntegrationSyncProfile> {
  const response = await fetch(`${getIntegrationsApiBaseUrl()}/${provider}/sync-profile`, {
    method: 'PATCH',
    headers: await getAuthHeaders(),
    body: JSON.stringify(payload),
  })

  if (!response.ok) {
    const details = await response.text().catch(() => response.statusText)
    throw new Error(
      `Failed to update ${provider} sync profile (${response.status}): ${details || response.statusText}`
    )
  }

  const data = (await response.json()) as { profile?: IntegrationSyncProfile }
  if (!data?.profile) {
    throw new Error(`Invalid ${provider} sync profile update response`)
  }
  return data.profile
}

export async function createIntegrationConnectIntent(
  provider: OAuthConfigProvider,
  payload: {
    redirect_url?: string | null
    profile: Partial<IntegrationSyncProfile>
  }
): Promise<{
  success: boolean
  connect_intent_id: string
}> {
  const response = await fetch(`${getIntegrationsApiBaseUrl()}/${provider}/connect-intents`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify(payload),
  })

  if (!response.ok) {
    const details = await response.text().catch(() => response.statusText)
    throw new Error(
      `Failed to create ${provider} connect intent (${response.status}): ${details || response.statusText}`
    )
  }

  return (await response.json()) as {
    success: boolean
    connect_intent_id: string
  }
}

/**
 * Carries the HTTP status of a failed OAuth-config request so a caller can tell "you may not manage
 * workspace credentials" (403) apart from a broken request, without parsing the message text.
 */
export class OAuthConfigRequestError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'OAuthConfigRequestError'
    this.status = status
  }
}

export async function getOAuthClientConfig(
  provider: OAuthApplicationProvider
): Promise<OAuthClientConfigSnapshot> {
  const response = await fetch(`${getIntegrationsApiBaseUrl()}/oauth-config/${provider}`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })

  if (!response.ok) {
    const details = await response.text().catch(() => response.statusText)
    throw new OAuthConfigRequestError(
      `Failed to fetch ${provider} OAuth config (${response.status}): ${details || response.statusText}`,
      response.status
    )
  }

  return response.json()
}

export async function saveOAuthClientConfig(
  provider: OAuthApplicationProvider,
  payload: {
    client_id?: string
    client_secret?: string
    redirect_uri?: string
    oauth_tenant_id?: string | null
  }
): Promise<OAuthClientConfigSnapshot> {
  const response = await fetch(`${getIntegrationsApiBaseUrl()}/oauth-config/${provider}`, {
    method: 'PATCH',
    headers: await getAuthHeaders(),
    body: JSON.stringify(payload),
  })

  if (!response.ok) {
    const details = await response.text().catch(() => response.statusText)
    throw new OAuthConfigRequestError(
      `Failed to save ${provider} OAuth config (${response.status}): ${details || response.statusText}`,
      response.status
    )
  }

  const data = (await response.json()) as { config?: OAuthClientConfigSnapshot }
  if (!data?.config) {
    throw new Error(`Invalid ${provider} OAuth config response`)
  }
  return data.config
}

export async function removeOAuthClientConfig(
  provider: OAuthApplicationProvider
): Promise<OAuthClientConfigSnapshot> {
  const response = await fetch(`${getIntegrationsApiBaseUrl()}/oauth-config/${provider}`, {
    method: 'DELETE',
    headers: await getAuthHeaders(),
  })

  if (!response.ok) {
    const details = await response.text().catch(() => response.statusText)
    throw new OAuthConfigRequestError(
      `Failed to remove ${provider} OAuth override (${response.status}): ${details || response.statusText}`,
      response.status
    )
  }

  const data = (await response.json()) as { config?: OAuthClientConfigSnapshot }
  if (!data?.config) {
    throw new Error(`Invalid ${provider} OAuth config response`)
  }
  return data.config
}

/**
 * Trigger manual sync for an integration
 */
export async function syncIntegration(
  provider: IntegrationProvider,
  type: 'calendar' | 'contacts' | 'email' | 'all',
  options?: {
    account_scope?: 'primary' | 'selected' | 'all'
    selected_account_id?: string
    calendar?: Partial<CalendarSyncPreferences>
    contacts?: Partial<ContactsSyncPreferences>
    email?: Partial<EmailSyncPreferences>
    background?: boolean
    window?: '6m' | '1y' | '2y' | '3y' | 'all'
    range_mode?: 'months' | 'all' | 'future'
    months_back?: number
    contacts_limit?: number | null
    max_mail_results?: number
    dry_run?: boolean
  }
): Promise<{
  success: boolean
  message: string
  synced_count?: number
  created_count?: number
  updated_count?: number
  skipped_count?: number
  errors?: string[]
  accounts?: any[]
  results?: any
  raw?: any
}> {
  const response = await fetch(`${getIntegrationsApiBaseUrl()}/${provider}/sync`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify({
      type,
      ...(options?.account_scope ? { account_scope: options.account_scope } : {}),
      ...(options?.selected_account_id ? { selected_account_id: options.selected_account_id } : {}),
      ...(options?.calendar ? { calendar: options.calendar } : {}),
      ...(options?.contacts ? { contacts: options.contacts } : {}),
      ...(options?.email ? { email: options.email } : {}),
      ...(options?.background ? { background: true } : {}),
      ...(options?.window ? { window: options.window } : {}),
      ...(options?.range_mode ? { range_mode: options.range_mode } : {}),
      ...(options?.months_back ? { months_back: options.months_back } : {}),
      ...(typeof options?.contacts_limit === 'number'
        ? { contacts_limit: options.contacts_limit }
        : {}),
      ...(typeof options?.max_mail_results === 'number'
        ? { max_mail_results: options.max_mail_results }
        : {}),
      ...(options?.dry_run ? { dry_run: true } : {}),
    }),
  })

  if (!response.ok) {
    const details = await response.text().catch(() => response.statusText)
    throw new Error(
      `Failed to sync ${provider} (${response.status}): ${details || response.statusText}`
    )
  }

  const data = await response.json()

  if (typeof data?.message === 'string') {
    return {
      ...data,
      raw: data,
    }
  }

  const previewAccounts = Array.isArray(data?.accounts)
    ? data.accounts.filter((item: any) => item?.email?.dry_run)
    : []
  if (data?.results?.email?.dry_run || previewAccounts.length > 0) {
    const accountPreviews =
      previewAccounts.length > 0 ? previewAccounts : [{ email: data.results.email }]
    const folders = accountPreviews.flatMap((item: any) =>
      Array.isArray(item?.email?.folders) ? item.email.folders : []
    )
    const total = accountPreviews.reduce((sum: number, item: any) => {
      const email = item?.email || {}
      if (typeof email.total === 'number') return sum + email.total
      return (
        sum +
        (Array.isArray(email.folders)
          ? email.folders.reduce(
              (folderSum: number, folder: any) => folderSum + Number(folder?.count || 0),
              0
            )
          : 0)
      )
    }, 0)
    const attachments = accountPreviews.reduce((acc: any | null, item: any) => {
      const next = item?.email?.attachments
      if (!next || typeof next !== 'object') return acc
      return {
        total: Number(acc?.total || 0) + Number(next.total || 0),
        downloadable: Number(acc?.downloadable || 0) + Number(next.downloadable || 0),
        oversized: Number(acc?.oversized || 0) + Number(next.oversized || 0),
        unknown_size: Number(acc?.unknown_size || 0) + Number(next.unknown_size || 0),
        downloadable_size_bytes:
          Number(acc?.downloadable_size_bytes || 0) + Number(next.downloadable_size_bytes || 0),
      }
    }, null)
    const attachmentMessage = attachments
      ? ` Attachment preview: ${Number(attachments.downloadable || 0)} downloadable, ${Number(attachments.oversized || 0)} over the size limit.`
      : ''
    return {
      success: Boolean(data.success),
      message: `Preview found ${total} message${total === 1 ? '' : 's'} across ${accountPreviews.length} mailbox${accountPreviews.length === 1 ? '' : 'es'} and ${folders.length} folder${folders.length === 1 ? '' : 's'}.${attachmentMessage}`,
      synced_count: total,
      skipped_count:
        typeof data?.results?.email?.skipped === 'number' ? data.results.email.skipped : 0,
      accounts: data.accounts,
      results: data.results,
      raw: data,
    }
  }

  // New backend contract: { success: true, results: { calendar|contacts|email: { synced_count | synced } } }
  let syncedCount: number | undefined
  let createdCount = 0
  let updatedCount = 0
  let skippedCount = 0
  if (data?.results && typeof data.results === 'object') {
    const resultBuckets =
      type === 'all'
        ? Object.values(data.results as Record<string, any>)
        : [data.results[type as keyof typeof data.results]]

    syncedCount = resultBuckets.reduce((sum, bucket) => {
      if (!bucket || typeof bucket !== 'object') return sum
      const count =
        (typeof bucket.synced_count === 'number' && bucket.synced_count) ||
        (typeof bucket.synced === 'number' && bucket.synced) ||
        0
      createdCount +=
        (typeof bucket.created === 'number' ? bucket.created : 0) +
        (typeof bucket.events_created === 'number' ? bucket.events_created : 0) +
        (typeof bucket.contacts_created === 'number' ? bucket.contacts_created : 0) +
        (typeof bucket.emails_created === 'number' ? bucket.emails_created : 0)
      updatedCount +=
        (typeof bucket.updated === 'number' ? bucket.updated : 0) +
        (typeof bucket.events_updated === 'number' ? bucket.events_updated : 0) +
        (typeof bucket.contacts_updated === 'number' ? bucket.contacts_updated : 0) +
        (typeof bucket.emails_updated === 'number' ? bucket.emails_updated : 0)
      skippedCount +=
        (typeof bucket.skipped === 'number' ? bucket.skipped : 0) +
        (typeof bucket.events_skipped === 'number' ? bucket.events_skipped : 0) +
        (typeof bucket.contacts_skipped === 'number' ? bucket.contacts_skipped : 0) +
        (typeof bucket.emails_skipped === 'number' ? bucket.emails_skipped : 0)
      return sum + count
    }, 0)
  }

  const errors = Array.isArray(data?.errors)
    ? data.errors.filter((entry: unknown) => typeof entry === 'string')
    : []
  const success = Boolean(data?.success)
  const resolvedSyncedCount = syncedCount ?? data?.synced_count

  let message = errors[0] || data?.error || 'Sync failed'
  if (success) {
    const parts: string[] = []
    if (createdCount > 0) {
      parts.push(`${createdCount} created`)
    }
    if (updatedCount > 0) {
      parts.push(`${updatedCount} updated`)
    }
    if (parts.length === 0 && typeof resolvedSyncedCount === 'number') {
      parts.push(`${resolvedSyncedCount} imported`)
    }
    if (skippedCount > 0) {
      parts.push(`${skippedCount} already existed`)
    }
    message = parts.length > 0 ? `Import finished: ${parts.join(', ')}` : 'Import finished'
  }

  return {
    success,
    message,
    synced_count: resolvedSyncedCount,
    ...(createdCount > 0 ? { created_count: createdCount } : {}),
    ...(updatedCount > 0 ? { updated_count: updatedCount } : {}),
    ...(skippedCount > 0 ? { skipped_count: skippedCount } : {}),
    ...(errors.length > 0 ? { errors } : {}),
    accounts: data?.accounts,
    results: data?.results,
    raw: data,
  }
}

export function buildSyncRequestFromProfile(
  profile: IntegrationSyncProfile,
  options?: {
    account_scope?: 'primary' | 'selected' | 'all'
    selected_account_id?: string
    products?: SyncProduct[]
  }
): {
  type: 'calendar' | 'contacts' | 'email' | 'all'
  options: {
    account_scope: 'primary' | 'selected' | 'all'
    selected_account_id?: string
    calendar: CalendarSyncPreferences
    contacts: ContactsSyncPreferences
    email: EmailSyncPreferences
  }
} {
  const products: SyncProduct[] =
    options?.products && options.products.length > 0
      ? options.products
      : profile.periodic_sync_products.length > 0
        ? profile.periodic_sync_products
        : profile.initial_sync_products.length > 0
          ? profile.initial_sync_products
          : ['email']
  const type: 'calendar' | 'contacts' | 'email' | 'all' =
    products.length === 3 &&
    products.includes('calendar') &&
    products.includes('contacts') &&
    products.includes('email')
      ? 'all'
      : products[0] || 'email'

  return {
    type,
    options: {
      account_scope: options?.account_scope || profile.default_account_scope,
      ...(options?.selected_account_id ? { selected_account_id: options.selected_account_id } : {}),
      calendar: profile.calendar_preferences,
      contacts: profile.contacts_preferences,
      email: profile.email_preferences,
    },
  }
}

export async function cancelIntegrationSync(
  provider: IntegrationProvider,
  options?: {
    run_id?: string | null
    type?: 'calendar' | 'contacts' | 'email'
    selected_account_id?: string | null
  }
): Promise<{ success: boolean; status: string; run_id?: string; raw?: any }> {
  const response = await fetch(`${getIntegrationsApiBaseUrl()}/${provider}/sync/cancel`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify({
      ...(options?.run_id ? { run_id: options.run_id } : {}),
      ...(options?.type ? { type: options.type } : {}),
      ...(options?.selected_account_id ? { selected_account_id: options.selected_account_id } : {}),
    }),
  })

  if (!response.ok) {
    const details = await response.text().catch(() => response.statusText)
    throw new Error(
      `Failed to stop ${provider} import (${response.status}): ${details || response.statusText}`
    )
  }

  const data = await response.json()
  return {
    success: Boolean(data?.success),
    status: typeof data?.status === 'string' ? data.status : 'unknown',
    run_id: typeof data?.run_id === 'string' ? data.run_id : undefined,
    raw: data,
  }
}

/**
 * Update integration settings
 */
export async function updateIntegrationSettings(
  provider: IntegrationProvider,
  settings: IntegrationSettings
): Promise<IntegrationStatus> {
  const response = await fetch(`${getIntegrationsApiBaseUrl()}/${provider}/settings`, {
    method: 'PATCH',
    headers: await getAuthHeaders(),
    body: JSON.stringify(settings),
  })

  if (!response.ok) {
    throw new Error(`Failed to update ${provider} settings: ${response.statusText}`)
  }

  return response.json()
}

/**
 * Disconnect an integration
 */
export async function disconnectIntegration(provider: IntegrationProvider): Promise<void> {
  const response = await fetch(`${getIntegrationsApiBaseUrl()}/${provider}`, {
    method: 'DELETE',
    headers: await getAuthHeaders(),
  })

  if (!response.ok && response.status !== 204) {
    throw new Error(`Failed to disconnect ${provider}: ${response.statusText}`)
  }
}


export interface AccountMailArchiveCounts {
  mails: number
  attachments: number
  threads: number
  knowledge_units: number
}

export interface AccountMailArchive extends AccountMailArchiveCounts {
  archived_at: string | null
  purge_after: string | null
}

export class AccountMailArchiveError extends Error {
  constructor(readonly status: number) {
    super('Account mail archive request failed')
    this.name = 'AccountMailArchiveError'
  }
}

/** The authenticated Core route derives the tenant and mailbox owner. */
export async function getAccountMailArchive(accountId: string): Promise<AccountMailArchive> {
  const response = await fetch(`${getIntegrationsApiBaseUrl()}/accounts/${encodeURIComponent(accountId)}/mail-archive`, {
    headers: await getAuthHeaders(),
  })
  if (!response.ok) throw new AccountMailArchiveError(response.status)
  return response.json()
}

export async function archiveAccountMail(
  accountId: string,
  expectedCounts: AccountMailArchiveCounts
): Promise<AccountMailArchive> {
  const response = await fetch(`${getIntegrationsApiBaseUrl()}/accounts/${encodeURIComponent(accountId)}/mail-archive`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify({ expected_counts: expectedCounts }),
  })
  if (!response.ok) throw new AccountMailArchiveError(response.status)
  return response.json()
}
