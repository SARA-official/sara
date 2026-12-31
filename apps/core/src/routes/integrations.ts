import { heartbeatEmailScope, emailImportMessageCountsSql, emailImportLaneCountsSql, integrationAccountEmailCountSql, listIntegrationRecentEmailsPage, listIntegrationRecentAttachmentsPage } from '../db/repositories/emailMessage'
import { MailAccountArchiveService } from '../services/MailAccountArchiveService'
import { AccountMailSignatureService, AccountMailSignatureError } from '../services/outbound/AccountMailSignatureService'
/**
 * Integration Routes (aggregate status)
 */

import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { sql } from 'kysely'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import {
  requireWorkspaceIntegrationCredentials,
  workspaceCapabilityGranted,
} from '../middleware/settingsCapabilities'
import { ConnectionRepository } from '../connectors/ConnectionRepository'
import { requestConnectionUseAuthorizer, requestConnectorContext } from './connections'
import { getValueAtPath } from '../services/uconnector/recordUtils'
import { getDatabase } from '../config/database'
import { integrationAccountService } from '../services/IntegrationAccountService'
import { readIntegrationOnboardingStatus } from './integrationOnboardingStatus'
import type { ProviderSyncStatus } from '../services/IntegrationAccountService'
import { contactService } from '../services/ContactService'
import { getRequestActorContext } from '../middleware/request-context'
import { oauthClientConfigService } from '../services/OAuthClientConfigService'
import {
  CALENDAR_SYNC_FORWARD_MONTHS,
  integrationSyncProfileService,
} from '../services/IntegrationSyncProfileService'
import {
  buildImportProductStatus,
  isRuntimeWorkerFresh,
  normalizeImportRunLifecycleStatus,
  type ImportReadinessPhaseKey,
  type ImportReadinessPhaseStatus,
  type ImportReadinessPhaseSummary,
  type ImportProductStatusSummary,
  type RuntimeWorkerFreshInput,
} from '../services/ImportProductStatusService'
import {
  redactSensitiveErrorMessage,
  redactSensitiveForLog,
} from '../services/logging/SensitiveLogRedaction'

const visibilityQuerySchema = z.object({
  email_after: z.string().optional(),
  attachment_after: z.string().optional(),
  limit: z.coerce.number().int().min(5).max(200).optional().default(25),
})

const importOverviewQuerySchema = z.object({
  limit: z.coerce.number().int().min(5).max(100).optional().default(40),
})

type ImportOverviewPayload = Record<string, unknown>
type IntegrationVisibilityPayload = Record<string, unknown>

type ImportOverviewCacheEntry = {
  expiresAt: number
  payload?: ImportOverviewPayload
  inflight?: Promise<ImportOverviewPayload>
}

const IMPORT_OVERVIEW_CACHE_TTL_MS = 5000
const importOverviewCache = new Map<string, ImportOverviewCacheEntry>()

const INTEGRATION_VISIBILITY_CACHE_TTL_MS = 30_000
let integrationVisibilityBusy = false
const integrationVisibilityCache = new Map<
  string,
  {
    expiresAt: number
    payload: IntegrationVisibilityPayload
  }
>()

function minimalIntegrationVisibilityPayload(
  tenantId: string,
  userId: string,
  message: string
): IntegrationVisibilityPayload {
  return {
    generated_at: new Date().toISOString(),
    tenant_id: tenantId,
    user_id: userId,
    tables: {
      required: [],
      available: [],
      missing: [],
    },
    totals: {
      accounts: 0,
      contacts: 0,
      calendar_events: 0,
      calendar_attendees: 0,
      email_threads: 0,
      email_messages: 0,
      email_attachments: 0,
      sync_runs: 0,
      sync_item_errors: 0,
    },
    providers: [],
    accounts: [],
    recent: {
      contacts: [],
      calendar_events: [],
      emails: [],
      attachments: [],
      sync_runs: [],
      sync_item_errors: [],
    },
    query_errors: [{ target: 'load_shed', message }],
  }
}

const oauthConfigProviderSchema = z.enum(['google', 'microsoft', 'pipedrive', 'hubspot'])
const nativeConnectIntentProviderSchema = z.enum(['google', 'microsoft'])
const syncProfileProviderSchema = z.enum(['google', 'microsoft', 'imap'])

const updateOauthConfigSchema = z.object({
  client_id: z.string().trim().max(500).optional(),
  client_secret: z.string().min(1).max(5000).optional(),
  // Optional on update: omitted means "keep the stored redirect URI", the same
  // semantics client_secret above already had. The service still refuses a create without one.
  redirect_uri: z.string().trim().url().max(2000).optional(),
  oauth_tenant_id: z.string().trim().max(200).nullable().optional(),
})

const nativeImportContactsBodySchema = z
  .object({
    mode: z.enum(['selected', 'all']).optional().default('selected'),
    source_kind: z.literal('native').optional(),
    external_contact_ids: z.array(z.string().uuid()).optional(),
    dry_run: z.boolean().optional().default(false),
  })
  .superRefine((value, ctx) => {
    if (
      value.mode === 'selected' &&
      (!value.external_contact_ids || value.external_contact_ids.length === 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['external_contact_ids'],
        message: 'external_contact_ids must be provided when mode is selected',
      })
    }
  })

const connectorContactImportBodySchema = z.object({
  source_kind: z.literal('connector_record'),
  mode: z.literal('selected').optional().default('selected'),
  connector_record_ids: z.array(z.string().uuid()).min(1)
    .refine((ids) => new Set(ids).size === ids.length, 'Select each source record once.'),
  field_mapping: z.object({
    first_name: z.string().trim().min(1), last_name: z.string().trim().min(1),
    email: z.string().trim().min(1).optional(), phone: z.string().trim().min(1).optional(),
    organization: z.string().trim().min(1).optional(), role: z.string().trim().min(1).optional(),
    linkedin_url: z.string().trim().min(1).optional(),
  }).strict(),
  dry_run: z.boolean().optional().default(false),
}).strict()
const importContactsBodySchema = z.union([connectorContactImportBodySchema, nativeImportContactsBodySchema])

const syncProfileSchema = z.object({
  default_account_scope: z.enum(['primary', 'all']).optional(),
  initial_sync_products: z.array(z.enum(['calendar', 'contacts', 'email'])).optional(),
  periodic_sync_products: z.array(z.enum(['calendar', 'contacts', 'email'])).optional(),
  calendar_preferences: z
    .object({
      range_mode: z.enum(['months', 'all', 'future']).optional(),
      months_back: z.number().int().min(1).max(120).nullable().optional(),
    })
    .optional(),
  contacts_preferences: z
    .object({
      limit_mode: z.enum(['number', 'all']).optional(),
      limit: z.number().int().min(1).max(100000).nullable().optional(),
    })
    .optional(),
  email_preferences: z
    .object({
      range_mode: z.enum(['months', 'all', 'future']).optional(),
      months_back: z.number().int().min(1).max(120).nullable().optional(),
      max_results: z.number().int().min(1).max(100000).nullable().optional(),
      folder_mode: z.enum(['default', 'selected', 'all']).optional(),
      selected_folder_source_ids: z.array(z.string().min(1)).optional(),
      include_sent: z.boolean().optional(),
      include_excluded_folder_roles: z.array(z.enum(['trash', 'junk', 'drafts'])).optional(),
      resume_mode: z.enum(['continue', 'restart']).optional(),
      download_attachments: z.boolean().optional(),
      max_attachment_bytes: z
        .number()
        .int()
        .min(1)
        .max(100 * 1024 * 1024)
        .nullable()
        .optional(),
    })
    .optional(),
})

const connectIntentSchema = z.object({
  redirect_url: z.string().trim().url().max(2000).nullable().optional(),
  profile: syncProfileSchema,
})

type TableExistenceRow = {
  table_name: string
}

type IntegrationAccountRow = {
  id: string
  provider: string
  account_email: string | null
  account_label: string
  provider_account_id: string
  status: string
  enabled_products: Record<string, unknown> | null
  last_full_sync_at: Date | string | null
  last_delta_sync_at: Date | string | null
  created_at: Date | string | null
  updated_at: Date | string | null
}

type AccountStatsRow = {
  account_id: string
  contacts_count: string | number | bigint | null
  calendar_events_count: string | number | bigint | null
  calendar_attendees_count: string | number | bigint | null
  email_threads_count: string | number | bigint | null
  email_messages_count: string | number | bigint | null
  email_attachments_count: string | number | bigint | null
  sync_runs_count: string | number | bigint | null
  sync_item_errors_count: string | number | bigint | null
  last_sync_started_at: Date | string | null
  last_sync_finished_at: Date | string | null
}

type RecentContactRow = {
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
  ingested_at: Date | string | null
  updated_at: Date | string | null
}

function pickLatestSyncAt(...values: Array<string | Date | null | undefined>): string | undefined {
  const latest = values
    .map((value) => {
      if (!value) return null
      const date = value instanceof Date ? value : new Date(value)
      return Number.isNaN(date.getTime()) ? null : date
    })
    .filter((value): value is Date => Boolean(value))
    .sort((a, b) => b.getTime() - a.getTime())[0]

  return latest ? latest.toISOString() : undefined
}

function accountAutoSyncProducts(account: any, fallback: Array<'calendar' | 'contacts' | 'email'>) {
  return integrationAccountService.getAccountAutoSyncProducts(account, fallback)
}

function accountHeartbeatSyncEnabled(account: { heartbeat_sync_enabled?: unknown }): boolean {
  return account.heartbeat_sync_enabled === true
}

type RecentCalendarEventRow = {
  id: string
  source_provider: string
  source_account_id: string
  account_label: string | null
  account_email: string | null
  title: string | null
  location: string | null
  is_all_day: boolean
  start_time: Date | string | null
  end_time: Date | string | null
  start_date: string | Date | null
  end_date: string | Date | null
  status: string
  visibility: string
  sync_state: string
  attendee_count: string | number | bigint | null
  attendees: unknown
  ingested_at: Date | string | null
}

type RecentEmailRow = {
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
  sent_at: Date | string | null
  received_at: Date | string | null
  sync_state: string
  attachment_count: string | number | bigint | null
}

type RecentAttachmentRow = {
  id: string
  source_provider: string
  source_account_id: string
  account_label: string | null
  account_email: string | null
  email_message_id: string
  message_subject: string | null
  filename: string | null
  mime_type: string | null
  size_bytes: string | number | bigint | null
  dam_ingest_status: string
  sync_state: string
  created_at: Date | string | null
  ingested_at: Date | string | null
}

type RecentSyncRunRow = {
  id: string
  integration_account_id: string
  source_provider: string | null
  account_label: string | null
  account_email: string | null
  account_capabilities?: unknown
  product: string
  mode: string
  status: string | null
  counters: unknown
  error: unknown
  request_profile: unknown
  started_at: Date | string | null
  finished_at: Date | string | null
  sync_item_count: string | number | bigint | null
  sync_item_error_count: string | number | bigint | null
}

type RecentSyncItemErrorRow = {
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
  created_at: Date | string | null
}

type ImportOverviewRunRow = {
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
  started_at: Date | string | null
  finished_at: Date | string | null
  sync_item_count: string | number | bigint | null
  sync_item_error_count: string | number | bigint | null
}

type ImportOverviewAccountRow = {
  id: string
  provider: string
  account_label: string | null
  account_email: string | null
  status: string
  email_messages_count: string | number | bigint | null
  email_attachments_count: string | number | bigint | null
  email_attachments_pending_count: string | number | bigint | null
  email_attachments_ingesting_count: string | number | bigint | null
  email_attachments_ready_count: string | number | bigint | null
  email_attachments_failed_count: string | number | bigint | null
  email_attachments_skipped_count: string | number | bigint | null
  spam_pending_count: string | number | bigint | null
  spam_processing_count: string | number | bigint | null
  spam_failed_count: string | number | bigint | null
  spam_completed_count: string | number | bigint | null
  spam_stale_count: string | number | bigint | null
  gate_pending_count: string | number | bigint | null
  gate_processing_count: string | number | bigint | null
  gate_failed_count: string | number | bigint | null
  gate_completed_count: string | number | bigint | null
  gate_stale_count: string | number | bigint | null
  enrich_pending_count: string | number | bigint | null
  enrich_processing_count: string | number | bigint | null
  enrich_failed_count: string | number | bigint | null
  enrich_completed_count: string | number | bigint | null
  enrich_stale_count: string | number | bigint | null
  feed_pending_count: string | number | bigint | null
  feed_processing_count: string | number | bigint | null
  feed_failed_count: string | number | bigint | null
  feed_completed_count: string | number | bigint | null
  feed_stale_count: string | number | bigint | null
  asset_extract_pending_count: string | number | bigint | null
  asset_extract_running_count: string | number | bigint | null
  asset_extract_failed_count: string | number | bigint | null
  asset_extract_completed_count: string | number | bigint | null
  latest_mail_run_id: string | null
  latest_mail_run_counters: unknown
  latest_mail_run_error: unknown
  latest_mail_import_job_id: string | null
  latest_mail_run_started_at: Date | string | null
  latest_mail_run_finished_at: Date | string | null
  latest_mail_run_status: string | null
}

