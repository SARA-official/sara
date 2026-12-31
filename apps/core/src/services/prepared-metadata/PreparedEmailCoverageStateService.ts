import { MAIL_SOURCE_PROVIDERS } from '../contacts/read/scope/AuthorizedContactScope'
import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../config/database'

const PROJECTION_VERSION = 'prepared-email-coverage-state.v1'
const DEFAULT_STALE_AFTER_MS = 48 * 60 * 60 * 1000

export type PreparedEmailCoverageStatus =
  | 'not_configured'
  | 'not_started'
  | 'in_progress'
  | 'partial'
  | 'complete_for_observed_window'
  | 'stale'
  | 'failed'
  | 'paused'
  | 'revoked'

export type PreparedEmailReplySearchCoverageStatus =
  | 'unknown_insufficient_coverage'
  | 'partial_cross_account_coverage'
  | 'complete_for_observed_window'

export type PreparedEmailCoverageFreshness = 'current' | 'stale' | 'unknown'

export interface PreparedEmailCoverageProjectionInput {
  tenantId: string
  scopeKey: string
  sourceAccountId: string | null
  mailboxIdentityProfileId: string | null
  identityEmail: string | null
  sourceProvider: string | null
  identityRole: 'business' | 'private' | 'billing' | 'shared_alias' | 'unclassified'
  roleSource: 'user_configured' | 'provider_metadata' | 'unclassified'
  isOwnedReplyIdentity: boolean
  accountStatus: 'active' | 'revoked' | 'error' | 'paused' | 'unlinked' | 'unknown'
  mailEnabled: boolean | null
  accountUpdatedAt: Date | null
  profileUpdatedAt: Date | null
  profileSourceHash: string | null
  latestRunId: string | null
  latestRunStatus: 'success' | 'partial' | 'error' | null
  latestRunStartedAt: Date | null
  latestRunFinishedAt: Date | null
  latestSuccessfulRunId: string | null
  latestSuccessfulRunStartedAt: Date | null
  latestSuccessfulRunFinishedAt: Date | null
  latestSuccessfulRequestProfile: Record<string, unknown>
  latestSuccessfulCounters: Record<string, unknown>
  messageCount: number
  inboundMessageCount: number
  outboundMessageCount: number
  firstMessageAt: Date | null
  lastMessageAt: Date | null
  latestMessageUpdatedAt: Date | null
}

export interface PreparedEmailCoverageProjection {
  schema: 'sara.prepared-email-coverage-state.v1'
  tenant_id: string
  scope_key: string
  source_account_id: string | null
  mailbox_identity_profile_id: string | null
  identity_email: string | null
  identity_email_norm: string | null
  source_provider: string | null
  identity_role: PreparedEmailCoverageProjectionInput['identityRole']
  role_source: PreparedEmailCoverageProjectionInput['roleSource']
  is_owned_reply_identity: boolean
  account_status: PreparedEmailCoverageProjectionInput['accountStatus']
  mail_enabled: boolean | null
  coverage_status: PreparedEmailCoverageStatus
  reply_search_coverage_status: PreparedEmailReplySearchCoverageStatus
  freshness_status: PreparedEmailCoverageFreshness
  negative_claim_scope: 'none' | 'observed_window_only'
  range_mode: 'all' | 'months' | 'future' | 'unknown' | null
  full_history_requested: boolean
  sent_mail_included: boolean
  provider_result_truncated: boolean
  message_count: number
  inbound_message_count: number
  outbound_message_count: number
  observed_from_at: string | null
  observed_through_at: string | null
  latest_successful_sync_at: string | null
  latest_sync_run_id: string | null
  latest_sync_run_status: string | null
  projection_version: string
  source_revision: string
  dependency_revision: string
  source_refs: string[]
  dependency_refs: string[]
  coverage: Record<string, unknown>
  limitations: string[]
  projected_at: string
  invalidated_at: string | null
}

export interface PreparedEmailReplySearchCoverageSummary {
  schema: 'sara.prepared-email-reply-search-coverage.v1'
  status: PreparedEmailReplySearchCoverageStatus
  configured_owned_identity_count: number
  covered_owned_identity_count: number
  incomplete_owned_identity_count: number
  covered_from_at: string | null
  covered_through_at: string | null
  requested_baseline_at: string | null
  observed_window_negative_claim_allowed: boolean
  absolute_negative_claim_allowed: false
  source_revision: string
  dependency_revision: string
  source_refs: string[]
  dependency_refs: string[]
  limitations: string[]
}

interface AccountCoverageRow {
  account_id: string
  account_email: string | null
  source_provider: string | null
  account_status: string
  enabled_products: unknown
  account_updated_at: Date | string | null
  profile_id: string | null
  profile_identity_email: string | null
  profile_identity_role: string | null
  profile_role_source: string | null
  profile_is_owned_reply_identity: boolean | null
  profile_source_hash: string | null
  profile_updated_at: Date | string | null
  latest_run_id: string | null
  latest_run_status: string | null
  latest_run_started_at: Date | string | null
  latest_run_finished_at: Date | string | null
  latest_successful_run_id: string | null
  latest_successful_run_started_at: Date | string | null
  latest_successful_run_finished_at: Date | string | null
  latest_successful_request_profile: unknown
  latest_successful_counters: unknown
  message_count: string | number | null
  inbound_message_count: string | number | null
  outbound_message_count: string | number | null
  first_message_at: Date | string | null
  last_message_at: Date | string | null
  latest_message_updated_at: Date | string | null
}

