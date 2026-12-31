import { listTenantsWithWork } from '../../db/repositories/tenantWork'
import { listHeartbeatGateDiscoveryPage } from '../../db/repositories/emailMessage'
import { closePreCutoffGateCandidates, closeNonInboundGateCandidates, readGateClaimOwner, lockGateClaimMessage, reopenGateRetryForClaim, heartbeatEmailScope } from '../../db/repositories/emailMessage'
import { gateBuildDiscoveryQueryRepository, listGateSemanticFailureCandidatesPage, reopenSemanticFailureGateMessages, gateRequeueAbandonedProcessingMessagesRepository } from '../../db/repositories/emailMessage'
type HeartbeatEmailOptions = LaneModuleOptions & { email_repository_tenant_id?: string }


import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { getCapturedRuntimeEnvironmentIfPresent } from '../../config/runtimeEnvironment'
import { createGateIdempotencyKey } from '../idempotency'
import { heartbeatJobOptions, heartbeatLeaseJobId } from '../jobOptions'
import { claimGateLease, releaseGateLease } from '../lease'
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
import { emailGateLaneAService } from '../../services/EmailGateLaneAService'
import { emailGateProductionService, EMAIL_GATE_LANE_E_RETRY_VERSION } from '../../services/EmailGateProductionService'

import { emailGateSemanticClient } from '../../services/EmailGateSemanticClient'
import { resolveBackgroundProcessingCutoff } from '../../workers/processingCutoff'


/**
 * `pipeline_run.last_error_code` stamped on a gate run the semantic-failure requeue re-opens, so
 * a flipped success row is distinguishable from a run that actually failed.
 */
export const SEMANTIC_UNAVAILABLE_REQUEUE_ERROR_CODE = 'SEMANTIC_UNAVAILABLE_REQUEUE'

/**
 * How far past its expiry a gate lease must be before the abandoned-lease sweep may reclaim the
 * row, expressed as a multiple of the lane's own lease duration.
 *
 * A lease that lapsed one second ago is ambiguous: the worker holding it may be mid-write, and
 * racing it would let two workers process one message. A lease that lapsed several lease-lengths
 * ago cannot be explained that way — the holder is gone. Three is deliberately conservative; the
 * population this exists for has leases that expired months ago, so nothing is gained by being
 * aggressive and a real race is expensive.
 */
import { ABANDONED_GATE_LEASE_GRACE_MULTIPLIER } from '../../config/emailLaneRepositoryConstants'
export { ABANDONED_GATE_LEASE_GRACE_MULTIPLIER }

export interface LaneERetryCandidate {
  tenant_id: string
  email_id: string
}

type GateMessageItem = EmailMessageItem & { gate_lease_until?: Date }

export class EmailGateLane implements LaneModule {
  readonly lane: EmailMessageItem['lane'] = 'email.gate'

  async discover(options: HeartbeatEmailOptions): Promise<LaneDiscoveryResult> {
    return this.discoverMessages(options, false)
  }

  /** Separate dispatcher job: historical Lane E retries never delay new-mail discovery. */
  async discoverLaneERetries(options: HeartbeatEmailOptions): Promise<LaneDiscoveryResult> {
    if (options.email_message_scope) return { items: [], has_more: false }
    return this.discoverMessages(options, true)
  }

  private discoveryScope(options: HeartbeatEmailOptions) {
    const now = new Date()
    const runtimeEnvironment = getCapturedRuntimeEnvironmentIfPresent()
    const configuredTenantGate = readHeartbeatTenantRolloutGate()
    const tenantGate = runtimeEnvironment
      ? resolveHeartbeatTenantGateForRuntime(runtimeEnvironment, configuredTenantGate)
      : configuredTenantGate
    const demoOwnerTenantId =
      runtimeEnvironment === 'demo'
        ? (tenantGate.tenantAllowlist.values().next().value ?? null)
        : null
    const sourceCutoff = resolveBackgroundProcessingCutoff({
      cutoff:
        runtimeEnvironment === 'demo'
          ? process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
          : undefined,
      required: runtimeEnvironment === 'demo',
    })
    const emailCanaryScope = resolveHeartbeatEmailCanaryLaneDiscoveryScope(
      options.email_canary_snapshot,
      'gate'
    )

    return {
      now,
      tenantGate,
      demoOwnerTenantId,
      sourceCutoff,
      emailCanaryScope,
      denied:
        (runtimeEnvironment === 'demo' && tenantGate.defaultDenied) ||
        isHeartbeatEmailCanaryDiscoveryEmpty(tenantGate, emailCanaryScope),
    }
  }

