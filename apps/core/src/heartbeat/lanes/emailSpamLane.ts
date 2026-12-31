import { listTenantsWithWork } from '../../db/repositories/tenantWork'
import { learnFromSignals } from '../executors/emailSpamLearn'
import { listHeartbeatSpamDiscoveryPage } from '../../db/repositories/emailMessage'
import { spamRequeueAbandonedProcessingMessagesRepository } from '../../db/repositories/emailMessage'
import { buildEmailSpamDiscoveryQueryRepository } from '../../db/repositories/emailMessage'
type HeartbeatEmailOptions = LaneModuleOptions & { email_repository_tenant_id?: string }


/**
 * Email Spam Scan Lane Module
 *
 * Discovers email messages that need spam scanning and claims leases.
 *
 * Discovery predicate:
 * - spam_state = 'pending' OR (spam_state = 'error' AND retry due)
 * - lease available (spam_lease_until IS NULL or expired)
 *
 * Spec: docs/heartbeat-dev-v1/03-scheduler-and-dispatcher.md
 */

import { type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { getCapturedRuntimeEnvironmentIfPresent } from '../../config/runtimeEnvironment'

import { resolveBackgroundProcessingCutoff } from '../../workers/processingCutoff'
import { heartbeatJobOptions, heartbeatLeaseJobId } from '../jobOptions'
import { claimSpamLease, releaseSpamLease } from '../lease'
import { heartbeatEmailLaneTenants, isHeartbeatEmailCanaryDiscoveryEmpty, readHeartbeatTenantRolloutGate, resolveHeartbeatTenantGateForRuntime, resolveHeartbeatEmailCanaryLaneDiscoveryScope, type HeartbeatEmailCanaryDiscoveryScope } from '../rollout'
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

/**
 * How many lease-lengths a spam lease must be stale before the sweep treats it as abandoned.
 * Same value and same reasoning as the gate lane: long enough that a slow-but-live worker is never
 * stolen from, short enough that a crashed worker's row is recovered on the next tick.
 */
import { ABANDONED_SPAM_LEASE_GRACE_MULTIPLIER } from '../../config/emailLaneRepositoryConstants'
export { ABANDONED_SPAM_LEASE_GRACE_MULTIPLIER }

/**
 * Recency bound for the spam sweep when no `abandoned_lease_recovery_days` setting exists.
 *
 * DELIBERATELY 7, where the gate lane's default is 60, and the difference is the whole point.
 *
 * The gate lane's 60 was safe there because its stuck cohort was months old and therefore fell
 * outside the window. Measured on this lane 2026-09-09, the same 60 would NOT be safe: of 2,827
 * orphaned spam rows (leases 27 to 171 days stale), **2,823 are younger than 60 days** and would be
 * released on the first tick after deploy — reproducing, in a different lane, exactly the unattended
 * data release the gate window was added to prevent.
 *
 * A recency window is not a safety property by itself. It is safe only while the historical cohort
 * is older than the default, which is a fact about the data and not about the code.
 *
 * 7 releases 0 of the current backlog and still recovers everything a fence is for: a spam lease is
 * 120s, abandonment is detected within minutes, and 7 days covers a week-long outage. Anything older
 * is a historical backlog, which is an operator's release decision with a row count and a rollback —
 * not something a lane should do to itself on the first tick.
 *
 * Same settings key as the gate, so there is one lever rather than two vocabularies: setting
 * `abandoned_lease_recovery_days` overrides this, and `0` means unlimited and WILL release the
 * backlog. That is how the release is meant to happen — deliberately.
 */
import { DEFAULT_ABANDONED_SPAM_LEASE_RECOVERY_DAYS } from '../../config/emailLaneRepositoryConstants'
export { DEFAULT_ABANDONED_SPAM_LEASE_RECOVERY_DAYS }

interface SpamDiscoveryContext {
  now: Date
  runtimeEnvironment: ReturnType<typeof getCapturedRuntimeEnvironmentIfPresent>
  tenantGate: ReturnType<typeof readHeartbeatTenantRolloutGate>
  demoOwnerTenantId: string | null
  sourceCutoff: Date | undefined
  emailCanaryScope: HeartbeatEmailCanaryDiscoveryScope
  denied: boolean
}

function resolveSpamDiscoveryContext(options: HeartbeatEmailOptions, now = new Date()): SpamDiscoveryContext {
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
    options.email_canary_snapshot, 'spam'
  )
  return {
    now, runtimeEnvironment, tenantGate, demoOwnerTenantId, sourceCutoff, emailCanaryScope,
    denied: (runtimeEnvironment === 'demo' && tenantGate.defaultDenied) ||
      isHeartbeatEmailCanaryDiscoveryEmpty(tenantGate, emailCanaryScope),
  }
}