interface UnlinkedProfileCoverageRow {
  profile_id: string
  identity_email: string
  identity_role: string
  role_source: string
  is_owned_reply_identity: boolean
  source_hash: string
  profile_updated_at: Date | string | null
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function toDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isFinite(date.getTime()) ? date : null
}

function toIso(value: Date | string | null | undefined): string | null {
  return toDate(value)?.toISOString() ?? null
}

function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return normalized || null
}

function nonNegativeInteger(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0
}

function nullablePositiveInteger(value: unknown): number | null {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null
}

function stableUnique(values: Array<string | null | undefined>): string[] {
  return Array.from(new Set(values.filter((value): value is string => Boolean(value)))).sort()
}

function canonicalValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return value.map((item) => canonicalValue(item))
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, canonicalValue(item)])
  )
}

function revision(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalValue(value)))
    .digest('hex')
}

function subtractMonths(date: Date, months: number): Date {
  const result = new Date(date)
  result.setUTCMonth(result.getUTCMonth() - months)
  return result
}

function emailPreferences(requestProfile: Record<string, unknown>): {
  rangeMode: 'all' | 'months' | 'future' | 'unknown'
  monthsBack: number | null
  maxResults: number | null
  sentMailIncluded: boolean
  scopeKnown: boolean
} {
  const raw = asRecord(requestProfile.email_preferences)
  const rangeMode =
    raw.range_mode === 'all' || raw.range_mode === 'months' || raw.range_mode === 'future'
      ? raw.range_mode
      : 'unknown'
  return {
    rangeMode,
    monthsBack: nullablePositiveInteger(raw.months_back),
    maxResults: nullablePositiveInteger(raw.max_results),
    sentMailIncluded: raw.include_sent === true,
    scopeKnown: rangeMode !== 'unknown',
  }
}

function providerResultWasTruncated(input: {
  maxResults: number | null
  counters: Record<string, unknown>
}): boolean {
  const fetched = nonNegativeInteger(input.counters.fetched ?? input.counters.synced_count)
  const expected = nullablePositiveInteger(
    input.counters.expected_total ?? input.counters.total ?? input.counters.total_count
  )
  const explicit =
    input.counters.truncated === true ||
    input.counters.has_more === true ||
    input.counters.complete === false

  if (explicit) return true
  if (expected != null && fetched < expected) return true
  return input.maxResults != null && fetched >= input.maxResults && expected == null
}

function observedFrom(input: {
  rangeMode: 'all' | 'months' | 'future' | 'unknown'
  monthsBack: number | null
  syncStartedAt: Date | null
  firstMessageAt: Date | null
}): Date | null {
  if (input.rangeMode === 'months' && input.syncStartedAt && input.monthsBack) {
    return subtractMonths(input.syncStartedAt, input.monthsBack)
  }
  if (input.rangeMode === 'future') return input.syncStartedAt
  return input.firstMessageAt
}