type ExternalContactImportRow = {
  id: string
  source_provider: string
  source_account_id: string
  source_object_id: string
  display_name: string | null
  given_name: string | null
  family_name: string | null
  org_name: string | null
  job_title: string | null
  emails: unknown
  phones: unknown
  addresses: unknown
  raw: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function toNumber(value: unknown): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0
  }

  if (typeof value === 'bigint') {
    return Number(value)
  }

  if (typeof value === 'string') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : 0
  }

  return 0
}

function toIsoTimestamp(value: unknown): string | null {
  if (!value) {
    return null
  }

  if (value instanceof Date) {
    return value.toISOString()
  }

  const parsed = new Date(String(value))
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}

function productToImportType(product: string): 'calendar' | 'contacts' | 'email' {
  return product === 'mail' ? 'email' : product === 'contacts' ? 'contacts' : 'calendar'
}

function displayProvider(provider: string | null): string {
  if (provider === 'google') return 'Google'
  if (provider === 'microsoft') return 'Microsoft 365'
  if (provider === 'imap') return 'IMAP'
  if (provider === 'mail_import') return 'Outlook export'
  return provider || 'Provider'
}

function runStatus(row: ImportOverviewRunRow): 'running' | 'success' | 'partial' | 'failed' {
  if (!row.finished_at && !row.status) return 'running'
  if (row.status === 'success') return 'success'
  if (row.status === 'partial') return 'partial'
  return 'failed'
}

function requestProfilePreferences(row: ImportOverviewRunRow): Record<string, unknown> {
  const profile = isRecord(row.request_profile) ? row.request_profile : {}
  const type = productToImportType(row.product)
  if (type === 'calendar')
    return isRecord(profile.calendar_preferences) ? profile.calendar_preferences : {}
  if (type === 'contacts')
    return isRecord(profile.contacts_preferences) ? profile.contacts_preferences : {}
  return isRecord(profile.email_preferences) ? profile.email_preferences : {}
}

function rangeLabelFromPreferences(preferences: Record<string, unknown>): string | null {
  const mode = preferences.range_mode
  if (mode === 'all') return 'All history'
  if (mode === 'future') return 'Future only'
  if (mode === 'months') {
    const months = Math.max(1, toNumber(preferences.months_back || 6))
    return `Last ${months} month${months === 1 ? '' : 's'}`
  }
  return null
}

function phaseStatus(input: {
  pending: number
  running: number
  failed: number
  stale?: number
  total: number
}): ImportReadinessPhaseStatus {
  if (input.total === 0) return 'not_applicable'
  if ((input.stale ?? 0) > 0) return 'stuck'
  if (input.failed > 0) return 'support_required'
  if (input.running > 0) return 'processing'
  if (input.pending > 0) return 'waiting'
  return 'complete'
}

function readinessPhase(input: {
  key: ImportReadinessPhaseKey
  label: string
  total: number
  completed: number
  pending: number
  running: number
  failed: number
  stale?: number
}): ImportReadinessPhaseSummary {
  const stale = input.stale ?? 0
  return {
    key: input.key,
    label: input.label,
    status: phaseStatus({
      total: input.total,
      pending: input.pending,
      running: input.running,
      failed: input.failed,
      stale,
    }),
    total: input.total,
    completed: input.completed,
    pending: input.pending,
    running: input.running,
    failed: input.failed,
    stale,
  }
}

function mailReadinessPhases(row: ImportOverviewAccountRow): ImportReadinessPhaseSummary[] {
  const messageTotal = toNumber(row.email_messages_count)
  const attachmentTotal = toNumber(row.email_attachments_count)
  const assetTotal =
    toNumber(row.asset_extract_pending_count) +
    toNumber(row.asset_extract_running_count) +
    toNumber(row.asset_extract_failed_count) +
    toNumber(row.asset_extract_completed_count)

  return [
    readinessPhase({
      key: 'mail_fetch',
      label: 'Messages imported',
      total: messageTotal,
      completed: messageTotal,
      pending: 0,
      running: 0,
      failed: 0,
    }),
    readinessPhase({
      key: 'spam_scan',
      label: 'Spam scan',
      total: messageTotal,
      completed: toNumber(row.spam_completed_count),
      pending: toNumber(row.spam_pending_count),
      running: toNumber(row.spam_processing_count),
      failed: toNumber(row.spam_failed_count),
      stale: toNumber(row.spam_stale_count),
    }),
    readinessPhase({
      key: 'gate',
      label: 'Mail gate',
      total: messageTotal,
      completed: toNumber(row.gate_completed_count),
      pending: toNumber(row.gate_pending_count),
      running: toNumber(row.gate_processing_count),
      failed: toNumber(row.gate_failed_count),
      stale: toNumber(row.gate_stale_count),
    }),
    readinessPhase({
      key: 'enrich',
      label: 'Mail enrichment',
      total: messageTotal,
      completed: toNumber(row.enrich_completed_count),
      pending: toNumber(row.enrich_pending_count),
      running: toNumber(row.enrich_processing_count),
      failed: toNumber(row.enrich_failed_count),
      stale: toNumber(row.enrich_stale_count),
    }),
    readinessPhase({
      key: 'feed',
      label: 'Feed preparation',
      total: messageTotal,
      completed: toNumber(row.feed_completed_count),
      pending: toNumber(row.feed_pending_count),
      running: toNumber(row.feed_processing_count),
      failed: toNumber(row.feed_failed_count),
      stale: toNumber(row.feed_stale_count),
    }),
    readinessPhase({
      key: 'attachments',
      label: 'Attachment ingest',
      total: attachmentTotal,
      completed:
        toNumber(row.email_attachments_ready_count) + toNumber(row.email_attachments_skipped_count),
      pending: toNumber(row.email_attachments_pending_count),
      running: toNumber(row.email_attachments_ingesting_count),
      failed: toNumber(row.email_attachments_failed_count),
    }),
    readinessPhase({
      key: 'asset_extract',
      label: 'Attachment text extraction',
      total: assetTotal,
      completed: toNumber(row.asset_extract_completed_count),
      pending: toNumber(row.asset_extract_pending_count),
      running: toNumber(row.asset_extract_running_count),
      failed: toNumber(row.asset_extract_failed_count),
    }),
  ].filter((phase) => phase.total > 0 || phase.key === 'mail_fetch')
}

function normalizeOverviewRun(
  row: ImportOverviewRunRow,
  activeRunKeys: Set<string>,
  accountStatus?: ImportProductStatusSummary
): Record<string, unknown> {
  const counters = isRecord(row.counters) ? row.counters : {}
  const preferences = requestProfilePreferences(row)
  const type = productToImportType(row.product)
  const status = runStatus(row)
  const fetched = toNumber(counters.fetched)
  const upserted = toNumber(counters.upserted)
  const expectedTotal = toNumber(counters.expected_total)
  const discoveredTotal = toNumber(counters.discovered_total)
  const progressPercent = Math.max(
    0,
    Math.min(
      100,
      toNumber(counters.progress_percent) ||
        (expectedTotal > 0 ? Math.round((fetched / expectedTotal) * 100) : 0)
    )
  )
  const processedTotal =
    fetched ||
    toNumber(counters.processed) ||
    toNumber(counters.synced) ||
    toNumber(row.sync_item_count)
  const newlyImported = upserted || toNumber(row.sync_item_count)
  const failedMessages = toNumber(counters.errors) || toNumber(row.sync_item_error_count)
  const attachmentErrors =
    toNumber(counters.attachment_files_failed) || toNumber(counters.attachment_repair_failed)
  const provider = row.source_provider
  const activeRunKey = `${provider || ''}:${row.product}:${row.integration_account_id}`
  const canContinue =
    type === 'email' &&
    (provider === 'google' || provider === 'imap' || provider === 'microsoft') &&
    (status === 'partial' || status === 'failed') &&
    Boolean(row.integration_account_id) &&
    !activeRunKeys.has(activeRunKey)

  const accountName = row.account_email || row.account_label || row.integration_account_id
  const rangeLabel = rangeLabelFromPreferences(preferences)
  const startedAt = toIsoTimestamp(row.started_at)
  const finishedAt = toIsoTimestamp(row.finished_at)
  const fallbackProductStatus = buildImportProductStatus({
    status,
    canContinue,
    product: row.product,
    accountName,
  })
  const continuePayload =
    canContinue && type === 'email'
      ? {
          provider,
          type: 'email',
          account_scope: 'selected',
          selected_account_id: row.integration_account_id,
          background: true,
          email: {
            range_mode:
              preferences.range_mode === 'all'
                ? 'all'
                : preferences.range_mode === 'future'
                  ? 'future'
                  : 'months',
            months_back:
              preferences.range_mode === 'months' ? toNumber(preferences.months_back || 6) : null,
            max_results: toNumber(preferences.max_results || 100000) || 100000,
            folder_mode:
              typeof preferences.folder_mode === 'string' ? preferences.folder_mode : undefined,
            selected_folder_source_ids: Array.isArray(preferences.selected_folder_source_ids)
              ? preferences.selected_folder_source_ids.map(String)
              : undefined,
            include_sent:
              typeof preferences.include_sent === 'boolean' ? preferences.include_sent : undefined,
            include_excluded_folder_roles: Array.isArray(preferences.include_excluded_folder_roles)
              ? preferences.include_excluded_folder_roles.map(String)
              : undefined,
            resume_mode: 'continue',
            download_attachments:
              typeof preferences.download_attachments === 'boolean'
                ? preferences.download_attachments
                : provider === 'google',
            max_attachment_bytes:
              toNumber(preferences.max_attachment_bytes) > 0
                ? toNumber(preferences.max_attachment_bytes)
                : 25 * 1024 * 1024,
            thread_refresh:
              typeof preferences.thread_refresh === 'string' ? preferences.thread_refresh : 'defer',
          },
        }
      : null

  return {
    id: row.id,
    provider,
    provider_label: displayProvider(provider),
    product: row.product,
    type,
    mode: row.mode,
    status,
    backend_status: row.status,
    phase: typeof counters.phase === 'string' ? counters.phase : null,
    account_id: row.integration_account_id,
    account_label: row.account_label,
    account_email: row.account_email,
    account_name: accountName,
    scope_label: accountName,
    range_label: rangeLabel,
    started_at: startedAt,
    finished_at: finishedAt,
    processed_total: processedTotal,
    expected_total: expectedTotal,
    discovered_total: discoveredTotal,
    progress_percent: progressPercent,
    newly_imported: newlyImported,
    already_present: toNumber(counters.skipped_existing),
    failed_messages: failedMessages,
    failed_attachments: attachmentErrors,
    retryable_message_errors: toNumber(counters.retryable_message_errors),
    retryable_attachment_errors: toNumber(counters.retryable_attachment_errors),
    attachment_metadata_count: toNumber(counters.attachment_metadata_count),
    attachment_ingest_queued: toNumber(counters.attachment_ingest_queued),
    attachment_files_failed: toNumber(counters.attachment_files_failed),
    attachment_repair_queued: toNumber(counters.attachment_repair_queued),
    rate_per_minute: toNumber(counters.rate_per_minute),
    eta_seconds: toNumber(counters.eta_seconds),
    counters,
    error: row.error,
    sync_item_count: toNumber(row.sync_item_count),
    sync_item_error_count: toNumber(row.sync_item_error_count),
    can_continue: canContinue,
    continue_payload: continuePayload,
    ...(accountStatus || fallbackProductStatus),
    summary:
      status === 'running'
        ? `Running ${displayProvider(provider)} ${type} import for ${accountName}${rangeLabel ? ` (${rangeLabel})` : ''}.`
        : status === 'partial'
          ? `${displayProvider(provider)} ${type} import stopped before everything finished for ${accountName}.`
          : status === 'failed'
            ? `${displayProvider(provider)} ${type} import failed for ${accountName}.`
            : `${displayProvider(provider)} ${type} import completed for ${accountName}.`,
  }
}

