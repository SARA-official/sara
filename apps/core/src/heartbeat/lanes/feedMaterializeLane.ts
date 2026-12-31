import { listTenantsWithWork } from '../../db/repositories/tenantWork'
import { listHeartbeatFeedDiscoveryPage } from '../../db/repositories/emailMessage'
import { feedRequeueAbandonedProcessingMessagesRepository } from '../../db/repositories/emailMessage'
import { buildFeedMaterializeDiscoveryQueryRepository } from '../../db/repositories/emailMessage'
type HeartbeatEmailOptions = LaneModuleOptions & { email_repository_tenant_id?: string }


/**
 * Feed Materialize Lane Module
 *
 * Discovers email messages that need feed materialization and claims leases.
 *
 * Discovery predicate:
 * - ai_processing_state = 'completed' (prerequisite: enrichment done)
 * - feed_state IN ('pending', 'error'), with errors admitted only when retry is due
 * - lease available (feed_lease_until IS NULL or expired)
 *
 * Spec: docs/heartbeat-dev-v1/03-scheduler-and-dispatcher.md
 */

import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { getCapturedRuntimeEnvironmentIfPresent } from '../../config/runtimeEnvironment'
import { heartbeatJobOptions, heartbeatLeaseJobId } from '../jobOptions'
import { claimFeedLease, releaseFeedLease } from '../lease'
import { heartbeatEmailLaneTenants, isHeartbeatEmailCanaryDiscoveryEmpty, readHeartbeatTenantRolloutGate, resolveHeartbeatTenantGateForRuntime, resolveHeartbeatEmailCanaryLaneDiscoveryScope } from '../rollout'
import { resolveBackgroundProcessingCutoff } from '../../workers/processingCutoff'
import type {
  LaneModule,
  LaneModuleOptions,
  LaneItem,
  LaneDiscoveryResult,
  LaneClaimResult,
  LaneDispatchResult,
  EmailMessageItem,
  LaneExecutorJobData,
} from './types'

interface FeedDiscoveryContext {
  now: Date
  tenantGate: ReturnType<typeof readHeartbeatTenantRolloutGate>
  demoOwnerTenantId: string | null
  sourceCutoff: Date | undefined
  emailCanaryScope: ReturnType<typeof resolveHeartbeatEmailCanaryLaneDiscoveryScope>
  denied: boolean
}

function resolveFeedDiscoveryContext(options: HeartbeatEmailOptions, now = new Date()): FeedDiscoveryContext {
  const runtimeEnvironment = getCapturedRuntimeEnvironmentIfPresent()
  const configuredTenantGate = readHeartbeatTenantRolloutGate()
  const tenantGate = runtimeEnvironment
    ? resolveHeartbeatTenantGateForRuntime(runtimeEnvironment, configuredTenantGate)
    : configuredTenantGate
  const demoOwnerTenantId = runtimeEnvironment === 'demo'
    ? (tenantGate.tenantAllowlist.values().next().value ?? null)
    : null
  const sourceCutoff = resolveBackgroundProcessingCutoff({
    cutoff: runtimeEnvironment === 'demo' ? process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC : undefined,
    required: runtimeEnvironment === 'demo',
  })
  const emailCanaryScope = resolveHeartbeatEmailCanaryLaneDiscoveryScope(
    options.email_canary_snapshot, 'feed'
  )
  return {
    now, tenantGate, demoOwnerTenantId, sourceCutoff, emailCanaryScope,
    denied: (runtimeEnvironment === 'demo' && tenantGate.defaultDenied) ||
      isHeartbeatEmailCanaryDiscoveryEmpty(tenantGate, emailCanaryScope),
  }
}

/** Admission is shared by normal discovery and both sides of abandoned-lease recovery. */

/** Exact unbounded feed admission query shared by dispatch and the read-only pipeline monitor. */
export function buildFeedMaterializeDiscoveryQuery(options: HeartbeatEmailOptions, context = resolveFeedDiscoveryContext(options)) {
  return buildFeedMaterializeDiscoveryQueryRepository(options, context)
}

export class FeedMaterializeLane implements LaneModule {
  readonly lane: EmailMessageItem['lane'] = 'feed.materialize'