export function derivePreparedEmailCoverageProjection(
  input: PreparedEmailCoverageProjectionInput,
  options: { now?: Date; staleAfterMs?: number } = {}
): PreparedEmailCoverageProjection {
  const now = options.now ?? new Date()
  const staleAfterMs = Math.max(1, options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS)
  const identityEmail = normalizeEmail(input.identityEmail)
  const preferences = emailPreferences(input.latestSuccessfulRequestProfile)
  const counters = asRecord(input.latestSuccessfulCounters)
  const truncated = providerResultWasTruncated({
    maxResults: preferences.maxResults,
    counters,
  })
  const successfulSyncAt = input.latestSuccessfulRunFinishedAt
  const fromAt = observedFrom({
    rangeMode: preferences.rangeMode,
    monthsBack: preferences.monthsBack,
    syncStartedAt: input.latestSuccessfulRunStartedAt,
    firstMessageAt: input.firstMessageAt,
  })
  const throughAt = successfulSyncAt
  const latestRunInProgress = Boolean(input.latestRunId && !input.latestRunFinishedAt)
  const freshness: PreparedEmailCoverageFreshness = !successfulSyncAt
    ? 'unknown'
    : now.getTime() - successfulSyncAt.getTime() > staleAfterMs
      ? 'stale'
      : 'current'
  const limitations: string[] = []

  let coverageStatus: PreparedEmailCoverageStatus
  if (!input.sourceAccountId || input.accountStatus === 'unlinked') {
    coverageStatus = 'not_configured'
    limitations.push('The mailbox identity is not linked to a configured mail account.')
  } else if (input.accountStatus === 'revoked') {
    coverageStatus = 'revoked'
    limitations.push('The connected mail account is revoked.')
  } else if (input.accountStatus === 'paused') {
    coverageStatus = 'paused'
    limitations.push('The connected mail account is paused.')
  } else if (input.accountStatus === 'error') {
    coverageStatus = 'failed'
    limitations.push('The connected mail account is in an error state.')
  } else if (input.mailEnabled !== true) {
    coverageStatus = 'not_configured'
    limitations.push('Mail sync is disabled or cannot be verified for this account.')
  } else if (latestRunInProgress) {
    coverageStatus = 'in_progress'
    limitations.push('The latest mail sync is still running.')
  } else if (input.latestRunStatus === 'error') {
    coverageStatus = 'failed'
    limitations.push('The latest mail sync failed after the last successful observation.')
  } else if (!successfulSyncAt) {
    coverageStatus = 'not_started'
    limitations.push('No successful mail sync boundary is available.')
  } else if (input.latestRunStatus === 'partial') {
    coverageStatus = 'partial'
    limitations.push('The latest mail sync completed with partial coverage.')
  } else if (!preferences.scopeKnown) {
    coverageStatus = 'partial'
    limitations.push('The successful sync did not record a verifiable requested time range.')
  } else if (preferences.rangeMode === 'future') {
    coverageStatus = 'partial'
    limitations.push('A future-only sync cannot establish historical reply coverage.')
  } else if (truncated) {
    coverageStatus = 'partial'
    limitations.push(
      'The successful sync may have stopped at a configured or provider result limit.'
    )
  } else if (!preferences.sentMailIncluded) {
    coverageStatus = 'partial'
    limitations.push('Sent mail was not explicitly included in the observed sync scope.')
  } else if (!fromAt || !throughAt) {
    coverageStatus = 'partial'
    limitations.push('The observed reply-search window has an unknown boundary.')
  } else if (freshness === 'stale') {
    coverageStatus = 'stale'
    limitations.push('The latest successful mail sync is stale for current reply-state research.')
  } else {
    coverageStatus = 'complete_for_observed_window'
  }

  const replyStatus: PreparedEmailReplySearchCoverageStatus =
    coverageStatus === 'complete_for_observed_window'
      ? 'complete_for_observed_window'
      : successfulSyncAt && input.outboundMessageCount > 0
        ? 'partial_cross_account_coverage'
        : 'unknown_insufficient_coverage'
  const negativeClaimScope =
    replyStatus === 'complete_for_observed_window' ? 'observed_window_only' : 'none'
  const sourceRefs = stableUnique([
    input.sourceAccountId ? `integration_account:${input.sourceAccountId}` : null,
    input.mailboxIdentityProfileId
      ? `mailbox_identity_profile:${input.mailboxIdentityProfileId}`
      : null,
  ])
  const dependencyRefs = stableUnique([
    input.latestRunId ? `sync_run:${input.latestRunId}` : null,
    input.latestSuccessfulRunId ? `sync_run:${input.latestSuccessfulRunId}` : null,
    input.sourceAccountId ? `email_message_scope:${input.sourceAccountId}` : null,
  ])
  const sourceRevision = revision({
    projection_version: PROJECTION_VERSION,
    source_account_id: input.sourceAccountId,
    mailbox_identity_profile_id: input.mailboxIdentityProfileId,
    identity_email_norm: identityEmail,
    source_provider: input.sourceProvider,
    identity_role: input.identityRole,
    role_source: input.roleSource,
    is_owned_reply_identity: input.isOwnedReplyIdentity,
    account_status: input.accountStatus,
    mail_enabled: input.mailEnabled,
    account_updated_at: toIso(input.accountUpdatedAt),
    profile_updated_at: toIso(input.profileUpdatedAt),
    profile_source_hash: input.profileSourceHash,
  })
  const dependencyRevision = revision({
    latest_run_id: input.latestRunId,
    latest_run_status: input.latestRunStatus,
    latest_run_started_at: toIso(input.latestRunStartedAt),
    latest_run_finished_at: toIso(input.latestRunFinishedAt),
    latest_successful_run_id: input.latestSuccessfulRunId,
    latest_successful_run_started_at: toIso(input.latestSuccessfulRunStartedAt),
    latest_successful_run_finished_at: toIso(input.latestSuccessfulRunFinishedAt),
    request_profile: input.latestSuccessfulRequestProfile,
    counters: input.latestSuccessfulCounters,
    message_count: input.messageCount,
    inbound_message_count: input.inboundMessageCount,
    outbound_message_count: input.outboundMessageCount,
    first_message_at: toIso(input.firstMessageAt),
    last_message_at: toIso(input.lastMessageAt),
    latest_message_updated_at: toIso(input.latestMessageUpdatedAt),
  })

  return {
    schema: 'sara.prepared-email-coverage-state.v1',
    tenant_id: input.tenantId,
    scope_key: input.scopeKey,
    source_account_id: input.sourceAccountId,
    mailbox_identity_profile_id: input.mailboxIdentityProfileId,
    identity_email: identityEmail,
    identity_email_norm: identityEmail,
    source_provider: input.sourceProvider,
    identity_role: input.identityRole,
    role_source: input.roleSource,
    is_owned_reply_identity: input.isOwnedReplyIdentity,
    account_status: input.accountStatus,
    mail_enabled: input.mailEnabled,
    coverage_status: coverageStatus,
    reply_search_coverage_status: replyStatus,
    freshness_status: freshness,
    negative_claim_scope: negativeClaimScope,
    range_mode: preferences.rangeMode,
    full_history_requested: preferences.rangeMode === 'all',
    sent_mail_included: preferences.sentMailIncluded,
    provider_result_truncated: truncated,
    message_count: input.messageCount,
    inbound_message_count: input.inboundMessageCount,
    outbound_message_count: input.outboundMessageCount,
    observed_from_at: toIso(fromAt),
    observed_through_at: toIso(throughAt),
    latest_successful_sync_at: toIso(successfulSyncAt),
    latest_sync_run_id: input.latestRunId,
    latest_sync_run_status: input.latestRunStatus ?? (latestRunInProgress ? 'running' : null),
    projection_version: PROJECTION_VERSION,
    source_revision: sourceRevision,
    dependency_revision: dependencyRevision,
    source_refs: sourceRefs,
    dependency_refs: dependencyRefs,
    coverage: {
      observed_window_only: true,
      absolute_provider_history_claimed: false,
      configured_max_results: preferences.maxResults,
      fetched_count: nonNegativeInteger(counters.fetched ?? counters.synced_count),
      expected_count: nullablePositiveInteger(
        counters.expected_total ?? counters.total ?? counters.total_count
      ),
      limitations,
    },
    limitations,
    projected_at: now.toISOString(),
    invalidated_at: null,
  }
}

