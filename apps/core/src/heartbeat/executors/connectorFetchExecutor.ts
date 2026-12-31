import { microsoftCalendarIdType } from '../../services/microsoftCalendarIdentity'
/**
 * Heartbeat Connector Fetch Executor
 *
 * Executor for connector.fetch lane.
 * Runs provider sync adapter and updates connector retry/sync fields.
 *
 * Spec: docs/heartbeat-dev-v1/04-executors-idempotency-retries.md
 */

import type { Job } from 'bullmq'
import { sql } from 'kysely'
import { env } from '../../config/env'
import { getDatabase } from '../../config/database'
import { createHeartbeatConfig } from '../config'
import { createPipelineRunStore } from '../pipelineRunStore'
import { calculateBackoff, isTransientProviderSyncError, transientProviderNextRetryAt } from '../backoff'
import { extendIntegrationLease, releaseIntegrationLease } from '../lease'
import { emailTriageService } from '../../services/EmailTriageService'
import { emailSenderPolicyService } from '../../services/EmailSenderPolicyService'
import type { SyncProduct } from '../../services/IntegrationSyncProfileService'
import { OAUTH_RECONNECT_REQUIRED } from '../../services/OAuthReconnectRequired'
import { closeOrphanedHeartbeatSyncRuns } from '../../services/AbandonedSyncRunSweepService'
import { isMailEnabled } from '../../services/IntegrationAccountService'

/**
 * Connector fetch executor job data.
 */
export interface ConnectorFetchJobData {
  /** Explicit acceptance provenance, never inferred from an account label or failure text. */
  origin?: 'acceptance' | 'lane_test'
  test_actor?: string
  user_id?: string
  mail_action_command_id?: string
  calendar_series_reconcile?: { calendarId: string; containerId: string; seriesId: string; windowStart: string; windowEnd: string; trigger?: string; idType?: 'restId' | 'restImmutableEntryId' }
  mail_import?: { asset_id: string; version_id: string; job_id: string }
  manual_imap_import?: { request: import('../../services/IntegrationSyncService').ProviderSyncRequest }
  tenant_id: string
  account_id?: string
  item_id?: string
  worker_id: string
}

/**
 * Connector fetch executor result.
 */
export interface ConnectorFetchResult {
  success: boolean
  messages_processed: number
  duration_ms: number
  sync_status?: 'partial'
  continuation_required?: true
  deferred_reason?: 'IMAP_IMPORT_ALREADY_RUNNING'
  /** Transient provider outage: the lease already carries next_retry_at, so the queue must not retry now. */
  provider_retry_scheduled?: true
  error?: string
}

function connectorAttemptStepVersion(jobData: ConnectorFetchJobData): string {
  const runKey = String((jobData as any).claimed_at || Date.now())
    .replace(/[^0-9]/g, '')
    .slice(0, 32)
  return `v3_${runKey || 'adhoc'}`
}

function nextSyncDelaySeconds(provider: string, config: ReturnType<typeof createHeartbeatConfig>, capabilities?: Record<string, any>) {
  if (provider === 'caldav') {
    const seconds = capabilities?.sync_interval_seconds
    if (capabilities?.calendar_service === 'caldav' && seconds === 240) return seconds
    return typeof seconds === 'number' && Number.isInteger(seconds) && seconds >= 300 && seconds <= 900
      ? seconds : 300
  }
  return provider === 'imap' ? config.imapConnectorIntervalSeconds : config.intervalSeconds
}

export function nextHealthySyncAt(provider: string, startedAt: number, config: ReturnType<typeof createHeartbeatConfig>, capabilities?: Record<string, any>): Date {
  const intervalMs = nextSyncDelaySeconds(provider, config, capabilities) * 1000
  // Microsoft and IMAP dispatch may start late in their tick. Use the next grid boundary;
  // a long healthy slice leaves this due time in the past without allowing overlap.
  return new Date(provider === 'microsoft' || provider === 'imap'
    ? (Math.floor(startedAt / intervalMs) + 1) * intervalMs
    : startedAt + intervalMs)
}

function isNativeSyncProvider(provider: unknown): provider is 'google' | 'microsoft' | 'imap' | 'caldav' {
  return provider === 'google' || provider === 'microsoft' || provider === 'imap' || provider === 'caldav'
}

