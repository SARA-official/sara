
/**
 * Heartbeat Lease Helper
 *
 * Shared atomic lease claiming utilities used by all lanes.
 * Performs atomic UPDATE ... WHERE lease expired/null operations.
 *
 * Spec: docs/heartbeat-dev-v1/03-scheduler-and-dispatcher.md
 */

import { sql } from 'kysely'
import { randomUUID } from 'node:crypto'
import type { Kysely } from 'kysely'
import type { Database } from '../config/database'
import { DatabaseConnectionScope } from '../config/database-connection-scope'
import { notificationService } from '../services/NotificationService'
import { accountNeedsOAuthReconnect,OAUTH_RECONNECT_REQUIRED } from '../services/OAuthReconnectRequired'

/**
 * Options for claiming a lease.
 */
export interface LeaseClaimOptions {
  worker_id: string
  lease_duration_seconds: number
}

/**
 * Result of a lease claim attempt.
 */
export interface LeaseClaimResult {
  claimed: boolean
  lease_until: Date | null
  reason?: string
}

/**
 * Generic SQL function call result for lease claims.
 */
interface LeaseClaimSQLResult {
  heartbeat_claim_integration_lease: Record<string, any>
  heartbeat_claim_spam_lease: Record<string, any>
  heartbeat_claim_gate_lease: Record<string, any>
  heartbeat_claim_enrich_lease: Record<string, any>
  heartbeat_claim_feed_lease: Record<string, any>
}

/**
 * Claim a lease on an integration_account for connector processing.
 *
 * Uses the SQL function heartbeat_claim_integration_lease which performs
 * an atomic UPDATE ... WHERE lease expired/null check.
 */
export async function claimIntegrationLease(
  db: Kysely<Database>,
  tenantId: string,
  accountId: string,
  options: LeaseClaimOptions
): Promise<LeaseClaimResult> {
  const result = await sql<
    LeaseClaimSQLResult & {
      result: {
        claimed: boolean
        lease_until: string | null
        reason?: string
      }
    }
  >`
    SELECT CASE WHEN EXISTS (
      SELECT 1 FROM integration_account reconnect_account
      WHERE reconnect_account.tenant_id=${tenantId}::uuid AND reconnect_account.id=${accountId}::uuid
        AND reconnect_account.status='error' AND reconnect_account.last_heartbeat_error->>'code'=${OAUTH_RECONNECT_REQUIRED}
    ) THEN jsonb_build_object('claimed',false,'lease_until',NULL,'reason',${OAUTH_RECONNECT_REQUIRED}::text)
    ELSE heartbeat_claim_integration_lease(
      ${tenantId}::uuid,
      ${accountId}::uuid,
      ${options.worker_id},
      ${options.lease_duration_seconds}
    ) END as result
    `.execute(db)

  const data = result.rows[0]?.result
  if (!data) {
    return { claimed: false, lease_until: null, reason: 'no_result' }
  }

  return {
    claimed: data.claimed,
    lease_until: data.lease_until ? new Date(data.lease_until) : null,
    reason: data.reason,
  }
}

/** Extend only the integration lease still owned by this account's worker. */
export async function extendIntegrationLease(
  db: Kysely<Database>,
  tenantId: string,
  accountId: string,
  workerId: string,
  leaseSeconds: number
): Promise<Date | null> {
  const result = await sql<{ processing_lease_until: Date | string }>`
    UPDATE integration_account
    SET processing_lease_until = now() + ${leaseSeconds} * interval '1 second'
    WHERE tenant_id = ${tenantId}::uuid AND id = ${accountId}::uuid
      AND processing_lease_owner = ${workerId}::text
    RETURNING processing_lease_until
  `.execute(db)
  const leaseUntil = result.rows[0]?.processing_lease_until
  return leaseUntil instanceof Date ? leaseUntil : leaseUntil ? new Date(leaseUntil) : null
}

/**
 * Release a lease on an integration_account after processing.
 */