  /**
   * Discover email messages that need feed materialization.
   */
  async discover(options: HeartbeatEmailOptions): Promise<LaneDiscoveryResult> {
    if (!options.email_repository_tenant_id && !options.email_message_scope) {
      const results: LaneDiscoveryResult[] = []
      for (const tenantId of await listTenantsWithWork('mail_feed', heartbeatEmailLaneTenants(resolveFeedDiscoveryContext(options)))) {
        results.push(await this.discover({ ...options, email_repository_tenant_id: tenantId }))
      }
      return { items: results.flatMap(result => result.items), has_more: results.some(result => result.has_more) }
    }

    const { batch_size } = options
    const context = resolveFeedDiscoveryContext(options)
    const query = buildFeedMaterializeDiscoveryQuery(options, context)
    if (!query) return { items: [], has_more: false }
    const { rows: messages, next } = await listHeartbeatFeedDiscoveryPage(options, context, { size: Math.min(500, batch_size + 10) })

    // An immediate arrival handoff must not sweep historical work.
    if (!options.email_message_scope) {
      try {
        await this.requeueAbandonedProcessingMessages(options, context)
      } catch (error) {
        console.error(
          '[FeedMaterializeLane] abandoned-lease requeue failed; continuing with normal discovery:',
          error instanceof Error ? error.message : String(error)
        )
      }
    }

    const items: EmailMessageItem[] = messages.map((message) => ({
      tenant_id: message.tenant_id,
      id: message.id,
      lane: this.lane,
      message_id: message.id,
    }))

    return {
      items,
      has_more: next !== null,
    }
  }

  private async requeueAbandonedProcessingMessages(options: HeartbeatEmailOptions, context: FeedDiscoveryContext): Promise<void> {
    return feedRequeueAbandonedProcessingMessagesRepository(options, context)
  }
  /**
   * Claim a lease on an email message for feed materialization.
   */
  async claim(item: EmailMessageItem, options: HeartbeatEmailOptions): Promise<LaneClaimResult> {
    const { db, worker_id, lease_duration_seconds } = options

    const result = await claimFeedLease(db, item.tenant_id, item.message_id, {
      worker_id,
      lease_duration_seconds,
    })

    if (result.claimed) item.feed_lease_until = result.lease_until ?? undefined
    return {
      claimed: result.claimed,
      item,
      lease_until: result.lease_until ?? undefined,
    }
  }

  /**
   * Dispatch feed executor jobs.
   */
  async dispatch(items: LaneItem[], options: HeartbeatEmailOptions): Promise<LaneDispatchResult> {
    const { queue, worker_id } = options
    const errors: Array<{ item_id: string; error: string }> = []

    let dispatched = 0

    for (const item of items as EmailMessageItem[]) {
      try {
        const leaseUntil = item.feed_lease_until
        if (!leaseUntil) throw new Error('Feed dispatch requires the claimed lease expiry')
        const jobData: LaneExecutorJobData = {
          tenant_id: item.tenant_id,
          lane: this.lane,
          item_id: item.message_id,
          item_type: 'email_message',
          worker_id,
          claimed_at: new Date().toISOString(),
          lease_until: leaseUntil.toISOString(),
        }

        await queue.add(
          `${this.lane}:${item.message_id}`,
          jobData,
          heartbeatJobOptions({
            jobId: heartbeatLeaseJobId({
              lane: this.lane,
              itemId: item.message_id,
              leaseGeneration: leaseUntil.getTime(),
            }),
          })
        )

        dispatched++
      } catch (error) {
        errors.push({
          item_id: item.message_id,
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
   * Release a lease after feed materialization (used by executor).
   */
  async release(
    db: Kysely<Database>,
    item: EmailMessageItem,
    workerId: string,
    success: boolean,
    options: {
      next_retry_at?: Date
      error?: Record<string, any>
    } = {}
  ): Promise<boolean> {
    return releaseFeedLease(db, item.tenant_id, item.message_id, workerId, success, options)
  }
}

/**
 * Singleton instance.
 */
let feedMaterializeLaneInstance: FeedMaterializeLane | null = null

export function getFeedMaterializeLane(): FeedMaterializeLane {
  if (!feedMaterializeLaneInstance) {
    feedMaterializeLaneInstance = new FeedMaterializeLane()
  }
  return feedMaterializeLaneInstance
}