/** Keep the account lease alive while the advisory lock protects a heartbeat fetch. */
function createIntegrationLeaseKeeper(
  db: ReturnType<typeof getDatabase>,
  tenantId: string,
  accountId: string,
  workerId: string,
  leaseSeconds: number
) {
  const intervalMs = Math.min(Math.max(leaseSeconds * 500, 10_000), 30_000)
  let stopped = false
  let renewal: Promise<void> | null = null

  const extend = () => {
    if (stopped || renewal) return
    renewal = extendIntegrationLease(db, tenantId, accountId, workerId, leaseSeconds)
      .then((leaseUntil) => {
        if (!leaseUntil) {
          stopped = true
          clearInterval(timer)
          console.warn(`[ConnectorFetch] Account lease is no longer owned by worker ${workerId}; stopping renewal for ${accountId}`)
        }
      })
      .catch((error) => {
        console.warn(`[ConnectorFetch] Account lease extension failed for ${accountId}: ${
          error instanceof Error ? error.message : String(error)
        }`)
      })
      .finally(() => { renewal = null })
  }

  const timer = setInterval(extend, intervalMs)
  timer.unref()
  return {
    stop: async () => {
      stopped = true
      clearInterval(timer)
      await renewal
    },
  }
}

/** Longest failure message written to `pipeline_run` / `integration_account.last_heartbeat_error`. */
const PROVIDER_SYNC_FAILURE_MESSAGE_MAX_LENGTH = 500

/** Failure messages kept from one sync; enough to see every product, short enough to stay readable. */
const PROVIDER_SYNC_FAILURE_MESSAGE_LIMIT = 4

interface ProductSyncFailure {
  attempts: number
  started_at: string
  next_retry_at: string
  message: string
}

type ProductSyncFailures = Partial<Record<SyncProduct, ProductSyncFailure>>

/** Only our durable product retry marker can defer a product; malformed metadata retries now. */
function readProductSyncFailures(error: Record<string, any> | null | undefined): ProductSyncFailures {
  const failures: ProductSyncFailures = {}
  if (error?.code !== 'PRODUCT_SYNC_FAILED') return failures
  for (const product of ['email', 'calendar', 'contacts'] as const) {
    const value = error.product_failures?.[product]
    if (value && Number.isSafeInteger(value.attempts) && value.attempts > 0 &&
      Number.isFinite(Date.parse(value.started_at)) && Number.isFinite(Date.parse(value.next_retry_at)) &&
      typeof value.message === 'string') failures[product] = value
  }
  return failures
}

/**
 * Native sync creates one durable row per product. The public sync result intentionally does
 * not expose those run IDs, so recognize a healthy heartbeat continuation from the persisted
 * source of truth and bind it to this account execution.
 */
async function findResumableHeartbeatSyncRuns(input: {
  db: ReturnType<typeof getDatabase>
  tenantId: string
  accountId: string
  userId: string
  provider: 'google' | 'microsoft' | 'imap' | 'caldav'
  startedAt: Date
}): Promise<Array<{ id: string; product: string }>> {
  return (await input.db
    .selectFrom('sync_run as sr')
    .innerJoin('integration_account as ia', (join) =>
      join
        .onRef('ia.id', '=', 'sr.integration_account_id')
        .onRef('ia.tenant_id', '=', 'sr.tenant_id')
    )
    .select(['sr.id', 'sr.product'])
    .where('sr.tenant_id', '=', input.tenantId)
    .where('sr.user_id', '=', input.userId)
    .where('sr.integration_account_id', '=', input.accountId)
    .where('sr.run_trigger', '=', 'heartbeat')
    .where('sr.started_at', '>=', input.startedAt)
    .where('sr.status', '=', 'partial')
    .where('ia.tenant_id', '=', input.tenantId)
    .where('ia.id', '=', input.accountId)
    .where('ia.provider', '=', input.provider)
    .where(sql<boolean>`sr.counters -> 'resumable' = 'true'::jsonb`)
    .execute()) as Array<{ id: string; product: string }>
}

/**
 * Turn a failed provider sync result into one honest error message.
 *
 * The provider's own wording is what carries the diagnosis - `invalid_grant`, `consent_required`,
 * `Token refresh failed with provider status 401` - and `NotificationService` classifies the stored
 * error by exactly those substrings, so the message must keep them verbatim rather than replace
 * them with a generic phrase. Results that fail without a message still produce a message, because
 * a failure recorded as an empty string is indistinguishable from a success.
 */