export function summarizePreparedEmailReplySearchCoverage(input: {
  projections: PreparedEmailCoverageProjection[]
  baselineAt?: Date | null
}): PreparedEmailReplySearchCoverageSummary {
  const baselineAt = input.baselineAt ?? null
  const configured = input.projections.filter((row) => row.is_owned_reply_identity)
  const covered = configured.filter((row) => {
    if (row.reply_search_coverage_status !== 'complete_for_observed_window') return false
    const from = toDate(row.observed_from_at)
    const through = toDate(row.observed_through_at)
    if (!from || !through) return false
    return !baselineAt || (baselineAt >= from && baselineAt <= through)
  })
  const status: PreparedEmailReplySearchCoverageStatus =
    configured.length > 0 && covered.length === configured.length
      ? 'complete_for_observed_window'
      : covered.length > 0
        ? 'partial_cross_account_coverage'
        : 'unknown_insufficient_coverage'
  const coveredFromDates = covered
    .map((row) => toDate(row.observed_from_at))
    .filter((value): value is Date => Boolean(value))
  const coveredThroughDates = covered
    .map((row) => toDate(row.observed_through_at))
    .filter((value): value is Date => Boolean(value))
  const coveredFrom = coveredFromDates.length
    ? new Date(Math.max(...coveredFromDates.map((value) => value.getTime())))
    : null
  const coveredThrough = coveredThroughDates.length
    ? new Date(Math.min(...coveredThroughDates.map((value) => value.getTime())))
    : null
  const limitations = stableUnique([
    ...configured.flatMap((row) => row.limitations),
    ...(configured.length === 0 ? ['No owned reply identities are configured.'] : []),
    ...(covered.length < configured.length
      ? [
          `${configured.length - covered.length} owned mailbox identity coverage entries do not cover the requested window.`,
        ]
      : []),
  ])

  return {
    schema: 'sara.prepared-email-reply-search-coverage.v1',
    status,
    configured_owned_identity_count: configured.length,
    covered_owned_identity_count: covered.length,
    incomplete_owned_identity_count: configured.length - covered.length,
    covered_from_at: toIso(coveredFrom),
    covered_through_at: toIso(coveredThrough),
    requested_baseline_at: toIso(baselineAt),
    observed_window_negative_claim_allowed: status === 'complete_for_observed_window',
    absolute_negative_claim_allowed: false,
    source_revision: revision(
      configured
        .map((row) => [row.scope_key, row.source_revision])
        .sort(([a], [b]) => a.localeCompare(b))
    ),
    dependency_revision: revision(
      configured
        .map((row) => [row.scope_key, row.dependency_revision])
        .sort(([a], [b]) => a.localeCompare(b))
    ),
    source_refs: stableUnique(configured.flatMap((row) => row.source_refs)),
    dependency_refs: stableUnique(configured.flatMap((row) => row.dependency_refs)),
    limitations,
  }
}

export class PreparedEmailCoverageStateService {
  private schemaReadyPromise: Promise<boolean> | null = null

  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async isSchemaReady(): Promise<boolean> {
    if (!this.schemaReadyPromise) {
      this.schemaReadyPromise = sql<{ ready: boolean }>`
        SELECT to_regclass('public.prepared_email_coverage_state') IS NOT NULL AS ready
      `
        .execute(this.db)
        .then((result) => Boolean(result.rows[0]?.ready))
        .catch(() => false)
    }
    return this.schemaReadyPromise
  }

  async refreshTenant(input: {
    tenantId: string
    now?: Date
    staleAfterMs?: number
  }): Promise<PreparedEmailReplySearchCoverageSummary> {
    if (!(await this.isSchemaReady())) {
      throw new Error('Prepared email coverage-state schema is unavailable.')
    }

    const projectionInputs = await this.loadProjectionInputs(input.tenantId)
    const projections = projectionInputs.map((projectionInput) =>
      derivePreparedEmailCoverageProjection(projectionInput, {
        now: input.now,
        staleAfterMs: input.staleAfterMs,
      })
    )

    await this.db.transaction().execute(async (trx) => {
      for (const projection of projections) {
        await this.upsertProjection(trx, projection)
      }
      await this.invalidateMissingScopes(
        trx,
        input.tenantId,
        projections.map((projection) => projection.scope_key),
        input.now ?? new Date()
      )
    })

    return summarizePreparedEmailReplySearchCoverage({ projections })
  }

