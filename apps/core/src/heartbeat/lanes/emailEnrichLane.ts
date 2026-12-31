import { listTenantsWithWork } from '../../db/repositories/tenantWork'
import { listHeartbeatEnrichDiscoveryPage } from '../../db/repositories/emailMessage'
import { buildEmailEnrichDiscoveryQueryRepository } from '../../db/repositories/emailMessage'
type HeartbeatEmailOptions = LaneModuleOptions & { email_repository_tenant_id?: string }


/**
 * Email Enrich Lane Module
 *
 * Discovers email messages that need AI enrichment and claims leases.
 *
 * Discovery predicate:
 * - spam_state = 'done' (prerequisite: spam scan completed)
 * - gate_state = 'done' AND the latest email_qualification carries a canonical KEEP decision
 *   (bulk mail reaches the executor for a terminal skipped state without an LLM call)
 * - ai_processing_state = 'pending' OR ('failed' AND retry due)
 * - lease available (enrich_lease_until IS NULL or expired)
 *
 * Spec: docs/heartbeat-dev-v1/03-scheduler-and-dispatcher.md
 * Decision: docs/email-inbound/plans/decision-record.md (D4)
 */

import { type Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { getCapturedRuntimeEnvironmentIfPresent } from '../../config/runtimeEnvironment'
import { heartbeatJobOptions } from '../jobOptions'
import { claimEnrichLease, releaseEnrichLease } from '../lease'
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

/**
 * The canonical KEEP decisions produced by the email gate (Lane A qualification).
 *
 * D4 invariant 1 (decision record, accepted 2026-08-09):
 * `gate_state='done'` alone is insufficient; enrichment requires an explicit canonical KEEP
 * decision. Dropped, quarantined and review_fallback mail is never LLM-enriched.
 */
import { ENRICHMENT_KEEP_GATE_DECISIONS } from '../../config/emailLaneRepositoryConstants'
export { ENRICHMENT_KEEP_GATE_DECISIONS }

/**
 * Whether a gate decision admits a message to the enrichment stage.
 *
 * This is the same decision set the discovery query filters on; it exists so callers and tests
 * can name the invariant without going through SQL.
 */
export function isCanonicalKeepDecision(decision: string | null | undefined): boolean {
  if (!decision) return false
  return (ENRICHMENT_KEEP_GATE_DECISIONS as readonly string[]).includes(decision)
}

/**
 * Whether a qualification admits a message to the enrichment executor.
 * Bulk-banded KEEP mail must reach its deterministic skip branch so enrichment and feed
 * receive a terminal state. Model admission remains the executor's responsibility.
 */
export function isEnrichEligibleQualification(input: {
  gate_decision: string | null | undefined
  mailbox_context_json?: Record<string, unknown> | null
}): boolean {
  return isCanonicalKeepDecision(input.gate_decision)
}

interface EnrichDiscoveryContext {
  now: Date
  tenantGate: ReturnType<typeof readHeartbeatTenantRolloutGate>
  demoOwnerTenantId: string | null
  sourceCutoff: Date | undefined
  emailCanaryScope: ReturnType<typeof resolveHeartbeatEmailCanaryLaneDiscoveryScope>
  denied: boolean
}

function resolveEnrichDiscoveryContext(options: HeartbeatEmailOptions, now = new Date()): EnrichDiscoveryContext {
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
    options.email_canary_snapshot, 'enrich'
  )
  return {
    now, tenantGate, demoOwnerTenantId, sourceCutoff, emailCanaryScope,
    denied: (runtimeEnvironment === 'demo' && tenantGate.defaultDenied) ||
      isHeartbeatEmailCanaryDiscoveryEmpty(tenantGate, emailCanaryScope),
  }
}

/** Exact unbounded enrichment admission query shared by dispatch and the read-only pipeline monitor. */
export function buildEmailEnrichDiscoveryQuery(options: HeartbeatEmailOptions, context = resolveEnrichDiscoveryContext(options)) {
  return buildEmailEnrichDiscoveryQueryRepository(options, context)
}

export class EmailEnrichLane implements LaneModule {
  readonly lane: EmailMessageItem['lane'] = 'email.enrich'