function enrichedImapRunCounters(row: RecentSyncRunRow): unknown {
  if (row.source_provider !== 'imap' || row.product !== 'mail') {
    return row.counters
  }

  const counters = isRecord(row.counters) ? { ...row.counters } : {}
  const existingExpected = toNumber(counters.expected_total)
  const fetched = toNumber(counters.fetched)
  if (existingExpected > 0) {
    if (toNumber(counters.progress_percent) === 0 && fetched > 0) {
      counters.progress_percent = Math.max(
        0,
        Math.min(100, Math.round((fetched / existingExpected) * 100))
      )
    }
    return counters
  }

  const requestProfile = isRecord(row.request_profile) ? row.request_profile : {}
  const emailPreferences = isRecord(requestProfile.email_preferences)
    ? requestProfile.email_preferences
    : {}
  const accountCapabilities = isRecord(row.account_capabilities) ? row.account_capabilities : {}
  const capabilityFolders = Array.isArray(accountCapabilities.folders)
    ? accountCapabilities.folders
    : []
  const folderDescriptors = capabilityFolders
    .map((folder): { sourceId: string; path: string; role: string; messages: number } | null => {
      if (!isRecord(folder)) return null
      const path = String(folder.path || folder.source_id || '').trim()
      if (!path) return null
      return {
        sourceId: String(folder.source_id || path),
        path,
        role: typeof folder.role === 'string' ? folder.role : 'other',
        messages: toNumber(folder.messages),
      }
    })
    .filter(
      (folder): folder is { sourceId: string; path: string; role: string; messages: number } =>
        Boolean(folder)
    )

  if (folderDescriptors.length === 0) {
    return row.counters
  }

  const folderMode =
    emailPreferences.folder_mode === 'selected' || emailPreferences.folder_mode === 'all'
      ? emailPreferences.folder_mode
      : 'default'
  const includeSent = emailPreferences.include_sent !== false
  const selectedSourceIds = new Set(
    Array.isArray(emailPreferences.selected_folder_source_ids)
      ? emailPreferences.selected_folder_source_ids.map(String)
      : []
  )
  const includedExcludedRoles = new Set(
    Array.isArray(emailPreferences.include_excluded_folder_roles)
      ? emailPreferences.include_excluded_folder_roles.map(String)
      : []
  )

  let selectedFolders: typeof folderDescriptors
  if (folderMode === 'selected') {
    selectedFolders = folderDescriptors.filter((folder) => selectedSourceIds.has(folder.sourceId))
  } else if (folderMode === 'all') {
    selectedFolders = folderDescriptors.filter(
      (folder) =>
        !['trash', 'junk', 'drafts'].includes(folder.role) || includedExcludedRoles.has(folder.role)
    )
  } else {
    const inbox = folderDescriptors.filter((folder) => folder.role === 'inbox')
    const sent = includeSent
      ? folderDescriptors.filter((folder) => folder.role === 'sent').slice(0, 1)
      : []
    selectedFolders = [...inbox, ...sent]
    if (selectedFolders.length === 0) {
      selectedFolders = folderDescriptors.slice(0, 1)
    }
  }

  if (selectedFolders.length === 0) {
    return row.counters
  }

  const folderTotals = Object.fromEntries(
    selectedFolders.map((folder) => [folder.path, folder.messages])
  )
  const folderRoles = Object.fromEntries(
    selectedFolders.map((folder) => [folder.path, folder.role])
  )
  const rawExpectedTotal = selectedFolders.reduce((sum, folder) => sum + folder.messages, 0)
  const maxResults = toNumber(emailPreferences.max_results)
  const expectedTotal = maxResults > 0 ? Math.min(rawExpectedTotal, maxResults) : rawExpectedTotal

  if (expectedTotal <= 0) {
    return row.counters
  }

  return {
    ...counters,
    expected_total: expectedTotal,
    folder_totals: folderTotals,
    folder_roles: folderRoles,
    progress_percent: Math.max(0, Math.min(100, Math.round((fetched / expectedTotal) * 100))),
    inferred_expected_total: true,
  }
}

function normalizeEmail(value: string | null): string | null {
  if (!value) return null
  const normalized = value.trim().toLowerCase()
  return normalized.length > 0 ? normalized : null
}

function normalizePhone(value: string | null): string | null {
  if (!value) return null
  const normalized = value.replace(/\s+/g, '').trim()
  return normalized.length > 0 ? normalized : null
}

function extractContactValues(raw: unknown): string[] {
  if (!raw) return []

  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed ? [trimmed] : []
  }

  if (Array.isArray(raw)) {
    return raw
      .flatMap((entry) => extractContactValues(entry))
      .filter((value, index, arr) => value.length > 0 && arr.indexOf(value) === index)
  }

  if (isRecord(raw)) {
    const keys = ['value', 'email', 'address', 'phone', 'number', 'raw', 'display']
    for (const key of keys) {
      const candidate = raw[key]
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return [candidate.trim()]
      }
    }
  }

  return []
}

function splitName(contact: ExternalContactImportRow): { firstName: string; lastName: string } {
  const givenName = (contact.given_name || '').trim()
  const familyName = (contact.family_name || '').trim()
  const displayName = (contact.display_name || '').trim()

  if (givenName && familyName) {
    return { firstName: givenName, lastName: familyName }
  }

  if (displayName) {
    const parts = displayName.split(/\s+/).filter(Boolean)
    if (parts.length === 1) {
      return { firstName: parts[0], lastName: '-' }
    }
    return {
      firstName: givenName || parts[0],
      lastName: familyName || parts.slice(1).join(' ') || '-',
    }
  }

  if (givenName) {
    return { firstName: givenName, lastName: familyName || '-' }
  }

  if (familyName) {
    return { firstName: familyName, lastName: '-' }
  }

  return { firstName: 'Unknown', lastName: '-' }
}