  async getTenantCoverage(input: {
    tenantId: string
    baselineAt?: Date | null
  }): Promise<PreparedEmailReplySearchCoverageSummary> {
    if (!(await this.isSchemaReady())) {
      return summarizePreparedEmailReplySearchCoverage({
        projections: [],
        baselineAt: input.baselineAt,
      })
    }
    const rows = await sql<Record<string, unknown>>`
      SELECT *
      FROM public.prepared_email_coverage_state
      WHERE tenant_id = ${input.tenantId}::uuid
        AND invalidated_at IS NULL
      ORDER BY scope_key ASC
    `.execute(this.db)

    return summarizePreparedEmailReplySearchCoverage({
      projections: rows.rows.map((row) => this.mapStoredProjection(row)),
      baselineAt: input.baselineAt,
    })
  }

  async invalidate(input: {
    tenantId: string
    sourceAccountId?: string | null
    identityEmail?: string | null
    invalidatedAt?: Date
  }): Promise<number> {
    const identityEmail = normalizeEmail(input.identityEmail)
    if (!input.sourceAccountId && !identityEmail) {
      throw new Error('A source account or mailbox identity is required for coverage invalidation.')
    }
    const invalidatedAt = input.invalidatedAt ?? new Date()
    const result = await sql`
      UPDATE public.prepared_email_coverage_state
      SET
        coverage_status = 'stale',
        reply_search_coverage_status = 'unknown_insufficient_coverage',
        freshness_status = 'stale',
        negative_claim_scope = 'none',
        invalidated_at = ${invalidatedAt},
        updated_at = ${invalidatedAt}
      WHERE tenant_id = ${input.tenantId}::uuid
        AND (
          (${input.sourceAccountId ?? null}::uuid IS NOT NULL
            AND source_account_id = ${input.sourceAccountId ?? null}::uuid)
          OR (${identityEmail}::text IS NOT NULL AND identity_email_norm = ${identityEmail})
        )
    `.execute(this.db)
    return Number(result.numAffectedRows ?? 0)
  }

  private async loadProjectionInputs(
    tenantId: string
  ): Promise<PreparedEmailCoverageProjectionInput[]> {
    const [accounts, unlinkedProfiles] = await Promise.all([
      sql<AccountCoverageRow>`
        SELECT
          account.id AS account_id,
          account.account_email,
          account.provider::text AS source_provider,
          account.status AS account_status,
          account.enabled_products,
          account.updated_at AS account_updated_at,
          profile.id AS profile_id,
          profile.identity_email AS profile_identity_email,
          profile.identity_role AS profile_identity_role,
          profile.role_source AS profile_role_source,
          profile.is_owned_reply_identity AS profile_is_owned_reply_identity,
          profile.source_hash AS profile_source_hash,
          profile.updated_at AS profile_updated_at,
          latest_run.id AS latest_run_id,
          latest_run.status AS latest_run_status,
          latest_run.started_at AS latest_run_started_at,
          latest_run.finished_at AS latest_run_finished_at,
          successful_run.id AS latest_successful_run_id,
          successful_run.started_at AS latest_successful_run_started_at,
          successful_run.finished_at AS latest_successful_run_finished_at,
          successful_run.request_profile AS latest_successful_request_profile,
          successful_run.counters AS latest_successful_counters,
          COALESCE(messages.message_count, 0) AS message_count,
          COALESCE(messages.inbound_message_count, 0) AS inbound_message_count,
          COALESCE(messages.outbound_message_count, 0) AS outbound_message_count,
          messages.first_message_at,
          messages.last_message_at,
          messages.latest_message_updated_at
        FROM public.integration_account AS account
        LEFT JOIN LATERAL (
          SELECT candidate.*
          FROM public.mailbox_identity_profile AS candidate
          WHERE candidate.tenant_id = account.tenant_id
            AND (
              candidate.source_account_id = account.id
              OR (
                account.account_email IS NOT NULL
                AND candidate.identity_email_norm = lower(trim(account.account_email))
              )
            )
          ORDER BY
            CASE WHEN candidate.source_account_id = account.id THEN 0 ELSE 1 END,
            candidate.updated_at DESC,
            candidate.id
          LIMIT 1
        ) AS profile ON TRUE
        LEFT JOIN LATERAL (
          SELECT run.id, run.status, run.started_at, run.finished_at
          FROM public.sync_run AS run
          WHERE run.tenant_id = account.tenant_id
            AND run.integration_account_id = account.id
            AND run.product = 'mail'
          ORDER BY run.started_at DESC, run.id DESC
          LIMIT 1
        ) AS latest_run ON TRUE
        LEFT JOIN LATERAL (
          SELECT
            run.id,
            run.started_at,
            run.finished_at,
            run.request_profile,
            run.counters
          FROM public.sync_run AS run
          WHERE run.tenant_id = account.tenant_id
            AND run.integration_account_id = account.id
            AND run.product = 'mail'
            AND run.status = 'success'
            AND run.finished_at IS NOT NULL
          ORDER BY run.finished_at DESC, run.id DESC
          LIMIT 1
        ) AS successful_run ON TRUE
        LEFT JOIN LATERAL (
          SELECT
            COUNT(*) AS message_count,
            COUNT(*) FILTER (WHERE message.direction = 'inbound') AS inbound_message_count,
            COUNT(*) FILTER (WHERE message.direction = 'outbound') AS outbound_message_count,
            MIN(COALESCE(message.sent_at, message.received_at, message.ingested_at, message.updated_at))
              AS first_message_at,
            MAX(COALESCE(message.sent_at, message.received_at, message.ingested_at, message.updated_at))
              AS last_message_at,
            MAX(message.updated_at) AS latest_message_updated_at
          FROM public.email_message AS message
          WHERE message.tenant_id = account.tenant_id
            AND message.source_account_id = account.id
            AND message.deleted_at IS NULL
        ) AS messages ON TRUE
        WHERE account.tenant_id = ${tenantId}::uuid
          AND account.provider::text IN (${sql.join(MAIL_SOURCE_PROVIDERS.map((provider) => sql`${provider}`))})
        ORDER BY account.id
      `.execute(this.db),
      sql<UnlinkedProfileCoverageRow>`
        SELECT
          profile.id AS profile_id,
          profile.identity_email,
          profile.identity_role,
          profile.role_source,
          profile.is_owned_reply_identity,
          profile.source_hash,
          profile.updated_at AS profile_updated_at
        FROM public.mailbox_identity_profile AS profile
        WHERE profile.tenant_id = ${tenantId}::uuid
          AND NOT EXISTS (
            SELECT 1
            FROM public.integration_account AS account
            WHERE account.tenant_id = profile.tenant_id
              AND account.provider::text IN (${sql.join(MAIL_SOURCE_PROVIDERS.map((provider) => sql`${provider}`))})
              AND (
                account.id = profile.source_account_id
                OR (
                  account.account_email IS NOT NULL
                  AND lower(trim(account.account_email)) = profile.identity_email_norm
                )
              )
          )
        ORDER BY profile.id
      `.execute(this.db),
    ])

    return [
      ...accounts.rows.map((row) => this.mapAccountInput(tenantId, row)),
      ...unlinkedProfiles.rows.map((row) => this.mapUnlinkedProfileInput(tenantId, row)),
    ]
  }