function summarizeProviderSyncFailure(
  provider: string,
  syncResult: { errors?: unknown; results?: Record<string, { errors?: unknown }> }
): string {
  const collected: string[] = []
  const push = (value: unknown) => {
    if (typeof value !== 'string') return
    const trimmed = value.trim()
    if (trimmed.length > 0 && !collected.includes(trimmed)) collected.push(trimmed)
  }

  if (Array.isArray(syncResult.errors)) syncResult.errors.forEach(push)
  for (const product of Object.values(syncResult.results ?? {})) {
    if (Array.isArray(product?.errors)) product.errors.forEach(push)
  }

  if (collected.length === 0) {
    return `${provider} sync reported failure without an error message`
  }

  const message = collected.slice(0, PROVIDER_SYNC_FAILURE_MESSAGE_LIMIT).join('; ')
  return message.length > PROVIDER_SYNC_FAILURE_MESSAGE_MAX_LENGTH
    ? `${message.slice(0, PROVIDER_SYNC_FAILURE_MESSAGE_MAX_LENGTH - 1)}…`
    : message
}

/**
 * Execute connector fetch for a single integration account.
 *
 * 1. Claim pipeline run for idempotency
 * 2. Run provider sync adapter
 * 3. Update integration_account sync fields
 * 4. Mark pipeline run success/error
 * 5. Release lease with appropriate next_sync_at
 */
export async function executeConnectorFetch(
  job: Job<ConnectorFetchJobData>
): Promise<ConnectorFetchResult> {
  if (job.data.mail_import || job.data.calendar_series_reconcile || job.data.manual_imap_import) {
    return executeConnectorFetchOwned(job)
  }
  const accountId = job.data.account_id ?? job.data.item_id
  if (!accountId) throw new Error('Connector fetch job missing account identifier')
  const startedAt = Date.now()
  // Account leases can expire during a healthy long fetch. Do not let repeated jobs for that
  // account consume every connector slot while other mailboxes wait (measured on Demo).
  // As with IMAP imports, use a connection-affine try-lock: contention never waits in a slot.
  return getDatabase().connection().execute(async connection => {
    const lockKey = `connector-fetch:${job.data.tenant_id}:${accountId}`
    const locked = await sql<{ acquired: boolean }>`select pg_try_advisory_lock(hashtextextended(${lockKey}, 0)) as acquired`.execute(connection)
    if (!locked.rows[0]?.acquired) {
      job.log('[ConnectorFetch] Account fetch already active; leaving retry state and lease to its owner')
      return { success: true, messages_processed: 0, duration_ms: Date.now() - startedAt,
        sync_status: 'partial' as const, continuation_required: true as const }
    }
    const lockAcquiredAt = new Date()
    try {
      try {
        await closeOrphanedHeartbeatSyncRuns({
          db: connection,
          tenantId: job.data.tenant_id,
          accountId,
          before: lockAcquiredAt,
        })
      } catch (error) {
        console.warn('[ConnectorFetch] Orphaned heartbeat sync-run cleanup failed; continuing fetch', error)
      }
      return await executeConnectorFetchOwned(job)
    } finally {
      await sql`select pg_advisory_unlock(hashtextextended(${lockKey}, 0))`.execute(connection)
    }
  })
}

