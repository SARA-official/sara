/**
 * Connector Fetch Lane Module
 *
 * Discovers integration accounts that need syncing and claims leases.
 *
 * Discovery predicate:
 * - heartbeat_sync_enabled = true
 * - COALESCE(next_retry_at, next_sync_at) <= now()
 * - lease available (processing_lease_until IS NULL or expired)
 *
 * Spec: docs/heartbeat-dev-v1/03-scheduler-and-dispatcher.md
 */

import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { notifyIntegrationSyncFailureInfo } from '../../services/IntegrationSyncFailureInfo'
import { accountNeedsOAuthReconnect, OAUTH_RECONNECT_REQUIRED } from '../../services/OAuthReconnectRequired'
import { heartbeatJobOptions } from '../jobOptions'
import { claimIntegrationLease, releaseIntegrationLease } from '../lease'
import { readHeartbeatTenantRolloutGate } from '../rollout'
import type {
  LaneModule,
  LaneModuleOptions,
  LaneItem,
  LaneDiscoveryResult,
  LaneClaimResult,
  LaneDispatchResult,
  IntegrationAccountItem,
  LaneExecutorJobData,
} from './types'

/** Discovery eligibility before tenant admission, also used by the overdue monitor. */
export function buildConnectorFetchEligibilityQuery(db: Kysely<Database>, now = new Date()) {
  return db.selectFrom('integration_account').selectAll()
    .where('heartbeat_sync_enabled', '=', true)
    .where(sql<boolean>`(status IS DISTINCT FROM 'error' OR last_heartbeat_error->>'code' IS DISTINCT FROM ${OAUTH_RECONNECT_REQUIRED})`)
    .where('provider', 'in', ['google', 'microsoft', 'imap', 'caldav'])
    .where((eb) => eb.or([
      eb.and([eb('next_retry_at', 'is not', null), eb('next_retry_at', '<=', now)]),
      eb.and([eb('next_retry_at', 'is', null), eb('next_sync_at', '<=', now)]),
    ]))
    .where((eb) => eb.or([
      eb('processing_lease_until', 'is', null), eb('processing_lease_until', '<', now),
    ]))
}

/** Existing unbounded connector admission query, shared with read-only pipeline monitoring. */
export function buildConnectorFetchDiscoveryQuery(
  options: LaneModuleOptions,
  tenantGate = readHeartbeatTenantRolloutGate(),
) {
  if (tenantGate.defaultDenied) return null
  let query = buildConnectorFetchEligibilityQuery(options.db)
  if (tenantGate.tenantAllowlist.size > 0) {
    query = query.where('tenant_id', 'in', Array.from(tenantGate.tenantAllowlist))
  }
  return query
}

/** Explain tenant-only exclusions without claiming a lease or changing the account's settings. */
export async function recordConnectorTenantExclusions(
  db: Kysely<Database>, tenantGate = readHeartbeatTenantRolloutGate(), now = new Date(),
): Promise<void> {
  if (!tenantGate.defaultDenied && tenantGate.tenantAllowlist.size === 0) return
  let excluded = buildConnectorFetchEligibilityQuery(db, now).clearSelect().select('id')
  if (!tenantGate.defaultDenied) {
    excluded = excluded.where('tenant_id', 'not in', Array.from(tenantGate.tenantAllowlist))
  }
  // Commit the episode marker and its Info together; a failed delivery retries next tick.
  const record = async (trx: Kysely<Database>) => {
    const accounts = await trx.updateTable('integration_account')
      .set({ last_heartbeat_error: sql`jsonb_build_object(
        'code', 'TENANT_NOT_ADMITTED', 'occurred_at',
        CASE WHEN last_heartbeat_error->>'code' = 'TENANT_NOT_ADMITTED'
          THEN COALESCE(last_heartbeat_error->>'occurred_at', ${now.toISOString()}::text)
          ELSE ${now.toISOString()}::text
        END,
        'sync_failure_episode_id', gen_random_uuid()::text
      )` })
      .where('id', 'in', excluded)
      // Upgrade legacy markers once; completed episodes are not rewritten on later ticks.
      .where(sql<boolean>`(last_heartbeat_error->>'code' IS DISTINCT FROM 'TENANT_NOT_ADMITTED'
        OR last_heartbeat_error->>'sync_failure_episode_id' IS NULL)`)
      .returning(['id', 'tenant_id', 'last_heartbeat_error']).execute()
    for (const account of accounts) {
      await notifyIntegrationSyncFailureInfo(trx, {
        tenantId: account.tenant_id, accountId: account.id,
        episodeId: account.last_heartbeat_error!.sync_failure_episode_id,
        reason: 'TENANT_NOT_ADMITTED',
      })
    }
  }
  if (db.isTransaction) await record(db)
  else await db.transaction().execute(record)
}