  private mapAccountInput(
    tenantId: string,
    row: AccountCoverageRow
  ): PreparedEmailCoverageProjectionInput {
    const enabledProducts = asRecord(row.enabled_products)
    const mailEnabled = typeof enabledProducts.mail === 'boolean' ? enabledProducts.mail : null
    return {
      tenantId,
      scopeKey: `account:${row.account_id}`,
      sourceAccountId: row.account_id,
      mailboxIdentityProfileId: row.profile_id,
      identityEmail: row.profile_identity_email ?? row.account_email,
      sourceProvider: row.source_provider,
      identityRole: this.identityRole(row.profile_identity_role),
      roleSource: this.roleSource(row.profile_role_source),
      isOwnedReplyIdentity: row.profile_is_owned_reply_identity ?? true,
      accountStatus: this.accountStatus(row.account_status),
      mailEnabled,
      accountUpdatedAt: toDate(row.account_updated_at),
      profileUpdatedAt: toDate(row.profile_updated_at),
      profileSourceHash: row.profile_source_hash,
      latestRunId: row.latest_run_id,
      latestRunStatus: this.syncStatus(row.latest_run_status),
      latestRunStartedAt: toDate(row.latest_run_started_at),
      latestRunFinishedAt: toDate(row.latest_run_finished_at),
      latestSuccessfulRunId: row.latest_successful_run_id,
      latestSuccessfulRunStartedAt: toDate(row.latest_successful_run_started_at),
      latestSuccessfulRunFinishedAt: toDate(row.latest_successful_run_finished_at),
      latestSuccessfulRequestProfile: asRecord(row.latest_successful_request_profile),
      latestSuccessfulCounters: asRecord(row.latest_successful_counters),
      messageCount: nonNegativeInteger(row.message_count),
      inboundMessageCount: nonNegativeInteger(row.inbound_message_count),
      outboundMessageCount: nonNegativeInteger(row.outbound_message_count),
      firstMessageAt: toDate(row.first_message_at),
      lastMessageAt: toDate(row.last_message_at),
      latestMessageUpdatedAt: toDate(row.latest_message_updated_at),
    }
  }

  private mapUnlinkedProfileInput(
    tenantId: string,
    row: UnlinkedProfileCoverageRow
  ): PreparedEmailCoverageProjectionInput {
    return {
      tenantId,
      scopeKey: `profile:${row.profile_id}`,
      sourceAccountId: null,
      mailboxIdentityProfileId: row.profile_id,
      identityEmail: row.identity_email,
      sourceProvider: null,
      identityRole: this.identityRole(row.identity_role),
      roleSource: this.roleSource(row.role_source),
      isOwnedReplyIdentity: row.is_owned_reply_identity,
      accountStatus: 'unlinked',
      mailEnabled: null,
      accountUpdatedAt: null,
      profileUpdatedAt: toDate(row.profile_updated_at),
      profileSourceHash: row.source_hash,
      latestRunId: null,
      latestRunStatus: null,
      latestRunStartedAt: null,
      latestRunFinishedAt: null,
      latestSuccessfulRunId: null,
      latestSuccessfulRunStartedAt: null,
      latestSuccessfulRunFinishedAt: null,
      latestSuccessfulRequestProfile: {},
      latestSuccessfulCounters: {},
      messageCount: 0,
      inboundMessageCount: 0,
      outboundMessageCount: 0,
      firstMessageAt: null,
      lastMessageAt: null,
      latestMessageUpdatedAt: null,
    }
  }