export async function integrationRoutes(fastify: FastifyInstance): Promise<void> {
  const archiveParams = z.object({ accountId: z.string().uuid() })
  const archiveBody = z.object({ expected_counts: z.object({
    mails: z.number().int().nonnegative(), attachments: z.number().int().nonnegative(),
    threads: z.number().int().nonnegative(), knowledge_units: z.number().int().nonnegative(),
  }).strict() }).strict()
  for (const method of ['GET', 'POST'] as const) {
    fastify.route({ method, url: '/api/integrations/accounts/:accountId/mail-archive',
      preHandler: [requireAuth], handler: async (request, reply) => {
        reply.header('Cache-Control', 'no-store')
        if (!request.tenantId || !request.user?.id)
          return reply.status(401).send({ error: { code: 'MAIL_ARCHIVE_OWNER_REQUIRED', message: 'Authenticated account owner is required.' } })
        const params = archiveParams.safeParse(request.params)
        const body = method === 'POST' ? archiveBody.safeParse(request.body) : null
        if (!params.success || body && !body.success)
          return reply.status(400).send({ error: { code: 'MAIL_ARCHIVE_INVALID_REQUEST', message: 'Invalid account mail archive request.' } })
        try {
          const service = new MailAccountArchiveService(getDatabase())
          return method === 'POST' && body?.success
            ? await service.archive(request.tenantId, request.user.id, params.data.accountId, body.data.expected_counts)
            : await service.count(request.tenantId, request.user.id, params.data.accountId)
        } catch (error) {
          const failure = error as Error & { statusCode?: number; code?: string }
          if (!failure.statusCode || !failure.code) throw error
          return reply.status(failure.statusCode).send({ error: { code: failure.code, message: failure.message } })
        }
      },
    })
  }
  const signatureParams = z.object({ accountId: z.string().uuid() })
  const signatureBody = z.object({ body_html: z.string(), expected_revision: z.number().int().positive() }).strict()
  for (const method of ['GET', 'PUT'] as const) {
    fastify.route({ method, url: '/api/integrations/accounts/:accountId/signature',
      preHandler: [requireAuth], handler: async (request, reply) => {
        reply.header('Cache-Control', 'no-store')
        const params = signatureParams.safeParse(request.params)
        const body = method === 'PUT' ? signatureBody.safeParse(request.body) : null
        if (!params.success || (body && !body.success))
          return reply.status(400).send({ error: { code: 'ACCOUNT_SIGNATURE_INVALID', message: 'Invalid mail signature request' } })
        if (!request.tenantId || !request.user?.id)
          return reply.status(401).send({ error: { code: 'ACCOUNT_SIGNATURE_SCOPE_DENIED', message: 'Authenticated account owner is required' } })
        const actor = { tenantId: request.tenantId, userId: request.user.id }
        try {
          const service = new AccountMailSignatureService(getDatabase())
          return method === 'PUT' && body?.success
            ? await service.put(actor, params.data.accountId, body.data)
            : await service.get(actor, params.data.accountId)
        } catch (error) {
          if (!(error instanceof AccountMailSignatureError)) throw error
          return reply.status(error.statusCode).send({ error: { code: error.code, message: error.message,
            ...(error.currentRevision ? { current_revision: error.currentRevision } : {}) } })
        }
      },
    })
  }

  fastify.get(
    '/api/integrations/oauth-config/:provider',
    {
      preHandler: [requireAuth, requireWorkspaceIntegrationCredentials],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = oauthConfigProviderSchema.safeParse((request.params as any)?.provider)
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Unsupported provider' })
      }

      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const snapshot = await oauthClientConfigService.getSnapshot(
        tenantId,
        parsed.data,
        workspaceCapabilityGranted(request, 'workspace.integration_credentials.manage')
      )
      return reply.send(snapshot)
    }
  )

  fastify.patch(
    '/api/integrations/oauth-config/:provider',
    {
      preHandler: [requireAuth, requireWorkspaceIntegrationCredentials],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsedProvider = oauthConfigProviderSchema.safeParse((request.params as any)?.provider)
      if (!parsedProvider.success) {
        return reply.status(400).send({ error: 'Unsupported provider' })
      }

      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const parsedBody = updateOauthConfigSchema.safeParse(request.body)
      if (!parsedBody.success) {
        return reply.status(400).send({
          error: 'Invalid OAuth config payload',
          details: parsedBody.error.issues,
        })
      }

      try {
        const snapshot = await oauthClientConfigService.upsertTenantOverride({
          tenantId,
          provider: parsedProvider.data,
          actorId: request.user?.id || null,
          actorKind: request.isPlatformAdmin ? 'platform_admin' : 'user',
          requestId: request.id,
          reason: 'workspace_integration_credential_change',
          canEdit: workspaceCapabilityGranted(request, 'workspace.integration_credentials.manage'),
          payload: parsedBody.data,
        })

        return reply.send({
          success: true,
          message: 'Tenant OAuth credential saved',
          config: snapshot,
        })
      } catch (error: any) {
        return reply.status(400).send({
          error: error?.message || 'Failed to save tenant OAuth credential',
        })
      }
    }
  )

  fastify.delete(
    '/api/integrations/oauth-config/:provider',
    {
      preHandler: [requireAuth, requireWorkspaceIntegrationCredentials],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = oauthConfigProviderSchema.safeParse((request.params as any)?.provider)
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Unsupported provider' })
      }

      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      await oauthClientConfigService.deleteTenantOverride(tenantId, parsed.data, {
        actorId: request.user?.id || null,
        actorKind: request.isPlatformAdmin ? 'platform_admin' : 'user',
        requestId: request.id,
        reason: 'workspace_integration_credential_delete',
      })
      const snapshot = await oauthClientConfigService.getSnapshot(tenantId, parsed.data)
      snapshot.can_edit_tenant_override = true
      return reply.send({
        success: true,
        message: 'Tenant OAuth credential removed',
        config: snapshot,
      })
    }
  )

  fastify.get(
    '/api/integrations/:provider/sync-profile',
    {
      preHandler: [requireAuth],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsedProvider = syncProfileProviderSchema.safeParse((request.params as any)?.provider)
      if (!parsedProvider.success) {
        return reply.status(400).send({ error: 'Unsupported provider' })
      }

      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const profile = await integrationSyncProfileService.getProfile(
        tenantId,
        userId,
        parsedProvider.data
      )

      return reply.send({ profile })
    }
  )

  fastify.patch(
    '/api/integrations/:provider/sync-profile',
    {
      preHandler: [requireAuth],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsedProvider = syncProfileProviderSchema.safeParse((request.params as any)?.provider)
      if (!parsedProvider.success) {
        return reply.status(400).send({ error: 'Unsupported provider' })
      }

      const parsedBody = syncProfileSchema.safeParse(request.body || {})
      if (!parsedBody.success) {
        return reply.status(400).send({
          error: 'Invalid sync profile payload',
          details: parsedBody.error.issues,
        })
      }

      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const profile = await integrationSyncProfileService.upsertProfile(
        tenantId,
        userId,
        parsedProvider.data,
        parsedBody.data as any
      )

      return reply.send({
        success: true,
        profile,
      })
    }
  )

  fastify.post(
    '/api/integrations/:provider/connect-intents',
    {
      preHandler: [requireAuth],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsedProvider = nativeConnectIntentProviderSchema.safeParse((request.params as any)?.provider)
      if (!parsedProvider.success) {
        return reply.status(400).send({ error: 'Unsupported provider' })
      }

      const parsedBody = connectIntentSchema.safeParse(request.body || {})
      if (!parsedBody.success) {
        return reply.status(400).send({
          error: 'Invalid connect intent payload',
          details: parsedBody.error.issues,
        })
      }

      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const profile = await integrationSyncProfileService.upsertProfile(
        tenantId,
        userId,
        parsedProvider.data,
        parsedBody.data.profile as any
      )

      const intent = await integrationSyncProfileService.createConnectIntent({
        tenantId,
        userId,
        provider: parsedProvider.data,
        redirectUrl: parsedBody.data.redirect_url || null,
        payload: { profile },
      })

      return reply.send({
        success: true,
        connect_intent_id: intent.id,
        intent,
      })
    }
  )

  fastify.get(
    '/api/integrations/status',
    {
      preHandler: [requireAuth],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = request.user?.id
        const tenantId = request.tenantId || request.user?.tenant_id

        if (!userId || !tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        const query = z.object({ view: z.enum(['labels', 'onboarding']).optional() }).safeParse(request.query)
        if (!query.success) return reply.status(400).send({ error: 'Invalid status view' })
        if (query.data.view === 'onboarding') {
          reply.header('Cache-Control', 'no-store')
          return reply.send({ data: await readIntegrationOnboardingStatus(getDatabase(), { tenantId, userId }) })
        }
        if (query.data.view === 'labels') {
          // Stored labels only: never repair primary accounts, inspect credentials or read sync runs.
          const accounts = await integrationAccountService.getActiveAccounts(tenantId, userId)
          return reply.send({
            integrations: Object.fromEntries(['google', 'microsoft', 'imap', 'telegram'].map(provider => [
              provider, { accounts: accounts.filter(account => account.provider === provider).map(account => ({
                id: account.id, label: account.account_label, email: account.account_email,
                status: account.status,
              })) },
            ])),
          })
        }

        const providerStatuses = await Promise.allSettled([
          integrationAccountService.getProviderStatus(tenantId, userId, 'google'),
          integrationAccountService.getProviderStatus(tenantId, userId, 'microsoft'),
          integrationAccountService.getProviderStatus(tenantId, userId, 'imap'),
          integrationAccountService.getProviderStatus(tenantId, userId, 'telegram'),
        ])
        const rejectedSecrets = await integrationSyncProfileService.rejectedAppSecrets(tenantId)
        const profileResults = await Promise.allSettled([
          integrationSyncProfileService.getProfile(tenantId, userId, 'google'),
          integrationSyncProfileService.getProfile(tenantId, userId, 'microsoft'),
          integrationSyncProfileService.getProfile(tenantId, userId, 'imap'),
        ])

        const fallback: ProviderSyncStatus = {
          connected: false,
          accounts: [],
          calendar_sync_enabled: false,
          contacts_sync_enabled: false,
          email_sync_enabled: false,
          last_calendar_sync: undefined as string | undefined,
          last_contacts_sync: undefined as string | undefined,
          last_email_sync: undefined as string | undefined,
        }

        const [googleResult, microsoftResult, imapResult, telegramResult] = providerStatuses
        const [googleProfileResult, microsoftProfileResult, imapProfileResult] = profileResults
        const google = googleResult.status === 'fulfilled' ? googleResult.value : fallback
        const microsoft = microsoftResult.status === 'fulfilled' ? microsoftResult.value : fallback
        const imap = imapResult.status === 'fulfilled' ? imapResult.value : fallback
        const telegram = telegramResult.status === 'fulfilled' ? telegramResult.value : fallback
        const googleProfile =
          googleProfileResult.status === 'fulfilled'
            ? googleProfileResult.value
            : integrationSyncProfileService.buildDefaultProfile(tenantId, userId, 'google')
        const microsoftProfile =
          microsoftProfileResult.status === 'fulfilled'
            ? microsoftProfileResult.value
            : integrationSyncProfileService.buildDefaultProfile(tenantId, userId, 'microsoft')
        const imapProfile =
          imapProfileResult.status === 'fulfilled'
            ? imapProfileResult.value
            : integrationSyncProfileService.buildDefaultProfile(tenantId, userId, 'imap')
        const googleFutureSyncEnabledCount = google.accounts.filter(
          accountHeartbeatSyncEnabled
        ).length
        const microsoftFutureSyncEnabledCount = microsoft.accounts.filter(
          accountHeartbeatSyncEnabled
        ).length
        const imapFutureSyncEnabledCount = imap.accounts.filter(accountHeartbeatSyncEnabled).length

        if (googleResult.status === 'rejected') {
          fastify.log.error(
            { error: redactSensitiveForLog(googleResult.reason) },
            'Google integration status failed'
          )
        }
        if (microsoftResult.status === 'rejected') {
          fastify.log.error(
            { error: redactSensitiveForLog(microsoftResult.reason) },
            'Microsoft integration status failed'
          )
        }
        if (imapResult.status === 'rejected') {
          fastify.log.error(
            { error: redactSensitiveForLog(imapResult.reason) },
            'IMAP integration status failed'
          )
        }
        if (telegramResult.status === 'rejected') {
          fastify.log.error(
            { error: redactSensitiveForLog(telegramResult.reason) },
            'Telegram integration status failed'
          )
        }

        return reply.send({
          integrations: {
            google: {
              provider: 'google',
              calendarSyncForwardMonths: CALENDAR_SYNC_FORWARD_MONTHS,
              status_access: googleResult.status === 'fulfilled' ? 'available' : 'unavailable',
              connected: google.connected,
              primary_account_id: google.primary_account_id || null,
              primary_account_email: google.primary_account_email || null,
              accountScope: googleProfile.default_account_scope,
              appSecretRejected: rejectedSecrets.includes('google'),
              credentialHealth: google.credentialHealth || null,
              syncEnabled: {
                calendar: google.accounts.some((account) =>
                  accountAutoSyncProducts(account, googleProfile.periodic_sync_products).includes(
                    'calendar'
                  )
                ),
                contacts: google.accounts.some((account) =>
                  accountAutoSyncProducts(account, googleProfile.periodic_sync_products).includes(
                    'contacts'
                  )
                ),
                email: google.accounts.some((account) =>
                  accountAutoSyncProducts(account, googleProfile.periodic_sync_products).includes(
                    'email'
                  )
                ),
              },
              futureSyncEnabledCount: googleFutureSyncEnabledCount,
              lastSyncAt: pickLatestSyncAt(
                google.last_calendar_sync,
                google.last_contacts_sync,
                google.last_email_sync
              ),
              accounts: google.accounts.map((account) => {
                const autoSyncProducts = accountAutoSyncProducts(
                  account,
                  googleProfile.periodic_sync_products
                )
                return {
                  id: account.id,
                  label: account.account_label,
                  email: account.account_email,
                  status: account.status,
                  is_primary: account.is_primary,
                  auto_sync_products: autoSyncProducts,
                  future_sync_enabled: accountHeartbeatSyncEnabled(account),
                  heartbeat_sync_enabled: accountHeartbeatSyncEnabled(account),
                  sync_health: account.sync_health,
                  sync_health_reason: account.sync_health_reason,
                  sync_health_since: account.sync_health_since,
                  effective_sync_enabled: account.effective_sync_enabled,
                active_mail_sync: account.active_mail_sync ?? null,
                mail_import: account.mail_import ?? null,
                  last_delta_sync_at: toIsoTimestamp(account.last_delta_sync_at),
                  last_full_sync_at: toIsoTimestamp(account.last_full_sync_at),
                  processing_attempts: account.processing_attempts,
                  next_sync_at: (account as any).next_sync_at || null,
                  last_error: (account as any).last_heartbeat_error || null,
                  last_heartbeat_error: (account as any).last_heartbeat_error || null,
                  last_calendar_sync: (account as any).last_calendar_sync || null,
                  last_contacts_sync: (account as any).last_contacts_sync || null,
                  last_email_sync: (account as any).last_email_sync || null,
                }
              }),
            },
            microsoft: {
              provider: 'microsoft',
              calendarSyncForwardMonths: CALENDAR_SYNC_FORWARD_MONTHS,
              status_access: microsoftResult.status === 'fulfilled' ? 'available' : 'unavailable',
              connected: microsoft.connected,
              primary_account_id: microsoft.primary_account_id || null,
              primary_account_email: microsoft.primary_account_email || null,
              accountScope: microsoftProfile.default_account_scope,
              appSecretRejected: rejectedSecrets.includes('microsoft'),
              credentialHealth: microsoft.credentialHealth || null,
              syncEnabled: {
                calendar: microsoft.accounts.some((account) =>
                  accountAutoSyncProducts(
                    account,
                    microsoftProfile.periodic_sync_products
                  ).includes('calendar')
                ),
                contacts: microsoft.accounts.some((account) =>
                  accountAutoSyncProducts(
                    account,
                    microsoftProfile.periodic_sync_products
                  ).includes('contacts')
                ),
                email: microsoft.accounts.some((account) =>
                  accountAutoSyncProducts(
                    account,
                    microsoftProfile.periodic_sync_products
                  ).includes('email')
                ),
              },
              futureSyncEnabledCount: microsoftFutureSyncEnabledCount,
              lastSyncAt: pickLatestSyncAt(
                microsoft.last_calendar_sync,
                microsoft.last_contacts_sync,
                microsoft.last_email_sync
              ),
              accounts: microsoft.accounts.map((account) => {
                const autoSyncProducts = accountAutoSyncProducts(
                  account,
                  microsoftProfile.periodic_sync_products
                )
                return {
                  id: account.id,
                  label: account.account_label,
                  email: account.account_email,
                  status: account.status,
                  is_primary: account.is_primary,
                  auto_sync_products: autoSyncProducts,
                  future_sync_enabled: accountHeartbeatSyncEnabled(account),
                  heartbeat_sync_enabled: accountHeartbeatSyncEnabled(account),
                  sync_health: account.sync_health,
                  sync_health_reason: account.sync_health_reason,
                  sync_health_since: account.sync_health_since,
                  effective_sync_enabled: account.effective_sync_enabled,
                active_mail_sync: account.active_mail_sync ?? null,
                mail_import: account.mail_import ?? null,
                  last_delta_sync_at: toIsoTimestamp(account.last_delta_sync_at),
                  last_full_sync_at: toIsoTimestamp(account.last_full_sync_at),
                  processing_attempts: account.processing_attempts,
                  next_sync_at: (account as any).next_sync_at || null,
                  last_error: (account as any).last_heartbeat_error || null,
                  last_heartbeat_error: (account as any).last_heartbeat_error || null,
                  last_calendar_sync: (account as any).last_calendar_sync || null,
                  last_contacts_sync: (account as any).last_contacts_sync || null,
                  last_email_sync: (account as any).last_email_sync || null,
                }
              }),
            },
            imap: {
              provider: 'imap',
              status_access: imapResult.status === 'fulfilled' ? 'available' : 'unavailable',
              connected: imap.connected,
              primary_account_id: imap.primary_account_id || null,
              primary_account_email: imap.primary_account_email || null,
              accountScope: imapProfile.default_account_scope,
              credentialHealth: imap.credentialHealth || null,
              syncEnabled: {
                calendar: false,
                contacts: false,
                email: imapFutureSyncEnabledCount > 0,
              },
              futureSyncEnabledCount: imapFutureSyncEnabledCount,
              lastSyncAt: pickLatestSyncAt(imap.last_email_sync),
              accounts: imap.accounts.map((account) => ({
                id: account.id,
                label: account.account_label,
                email: account.account_email,
                status: account.status,
                is_primary: account.is_primary,
                host: (account as any).imap_host || null,
                port: (account as any).imap_port || null,
                secure: (account as any).imap_secure ?? null,
                username: (account as any).imap_username || null,
                mail_import_preferences: account.capabilities?.mail_import_preferences || imapProfile.email_preferences,
                folder_count: (account as any).folder_count || 0,
                mail_folders: account.mail_folders || [],
                future_sync_enabled: accountHeartbeatSyncEnabled(account),
                heartbeat_sync_enabled: accountHeartbeatSyncEnabled(account),
                sync_health: account.sync_health,
                sync_health_reason: account.sync_health_reason,
                sync_health_since: account.sync_health_since,
                effective_sync_enabled: account.effective_sync_enabled,
                active_mail_sync: account.active_mail_sync ?? null,
                mail_import: account.mail_import ?? null,
                last_delta_sync_at: toIsoTimestamp(account.last_delta_sync_at),
                last_full_sync_at: toIsoTimestamp(account.last_full_sync_at),
                processing_attempts: account.processing_attempts,
                next_sync_at: (account as any).next_sync_at || null,
                last_heartbeat_error: (account as any).last_heartbeat_error || null,
                last_error: (account as any).last_heartbeat_error || null,
                last_mail_sync: (account as any).last_mail_sync || null,
              })),
            },
            telegram: {
              provider: 'telegram',
              status_access: telegramResult.status === 'fulfilled' ? 'available' : 'unavailable',
              connected: telegram.connected,
              accountScope: null,
              credentialHealth: null,
              syncEnabled: {
                calendar: false,
                contacts: false,
                email: false,
              },
              lastSyncAt: undefined,
              accounts: telegram.accounts.map((account) => ({
                id: account.id,
                label: account.account_label,
                email: account.account_email,
                status: account.status,
              })),
            },
          },
        })
      } catch (error: any) {
        fastify.log.error(
          { error: redactSensitiveForLog(error) },
          'Failed to fetch integration status'
        )
        return reply.status(500).send({
          error: redactSensitiveErrorMessage(error) || 'Failed to fetch integration status',
        })
      }
    }
  )

  fastify.get(
    '/api/integrations/imports/overview',
    {
      preHandler: [requireAuth],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const parsedQuery = importOverviewQuerySchema.safeParse(request.query)
      if (!parsedQuery.success) {
        return reply.status(400).send({
          error: 'Invalid query parameters',
          details: parsedQuery.error.issues,
        })
      }

      const db = getDatabase()
      const limit = parsedQuery.data.limit
      const cacheKey = `${tenantId}:${userId}:${limit}`
      const cached = importOverviewCache.get(cacheKey)
      const now = Date.now()
      if (cached?.payload && cached.expiresAt > now) {
        return reply.send(cached.payload)
      }
      if (cached?.inflight) {
        try {
          const payload = await cached.inflight
          return reply.send(payload)
        } catch {
          importOverviewCache.delete(cacheKey)
        }
      }

      const buildOverviewPayload = async (): Promise<ImportOverviewPayload> => {
        const runResult = await sql<ImportOverviewRunRow>`
          WITH selected_runs AS (
            SELECT
              sr.id,
              sr.integration_account_id,
              ia.provider,
              ia.account_label,
              ia.account_email,
              sr.product,
              sr.mode,
              sr.status,
              sr.counters,
              sr.error,
              sr.request_profile,
              sr.started_at,
              sr.finished_at
            FROM sync_run sr
            LEFT JOIN integration_account ia ON ia.id = sr.integration_account_id
            WHERE sr.tenant_id::text = ${tenantId}
              AND sr.user_id::text = ${userId}
            ORDER BY sr.started_at DESC
            LIMIT ${limit}
          ),
          sync_item_counts AS (
            SELECT
              si.sync_run_id,
              COUNT(*)::bigint AS sync_item_count,
              COUNT(*) FILTER (WHERE si.action = 'error')::bigint AS sync_item_error_count
            FROM sync_item si
            INNER JOIN selected_runs sr ON sr.id = si.sync_run_id
            GROUP BY si.sync_run_id
          )
          SELECT
            sr.id::text AS id,
            sr.integration_account_id::text AS integration_account_id,
            sr.provider::text AS source_provider,
            sr.account_label,
            sr.account_email,
            sr.product::text AS product,
            sr.mode::text AS mode,
            sr.status,
            sr.counters,
            sr.error,
            sr.request_profile,
            sr.started_at,
            sr.finished_at,
            COALESCE(sic.sync_item_count, 0::bigint) AS sync_item_count,
            COALESCE(sic.sync_item_error_count, 0::bigint) AS sync_item_error_count
          FROM selected_runs sr
          LEFT JOIN sync_item_counts sic ON sic.sync_run_id = sr.id
          ORDER BY sr.started_at DESC
        `.execute(db)

        const accountResult = await sql<ImportOverviewAccountRow>`
          WITH active_accounts AS (
            SELECT
              ia.id,
              ia.provider,
              ia.account_label,
              ia.account_email,
              ia.status
            FROM integration_account ia
            WHERE ia.tenant_id::text = ${tenantId}
              AND ia.user_id::text = ${userId}
              AND ia.status = 'active'
          ),
          message_counts AS (${emailImportMessageCountsSql(tenantId,userId)}),
          attachment_counts AS (
            SELECT
              ea.source_account_id,
              COUNT(*)::bigint AS email_attachments_count,
              COUNT(*) FILTER (WHERE ea.dam_ingest_status = 'pending')::bigint AS email_attachments_pending_count,
              COUNT(*) FILTER (WHERE ea.dam_ingest_status = 'ingesting')::bigint AS email_attachments_ingesting_count,
              COUNT(*) FILTER (WHERE ea.dam_ingest_status = 'ready')::bigint AS email_attachments_ready_count,
              COUNT(*) FILTER (WHERE ea.dam_ingest_status = 'failed')::bigint AS email_attachments_failed_count,
              COUNT(*) FILTER (WHERE ea.dam_ingest_status = 'skipped')::bigint AS email_attachments_skipped_count
            FROM email_attachment ea
            INNER JOIN active_accounts aa ON aa.id = ea.source_account_id
            WHERE ea.tenant_id::text = ${tenantId}
              AND ea.user_id::text = ${userId}
              AND ea.deleted_at IS NULL
            GROUP BY ea.source_account_id
          ),
          mail_lane_counts AS (${emailImportLaneCountsSql(tenantId,userId)}),
          asset_job_counts AS (
            SELECT
              aset.source_account_id,
              COUNT(*) FILTER (WHERE apj.status = 'pending')::bigint AS asset_extract_pending_count,
              COUNT(*) FILTER (WHERE apj.status = 'running')::bigint AS asset_extract_running_count,
              COUNT(*) FILTER (WHERE apj.status IN ('failed', 'dead_letter'))::bigint AS asset_extract_failed_count,
              COUNT(*) FILTER (WHERE apj.status = 'completed')::bigint AS asset_extract_completed_count
            FROM (
              SELECT tenant_id, asset_id, status FROM asset_processing_jobs
              UNION ALL
              SELECT tenant_id, asset_id, status FROM asset_processing_jobs_archive
            ) apj
            INNER JOIN asset_sources aset ON aset.asset_id = apj.asset_id
            INNER JOIN active_accounts aa ON aa.id = aset.source_account_id
            WHERE apj.tenant_id::text = ${tenantId}
            GROUP BY aset.source_account_id
          ),
          latest_mail_runs AS (
            SELECT DISTINCT ON (aa.id)
              aa.id AS integration_account_id,
              sr.id::text AS latest_mail_run_id,
              sr.counters AS latest_mail_run_counters,
              sr.error AS latest_mail_run_error,
              sr.request_profile ->> 'mail_import_job_id' AS latest_mail_import_job_id,
              sr.started_at AS latest_mail_run_started_at,
              sr.finished_at AS latest_mail_run_finished_at,
              sr.status AS latest_mail_run_status
            FROM sync_run sr
            INNER JOIN active_accounts aa ON aa.id = sr.integration_account_id
              OR (aa.provider = 'mail_import'
                AND sr.counters -> 'account_ids' @> jsonb_build_array(aa.id::text))
            WHERE sr.tenant_id::text = ${tenantId}
              AND sr.user_id::text = ${userId}
              AND sr.product = 'mail'
            ORDER BY aa.id, sr.started_at DESC
          )
          SELECT
            aa.id::text AS id,
            aa.provider::text AS provider,
            aa.account_label,
            aa.account_email,
            aa.status,
            COALESCE(mc.email_messages_count, 0::bigint) AS email_messages_count,
            COALESCE(ac.email_attachments_count, 0::bigint) AS email_attachments_count,
            COALESCE(ac.email_attachments_pending_count, 0::bigint) AS email_attachments_pending_count,
            COALESCE(ac.email_attachments_ingesting_count, 0::bigint) AS email_attachments_ingesting_count,
            COALESCE(ac.email_attachments_ready_count, 0::bigint) AS email_attachments_ready_count,
            COALESCE(ac.email_attachments_failed_count, 0::bigint) AS email_attachments_failed_count,
            COALESCE(ac.email_attachments_skipped_count, 0::bigint) AS email_attachments_skipped_count,
            COALESCE(mlc.spam_pending_count, 0::bigint) AS spam_pending_count,
            COALESCE(mlc.spam_processing_count, 0::bigint) AS spam_processing_count,
            COALESCE(mlc.spam_failed_count, 0::bigint) AS spam_failed_count,
            COALESCE(mlc.spam_completed_count, 0::bigint) AS spam_completed_count,
            COALESCE(mlc.spam_stale_count, 0::bigint) AS spam_stale_count,
            COALESCE(mlc.gate_pending_count, 0::bigint) AS gate_pending_count,
            COALESCE(mlc.gate_processing_count, 0::bigint) AS gate_processing_count,
            COALESCE(mlc.gate_failed_count, 0::bigint) AS gate_failed_count,
            COALESCE(mlc.gate_completed_count, 0::bigint) AS gate_completed_count,
            COALESCE(mlc.gate_stale_count, 0::bigint) AS gate_stale_count,
            COALESCE(mlc.enrich_pending_count, 0::bigint) AS enrich_pending_count,
            COALESCE(mlc.enrich_processing_count, 0::bigint) AS enrich_processing_count,
            COALESCE(mlc.enrich_failed_count, 0::bigint) AS enrich_failed_count,
            COALESCE(mlc.enrich_completed_count, 0::bigint) AS enrich_completed_count,
            COALESCE(mlc.enrich_stale_count, 0::bigint) AS enrich_stale_count,
            COALESCE(mlc.feed_pending_count, 0::bigint) AS feed_pending_count,
            COALESCE(mlc.feed_processing_count, 0::bigint) AS feed_processing_count,
            COALESCE(mlc.feed_failed_count, 0::bigint) AS feed_failed_count,
            COALESCE(mlc.feed_completed_count, 0::bigint) AS feed_completed_count,
            COALESCE(mlc.feed_stale_count, 0::bigint) AS feed_stale_count,
            COALESCE(ajc.asset_extract_pending_count, 0::bigint) AS asset_extract_pending_count,
            COALESCE(ajc.asset_extract_running_count, 0::bigint) AS asset_extract_running_count,
            COALESCE(ajc.asset_extract_failed_count, 0::bigint) AS asset_extract_failed_count,
            COALESCE(ajc.asset_extract_completed_count, 0::bigint) AS asset_extract_completed_count,
            lmr.latest_mail_run_id,
            lmr.latest_mail_run_counters,
            lmr.latest_mail_run_error,
            lmr.latest_mail_import_job_id,
            lmr.latest_mail_run_started_at,
            lmr.latest_mail_run_finished_at,
            lmr.latest_mail_run_status
          FROM active_accounts aa
          LEFT JOIN message_counts mc ON mc.source_account_id = aa.id
          LEFT JOIN attachment_counts ac ON ac.source_account_id = aa.id
          LEFT JOIN mail_lane_counts mlc ON mlc.source_account_id = aa.id
          LEFT JOIN asset_job_counts ajc ON ajc.source_account_id = aa.id
          LEFT JOIN latest_mail_runs lmr ON lmr.integration_account_id = aa.id
          ORDER BY aa.provider ASC, aa.account_email ASC NULLS LAST, aa.account_label ASC
        `.execute(db)

        let workerFresh = false
        try {
          const workerResult = await sql<RuntimeWorkerFreshInput>`
            SELECT status::text AS status, last_seen_at
            FROM runtime_instance_heartbeat
            WHERE runtime_role = 'core_worker'
            ORDER BY last_seen_at DESC
            LIMIT 1
          `.execute(db)
          workerFresh = isRuntimeWorkerFresh(workerResult.rows[0] ?? null)
        } catch (error: any) {
          request.log.warn(
            { error: redactSensitiveForLog(error) },
            'Import overview could not read runtime worker heartbeat'
          )
        }

        const activeRunKeys = new Set(
          runResult.rows
            .filter((row) => runStatus(row) === 'running')
            .map(
              (row) => `${row.source_provider || ''}:${row.product}:${row.integration_account_id}`
            )
        )
        const accountProductStatuses = new Map<string, ImportProductStatusSummary>()
        for (const row of accountResult.rows) {
          const accountName = row.account_email || row.account_label || row.id
          const phaseSummaries = mailReadinessPhases(row)
          const status = normalizeImportRunLifecycleStatus(
            row.latest_mail_run_status,
            row.latest_mail_run_finished_at
          )
          accountProductStatuses.set(
            row.id,
            buildImportProductStatus({
              status,
              product: 'mail',
              accountName,
              phaseSummaries,
              workerFresh,
            })
          )
        }
        const normalizedRuns = runResult.rows.map((row) =>
          normalizeOverviewRun(
            row,
            activeRunKeys,
            row.product === 'mail'
              ? accountProductStatuses.get(row.integration_account_id)
              : undefined
          )
        )
        const activeRuns = normalizedRuns.filter((row) => row.status === 'running')
        const readRunKey = (run: Record<string, unknown>): string =>
          [
            typeof run.provider === 'string' ? run.provider : '',
            typeof run.product === 'string' ? run.product : '',
            typeof run.account_id === 'string' ? run.account_id : '',
          ].join(':')
        const runStartedMs = (run: Record<string, unknown>): number => {
          const startedAt = typeof run.started_at === 'string' ? run.started_at : ''
          const parsed = Date.parse(startedAt)
          return Number.isFinite(parsed) ? parsed : 0
        }
        const recoverableRuns = normalizedRuns.filter((row) => {
          if (row.can_continue !== true) return false
          const rowKey = readRunKey(row)
          const rowStarted = runStartedMs(row)
          const supersededBySuccess = normalizedRuns.some(
            (candidate) =>
              candidate !== row &&
              candidate.status === 'success' &&
              readRunKey(candidate) === rowKey &&
              runStartedMs(candidate) > rowStarted
          )
          return !supersededBySuccess
        })

        return {
          generated_at: new Date().toISOString(),
          tenant_id: tenantId,
          user_id: userId,
          active_runs: activeRuns,
          latest_runs: normalizedRuns.slice(0, 15),
          recoverable_runs: recoverableRuns,
          account_summaries: accountResult.rows.map((row) => {
            const productStatus = accountProductStatuses.get(row.id)
            return {
              id: row.id,
              provider: row.provider,
              provider_label: displayProvider(row.provider),
              account_label: row.account_label,
              account_email: row.account_email,
              account_name: row.account_email || row.account_label || row.id,
              status: row.status,
              email_messages: toNumber(row.email_messages_count),
              email_attachments: toNumber(row.email_attachments_count),
              attachments: {
                pending: toNumber(row.email_attachments_pending_count),
                ingesting: toNumber(row.email_attachments_ingesting_count),
                ready: toNumber(row.email_attachments_ready_count),
                failed: toNumber(row.email_attachments_failed_count),
                skipped: toNumber(row.email_attachments_skipped_count),
              },
              latest_mail_run: {
                id: row.latest_mail_run_id,
                counters: isRecord(row.latest_mail_run_counters) ? row.latest_mail_run_counters : {},
                error: row.latest_mail_run_error,
                mail_import_job_id: row.latest_mail_import_job_id,
                status: row.latest_mail_run_status,
                started_at: toIsoTimestamp(row.latest_mail_run_started_at),
                finished_at: toIsoTimestamp(row.latest_mail_run_finished_at),
              },
              ...(productStatus || {}),
            }
          }),
        }
      }

      const inflight = buildOverviewPayload()
      importOverviewCache.set(cacheKey, { expiresAt: 0, inflight })

      try {
        const payload = await inflight
        importOverviewCache.set(cacheKey, {
          expiresAt: Date.now() + IMPORT_OVERVIEW_CACHE_TTL_MS,
          payload,
        })
        return reply.send(payload)
      } catch (error: any) {
        if (importOverviewCache.get(cacheKey)?.inflight === inflight) {
          importOverviewCache.delete(cacheKey)
        }
        request.log.error(
          { error: redactSensitiveForLog(error) },
          'Failed to build import overview'
        )
        return reply.status(500).send({
          error: redactSensitiveErrorMessage(error) || 'Failed to build import overview',
        })
      }
    }
  )

  fastify.get(
    '/api/integrations/visibility',
    {
      preHandler: [requireAuth],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const parsedQuery = visibilityQuerySchema.safeParse(request.query)
      if (!parsedQuery.success) {
        return reply.status(400).send({
          error: 'Invalid query parameters',
          details: parsedQuery.error.issues,
        })
      }
      const query = parsedQuery.data
      const db = getDatabase()
      const cacheKey = `${tenantId}:${userId}:${query.limit}:${query.email_after ?? ""}:${query.attachment_after ?? ""}`
      const cached = integrationVisibilityCache.get(cacheKey)
      const now = Date.now()
      if (cached && cached.expiresAt > now) {
        return reply.send(cached.payload)
      }
      if (integrationVisibilityBusy) {
        return reply.send(
          cached?.payload ||
            minimalIntegrationVisibilityPayload(
              tenantId,
              userId,
              'Integration visibility is temporarily deferred while a heavier snapshot is already running.'
            )
        )
      }
      integrationVisibilityBusy = true

      try {
        const tableCandidates = [
          'integration_account',
          'external_contact',
          'calendar_event',
          'calendar_attendee',
          'email_thread',
          'email_message',
          'email_attachment',
          'sync_run',
          'sync_item',
        ]

        const runErrors: Array<{ target: string; message: string }> = []

        const runSafe = async <T>(
          target: string,
          fallback: T,
          task: () => Promise<T>
        ): Promise<T> => {
          try {
            return await task()
          } catch (error) {
            const message = redactSensitiveErrorMessage(error)
            runErrors.push({ target, message })
            request.log.error(
              { error: redactSensitiveForLog(error), target },
              'Integration visibility query failed'
            )
            return fallback
          }
        }

        const existingTables = await runSafe<Set<string>>(
          'information_schema.tables',
          new Set<string>(),
          async () => {
            const result = await sql<TableExistenceRow>`
            SELECT table_name
            FROM information_schema.tables
            WHERE table_schema = 'public'
              AND table_name IN (${sql.join(tableCandidates.map((tableName) => sql`${tableName}`))})
          `.execute(db)
            return new Set(result.rows.map((row) => row.table_name))
          }
        )

        const hasTable = (name: string) => existingTables.has(name)

        const accounts = hasTable('integration_account')
          ? await runSafe<IntegrationAccountRow[]>('integration_account', [], async () => {
              const result = await sql<IntegrationAccountRow>`
              SELECT
                ia.id::text AS id,
                ia.provider::text AS provider,
                ia.account_email,
                ia.account_label,
                ia.provider_account_id,
                ia.status,
                ia.enabled_products,
                ia.last_full_sync_at,
                ia.last_delta_sync_at,
                ia.created_at,
                ia.updated_at
              FROM integration_account ia
              WHERE ia.tenant_id::text = ${tenantId}
                AND ia.user_id::text = ${userId}
              ORDER BY ia.provider ASC, ia.account_email ASC NULLS LAST, ia.account_label ASC
            `.execute(db)
              return result.rows
            })
          : []

        const accountStats = hasTable('integration_account')
          ? await runSafe<AccountStatsRow[]>('integration_account.stats', [], async () => {
              const result = await sql<AccountStatsRow>`
              SELECT
                ia.id::text AS account_id,
                ${
                  hasTable('external_contact')
                    ? sql`(
                        SELECT COUNT(*)::bigint
                        FROM external_contact ec
                        WHERE ec.tenant_id::text = ${tenantId}
                          AND ec.user_id::text = ${userId}
                          AND ec.source_account_id = ia.id
                          AND ec.deleted_at IS NULL
                      )`
                    : sql`0::bigint`
                } AS contacts_count,
                ${
                  hasTable('calendar_event')
                    ? sql`(
                        SELECT COUNT(*)::bigint
                        FROM calendar_event ce
                        WHERE ce.tenant_id::text = ${tenantId}
                          AND ce.user_id::text = ${userId}
                          AND ce.source_account_id = ia.id
                          AND ce.deleted_at IS NULL
                      )`
                    : sql`0::bigint`
                } AS calendar_events_count,
                ${
                  hasTable('calendar_event') && hasTable('calendar_attendee')
                    ? sql`(
                        SELECT COUNT(*)::bigint
                        FROM calendar_attendee ca
                        JOIN calendar_event ce ON ce.id = ca.calendar_event_id
                        WHERE ce.tenant_id::text = ${tenantId}
                          AND ce.user_id::text = ${userId}
                          AND ce.source_account_id = ia.id
                          AND ce.deleted_at IS NULL
                      )`
                    : sql`0::bigint`
                } AS calendar_attendees_count,
                ${
                  hasTable('email_thread')
                    ? sql`(
                        SELECT COUNT(*)::bigint
                        FROM email_thread et
                        WHERE et.tenant_id::text = ${tenantId}
                          AND et.user_id::text = ${userId}
                          AND et.source_account_id = ia.id
                          AND et.deleted_at IS NULL
                      )`
                    : sql`0::bigint`
                } AS email_threads_count,
                ${
                  hasTable('email_message')
                    ? integrationAccountEmailCountSql(tenantId,userId)
                    : sql`0::bigint`
                } AS email_messages_count,
                ${
                  hasTable('email_attachment')
                    ? sql`(
                        SELECT COUNT(*)::bigint
                        FROM email_attachment ea
                        WHERE ea.tenant_id::text = ${tenantId}
                          AND ea.user_id::text = ${userId}
                          AND ea.source_account_id = ia.id
                          AND ea.deleted_at IS NULL
                      )`
                    : sql`0::bigint`
                } AS email_attachments_count,
                ${
                  hasTable('sync_run')
                    ? sql`(
                        SELECT COUNT(*)::bigint
                        FROM sync_run sr
                        WHERE sr.tenant_id::text = ${tenantId}
                          AND sr.user_id::text = ${userId}
                          AND sr.integration_account_id = ia.id
                      )`
                    : sql`0::bigint`
                } AS sync_runs_count,
                ${
                  hasTable('sync_run') && hasTable('sync_item')
                    ? sql`(
                        SELECT COUNT(*)::bigint
                        FROM sync_item si
                        JOIN sync_run sr ON sr.id = si.sync_run_id
                        WHERE sr.tenant_id::text = ${tenantId}
                          AND sr.user_id::text = ${userId}
                          AND sr.integration_account_id = ia.id
                          AND si.action = 'error'
                      )`
                    : sql`0::bigint`
                } AS sync_item_errors_count,
                ${
                  hasTable('sync_run')
                    ? sql`(
                        SELECT MAX(sr.started_at)
                        FROM sync_run sr
                        WHERE sr.tenant_id::text = ${tenantId}
                          AND sr.user_id::text = ${userId}
                          AND sr.integration_account_id = ia.id
                      )`
                    : sql`NULL::timestamptz`
                } AS last_sync_started_at,
                ${
                  hasTable('sync_run')
                    ? sql`(
                        SELECT MAX(sr.finished_at)
                        FROM sync_run sr
                        WHERE sr.tenant_id::text = ${tenantId}
                          AND sr.user_id::text = ${userId}
                          AND sr.integration_account_id = ia.id
                      )`
                    : sql`NULL::timestamptz`
                } AS last_sync_finished_at
              FROM integration_account ia
              WHERE ia.tenant_id::text = ${tenantId}
                AND ia.user_id::text = ${userId}
            `.execute(db)
              return result.rows
            })
          : []

        const statsByAccount = new Map(accountStats.map((entry) => [entry.account_id, entry]))

        const accountsWithStats = accounts.map((account) => {
          const stats = statsByAccount.get(account.id)
          return {
            id: account.id,
            provider: account.provider,
            email: account.account_email,
            label: account.account_label,
            provider_account_id: account.provider_account_id,
            status: account.status,
            enabled_products: account.enabled_products || {},
            last_full_sync_at: toIsoTimestamp(account.last_full_sync_at),
            last_delta_sync_at: toIsoTimestamp(account.last_delta_sync_at),
            last_sync_started_at: toIsoTimestamp(stats?.last_sync_started_at ?? null),
            last_sync_finished_at: toIsoTimestamp(stats?.last_sync_finished_at ?? null),
            counts: {
              contacts: toNumber(stats?.contacts_count ?? 0),
              calendar_events: toNumber(stats?.calendar_events_count ?? 0),
              calendar_attendees: toNumber(stats?.calendar_attendees_count ?? 0),
              email_threads: toNumber(stats?.email_threads_count ?? 0),
              email_messages: toNumber(stats?.email_messages_count ?? 0),
              email_attachments: toNumber(stats?.email_attachments_count ?? 0),
              sync_runs: toNumber(stats?.sync_runs_count ?? 0),
              sync_item_errors: toNumber(stats?.sync_item_errors_count ?? 0),
            },
            created_at: toIsoTimestamp(account.created_at),
            updated_at: toIsoTimestamp(account.updated_at),
          }
        })

        const providerMap = new Map<
          string,
          {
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
          }
        >()

        for (const account of accountsWithStats) {
          const current = providerMap.get(account.provider) || {
            provider: account.provider,
            accounts_count: 0,
            contacts: 0,
            calendar_events: 0,
            calendar_attendees: 0,
            email_threads: 0,
            email_messages: 0,
            email_attachments: 0,
            sync_runs: 0,
            sync_item_errors: 0,
          }

          current.accounts_count += 1
          current.contacts += account.counts.contacts
          current.calendar_events += account.counts.calendar_events
          current.calendar_attendees += account.counts.calendar_attendees
          current.email_threads += account.counts.email_threads
          current.email_messages += account.counts.email_messages
          current.email_attachments += account.counts.email_attachments
          current.sync_runs += account.counts.sync_runs
          current.sync_item_errors += account.counts.sync_item_errors
          providerMap.set(account.provider, current)
        }

        const recentContacts = hasTable('external_contact')
          ? await runSafe<RecentContactRow[]>('external_contact.recent', [], async () => {
              const result = await sql<RecentContactRow>`
              SELECT
                ec.id::text AS id,
                ec.source_provider::text AS source_provider,
                ec.source_account_id::text AS source_account_id,
                ia.account_label,
                ia.account_email,
                ec.display_name,
                ec.org_name,
                ec.job_title,
                ec.emails,
                ec.phones,
                ec.sync_state::text AS sync_state,
                ec.ingested_at,
                ec.updated_at
              FROM external_contact ec
              LEFT JOIN integration_account ia ON ia.id = ec.source_account_id
              WHERE ec.tenant_id::text = ${tenantId}
                AND ec.user_id::text = ${userId}
                AND ec.deleted_at IS NULL
              ORDER BY COALESCE(ec.ingested_at, ec.updated_at) DESC
              LIMIT ${query.limit}
            `.execute(db)
              return result.rows
            })
          : []

        const recentCalendarEvents = hasTable('calendar_event')
          ? await runSafe<RecentCalendarEventRow[]>('calendar_event.recent', [], async () => {
              const result = await sql<RecentCalendarEventRow>`
              SELECT
                ce.id::text AS id,
                ce.source_provider::text AS source_provider,
                ce.source_account_id::text AS source_account_id,
                ia.account_label,
                ia.account_email,
                ce.title,
                ce.location,
                ce.is_all_day,
                ce.start_time,
                ce.end_time,
                ce.start_date,
                ce.end_date,
                ce.status::text AS status,
                ce.visibility::text AS visibility,
                ce.sync_state::text AS sync_state,
                ${
                  hasTable('calendar_attendee')
                    ? sql`(
                        SELECT COUNT(*)::bigint
                        FROM calendar_attendee ca
                        WHERE ca.calendar_event_id = ce.id
                      )`
                    : sql`0::bigint`
                } AS attendee_count,
                ${
                  hasTable('calendar_attendee')
                    ? sql`COALESCE(
                        (
                          SELECT jsonb_agg(
                            jsonb_build_object(
                              'name', ca.name,
                              'email', ca.email,
                              'role', ca.role,
                              'response_status', ca.response_status,
                              'is_organizer', ca.is_organizer,
                              'is_self', ca.is_self
                            )
                          )
                          FROM calendar_attendee ca
                          WHERE ca.calendar_event_id = ce.id
                        ),
                        '[]'::jsonb
                      )`
                    : sql`'[]'::jsonb`
                } AS attendees,
                ce.ingested_at
              FROM calendar_event ce
              LEFT JOIN integration_account ia ON ia.id = ce.source_account_id
              WHERE ce.tenant_id::text = ${tenantId}
                AND ce.user_id::text = ${userId}
                AND ce.deleted_at IS NULL
              ORDER BY COALESCE(ce.start_time, ce.start_date::timestamptz, ce.ingested_at) DESC
              LIMIT ${query.limit}
            `.execute(db)
              return result.rows
            })
          : []

        let recentEmailsNext: string | null = null
        let recentAttachmentsNext: string | null = null
        const recentEmails = hasTable('email_message')
          ? await runSafe<RecentEmailRow[]>('email_message.recent', [], async () => {
              const page = await listIntegrationRecentEmailsPage(heartbeatEmailScope(tenantId, db), userId, query.limit, hasTable('email_attachment'), query.email_after)
              recentEmailsNext = page.next
              return page.rows
            })
          : []

        const recentAttachments = hasTable('email_attachment')
          ? await runSafe<RecentAttachmentRow[]>('email_attachment.recent', [], async () => {
              const page = await listIntegrationRecentAttachmentsPage(heartbeatEmailScope(tenantId, db), userId, query.limit, hasTable('email_attachment'), query.attachment_after)
              recentAttachmentsNext = page.next
              return page.rows
            })
          : []

        const recentSyncRuns = hasTable('sync_run')
          ? await runSafe<RecentSyncRunRow[]>('sync_run.recent', [], async () => {
              const result = await sql<RecentSyncRunRow>`
              SELECT
                sr.id::text AS id,
                sr.integration_account_id::text AS integration_account_id,
                ia.provider::text AS source_provider,
                ia.account_label,
                ia.account_email,
                ia.capabilities AS account_capabilities,
                sr.product::text AS product,
                sr.mode::text AS mode,
                sr.status,
                sr.counters,
                sr.error,
                sr.request_profile,
                sr.started_at,
                sr.finished_at,
                ${
                  hasTable('sync_item')
                    ? sql`(
                        SELECT COUNT(*)::bigint
                        FROM sync_item si
                        WHERE si.sync_run_id = sr.id
                      )`
                    : sql`0::bigint`
                } AS sync_item_count,
                ${
                  hasTable('sync_item')
                    ? sql`(
                        SELECT COUNT(*)::bigint
                        FROM sync_item si
                        WHERE si.sync_run_id = sr.id
                          AND si.action = 'error'
                      )`
                    : sql`0::bigint`
                } AS sync_item_error_count
              FROM sync_run sr
              LEFT JOIN integration_account ia ON ia.id = sr.integration_account_id
              WHERE sr.tenant_id::text = ${tenantId}
                AND sr.user_id::text = ${userId}
              ORDER BY sr.started_at DESC
              LIMIT ${query.limit}
            `.execute(db)
              return result.rows
            })
          : []

        const recentSyncItemErrors =
          hasTable('sync_run') && hasTable('sync_item')
            ? await runSafe<RecentSyncItemErrorRow[]>('sync_item.errors', [], async () => {
                const result = await sql<RecentSyncItemErrorRow>`
              SELECT
                si.id::text AS id,
                sr.id::text AS sync_run_id,
                sr.integration_account_id::text AS integration_account_id,
                ia.provider::text AS source_provider,
                ia.account_label,
                ia.account_email,
                sr.product::text AS product,
                si.entity_type,
                si.source_object_id,
                si.action,
                si.error,
                si.created_at
              FROM sync_item si
              JOIN sync_run sr ON sr.id = si.sync_run_id
              LEFT JOIN integration_account ia ON ia.id = sr.integration_account_id
              WHERE sr.tenant_id::text = ${tenantId}
                AND sr.user_id::text = ${userId}
                AND si.action = 'error'
              ORDER BY si.created_at DESC
              LIMIT ${query.limit}
            `.execute(db)
                return result.rows
              })
            : []

        const totals = accountsWithStats.reduce(
          (acc, account) => {
            acc.accounts += 1
            acc.contacts += account.counts.contacts
            acc.calendar_events += account.counts.calendar_events
            acc.calendar_attendees += account.counts.calendar_attendees
            acc.email_threads += account.counts.email_threads
            acc.email_messages += account.counts.email_messages
            acc.email_attachments += account.counts.email_attachments
            acc.sync_runs += account.counts.sync_runs
            acc.sync_item_errors += account.counts.sync_item_errors
            return acc
          },
          {
            accounts: 0,
            contacts: 0,
            calendar_events: 0,
            calendar_attendees: 0,
            email_threads: 0,
            email_messages: 0,
            email_attachments: 0,
            sync_runs: 0,
            sync_item_errors: 0,
          }
        )

        const missingTables = tableCandidates.filter((name) => !hasTable(name))

        const payload = {
          generated_at: new Date().toISOString(),
          tenant_id: tenantId,
          user_id: userId,
          tables: {
            required: tableCandidates,
            available: tableCandidates.filter((name) => hasTable(name)),
            missing: missingTables,
          },
          totals,
          providers: Array.from(providerMap.values()).sort((a, b) =>
            a.provider.localeCompare(b.provider)
          ),
          accounts: accountsWithStats,
          recent: {
            emails_next: recentEmailsNext,
            attachments_next: recentAttachmentsNext,
            contacts: recentContacts.map((row) => ({
              ...row,
              ingested_at: toIsoTimestamp(row.ingested_at),
              updated_at: toIsoTimestamp(row.updated_at),
            })),
            calendar_events: recentCalendarEvents.map((row) => ({
              ...row,
              attendee_count: toNumber(row.attendee_count),
              start_time: toIsoTimestamp(row.start_time),
              end_time: toIsoTimestamp(row.end_time),
              ingested_at: toIsoTimestamp(row.ingested_at),
            })),
            emails: recentEmails.map((row) => ({
              ...row,
              attachment_count: toNumber(row.attachment_count),
              sent_at: toIsoTimestamp(row.sent_at),
              received_at: toIsoTimestamp(row.received_at),
            })),
            attachments: recentAttachments.map((row) => ({
              ...row,
              size_bytes: toNumber(row.size_bytes),
              created_at: toIsoTimestamp(row.created_at),
              ingested_at: toIsoTimestamp(row.ingested_at),
            })),
            sync_runs: recentSyncRuns.map((row) => {
              const safeRow = { ...row }
              delete safeRow.account_capabilities
              return {
                ...safeRow,
                counters: enrichedImapRunCounters(row),
                sync_item_count: toNumber(row.sync_item_count),
                sync_item_error_count: toNumber(row.sync_item_error_count),
                started_at: toIsoTimestamp(row.started_at),
                finished_at: toIsoTimestamp(row.finished_at),
              }
            }),
            sync_item_errors: recentSyncItemErrors.map((row) => ({
              ...row,
              created_at: toIsoTimestamp(row.created_at),
            })),
          },
          query_errors: runErrors,
        }
        integrationVisibilityCache.set(cacheKey, {
          expiresAt: Date.now() + INTEGRATION_VISIBILITY_CACHE_TTL_MS,
          payload,
        })
        return reply.send(payload)
      } finally {
        integrationVisibilityBusy = false
      }
    }
  )

  fastify.post(
    '/api/integrations/contacts/import',
    {
      preHandler: [requireAuth],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const parsedBody = importContactsBodySchema.safeParse(request.body || {})
      if (!parsedBody.success) {
        return reply.status(400).send({
          error: 'Invalid import payload',
          details: parsedBody.error.issues,
        })
      }

      const db = getDatabase()
      const actorContext = getRequestActorContext(request, 'api')
      const body = parsedBody.data

      if (body.source_kind === 'connector_record') {
        const context = requestConnectorContext(request)
        if (!context) return reply.status(401).send({ error: 'Unauthorized' })
        const imported: Array<{ record_id: string; contact_id: string | null; created: boolean; updated_fields: string[]; conflicts: string[] }> = []
        const errors: Array<{ record_id: string; code: string; message: string }> = []
        const failureMessages: Record<string, string> = {
          SOURCE_UNAVAILABLE: 'The workspace-owned source is unavailable or outside the current workspace.',
          SOURCE_NO_AI_USAGE: 'This source excludes AI usage and is unavailable for this import. Nothing was imported.',
          SOURCE_REVISION_CONFLICT: 'The source changed during import. Refresh it before trying again.',
          SOURCE_MAPPING_UNAVAILABLE: 'Every selected field must use a currently activated read mapping.',
          SOURCE_MAPPING_INVALID: 'The selected Contact field mapping must resolve to a string value.',
          NOT_FOUND: 'The source or linked Contact is no longer available.',
          FORBIDDEN: 'You are not authorized to import from this workspace connection.',
          INVALID_QUERY: 'The selected Contact fields are invalid.',
        }
        for (const recordId of body.connector_record_ids) {
          try {
            const source = await (db as any).selectFrom('uconnector_record as record')
              .innerJoin('uconnector_connection as legacy', (join: any) => join
                .onRef('legacy.id', '=', 'record.connection_id').onRef('legacy.tenant_id', '=', 'record.tenant_id'))
              .innerJoin('uconnector_resource_activation as activation', (join: any) => join
                .onRef('activation.id', '=', 'record.activation_id').onRef('activation.tenant_id', '=', 'record.tenant_id')
                .onRef('activation.connection_id', '=', 'record.connection_id').onRef('activation.resource_key', '=', 'record.resource_key'))
              .innerJoin('integration_account as account', (join: any) => join
                .onRef('account.id', '=', 'legacy.canonical_account_id').onRef('account.tenant_id', '=', 'legacy.tenant_id'))
              .leftJoin('object_ref as source_ref', (join: any) => join
                .onRef('source_ref.id', '=', 'record.object_ref_id').onRef('source_ref.tenant_id', '=', 'record.tenant_id'))
              .select(['record.id', 'record.payload_json', 'record.payload_hash', 'record.activation_id',
                'legacy.id as legacy_connection_id', 'account.id as canonical_account_id',
                'source_ref.no_ai_usage as source_no_ai_usage'])
              .where('record.tenant_id', '=', tenantId).where('record.id', '=', recordId)
              .where('record.deleted_remote_at', 'is', null).where('legacy.status', '=', 'connected')
              .where('activation.status', '=', 'active').where('account.provider', 'is', null)
              .where('account.scope_type', '=', 'tenant').where('account.user_id', 'is', null)
              .where('account.status', '=', 'active').where('account.deleted_at', 'is', null)
              .executeTakeFirst()
            if (!source) throw Object.assign(new Error('The tenant-owned connector source is unavailable.'), { code: 'SOURCE_UNAVAILABLE' })
            const handle = { kind: 'legacy_uconnector' as const, id: source.legacy_connection_id }
            const account = await new ConnectionRepository(db as any).resolveHandle({ context, handle, use: 'read' })
            await requestConnectionUseAuthorizer(request, { accountId: source.canonical_account_id,
              legacyConnectionId: source.legacy_connection_id })({ context, handle, use: 'read', account })
            if (source.source_no_ai_usage) throw Object.assign(new Error('This source excludes AI usage and cannot enter the shared Contact projection.'), { code: 'SOURCE_NO_AI_USAGE' })
            const maps = await (db as any).selectFrom('uconnector_field_map')
              .select(['field_key', 'external_path']).where('tenant_id', '=', tenantId)
              .where('activation_id', '=', source.activation_id).where('direction', '!=', 'write').execute()
            const readFields = new Map<string, string>(maps.map((map: any) => [map.field_key, map.external_path]))
            const mapped: Record<string, string> = {}
            for (const [field, sourceKey] of Object.entries(body.field_mapping)) {
              const path = readFields.get(sourceKey)
              if (!path) throw Object.assign(new Error('Every imported field must use an activated read field mapping.'), { code: 'SOURCE_MAPPING_UNAVAILABLE' })
              const value = getValueAtPath(source.payload_json, path)
              if (typeof value !== 'string') throw Object.assign(new Error('Mapped Contact fields must contain strings.'), { code: 'SOURCE_MAPPING_INVALID' })
              mapped[field] = value
            }
            const contacts = Object.fromEntries(['email', 'phone', 'organization', 'role']
              .filter((field) => mapped[field] !== undefined).map((field) => [field, mapped[field]]))
            if (body.dry_run) {
              imported.push({ record_id: recordId, contact_id: null, created: false, updated_fields: [], conflicts: [] })
              continue
            }
            const result = await contactService.importGenericConnectorContact({
              tenantId, recordId, expectedSourceVersion: source.payload_hash,
              fields: { first_name: mapped.first_name!, last_name: mapped.last_name!, contacts,
                ...(mapped.linkedin_url !== undefined ? { linkedin_url: mapped.linkedin_url } : {}) },
              channelFields: (['email', 'phone'] as const).filter((field) => Boolean(mapped[field]?.trim()))
                .map((field) => ({ fieldPath: `contact.contacts.${field}`, type: field, valueRaw: mapped[field]! })),
              actorContext,
            })
            imported.push({ record_id: recordId, contact_id: result.contact.id, created: result.created,
              updated_fields: result.updatedFields, conflicts: result.conflicts })
          } catch (error) {
            const failureCode = typeof (error as any)?.code === 'string' ? (error as any).code : ''
            const code = Object.hasOwn(failureMessages, failureCode) ? failureCode : 'CONNECTOR_CONTACT_IMPORT_FAILED'
            errors.push({ record_id: recordId, code,
              message: failureMessages[code] ?? 'The selected source could not be imported. No changes from this source were committed.' })
          }
        }
        return reply.send({ success: errors.length === 0, source_kind: body.source_kind, mode: 'selected',
          dry_run: body.dry_run,
          validation_only: body.dry_run, projection_changes_checked: !body.dry_run,
          requested: body.connector_record_ids.length,
          validated: imported.length, imported: body.dry_run ? 0 : imported.length,
          failed: errors.length, items: imported, errors })
      }

      const tableExists = await sql<{ exists: boolean }>`
        SELECT EXISTS (
          SELECT 1
          FROM information_schema.tables
          WHERE table_schema = 'public'
            AND table_name = 'external_contact'
        ) AS exists
      `.execute(db)

      if (!tableExists.rows[0]?.exists) {
        return reply.status(400).send({
          error: 'external_contact table is not available',
        })
      }

      const query = db
        .selectFrom('external_contact')
        .select([
          'id',
          'source_provider',
          'source_account_id',
          'source_object_id',
          'display_name',
          'given_name',
          'family_name',
          'org_name',
          'job_title',
          'emails',
          'phones',
          'addresses',
          'raw',
        ])
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .where('deleted_at', 'is', null)

      const contacts = (
        body.mode === 'selected'
          ? await query.where('id', 'in', body.external_contact_ids || []).execute()
          : await query.orderBy('updated_at', 'desc').execute()
      ) as ExternalContactImportRow[]

      const skippedItems: Array<{
        external_contact_id: string
        reason: string
        existing_contact_id?: string
      }> = []
      const errors: Array<{
        external_contact_id: string
        message: string
      }> = []
      const importedContactIds: string[] = []
      let importedCount = 0

      for (const contact of contacts) {
        try {
          const existingByExternal = await db
            .selectFrom('contact')
            .select(['id'])
            .where('tenant_id', '=', tenantId)
            .where(
              sql<boolean>`metadata->'integration_import'->>'external_contact_id' = ${contact.id}`
            )
            .executeTakeFirst()

          if (existingByExternal) {
            skippedItems.push({
              external_contact_id: contact.id,
              reason: 'already_imported',
              existing_contact_id: existingByExternal.id,
            })
            continue
          }

          const emails = extractContactValues(contact.emails)
          const phones = extractContactValues(contact.phones)
          const primaryEmail = normalizeEmail(emails[0] || null)
          const primaryPhone = normalizePhone(phones[0] || null)

          if (primaryEmail) {
            const existingByEmail = await db
              .selectFrom('contact')
              .select(['id'])
              .where('tenant_id', '=', tenantId)
              .where(sql<boolean>`LOWER(contacts->>'email') = ${primaryEmail}`)
              .executeTakeFirst()

            if (existingByEmail) {
              skippedItems.push({
                external_contact_id: contact.id,
                reason: 'duplicate_email',
                existing_contact_id: existingByEmail.id,
              })
              continue
            }
          }

          const { firstName, lastName } = splitName(contact)

          if (body.dry_run) {
            importedCount += 1
            continue
          }

          const created = await contactService.create(
            {
              tenant_id: tenantId,
              first_name: firstName,
              last_name: lastName,
              formality: 'unknown',
              preferred_language: 'de',
              tags: {},
              contacts: {
                email: primaryEmail,
                phone: primaryPhone,
                role: contact.job_title || null,
                emails: emails,
                phones: phones,
                addresses: contact.addresses || [],
                organization: contact.org_name || null,
                source_provider: contact.source_provider,
                source_account_id: contact.source_account_id,
                source_object_id: contact.source_object_id,
                external_contact_id: contact.id,
              },
              metadata: {
                integration_import: {
                  external_contact_id: contact.id,
                  source_provider: contact.source_provider,
                  source_account_id: contact.source_account_id,
                  source_object_id: contact.source_object_id,
                  source_org_name: contact.org_name,
                  display_name: contact.display_name,
                  given_name: contact.given_name,
                  family_name: contact.family_name,
                  job_title: contact.job_title,
                  emails: contact.emails || [],
                  phones: contact.phones || [],
                  addresses: contact.addresses || [],
                  imported_at: new Date().toISOString(),
                  mode: body.mode,
                },
                external_contact_snapshot: {
                  id: contact.id,
                  source_provider: contact.source_provider,
                  source_account_id: contact.source_account_id,
                  source_object_id: contact.source_object_id,
                  display_name: contact.display_name,
                  given_name: contact.given_name,
                  family_name: contact.family_name,
                  org_name: contact.org_name,
                  job_title: contact.job_title,
                  emails: contact.emails || [],
                  phones: contact.phones || [],
                  addresses: contact.addresses || [],
                  raw: contact.raw || null,
                },
              },
              notes: null,
            },
            actorContext
          )

          importedContactIds.push(created.id)
          importedCount += 1
        } catch (error) {
          errors.push({
            external_contact_id: contact.id,
            message: error instanceof Error ? error.message : String(error),
          })
        }
      }

      return reply.send({
        success: errors.length === 0,
        mode: body.mode,
        dry_run: body.dry_run,
        requested:
          body.mode === 'selected' ? (body.external_contact_ids || []).length : contacts.length,
        matched: contacts.length,
        imported: importedCount,
        skipped: skippedItems.length,
        failed: errors.length,
        imported_contact_ids: importedContactIds,
        skipped_items: skippedItems,
        errors,
      })
    }
  )
}