export async function releaseIntegrationLease(
  db: Kysely<Database>,
  tenantId: string,
  accountId: string,
  workerId: string,
  success: boolean | null,
  options: {
    next_sync_at?: Date
    next_retry_at?: Date
    error?: Record<string, any>
    origin?: 'acceptance' | 'lane_test'
    test_actor?: string
  } = {}
): Promise<boolean> {
  // Persist the visible recovery notice before the SQL function can disable discovery.
  // If that write fails, leave this lease to expire so the canonical queue can retry it.
  let stopping = success === false && options.error?.code === 'MAX_ATTEMPTS_EXCEEDED'
  let preservingReconnect=false
  let origin = options.origin
  let testActor = options.test_actor
  let failure = options.error
  const occurredAt = new Date().toISOString()
  if (success === false) {
    const ownedAccount = await db
      .selectFrom('integration_account')
      .select(['id', 'status', 'last_heartbeat_error'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', accountId)
      .where('processing_lease_owner', '=', workerId)
      .executeTakeFirst()
    if (!ownedAccount) return false
    // Retain explicit test provenance through heartbeat retries; a successful sync/restart clears
    // last_heartbeat_error, so a later unrelated sync never inherits it. Never inspect account text.
    const previous = ownedAccount.last_heartbeat_error
    if(accountNeedsOAuthReconnect(ownedAccount)){
      // Neutral lease release keeps the committed permanent marker byte-for-byte,
      // clears retry scheduling and does not count a new transient failure.
      preservingReconnect=true;stopping=false;failure=undefined
    }
    if (failure?.mail_sync_failed === true) {
      const sameEpisode = previous?.mail_sync_failed === true &&
        typeof previous.sync_failure_started_at === 'string' && Number.isFinite(Date.parse(previous.sync_failure_started_at)) &&
        typeof previous.sync_failure_episode_id === 'string' && /^[0-9a-f-]{36}$/i.test(previous.sync_failure_episode_id)
      failure = { ...failure,
        sync_failure_started_at: sameEpisode ? previous.sync_failure_started_at : occurredAt,
        sync_failure_episode_id: sameEpisode ? previous.sync_failure_episode_id : randomUUID(),
      }
    }
    if (!origin && (previous?.origin === 'acceptance' || previous?.origin === 'lane_test')) {
      origin = previous.origin
      testActor = typeof previous.test_actor === 'string' ? previous.test_actor : undefined
    }
    if (stopping) await notificationService.upsertIntegrationIssue({
      tenantId, accountId, error: options.error, origin, test_actor: testActor,
    })
  }

  let releaseSuccess=preservingReconnect?null:success
  // Lock and re-check in the SAME statement as the canonical release function. A token
  // refresh can commit a reconnect marker after the earlier provenance read above.
  const result = await sql<{
    heartbeat_release_integration_lease: boolean; preserve_reconnect: boolean
  }>`
    WITH lease_account AS MATERIALIZED (
      SELECT (${success === false}::boolean AND status='error'
        AND last_heartbeat_error->>'code'=${OAUTH_RECONNECT_REQUIRED}::text) IS TRUE AS preserve_reconnect
      FROM integration_account
      WHERE tenant_id=${tenantId}::uuid AND id=${accountId}::uuid
        AND processing_lease_owner=${workerId}::text
      FOR UPDATE
    )
    SELECT heartbeat_release_integration_lease(
      ${tenantId}::uuid,
      ${accountId}::uuid,
      ${workerId}::text,
      CASE WHEN preserve_reconnect THEN NULL::boolean ELSE ${releaseSuccess}::boolean END,
      CASE WHEN preserve_reconnect THEN NULL::timestamptz ELSE ${options.next_sync_at || null}::timestamptz END,
      CASE WHEN preserve_reconnect THEN NULL::timestamptz ELSE ${options.next_retry_at || null}::timestamptz END,
      CASE WHEN preserve_reconnect THEN NULL::jsonb ELSE ${
        failure
          ? JSON.stringify({ occurred_at: occurredAt, ...failure,
              ...(origin ? { origin, ...(testActor ? { test_actor: testActor } : {}) } : {}) })
          : null
      }::jsonb END
    ), preserve_reconnect
    FROM lease_account
    `.execute(db)

  if (result.rows[0]?.preserve_reconnect) {
    preservingReconnect = true
    releaseSuccess = null
    failure = undefined
  }
  const released = result.rows[0]?.heartbeat_release_integration_lease ?? false
  if (released && !preservingReconnect) {
    // Notification failure cannot hold the mailbox lease or stop its existing retry cadence.
    const scope = new DatabaseConnectionScope()
    void scope.run(async () => {
      try {
        const { notifyIntegrationSyncFailureInfo } = await import('../services/IntegrationSyncFailureInfo')
        await notifyIntegrationSyncFailureInfo(db, { tenantId, accountId, origin })
      } catch {
        console.error('[Connector sync info]', { accountId, reason: 'notification_not_delivered' })
      } finally { await scope.close() }
    }).catch(() => console.error('[Connector sync info]', { accountId, reason: 'notification_scope_failed' }))
  }
  if (released && releaseSuccess !== null && !stopping) {
    const action = success
      ? notificationService.resolveIntegrationIssue({ tenantId, accountId })
      : notificationService.upsertIntegrationIssue({
          tenantId,
          accountId,
          error: options.error || null, origin, test_actor: testActor,
        })
    void action.catch((error) =>
      console.error('[NotificationService] Failed to update integration heartbeat notification', {
        accountId,
        success,
        error,
      })
    )
  }

  return released
}

/**
 * Claim a lease on an email_message for spam scanning.
 */
export { claimSpamLeaseRepository as claimSpamLease } from '../db/repositories/emailMessage'

/**
 * Release a lease on an email_message after spam scanning.
 */
export async function releaseSpamLease(
  db: Kysely<Database>,
  tenantId: string,
  messageId: string,
  workerId: string,
  success: boolean,
  options: {
    next_retry_at?: Date
    error?: Record<string, any>
  } = {}
): Promise<boolean> {
  const result = await sql<{ heartbeat_release_spam_lease: boolean }>`
    SELECT heartbeat_release_spam_lease(
      ${tenantId}::uuid,
      ${messageId}::uuid,
      ${workerId},
      ${success},
      ${options.next_retry_at || null}::timestamptz,
      ${options.error ? JSON.stringify(options.error) : null}::jsonb
    )
    `.execute(db)

  return result.rows[0]?.heartbeat_release_spam_lease ?? false
}

/**
 * Claim a lease on an email_message for enrichment.
 */
export { claimEnrichLeaseRepository as claimEnrichLease } from '../db/repositories/emailMessage'

/**
 * Claim a lease on an email_message for deterministic gate processing.
 */
export { claimGateLeaseRepository as claimGateLease } from '../db/repositories/emailMessage'

/**
 * Release a lease on an email_message after deterministic gate processing.
 */
export async function releaseGateLease(
  db: Kysely<Database>,
  tenantId: string,
  messageId: string,
  workerId: string,
  success: boolean,
  options: {
    next_retry_at?: Date
    error?: Record<string, any>
    gate_processed_at?: Date
  } = {}
): Promise<boolean> {
  const result = await sql<{ heartbeat_release_gate_lease: boolean }>`
    SELECT heartbeat_release_gate_lease(
      ${tenantId}::uuid,
      ${messageId}::uuid,
      ${workerId},
      ${success},
      ${options.next_retry_at || null}::timestamptz,
      ${options.error ? JSON.stringify(options.error) : null}::jsonb,
      ${options.gate_processed_at || null}::timestamptz
    )
  `.execute(db)

  return result.rows[0]?.heartbeat_release_gate_lease ?? false
}

/**
 * Release a lease on an email_message after enrichment.
 */
export async function releaseEnrichLease(
  db: Kysely<Database>,
  tenantId: string,
  messageId: string,
  workerId: string,
  success: boolean,
  options: {
    next_retry_at?: Date
  } = {}
): Promise<boolean> {
  const result = await sql<{ heartbeat_release_enrich_lease: boolean }>`
    SELECT heartbeat_release_enrich_lease(
      ${tenantId}::uuid,
      ${messageId}::uuid,
      ${workerId},
      ${success},
      ${options.next_retry_at || null}::timestamptz
    )
    `.execute(db)

  return result.rows[0]?.heartbeat_release_enrich_lease ?? false
}

/**
 * Claim a lease on an email_message for feed materialization.
 */
export { claimFeedLeaseRepository as claimFeedLease } from '../db/repositories/emailMessage'

/**
 * Release a lease on an email_message after feed materialization.
 */
export async function releaseFeedLease(
  db: Kysely<Database>,
  tenantId: string,
  messageId: string,
  workerId: string,
  success: boolean,
  options: {
    next_retry_at?: Date
    error?: Record<string, any>
  } = {}
): Promise<boolean> {
  const result = await sql<{ heartbeat_release_feed_lease: boolean }>`
    SELECT heartbeat_release_feed_lease(
      ${tenantId}::uuid,
      ${messageId}::uuid,
      ${workerId},
      ${success},
      ${options.next_retry_at || null}::timestamptz,
      ${options.error ? JSON.stringify(options.error) : null}::jsonb
    )
    `.execute(db)

  return result.rows[0]?.heartbeat_release_feed_lease ?? false
}

/** A queued source changed before execution: release only its existing owned lane claim. */
export { clearUnstartedEmailLaneLeaseRepository as clearUnstartedEmailLaneLease } from '../db/repositories/emailMessage'