  private async upsertProjection(
    db: Kysely<Database>,
    projection: PreparedEmailCoverageProjection
  ): Promise<void> {
    await sql`
      INSERT INTO public.prepared_email_coverage_state (
        tenant_id,
        scope_key,
        source_account_id,
        mailbox_identity_profile_id,
        identity_email,
        identity_email_norm,
        source_provider,
        identity_role,
        role_source,
        is_owned_reply_identity,
        account_status,
        mail_enabled,
        coverage_status,
        reply_search_coverage_status,
        freshness_status,
        negative_claim_scope,
        range_mode,
        full_history_requested,
        sent_mail_included,
        provider_result_truncated,
        message_count,
        inbound_message_count,
        outbound_message_count,
        observed_from_at,
        observed_through_at,
        latest_successful_sync_at,
        latest_sync_run_id,
        latest_sync_run_status,
        projection_version,
        source_revision,
        dependency_revision,
        source_refs_json,
        dependency_refs_json,
        coverage_json,
        projected_at,
        invalidated_at
      ) VALUES (
        ${projection.tenant_id}::uuid,
        ${projection.scope_key},
        ${projection.source_account_id}::uuid,
        ${projection.mailbox_identity_profile_id}::uuid,
        ${projection.identity_email},
        ${projection.identity_email_norm},
        ${projection.source_provider},
        ${projection.identity_role},
        ${projection.role_source},
        ${projection.is_owned_reply_identity},
        ${projection.account_status},
        ${projection.mail_enabled},
        ${projection.coverage_status},
        ${projection.reply_search_coverage_status},
        ${projection.freshness_status},
        ${projection.negative_claim_scope},
        ${projection.range_mode},
        ${projection.full_history_requested},
        ${projection.sent_mail_included},
        ${projection.provider_result_truncated},
        ${projection.message_count},
        ${projection.inbound_message_count},
        ${projection.outbound_message_count},
        ${projection.observed_from_at}::timestamptz,
        ${projection.observed_through_at}::timestamptz,
        ${projection.latest_successful_sync_at}::timestamptz,
        ${projection.latest_sync_run_id}::uuid,
        ${projection.latest_sync_run_status},
        ${projection.projection_version},
        ${projection.source_revision},
        ${projection.dependency_revision},
        ${JSON.stringify(projection.source_refs)}::jsonb,
        ${JSON.stringify(projection.dependency_refs)}::jsonb,
        ${JSON.stringify(projection.coverage)}::jsonb,
        ${projection.projected_at}::timestamptz,
        NULL
      )
      ON CONFLICT (tenant_id, scope_key) DO UPDATE SET
        source_account_id = EXCLUDED.source_account_id,
        mailbox_identity_profile_id = EXCLUDED.mailbox_identity_profile_id,
        identity_email = EXCLUDED.identity_email,
        identity_email_norm = EXCLUDED.identity_email_norm,
        source_provider = EXCLUDED.source_provider,
        identity_role = EXCLUDED.identity_role,
        role_source = EXCLUDED.role_source,
        is_owned_reply_identity = EXCLUDED.is_owned_reply_identity,
        account_status = EXCLUDED.account_status,
        mail_enabled = EXCLUDED.mail_enabled,
        coverage_status = EXCLUDED.coverage_status,
        reply_search_coverage_status = EXCLUDED.reply_search_coverage_status,
        freshness_status = EXCLUDED.freshness_status,
        negative_claim_scope = EXCLUDED.negative_claim_scope,
        range_mode = EXCLUDED.range_mode,
        full_history_requested = EXCLUDED.full_history_requested,
        sent_mail_included = EXCLUDED.sent_mail_included,
        provider_result_truncated = EXCLUDED.provider_result_truncated,
        message_count = EXCLUDED.message_count,
        inbound_message_count = EXCLUDED.inbound_message_count,
        outbound_message_count = EXCLUDED.outbound_message_count,
        observed_from_at = EXCLUDED.observed_from_at,
        observed_through_at = EXCLUDED.observed_through_at,
        latest_successful_sync_at = EXCLUDED.latest_successful_sync_at,
        latest_sync_run_id = EXCLUDED.latest_sync_run_id,
        latest_sync_run_status = EXCLUDED.latest_sync_run_status,
        projection_version = EXCLUDED.projection_version,
        source_revision = EXCLUDED.source_revision,
        dependency_revision = EXCLUDED.dependency_revision,
        source_refs_json = EXCLUDED.source_refs_json,
        dependency_refs_json = EXCLUDED.dependency_refs_json,
        coverage_json = EXCLUDED.coverage_json,
        projected_at = EXCLUDED.projected_at,
        invalidated_at = NULL,
        updated_at = NOW()
    `.execute(db)
  }

  private async invalidateMissingScopes(
    db: Kysely<Database>,
    tenantId: string,
    scopeKeys: string[],
    invalidatedAt: Date
  ): Promise<void> {
    const retainedScope = scopeKeys.length
      ? sql`scope_key IN (${sql.join(scopeKeys.map((scopeKey) => sql`${scopeKey}`))})`
      : sql`FALSE`
    await sql`
      UPDATE public.prepared_email_coverage_state
      SET
        coverage_status = 'stale',
        reply_search_coverage_status = 'unknown_insufficient_coverage',
        freshness_status = 'stale',
        negative_claim_scope = 'none',
        invalidated_at = ${invalidatedAt},
        updated_at = ${invalidatedAt}
      WHERE tenant_id = ${tenantId}::uuid
        AND invalidated_at IS NULL
        AND NOT (${retainedScope})
    `.execute(db)
  }