  /**
   * Discover email messages that need enrichment.
   */
  async discover(options: HeartbeatEmailOptions): Promise<LaneDiscoveryResult> {
    if (!options.email_repository_tenant_id && !options.email_message_scope) {
      const results: LaneDiscoveryResult[] = []
      for (const tenantId of await listTenantsWithWork('mail_enrich', heartbeatEmailLaneTenants(resolveEnrichDiscoveryContext(options)))) {
        results.push(await this.discover({ ...options, email_repository_tenant_id: tenantId }))
      }
      return { items: results.flatMap(result => result.items), has_more: results.some(result => result.has_more) }
    }

    const { batch_size } = options
    const context = resolveEnrichDiscoveryContext(options)
    const query = buildEmailEnrichDiscoveryQuery(options, context)
    if (!query) return { items: [], has_more: false }

    // Fairness ordering. The predicate above admits two populations that compete for one
    // bounded window: fresh 'pending' mail, and 'failed' rows whose retry has come due.
    // Without an ORDER BY the `LIMIT batch_size + 10` selects between them arbitrarily, so a
    // standing population of retry-due rows can occupy the whole window and fresh mail is
    // never seen. Measured on the live cluster 2026-08-17: 96 retry-due 'failed' rows against
    // a 15-row window for the allowlisted tenants — every tick discovered only dead weight.
    //
    // This is independent of, and complementary to, the claim/discovery predicate mismatch
    // that `20260815000000_heartbeat_enrich_claim_failed_retry_v1` fixes. That child decides
    // *which rows can be claimed*; this decides *which rows are seen at all*, and the window
    // stays a fairness problem after the child applies.
    //
    // 'pending' first, then oldest-first within each population, so discovery is deterministic
    // and FIFO rather than physical-order dependent. Retry-due rows are not starved in turn:
    // they take the remainder of the window, and fresh mail is bounded by arrival rate.
    //
    // The tie-break coalesces to ingested_at because received_at is nullable (measured: NULL in
    // the live schema, NOT NULL for ingested_at, 0 null rows today) and Postgres sorts NULLs LAST
    // in ASC. A bare received_at would therefore park any null-dated row behind every dated row
    // of its own population — the same starvation shape at the tail that this ordering fixes at
    // the head. COALESCE makes the sort key total, and matches the shape
    // idx_email_message_recent_visible already uses.
    //
    // idx_email_message_enrich_discovery does not carry a trailing received_at (the gate lane's
    // index does), so this sorts the candidate set rather than reading it pre-ordered. The
    // candidate set is bounded by the same predicate that already ran, and adding an index
    // would be a Database-v0 chain segment rather than a code change.
    const { rows: messages, next } = await listHeartbeatEnrichDiscoveryPage(options, context, { size: Math.min(500, batch_size + 10) })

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
   * Claim a lease on an email message for enrichment.
   */
  async claim(item: EmailMessageItem, options: HeartbeatEmailOptions): Promise<LaneClaimResult> {
    const { db, worker_id, lease_duration_seconds } = options

    const result = await claimEnrichLease(db, item.tenant_id, item.message_id, {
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
   * Dispatch enrich executor jobs.
   */
  async dispatch(items: LaneItem[], options: HeartbeatEmailOptions): Promise<LaneDispatchResult> {
    const { queue, worker_id } = options
    const errors: Array<{ item_id: string; error: string }> = []

    let dispatched = 0

    for (const item of items as EmailMessageItem[]) {
      try {
        const jobData: LaneExecutorJobData = {
          tenant_id: item.tenant_id,
          lane: this.lane,
          item_id: item.message_id,
          item_type: 'email_message',
          worker_id,
          claimed_at: new Date().toISOString(),
          lease_until: new Date(Date.now() + options.lease_duration_seconds * 1000).toISOString(),
        }

        await queue.add(
          `${this.lane}:${item.message_id}`,
          jobData,
          heartbeatJobOptions({
            jobId: `${this.lane}-${item.message_id}`,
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
   * Release a lease after enrichment (used by executor).
   */
  async release(
    db: Kysely<Database>,
    item: EmailMessageItem,
    workerId: string,
    success: boolean,
    options: {
      next_retry_at?: Date
    } = {}
  ): Promise<boolean> {
    return releaseEnrichLease(db, item.tenant_id, item.message_id, workerId, success, options)
  }
}

/**
 * Singleton instance.
 */
let emailEnrichLaneInstance: EmailEnrichLane | null = null

export function getEmailEnrichLane(): EmailEnrichLane {
  if (!emailEnrichLaneInstance) {
    emailEnrichLaneInstance = new EmailEnrichLane()
  }
  return emailEnrichLaneInstance
}