async function executeConnectorFetchOwned(
  job: Job<ConnectorFetchJobData>
): Promise<ConnectorFetchResult> {
  if (job.data.mail_import) {
    const { executeMailImport } = await import('../../services/MailImportService')
    return executeMailImport(job as Job<import('../../services/MailImportService').MailImportJobData>)
  }
  if (job.data.mail_action_command_id) {
    const startedAt = Date.now()
    const { emailReadStateService } = await import('../../services/EmailReadStateService')
    const result = await emailReadStateService.consumeCommand({ tenantId: job.data.tenant_id,
      userId: job.data.user_id || '', accountId: job.data.account_id ?? job.data.item_id ?? '',
      commandId: job.data.mail_action_command_id })
    // Command ledger owns retries; never release/change the account sync lease or retry state.
    return { success: true, messages_processed: result.status === 'succeeded' ? 1 : 0,
      duration_ms: Date.now() - startedAt }
  }
  if (job.data.calendar_series_reconcile) {
    // Independent calendar jobs do not claim/release the account tick lease or alter its retry schedule.
    const startedAt = Date.now()
    const account = await getDatabase().selectFrom('integration_account').selectAll()
      .where('id', '=', job.data.account_id ?? job.data.item_id!)
      .where('tenant_id', '=', job.data.tenant_id).where('user_id', '=', job.data.user_id || '')
      .where('provider', '=', 'microsoft').where('status', '=', 'active')
      .where('deleted_at', 'is', null).executeTakeFirst()
    if (!account || !job.data.user_id) throw new Error('Microsoft series account is no longer available to its owner')
    if ((job.data.calendar_series_reconcile.idType ?? 'restId') !== microsoftCalendarIdType(account))
      throw new Error('Stale Microsoft calendar series job identity format; rerun through the canonical calendar sync')
    const { integrationAccountService } = await import('../../services/IntegrationAccountService')
    if (!(account.enabled_products as any)?.calendar) {
      job.log('[CalendarSeries] Calendar product disabled; skipping queued job')
      return { success: true, messages_processed: 0, duration_ms: Date.now() - startedAt }
    }
    if (job.data.calendar_series_reconcile.trigger === 'heartbeat') {
      const { integrationSyncProfileService } = await import('../../services/IntegrationSyncProfileService')
      const profile = await integrationSyncProfileService.getProfile(job.data.tenant_id, job.data.user_id, 'microsoft')
      if (!account.heartbeat_sync_enabled || !integrationAccountService.getAccountAutoSyncProducts(account as any, profile.periodic_sync_products).includes('calendar')) {
        job.log('[CalendarSeries] Calendar automatic sync disabled; skipping queued job')
        return { success: true, messages_processed: 0, duration_ms: Date.now() - startedAt }
      }
    }
    const { externalSyncService } = await import('../../services/ExternalSyncService')
    const accessToken = await integrationAccountService.getValidAccessToken(account as any)
    const count = await externalSyncService.reconcileMicrosoftCalendarSeries({
      tenantId: job.data.tenant_id, userId: job.data.user_id, account: account as any, accessToken,
      ...job.data.calendar_series_reconcile,
    })
    return { success: true, messages_processed: count, duration_ms: Date.now() - startedAt }
  }
  if (job.data.manual_imap_import) {
    const { executeImapBackgroundSync } = await import('../../services/ImapBackgroundSyncService')
    return executeImapBackgroundSync(job as Job<import('../../services/ImapBackgroundSyncService').ImapBackgroundSyncJob>)
  }
  const { tenant_id, worker_id } = job.data
  const account_id = job.data.account_id ?? job.data.item_id
  if (!account_id) {
    throw new Error('Connector fetch job missing account identifier')
  }
  const db = getDatabase()
  const config = createHeartbeatConfig(process.env as any)
  const store = createPipelineRunStore(db)
  const stepVersion = connectorAttemptStepVersion(job.data)

  const startedAt = Date.now()

  job.log(`[ConnectorFetch] Starting fetch for account ${account_id}`)

  // Get integration account details
  const account = await db
    .selectFrom('integration_account')
    .selectAll()
    .where('id', '=', account_id)
    .where('tenant_id', '=', tenant_id)
    .executeTakeFirst()

  if (!account) {
    throw new Error(`Integration account not found: ${account_id}`)
  }

  const explicitOrigin = job.data.origin ?? job.data.manual_imap_import?.request.origin
    ?? account.last_heartbeat_error?.origin
  const runOrigin = explicitOrigin === 'acceptance' || explicitOrigin === 'lane_test' ? explicitOrigin : undefined
  const runTestActor = job.data.test_actor ?? account.last_heartbeat_error?.test_actor
  const priorFailureCount = Number(account.processing_attempts ?? 0)
  if (!Number.isSafeInteger(priorFailureCount) || priorFailureCount < 0) {
    throw new Error(`Invalid connector retry count for account ${account_id}`)
  }
  // The pipeline step version is unique per heartbeat dispatch, so claimResult.attempt starts at
  // one on every tick. The account counter persists failed releases across those fresh steps.
  const retryAttempt = priorFailureCount + 1

  // This queue is owned by the legacy native sync path. A queued job can outlive discovery and
  // still target an account that has since become generic (provider=NULL, connector_key set), or
  // contain an unsupported provider from an older dispatcher. Deny it before creating a pipeline
  // attempt, touching the lease, resolving credentials, or making provider calls.
  const connectorKey = (account as typeof account & { connector_key?: string | null }).connector_key
  if (
    !isNativeSyncProvider(account.provider) ||
    !account.user_id ||
    (connectorKey != null && connectorKey !== account.provider)
  ) {
    const error = `Unsupported native sync account: ${account.provider ?? 'no native provider'}`
    job.log(`[ConnectorFetch] ${error}; skipping stale or generic job`)
    return {
      success: false,
      messages_processed: 0,
      duration_ms: Date.now() - startedAt,
      error,
    }
  }

  // P5 (/P5, decided 2026-11-13): an EMPTY tick (nothing fetched, no continuation, no error)
  // leaves no pipeline_run row; its counters live in sync_run. The step version is unique per
  // dispatch (claimed_at), so the claim is not what makes a tick exactly-once - the BullMQ job, the
  // account lease and the advisory lock above are. The row is therefore claimed lazily, only when
  // there is something to record: an error, a continuation or a non-empty success. Claim itself,
  // key and metadata are unchanged.
  let runId = null as string | null
  const claimRun = async (): Promise<string | null> => {
    if (runId) return runId
    const claimResult = await store.claimConnector({
      tenant_id,
      provider: account.provider as string,
      account_id,
      worker_id,
      // v3: connector fetches are periodic; scope idempotency to this claimed attempt.
      step_version: stepVersion,
      metadata: {
        provider: account.provider,
        account_label: account.account_label,
        ...(runOrigin ? { origin: runOrigin, ...(typeof runTestActor === 'string' ? { test_actor: runTestActor } : {}) } : {}),
      },
    })
    job.log(
      `[ConnectorFetch] Pipeline run claim: ${claimResult.reason}, run_id: ${claimResult.run_id}, retry_attempt: ${retryAttempt}`
    )
    // Same job re-delivered after its success row already exists: nothing left to record.
    if (!claimResult.claimed && claimResult.reason === 'already_succeeded') return null
    if (!claimResult.run_id) throw new Error('Failed to claim pipeline run')
    runId = claimResult.run_id
    return runId
  }

  // Commands, series reconciliation and manual IMAP imports returned before this point.
  const leaseKeeper = createIntegrationLeaseKeeper(db, tenant_id, account_id, worker_id, config.leaseSeconds)
  const releaseOwnedLease = async (...args: Parameters<typeof releaseIntegrationLease>) => {
    // Drain an in-flight extension before releasing ownership on every terminal path.
    await leaseKeeper.stop()
    const [leaseDb, tenant, account, worker, success, options] = args
    return releaseIntegrationLease(leaseDb, tenant, account, worker, success, { origin: runOrigin, ...options })
  }

  // Execute the fetch
  let messagesProcessed = 0
  let error: Error | undefined
  let mailSyncFailed = isMailEnabled(account)

  try {
    const { integrationSyncProfileService } =
      await import('../../services/IntegrationSyncProfileService')
    const { integrationSyncService } = await import('../../services/IntegrationSyncService')
    const { integrationAccountService } = await import('../../services/IntegrationAccountService')

    let syncResult: Awaited<ReturnType<typeof integrationSyncService.runProviderSync>>
    let emailSyncedCount = 0
    let productsDue: SyncProduct[] = []
    const productFailures = readProductSyncFailures(account.last_heartbeat_error)

    switch (account.provider) {
      case 'google':
      case 'microsoft':
      case 'imap':
      case 'caldav': {
        const profile = await integrationSyncProfileService.getProfile(
          tenant_id,
          account.user_id,
          account.provider as any
        )
        const configuredProducts = integrationAccountService.getAccountAutoSyncProducts(
          account as any,
          profile.periodic_sync_products
        ).filter(product => product !== 'email' || isMailEnabled(account))
        for (const product of Object.keys(productFailures) as SyncProduct[]) {
          if (!configuredProducts.includes(product)) delete productFailures[product]
        }
        productsDue = configuredProducts.filter(product => !productFailures[product] ||
          Date.parse(productFailures[product]!.next_retry_at) <= startedAt)
        mailSyncFailed = configuredProducts.includes('email')
        syncResult = productsDue.length ? await integrationSyncService.runProviderSync({
          tenantId: tenant_id,
          userId: account.user_id,
          provider: account.provider as any,
          request: integrationSyncService.buildRequestFromProfile(profile, {
            account_scope: 'connected_account',
            products: productsDue,
          }),
          trigger: 'heartbeat',
          connectedAccountId: account.id,
        }) : { success: true, account_scope: 'connected_account', accounts_scanned: 0, accounts: [], results: {} }
        const deferredProducts = configuredProducts.filter(product => !productsDue.includes(product))
        if (deferredProducts.length) job.log(`[ConnectorFetch] Product backoff retained: ${deferredProducts.join(', ')}`)
        emailSyncedCount = Number(syncResult.results?.email?.synced_count || 0)
        mailSyncFailed = mailSyncFailed && syncResult.results?.email?.success !== true && emailSyncedCount === 0
        break
      }
      default:
        throw new Error(`Unsupported provider: ${account.provider}`)
    }

    messagesProcessed =
      Number(syncResult.results?.calendar?.synced_count || 0) +
      Number(syncResult.results?.contacts?.synced_count || 0) +
      emailSyncedCount

    // Product sync_run rows are the business outcomes. A healthy sibling must not clear a
    // failed product or spend the shared credential retry budget. Keep its existing backoff
    // in account JSON while healthy products continue through this same heartbeat executor.
    const productResults = Object.entries(syncResult.results || {}) as Array<[SyncProduct, { success?: boolean; errors?: unknown }]>
    const healthyProductCount = productResults.filter(([, result]) => result.success === true).length
    const failureMessage = syncResult.success !== true
      ? summarizeProviderSyncFailure(account.provider, syncResult) : null
    const credentialFailure = failureMessage !== null && /invalid_grant|invalid_client|invalid credentials|unauthori[sz]ed|authentication|refresh[_ ]token|consent_required|interaction_required/i.test(failureMessage)
    const isolatedGoogleCalendar = account.provider === 'google' &&
      productResults.length === 1 && productResults[0][0] === 'calendar' &&
      productResults[0][1].success === false && !credentialFailure
    // Contacts and calendar of one DAV login back off on their own.
    const isolatedDavProduct = account.provider === 'caldav' && productResults.length === 1 &&
      productResults[0][1].success === false && (account.enabled_products as any)?.calendar === true &&
      (account.enabled_products as any)?.contacts === true && !credentialFailure
    // No healthy product means an account-wide failure still takes the established retry/auth path.
    if (syncResult.success !== true && healthyProductCount === 0 && !isolatedGoogleCalendar && !isolatedDavProduct) {
      throw new Error(failureMessage!)
    }
    for (const [product, result] of productResults) {
      if (result.success === true) {
        delete productFailures[product]
      } else {
        const previous = productFailures[product]
        const priorMailAttempts = product === 'email' && account.last_heartbeat_error?.mail_sync_failed === true
          ? priorFailureCount : 0
        const attempts = (previous?.attempts ?? priorMailAttempts) + 1
        const message = summarizeProviderSyncFailure(account.provider, { results: { [product]: result } })
        const retry = isTransientProviderSyncError(new Error(message))
          ? transientProviderNextRetryAt(attempts)
          : calculateBackoff(attempts, config.retryScheduleSeconds, config.maxAttempts).nextRetryAt
            ?? new Date(Date.now() + 60 * 60 * 1000)
        const priorMailStartedAt = product === 'email' &&
          Number.isFinite(Date.parse(account.last_heartbeat_error?.sync_failure_started_at ?? ''))
          ? account.last_heartbeat_error!.sync_failure_started_at as string : undefined
        productFailures[product] = { attempts, message,
          started_at: previous?.started_at ?? priorMailStartedAt ?? new Date(startedAt).toISOString(),
          next_retry_at: retry.toISOString() }
      }
    }
    const pendingProducts = Object.keys(productFailures) as SyncProduct[]
    if (pendingProducts.length) {
      const productError = {
        code: 'PRODUCT_SYNC_FAILED',
        message: pendingProducts.map(product => `${product}: ${productFailures[product]!.message}`).join('; '),
        occurred_at: new Date().toISOString(),
        product_failures: productFailures,
        mail_sync_failed: Boolean(productFailures.email),
        ...(productFailures.email ? { sync_failure_started_at: productFailures.email.started_at,
          ...(typeof account.last_heartbeat_error?.sync_failure_episode_id === 'string'
            ? { sync_failure_episode_id: account.last_heartbeat_error.sync_failure_episode_id } : {}) } : {}),
        ...(runOrigin ? { origin: runOrigin, ...(typeof runTestActor === 'string' ? { test_actor: runTestActor } : {}) } : {}),
      }
      const owned = await db.updateTable('integration_account')
        .set({ last_heartbeat_error: productError as any, updated_at: new Date() })
        .where('tenant_id', '=', tenant_id).where('id', '=', account_id)
        .where('user_id', '=', account.user_id).where('provider', '=', account.provider)
        .where('processing_lease_owner', '=', worker_id)
        .where(sql<boolean>`(status IS DISTINCT FROM 'error' OR last_heartbeat_error->>'code' IS DISTINCT FROM ${OAUTH_RECONNECT_REQUIRED})`)
        .returning('id').executeTakeFirst()
      const productRunId = await claimRun()
      if (productRunId) await store.markError(productRunId, productError)
      const nextProductRetry = new Date(Math.min(...pendingProducts.map(product => Date.parse(productFailures[product]!.next_retry_at))))
      // Neutral release retains the error and clears account-wide next_retry_at. If every
      // configured product is deferred, wake at its existing retry deadline rather than spin.
      await releaseOwnedLease(db, tenant_id, account_id, worker_id, null, owned ? {
        next_sync_at: productsDue.length ? nextHealthySyncAt(account.provider, startedAt, config, account.capabilities) : nextProductRetry,
      } : {})
      if (owned) {
        try {
          const { notificationService } = await import('../../services/NotificationService')
          await notificationService.upsertIntegrationIssue({
            tenantId: tenant_id, accountId: account_id, error: productError,
            origin: runOrigin, test_actor: typeof runTestActor === 'string' ? runTestActor : undefined,
          })
        } catch {
          job.log('[ConnectorFetch] Product issue notification could not be delivered')
        }
      }
      // The queue slice completed; retry only the failed product on the existing heartbeat.
      return { success: true, messages_processed: messagesProcessed,
        duration_ms: Date.now() - startedAt, sync_status: 'partial', continuation_required: true,
        error: productError.message }
    }

    const resumableSyncRuns = await findResumableHeartbeatSyncRuns({
      db,
      tenantId: tenant_id,
      accountId: account_id,
      userId: account.user_id,
      provider: account.provider,
      startedAt: new Date(startedAt),
    })
    const continuationRequired = resumableSyncRuns.length > 0
    job.log(
      continuationRequired
        ? `[ConnectorFetch] Sync made resumable partial progress, processed ${messagesProcessed} messages`
        : `[ConnectorFetch] Sync completed, processed ${messagesProcessed} messages`
    )

    try {
      const triageSettings = await emailTriageService.getEffectiveSettings({
        tenantId: tenant_id,
        userId: account.user_id,
      })
      if (triageSettings.sender_suggestion_enabled && emailSyncedCount > 0) {
        const backfill = await emailSenderPolicyService.backfillSuggestionsFromInbox({
          tenantId: tenant_id,
          userId: account.user_id,
          limit: 400,
          sourceReceivedAfter: env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
            ? new Date(env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC)
            : undefined,
          config: {
            enabled: triageSettings.sender_suggestion_enabled,
            minConfidence: triageSettings.sender_suggestion_min_confidence,
            blacklistKeywords:
              triageSettings.sender_suggestion_blacklist_keywords.length > 0
                ? triageSettings.sender_suggestion_blacklist_keywords
                : triageSettings.sender_suggestion_keywords,
            whitelistKeywords: triageSettings.sender_suggestion_whitelist_keywords,
            matchFields: triageSettings.sender_suggestion_match_fields,
            matchMode: triageSettings.sender_suggestion_match_mode,
          },
        })
        job.log(
          `[ConnectorFetch] Suggestion backfill scanned=${backfill.scanned} created=${backfill.created}`
        )
      }
    } catch (backfillError) {
      job.log(
        `[ConnectorFetch] Suggestion backfill skipped: ${
          backfillError instanceof Error ? backfillError.message : String(backfillError)
        }`
      )
    }

    // Only healthy/partial progress uses the tick grid; provider failure backoff is unchanged.
    const nextSyncAt = nextHealthySyncAt(account.provider, startedAt, config, account.capabilities)

    if (continuationRequired) {
      const durationMs = Date.now() - startedAt
      const continuationRunId = await claimRun()
      if (continuationRunId) await db
        .updateTable('pipeline_run')
        .set({
          metadata: sql`coalesce(metadata, '{}'::jsonb) || ${JSON.stringify({
            sync_status: 'partial',
            continuation_required: true,
            resumable_sync_run_ids: resumableSyncRuns.map((run) => run.id),
          })}::jsonb` as any,
        })
        .where('tenant_id', '=', tenant_id)
        .where('id', '=', continuationRunId)
        // A fresh SQL claim has status=pending; retry claims use running. The claimed
        // worker owns both, so bind metadata to that owner rather than a retry-only status.
        .where('worker_id', '=', worker_id)
        .returning('id')
        .executeTakeFirstOrThrow()

      // The executor slice completed cleanly, but the business sync did not. Preserve the
      // native sync service's confirmed cursors and allow its existing cadence to continue it.
      if (continuationRunId) await store.markSuccess(continuationRunId, durationMs)
      await releaseOwnedLease(db, tenant_id, account_id, worker_id, null, {
        next_sync_at: nextSyncAt,
      })

      return {
        success: true,
        messages_processed: messagesProcessed,
        duration_ms: durationMs,
        sync_status: 'partial',
        continuation_required: true,
      }
    }

    // Mark pipeline run as successful
    const durationMs = Date.now() - startedAt
    if (messagesProcessed > 0) {
      const successRunId = await claimRun()
      if (successRunId) await store.markSuccess(successRunId, durationMs)
    }

    // Release lease with success
    await releaseOwnedLease(db, tenant_id, account_id, worker_id, true, {
      next_sync_at: nextSyncAt,
    })

    return {
      success: true,
      messages_processed: messagesProcessed,
      duration_ms: durationMs,
    }
  } catch (err) {
    error = err instanceof Error ? err : new Error(String(err))
    if (account.provider === 'imap' && (err as { code?: string })?.code === 'IMAP_IMPORT_ALREADY_RUNNING') {
      // A manual history import owns the same mailbox. Defer this periodic read without
      // consuming credential-failure attempts or disabling the owner's automatic sync.
      // A deferred tick did no work: like any empty tick it leaves no row unless one was already claimed.
      if (runId) {
        await db.updateTable('pipeline_run').set({
          metadata: sql`coalesce(metadata, '{}'::jsonb) || '{"deferred_reason":"IMAP_IMPORT_ALREADY_RUNNING"}'::jsonb` as any,
        }).where('tenant_id', '=', tenant_id).where('id', '=', runId).execute()
        await store.markSuccess(runId, Date.now() - startedAt)
      }
      await releaseOwnedLease(db, tenant_id, account_id, worker_id, null, {
        next_sync_at: new Date(Date.now() + nextSyncDelaySeconds(account.provider, config, account.capabilities) * 1000),
      })
      return { success: true, messages_processed: 0, duration_ms: Date.now() - startedAt,
        sync_status: 'partial', continuation_required: true }
    }
    job.log(`[ConnectorFetch] Error: ${error.message}`)

    // Transient provider outages retry at most ten minutes later, even after fast retries
    // are exhausted. Other failures retain their existing schedule and reconnect path.
    const backoff = calculateBackoff(retryAttempt, config.retryScheduleSeconds, config.maxAttempts)
    const transientProviderFailure = isTransientProviderSyncError(error)
    const nextRetryAt = transientProviderFailure ? transientProviderNextRetryAt(retryAttempt)
      : backoff.nextRetryAt ?? new Date(Date.now() + 60 * 60 * 1000)
    if (transientProviderFailure) job.log(`[ConnectorFetch] backoff: provider=${account.provider}; consecutive_failures=${retryAttempt}; next attempt at ${nextRetryAt.toISOString()}`)

    // Mark pipeline run as errored
    const errorRunId = await claimRun()
    if (errorRunId) await store.markError(
      errorRunId,
      {
        code: 'SYNC_ERROR',
        message: error.message,
        json: {
          attempt: retryAttempt,
          next_retry_at: nextRetryAt?.toISOString(),
        },
      },
      { next_retry_at: nextRetryAt }
    )

    // Release lease with retry info
    await releaseOwnedLease(db, tenant_id, account_id, worker_id, false, {
      origin: runOrigin,
      test_actor: typeof runTestActor === 'string' ? runTestActor : undefined,
      next_sync_at: nextRetryAt ?? undefined,
      next_retry_at: nextRetryAt ?? undefined,
      error: {
        code: 'SYNC_ERROR',
        message: error.message,
        mail_sync_failed: mailSyncFailed,
      },
    })

    return {
      success: false,
      messages_processed: messagesProcessed,
      duration_ms: Date.now() - startedAt,
      ...(transientProviderFailure ? { provider_retry_scheduled: true as const } : {}),
      error: error.message,
    }
  } finally {
    await leaseKeeper.stop()
  }
}

/**
 * Create a connector fetch executor job data.
 */
export function createConnectorFetchJobData(params: {
  tenant_id: string
  account_id: string
  worker_id: string
}): ConnectorFetchJobData {
  return {
    tenant_id: params.tenant_id,
    account_id: params.account_id,
    worker_id: params.worker_id,
  }
}