  private mapStoredProjection(row: Record<string, unknown>): PreparedEmailCoverageProjection {
    const coverage = asRecord(row.coverage_json)
    const limitations = Array.isArray(coverage.limitations)
      ? coverage.limitations.filter((value): value is string => typeof value === 'string')
      : []
    return {
      schema: 'sara.prepared-email-coverage-state.v1',
      tenant_id: String(row.tenant_id),
      scope_key: String(row.scope_key),
      source_account_id: row.source_account_id ? String(row.source_account_id) : null,
      mailbox_identity_profile_id: row.mailbox_identity_profile_id
        ? String(row.mailbox_identity_profile_id)
        : null,
      identity_email: row.identity_email ? String(row.identity_email) : null,
      identity_email_norm: row.identity_email_norm ? String(row.identity_email_norm) : null,
      source_provider: row.source_provider ? String(row.source_provider) : null,
      identity_role: this.identityRole(row.identity_role),
      role_source: this.roleSource(row.role_source),
      is_owned_reply_identity: row.is_owned_reply_identity === true,
      account_status: this.accountStatus(row.account_status),
      mail_enabled: typeof row.mail_enabled === 'boolean' ? row.mail_enabled : null,
      coverage_status: this.coverageStatus(row.coverage_status),
      reply_search_coverage_status: this.replyCoverageStatus(row.reply_search_coverage_status),
      freshness_status: this.freshnessStatus(row.freshness_status),
      negative_claim_scope:
        row.negative_claim_scope === 'observed_window_only' ? 'observed_window_only' : 'none',
      range_mode: this.rangeMode(row.range_mode),
      full_history_requested: row.full_history_requested === true,
      sent_mail_included: row.sent_mail_included === true,
      provider_result_truncated: row.provider_result_truncated === true,
      message_count: nonNegativeInteger(row.message_count),
      inbound_message_count: nonNegativeInteger(row.inbound_message_count),
      outbound_message_count: nonNegativeInteger(row.outbound_message_count),
      observed_from_at: toIso(row.observed_from_at as Date | string | null),
      observed_through_at: toIso(row.observed_through_at as Date | string | null),
      latest_successful_sync_at: toIso(row.latest_successful_sync_at as Date | string | null),
      latest_sync_run_id: row.latest_sync_run_id ? String(row.latest_sync_run_id) : null,
      latest_sync_run_status: row.latest_sync_run_status
        ? String(row.latest_sync_run_status)
        : null,
      projection_version: String(row.projection_version),
      source_revision: String(row.source_revision),
      dependency_revision: String(row.dependency_revision),
      source_refs: Array.isArray(row.source_refs_json)
        ? row.source_refs_json.filter((value): value is string => typeof value === 'string')
        : [],
      dependency_refs: Array.isArray(row.dependency_refs_json)
        ? row.dependency_refs_json.filter((value): value is string => typeof value === 'string')
        : [],
      coverage,
      limitations,
      projected_at: toIso(row.projected_at as Date | string | null) ?? new Date(0).toISOString(),
      invalidated_at: toIso(row.invalidated_at as Date | string | null),
    }
  }

  private identityRole(value: unknown): PreparedEmailCoverageProjectionInput['identityRole'] {
    return value === 'business' ||
      value === 'private' ||
      value === 'billing' ||
      value === 'shared_alias'
      ? value
      : 'unclassified'
  }

  private roleSource(value: unknown): PreparedEmailCoverageProjectionInput['roleSource'] {
    return value === 'user_configured' || value === 'provider_metadata' ? value : 'unclassified'
  }

  private accountStatus(value: unknown): PreparedEmailCoverageProjectionInput['accountStatus'] {
    return value === 'active' ||
      value === 'revoked' ||
      value === 'error' ||
      value === 'paused' ||
      value === 'unlinked'
      ? value
      : 'unknown'
  }

  private syncStatus(value: unknown): PreparedEmailCoverageProjectionInput['latestRunStatus'] {
    return value === 'success' || value === 'partial' || value === 'error' ? value : null
  }

  private coverageStatus(value: unknown): PreparedEmailCoverageStatus {
    const values: PreparedEmailCoverageStatus[] = [
      'not_configured',
      'not_started',
      'in_progress',
      'partial',
      'complete_for_observed_window',
      'stale',
      'failed',
      'paused',
      'revoked',
    ]
    return values.includes(value as PreparedEmailCoverageStatus)
      ? (value as PreparedEmailCoverageStatus)
      : 'partial'
  }

  private replyCoverageStatus(value: unknown): PreparedEmailReplySearchCoverageStatus {
    return value === 'complete_for_observed_window' || value === 'partial_cross_account_coverage'
      ? value
      : 'unknown_insufficient_coverage'
  }

  private freshnessStatus(value: unknown): PreparedEmailCoverageFreshness {
    return value === 'current' || value === 'stale' ? value : 'unknown'
  }

  private rangeMode(value: unknown): PreparedEmailCoverageProjection['range_mode'] {
    return value === 'all' || value === 'months' || value === 'future' || value === 'unknown'
      ? value
      : null
  }
}

export const preparedEmailCoverageStateService = new PreparedEmailCoverageStateService()