  /** Discover unfinished legacy gate runs by their durable lease identity. */
  async readLaneERetryCandidates(db: Kysely<Database>, tenantId: string): Promise<LaneERetryCandidate[]> {
    const result = await sql<LaneERetryCandidate>`
      SELECT candidate_run.tenant_id, candidate_run.object_id AS email_id
      FROM pipeline_run candidate_run
      WHERE candidate_run.tenant_id = ${tenantId}::uuid
        AND candidate_run.lane = 'email.gate'
        AND candidate_run.step_version = ${EMAIL_GATE_LANE_E_RETRY_VERSION}
        AND candidate_run.status IN ('running', 'error')
    `.execute(db)
    return result.rows
  }

  /**
   * `retryCandidates` (retry discovery only) restricts the scan to those messages up front, so the
   * per-row retry predicate runs on a handful of rows instead of the whole mailbox table. When it
   * is omitted the original `(tenant_id, id) IN (...)` subselect is kept, for callers that build
   * the query without a pre-check.
   */
  buildDiscoveryQuery(options: HeartbeatEmailOptions, retryLaneE: boolean,
    scope = this.discoveryScope(options), retryCandidates?: readonly LaneERetryCandidate[]) {
    return gateBuildDiscoveryQueryRepository(options, retryLaneE, scope, retryCandidates)
  }
  private async discoverMessages(
    options: HeartbeatEmailOptions,
    retryLaneE: boolean
  ): Promise<LaneDiscoveryResult> {
    if (!options.email_repository_tenant_id && !options.email_message_scope) {
      const results: LaneDiscoveryResult[] = []
      for (const tenantId of await listTenantsWithWork('mail_gate', heartbeatEmailLaneTenants(this.discoveryScope(options)))) {
        results.push(await this.discoverMessages({ ...options, email_repository_tenant_id: tenantId }, retryLaneE))
      }
      return { items: results.flatMap(result => result.items), has_more: results.some(result => result.has_more) }
    }

    const { batch_size } = options
    const { now, tenantGate, demoOwnerTenantId, sourceCutoff, emailCanaryScope, denied } =
      this.discoveryScope(options)
    if (denied) return { items: [], has_more: false }

    // Retry discovery: nothing to retry is the normal case, so ask the pipeline ledger
    // first and skip the email_message scan entirely when they name no candidate.
    let retryCandidates: LaneERetryCandidate[] | undefined
    if (retryLaneE) {
      retryCandidates = await this.readLaneERetryCandidates(options.db, options.email_repository_tenant_id ?? options.email_message_scope!.tenant_id)
      if (retryCandidates.length === 0) return { items: [], has_more: false }
    }

    const query = this.buildDiscoveryQuery(options, retryLaneE, {
      now, tenantGate, demoOwnerTenantId, sourceCutoff, emailCanaryScope, denied,
    }, retryCandidates)
    if (!query) return { items: [], has_more: false }
    const { rows: messages, next } = await listHeartbeatGateDiscoveryPage(options, { now, tenantGate, demoOwnerTenantId, sourceCutoff, emailCanaryScope, denied }, { size: Math.min(500, batch_size + 10) }, retryLaneE, retryCandidates)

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

    // Non-inbound mail never enters the gate executor. Close its pending traces in a
    // bounded batch, keeping tenant, canary and source-time fences. No processing lookback
    // applies: closing these traces performs no model work.
    if (!retryLaneE) {
      await closePreCutoffGateCandidates(options, {
        now, tenantGate, emailCanaryScope, demoOwnerTenantId, sourceCutoff, denied,
      })
      await closeNonInboundGateCandidates(options, {
        now, tenantGate, emailCanaryScope, demoOwnerTenantId, sourceCutoff, denied,
      })
    }

    const items: EmailMessageItem[] = messages.map((message) => ({
      tenant_id: message.tenant_id,
      id: message.id,
      lane: this.lane,
      message_id: message.id,
    }))

    return { items, has_more: next !== null }
  }