export class ConnectorFetchLane implements LaneModule {
  readonly lane: IntegrationAccountItem['lane'] = 'connector.fetch'

  /**
   * Discover integration accounts that need syncing.
   */
  async discover(options: LaneModuleOptions): Promise<LaneDiscoveryResult> {
    const { batch_size } = options
    const tenantGate = readHeartbeatTenantRolloutGate()
    await recordConnectorTenantExclusions(options.db, tenantGate)
    const query = buildConnectorFetchDiscoveryQuery(options, tenantGate)
    if (!query) {
      return {
        items: [],
        has_more: false,
      }
    }

    const accounts = await query.limit(batch_size + 10).execute()

    const items: IntegrationAccountItem[] = accounts.flatMap((account) => {
      if (
        account.provider !== 'google' &&
        account.provider !== 'microsoft' &&
        account.provider !== 'imap' &&
        account.provider !== 'caldav'
      ) {
        return []
      }
      return [
        {
          tenant_id: account.tenant_id,
          id: account.id,
          lane: this.lane,
          account_id: account.id,
          provider: account.provider,
        },
      ]
    })

    return {
      items,
      has_more: items.length >= batch_size + 10,
    }
  }

  /**
   * Claim a lease on an integration account.
   */
  async claim(item: IntegrationAccountItem, options: LaneModuleOptions): Promise<LaneClaimResult> {
    const { db, worker_id, lease_duration_seconds } = options

    const result = await claimIntegrationLease(db, item.tenant_id, item.account_id, {
      worker_id,
      lease_duration_seconds,
    })

    return {
      claimed: result.claimed,
      item,
      lease_until: result.lease_until ?? undefined,
    }
  }

  /**
   * Dispatch connector executor jobs.
   */
  async dispatch(items: LaneItem[], options: LaneModuleOptions): Promise<LaneDispatchResult> {
    const { queue, worker_id } = options
    const errors: Array<{ item_id: string; error: string }> = []

    let dispatched = 0

    for (const item of items as IntegrationAccountItem[]) {
      try {
        // Re-read after claim: a refresh may have committed reconnect-required meanwhile.
        const account = await options.db.selectFrom('integration_account')
          .select(['status', 'last_heartbeat_error'])
          .where('tenant_id', '=', item.tenant_id).where('id', '=', item.account_id)
          .where('deleted_at', 'is', null).executeTakeFirst()
        if (!account || accountNeedsOAuthReconnect(account)) continue
        const claimedAt = new Date().toISOString()
        const jobIdRunKey = claimedAt.replace(/[^0-9]/g, '')
        const jobData: LaneExecutorJobData = {
          tenant_id: item.tenant_id,
          lane: this.lane,
          item_id: item.account_id,
          item_type: 'integration_account',
          worker_id,
          claimed_at: claimedAt,
          lease_until: new Date(Date.now() + options.lease_duration_seconds * 1000).toISOString(),
        }

        await queue.add(
          `${this.lane}:${item.account_id}`,
          jobData,
          heartbeatJobOptions({
            jobId: `${this.lane}-${item.account_id}-${jobIdRunKey}`,
          })
        )

        dispatched++
      } catch (error) {
        errors.push({
          item_id: item.account_id,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    return {
      lane: this.lane,
      discovered: items.length,
      claimed: items.length,
      dispatched,
      errors,
    }
  }

  /**
   * Release a lease after processing (used by executor).
   */
  async release(
    db: Kysely<Database>,
    item: IntegrationAccountItem,
    workerId: string,
    success: boolean,
    options: {
      next_sync_at?: Date
      next_retry_at?: Date
      error?: Record<string, any>
    } = {}
  ): Promise<boolean> {
    return releaseIntegrationLease(db, item.tenant_id, item.account_id, workerId, success, options)
  }
}

/**
 * Singleton instance.
 */
let connectorFetchLaneInstance: ConnectorFetchLane | null = null

export function getConnectorFetchLane(): ConnectorFetchLane {
  if (!connectorFetchLaneInstance) {
    connectorFetchLaneInstance = new ConnectorFetchLane()
  }
  return connectorFetchLaneInstance
}