/** Exact unbounded spam admission query shared by dispatch and the read-only pipeline monitor. */
export function buildEmailSpamDiscoveryQuery(options: HeartbeatEmailOptions, context = resolveSpamDiscoveryContext(options)) {
  return buildEmailSpamDiscoveryQueryRepository(options, context)
}

export class EmailSpamLane implements LaneModule {
  readonly lane: EmailMessageItem['lane'] = 'email.spam_scan'

  /**
   * Discover email messages that need spam scanning.
   */
  async discover(options: HeartbeatEmailOptions): Promise<LaneDiscoveryResult> {
    if (!options.email_repository_tenant_id && !options.email_message_scope) {
      const results: LaneDiscoveryResult[] = []
      for (const tenantId of await listTenantsWithWork('mail_spam', heartbeatEmailLaneTenants(resolveSpamDiscoveryContext(options)))) {
        results.push(await this.discover({ ...options, email_repository_tenant_id: tenantId }))
      }
      return { items: results.flatMap(result => result.items), has_more: results.some(result => result.has_more) }
    }

    const { batch_size } = options

    const now = new Date()
    const context = resolveSpamDiscoveryContext(options, now)
    const { tenantGate, demoOwnerTenantId, sourceCutoff, emailCanaryScope } = context
    const query = buildEmailSpamDiscoveryQuery(options, context)
    const tenantId = options.email_repository_tenant_id
    const allowed = heartbeatEmailLaneTenants(context)
    const learningEnabled = context.runtimeEnvironment === 'demo'
      ? tenantId === demoOwnerTenantId && sourceCutoff
      : process.env.SARA_DEPLOYMENT_MODE === 'foss'
    if (learningEnabled && tenantId && !options.email_message_scope && (!allowed || allowed.has(tenantId)) &&
        !(emailCanaryScope.mode === 'target_blocked' && emailCanaryScope.targetTenantId === tenantId)) {
      const cohort = emailCanaryScope.mode === 'target_cohort' && emailCanaryScope.targetTenantId === tenantId
        ? emailCanaryScope.messageIds : null
      try {
        await learnFromSignals(tenantId, sourceCutoff, cohort)
      } catch (error) {
        console.error('[EmailSpamLane] user signal learning failed:', error instanceof Error ? error.message : String(error))
      }
    }
    if (!query) {
      return {
        items: [],
        has_more: false,
      }
    }

    const { rows: messages, next } = await listHeartbeatSpamDiscoveryPage(options, context, { size: Math.min(500, batch_size + 10) })

    // An arrival handoff must never sweep or reopen unrelated historical work.
    if (options.email_message_scope) {
      return {
        items: messages.map((message) => ({
          tenant_id: message.tenant_id,
          id: message.id,
          lane: this.lane,
          message_id: message.id,
        })),
        has_more: false,
      }
    }

    // Re-open a bounded batch of rows abandoned mid-processing. Runs after normal discovery, never
    // consumes this tick's batch, and a failure here must never cost the lane its regular dispatch.
    try {
      await this.requeueAbandonedProcessingMessages(
        options,
        tenantGate,
        emailCanaryScope,
        now,
        demoOwnerTenantId,
        sourceCutoff
      )
    } catch (error) {
      console.error(
        '[EmailSpamLane] abandoned-lease requeue failed; continuing with normal discovery:',
        error instanceof Error ? error.message : String(error)
      )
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

  /**
   * Recency bound on the abandoned-lease sweep, applied in SQL so that a tenant with no settings
   * row gets the safe value rather than "no bound". The unsafe value must never be the one you get
   * by forgetting to configure something.
   *
   * `0` means unlimited: `NULLIF(days, 0)` makes the bound NULL and the COALESCE floors the
   * comparison at `-infinity`, so every abandoned row qualifies. That is the deliberate operator
   * lever for releasing the historical backlog.
   */
  /**
   * Requeue messages whose spam lease was abandoned mid-processing.
   *
   * Without this, a row that reaches `spam_state='processing'` and loses its worker is unreachable
   * forever: `heartbeat_claim_spam_lease` admits only `'pending'` or `'error'` with a due retry, and
   * nothing anywhere — no database function, no application path — writes `spam_state` back to
   * `'pending'`. Measured 2026-09-09: 2,827 such rows on an allowlisted tenant, the oldest stale
   * since 2026-03. That is silent data loss, not a backlog.
   *
   * Bounded on the same axes as the gate lane's equivalent:
   * - the lease must be stale by {@link ABANDONED_SPAM_LEASE_GRACE_MULTIPLIER} lease-lengths, so a
   *   live-but-slow worker is never stolen from;
   * - the batch is `batch_size`, oldest-lease-first, so one tenant cannot monopolise the sweep;
   * - a recency window bounds how far back it reaches, separating the fence from a data release;
   * - a requeued row re-enters the normal claim path, whose retry accounting parks a repeatedly
   *   failing message in `spam_state='error'` rather than looping.
   */
  private async requeueAbandonedProcessingMessages(options: HeartbeatEmailOptions,
    tenantGate: ReturnType<typeof readHeartbeatTenantRolloutGate>, emailCanaryScope: HeartbeatEmailCanaryDiscoveryScope,
    now: Date, demoOwnerTenantId: string | null, sourceCutoff: Date | undefined): Promise<void> {
    return spamRequeueAbandonedProcessingMessagesRepository(options, tenantGate, emailCanaryScope, now, demoOwnerTenantId, sourceCutoff)
  }
  /**
   * Claim a lease on an email message for spam scanning.
   */
  async claim(item: EmailMessageItem, options: HeartbeatEmailOptions): Promise<LaneClaimResult> {
    const { db, worker_id, lease_duration_seconds } = options

    const result = await claimSpamLease(db, item.tenant_id, item.message_id, {
      worker_id,
      lease_duration_seconds,
    })

    if (result.claimed) item.spam_lease_until = result.lease_until ?? undefined
    return {
      claimed: result.claimed,
      item,
      lease_until: result.lease_until ?? undefined,
    }
  }

  /**
   * Dispatch spam scan executor jobs.
   */
  async dispatch(items: LaneItem[], options: HeartbeatEmailOptions): Promise<LaneDispatchResult> {
    const { queue, worker_id } = options
    const errors: Array<{ item_id: string; error: string }> = []

    let dispatched = 0

    for (const item of items as EmailMessageItem[]) {
      try {
        const leaseUntil = item.spam_lease_until
        if (!leaseUntil) throw new Error('Spam dispatch requires the claimed lease expiry')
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
   * Release a lease after spam scanning (used by executor).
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
    return releaseSpamLease(db, item.tenant_id, item.message_id, workerId, success, options)
  }
}

/**
 * Singleton instance.
 */
let emailSpamLaneInstance: EmailSpamLane | null = null

export function getEmailSpamLane(): EmailSpamLane {
  if (!emailSpamLaneInstance) {
    emailSpamLaneInstance = new EmailSpamLane()
  }
  return emailSpamLaneInstance
}