  /** Separate recovery job; arrival handoffs must never reopen unrelated historical work. */
  async recover(options: HeartbeatEmailOptions): Promise<void> {
    if (!options.email_repository_tenant_id && !options.email_message_scope) {
      for (const tenantId of await listTenantsWithWork('mail_gate', heartbeatEmailLaneTenants(this.discoveryScope(options)))) {
        await this.recover({ ...options, email_repository_tenant_id: tenantId })
      }
      return
    }

    if (options.email_message_scope) return
    const { now, tenantGate, demoOwnerTenantId, sourceCutoff, emailCanaryScope, denied } =
      this.discoveryScope(options)
    if (denied) return

    // Re-open a bounded batch of semantic-failure rows for the next discovery.
    // Its independent recovery job never consumes the normal new-mail discovery batch.
    try {
      await this.requeueSemanticFailureMessages(
        options,
        tenantGate,
        emailCanaryScope,
        now,
        demoOwnerTenantId,
        sourceCutoff
      )
    } catch (error) {
      console.error(
        '[EmailGateLane] semantic-failure requeue failed; continuing independent recovery:',
        error instanceof Error ? error.message : String(error)
      )
    }

    // Re-open a bounded batch of rows abandoned mid-processing. Like the sweep
    // above, this runs outside normal discovery and cannot delay new-mail dispatch.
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
        '[EmailGateLane] abandoned-lease requeue failed; continuing independent recovery:',
        error instanceof Error ? error.message : String(error)
      )
    }
  }

  /**
   * Discovery and recovery share the lookback exception for explicitly released historical mail.
   * This only bypasses the age filter; cutoff admission and all other discovery fences still apply.
   */
  /**
   * Recency bound on the abandoned-lease sweep (`abandoned_lease_recovery_days`).
   *
   * Why this exists, stated plainly because the omission caused a real incident: the sweep cannot
   * tell a row abandoned two minutes ago from one abandoned in April. Shipped unbounded, it began
   * draining an 8,567-row historical cohort continuously and unattended the moment it deployed —
   * performing a data release that was deliberately reserved as a reviewable operator step with a
   * row count and a rollback. The fence and the release are different decisions; this separates
   * them.
   *
   * The default is applied HERE, in SQL, and not only in `normalizeSettings`. A tenant with no
   * settings row would otherwise fall through to "no bound", which is exactly the unbounded
   * behaviour that caused the incident — the safe value has to be the one you get when nothing is
   * configured, not the one you get when someone remembered to configure it.
   *
   * `0` means unlimited and WILL release historical cohorts. That is the deliberate owner-visible
   * lever for doing so, which is why it is reachable from the settings route rather than requiring
   * a code change. `NULLIF(days, 0)` makes the bound NULL, and the COALESCE then floors the
   * comparison at `-infinity`, so every abandoned row qualifies.
   */
  /**
   * Requeue messages whose latest Lane B semantic row is a failure status.
   *
   * Lane B stamps its `unavailable` failure rows with the *current* config hash, so both
   * idempotency layers of the continuous re-walk treat an outage-era failure as a finished
   * result: `heartbeat_claim_gate_lease` refuses hash-equal rows, and the gate `pipeline_run`
   * row keyed on that same hash short-circuits the executor as `already_succeeded`. Without this
   * sweep, only a config change would ever revisit them.
   *
   * This is the app-level counterpart of the hash-change re-walk (same posture as the ledger-38
   * feed recovery decision: no v2 DB-function change). For a bounded, oldest-walked-first batch
   * it re-opens both layers — the current-hash gate `pipeline_run` flips back to `error` with
   * {@link SEMANTIC_UNAVAILABLE_REQUEUE_ERROR_CODE}, and the message flips back to
   * `gate_state='pending'` — after which the normal discover→claim→execute cycle re-runs the
   * full gate for the message on a later tick.
   *
   * Bounded on three axes, so a broken service can never turn this into a hot loop:
   * - it only runs when the semantic service answers a short-timeout health probe, so a down
   *   service costs at most one cheap probe per tick and requeues nothing;
   * - the batch is `batch_size` ordered by `gate_processed_at` ascending — a re-walked message
   *   that fails again gets a fresh `gate_processed_at` and goes to the back of the queue;
   * - each requeue re-claims the same `pipeline_run` row with `attempt + 1`, so a message that
   *   keeps failing while the service is healthy hits the executor's normal
   *   `MAX_ATTEMPTS_EXCEEDED` cap and parks visibly in `gate_state='error'`.
   */
  private async requeueSemanticFailureMessages(options: HeartbeatEmailOptions,
    tenantGate: ReturnType<typeof readHeartbeatTenantRolloutGate>, emailCanaryScope: HeartbeatEmailCanaryDiscoveryScope,
    now: Date, demoOwnerTenantId: string | null, sourceCutoff: Date | undefined): Promise<void> {
    const db = options.db
    const { rows: candidates } = await listGateSemanticFailureCandidatesPage(options, tenantGate, emailCanaryScope, now, demoOwnerTenantId, sourceCutoff)
    if (candidates.length === 0) return
    // Health-gate AFTER the (cheap, indexed) candidate check so the empty steady state costs no
    // network call, and a down service defers the backlog instead of churning it.
    if (!(await emailGateSemanticClient.isReachable())) {
      return
    }

    // Compute the current-hash gate idempotency keys (exactly as the executor builds them) so
    // only the pipeline_run rows that would short-circuit this re-walk are re-opened — success
    // rows from older config hashes are left untouched.
    const hashByUser = new Map<string, string>()
    const keysByTenant = new Map<string, string[]>()
    const idsByTenant = new Map<string, string[]>()
    for (const row of candidates) {
      const userKey = `${row.tenant_id}:${row.user_id}`
      let configHash = hashByUser.get(userKey)
      if (!configHash) {
        configHash = await emailGateProductionService.getProcessingConfigHash({
          tenantId: row.tenant_id,
          userId: row.user_id,
        })
        hashByUser.set(userKey, configHash)
      }
      const idempotencyKey = createGateIdempotencyKey({
        tenant_id: row.tenant_id,
        message_id: row.id,
        config_hash: configHash,
        step_version: emailGateProductionService.getProcessingVersion(),
      })
      keysByTenant.set(row.tenant_id, [...(keysByTenant.get(row.tenant_id) ?? []), idempotencyKey])
      idsByTenant.set(row.tenant_id, [...(idsByTenant.get(row.tenant_id) ?? []), row.id])
    }

    // pipeline_run first: if the process dies between the two updates, the message is still
    // gate_state='done' and a later sweep simply picks it up again (the pipeline flip is then a
    // no-op). The reverse order would let the executor short-circuit `already_succeeded` once
    // and re-stamp the row without a Lane B run.
    for (const [tenantId, keys] of keysByTenant) {
      await db
        .updateTable('pipeline_run')
        .set({
          status: 'error',
          last_error_code: SEMANTIC_UNAVAILABLE_REQUEUE_ERROR_CODE,
          last_error_message:
            'Latest Lane B semantic result is a failure status; requeued for re-walk now that the semantic service is reachable',
          updated_at: new Date(),
        })
        .where('tenant_id', '=', tenantId)
        .where('lane', '=', 'email.gate')
        .where('idempotency_key', 'in', keys)
        .where('status', '=', 'success')
        .execute()
    }

    for (const [tenantId, ids] of idsByTenant) {
      await reopenSemanticFailureGateMessages(heartbeatEmailScope(tenantId, db), ids, now, sourceCutoff)
    }
  }

  /**
   * Re-opens messages abandoned mid-processing, so an interrupted worker cannot strand mail
   * permanently.
   *
   * The trap this closes, measured live 2026-08-17: **8,567** rows sit in `gate_state='processing'`
   * with leases that expired between 2026-03-22 and 2026-04-09, all on one tenant, all with
   * `gate_attempts = 1`. They are unreachable by every existing path — `discover()` excludes
   * `gate_state='processing'` outright, the live `heartbeat_claim_gate_lease` has no branch for an
   * expired lease on a processing row, and the semantic-failure sweep above only considers
   * `gate_state='done'`. Nothing in the system can ever look at them again.
   *
   * This is a lease without a recovery fence — the same defect class as the feed lane in ledger
   * item 38 and the enrich lane's discovery/claim mismatch. **A one-time data repair would clear
   * today's rows and leave the trap armed**, so the fence is the fix and the repair is separate.
   *
   * Why this is safe to do app-side, unlike the enrich-lane mismatch: it does not ask the claim
   * function to admit a state it refuses. It returns the row to `pending`, which every existing
   * path already handles, so no v2 DB-function change is required — the same posture as #176.
   *
   * `pipeline_run` is deliberately left alone. `claimPipelineRun` refuses only `status='success'`
   * and re-claims anything else with `attempt + 1`, so a stale `running` row re-opens by itself.
   * A row with a durable full-production success receipt is settled here without requeueing:
   * the executor's history guard deliberately refuses to reopen it. Broad history alone does
   * not prove completion and is left untouched rather than dropping unfinished work.
   *
   * Bounded on three axes so this can never become a hot loop:
   * - the lease must be expired by {@link ABANDONED_GATE_LEASE_GRACE_MULTIPLIER} lease-lengths,
   *   so a worker whose lease just lapsed mid-write is never raced;
   * - the batch is `batch_size`, oldest-first, so a row that fails again rotates to the back
   *   rather than monopolising the sweep;
   * - a requeued row re-enters the normal claim path, whose existing `MAX_ATTEMPTS_EXCEEDED` cap
   *   parks a repeatedly-failing message visibly in `gate_state='error'` instead of looping.
   */
  private async requeueAbandonedProcessingMessages(options: HeartbeatEmailOptions,
    tenantGate: ReturnType<typeof readHeartbeatTenantRolloutGate>, emailCanaryScope: HeartbeatEmailCanaryDiscoveryScope,
    now: Date, demoOwnerTenantId: string | null, sourceCutoff: Date | undefined): Promise<void> {
    return gateRequeueAbandonedProcessingMessagesRepository(options, tenantGate, emailCanaryScope, now, demoOwnerTenantId, sourceCutoff, emailGateProductionService.getProcessingVersion())
  }
  async claim(item: GateMessageItem, options: HeartbeatEmailOptions): Promise<LaneClaimResult> {
    const { db, worker_id, lease_duration_seconds } = options
    const message = await readGateClaimOwner(heartbeatEmailScope(item.tenant_id, db), item.message_id)

    if (!message) {
      return { claimed: false, item }
    }

    // Singleton settings readers use the global pool: finish them before holding a connection.
    const retryLaneE = await emailGateProductionService.hasRetryableLaneEJudgment({
      tenantId: item.tenant_id,
      messageId: item.message_id,
    })
    const settings = retryLaneE
      ? undefined
      : await emailGateLaneAService.getSettings({
          tenantId: item.tenant_id,
          userId: message.user_id,
        })
    const processingHash = retryLaneE
      ? EMAIL_GATE_LANE_E_RETRY_VERSION
      : await emailGateProductionService.getProcessingConfigHash({
          tenantId: item.tenant_id,
          userId: message.user_id,
          laneASettings: settings,
        })

    return db.transaction().execute(async (transaction) => {
      // Recheck history and owner under the same row lock as the existing lease SQL.
      const unprocessed = await lockGateClaimMessage(heartbeatEmailScope(item.tenant_id, transaction), item.message_id, message.user_id)
      if (!unprocessed) return { claimed: false, item }

      if (retryLaneE) {
        // The existing lease function admits pending rows, but refuses hash-equal done rows.
        // Recheck the exact retry predicate under the same message lock before opening the lease.
        const retry = await reopenGateRetryForClaim(heartbeatEmailScope(item.tenant_id, transaction), item.message_id)
        if (!retry) return { claimed: false, item }
      }

      const result = await claimGateLease(
        transaction,
        item.tenant_id,
        item.message_id,
        processingHash,
        retryLaneE
          ? EMAIL_GATE_LANE_E_RETRY_VERSION
          : emailGateProductionService.getProcessingVersion(),
        { worker_id, lease_duration_seconds }
      )
      if (result.claimed) item.gate_lease_until = result.lease_until ?? undefined
      return {
        claimed: result.claimed,
        item,
        lease_until: result.lease_until ?? undefined,
      }
    })
  }

  async dispatch(items: LaneItem[], options: HeartbeatEmailOptions): Promise<LaneDispatchResult> {
    const { queue, worker_id } = options
    const errors: Array<{ item_id: string; error: string }> = []
    let dispatched = 0

    for (const item of items as GateMessageItem[]) {
      try {
        const leaseUntil = item.gate_lease_until
        if (!leaseUntil) throw new Error('Gate dispatch requires the claimed lease expiry')
        // Retained terminal jobs must not swallow a later claim. Repeated dispatch of the
        // same lease still deduplicates; durable pipeline_run identity owns retry attempts.
        const jobId = heartbeatLeaseJobId({
          lane: this.lane,
          itemId: item.message_id,
          leaseGeneration: leaseUntil.getTime(),
        })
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
            jobId,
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

  async release(
    db: Kysely<Database>,
    item: EmailMessageItem,
    workerId: string,
    success: boolean,
    options: {
      next_retry_at?: Date
      error?: Record<string, any>
      gate_processed_at?: Date
    } = {}
  ): Promise<boolean> {
    return releaseGateLease(db, item.tenant_id, item.message_id, workerId, success, options)
  }
}

let emailGateLaneInstance: EmailGateLane | null = null

export function getEmailGateLane(): EmailGateLane {
  if (!emailGateLaneInstance) {
    emailGateLaneInstance = new EmailGateLane()
  }
  return emailGateLaneInstance
}

/** Unbounded source-identical gate query; null means an authoritative empty rollout scope. */
export function buildEmailGateDiscoveryQuery(
  options: HeartbeatEmailOptions, retryLaneE = false,
  scope?: Parameters<EmailGateLane['buildDiscoveryQuery']>[2],
  retryCandidates?: readonly LaneERetryCandidate[],
) {
  return new EmailGateLane().buildDiscoveryQuery(options, retryLaneE, scope, retryCandidates)
}
