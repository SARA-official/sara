/**
 * Heartbeat Tick Job Processor
 *
 * The tick job is the dispatcher-only entry point for Heartbeat.
 * It runs on a repeatable BullMQ schedule and dispatches work to lane queues.
 *
 * IMPORTANT: This module must NOT import any provider connector code.
 * It is a pure dispatcher that orchestrates lane modules.
 *
 * Spec: docs/heartbeat-dev-v1/03-scheduler-and-dispatcher.md
 */

import { randomUUID } from 'node:crypto'
import { getDatabase } from '../config/database'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import {
  getCapturedRuntimeEnvironment,
  type RuntimeEnvironment,
} from '../config/runtimeEnvironment'
import { resolveBackgroundProcessingCutoff } from '../workers/processingCutoff'
import type { Queue } from 'bullmq'
import {
  createHeartbeatConfig,
  describePreparedAdvanceWorkLanes,
  isHeartbeatLaneEnabled,
} from './config'
import { heartbeatJobOptions } from './jobOptions'
import type {
  HeartbeatTickJobData,
  TickDispatchResult,
  HeartbeatLane,
  HeartbeatDispatchTask,
  HeartbeatDispatchJobData,
  HeartbeatLaneDispatchResult,
} from './types'
import { HEARTBEAT_TICK_QUEUE, HEARTBEAT_EXPECTED_LANES } from './types'
import {
  createHeartbeatHealthStore,
  mergeHeartbeatDispatchResult,
  type SchedulerDispatchResult,
} from './healthStore'
import {
  HEARTBEAT_EMAIL_CANARY_SETTINGS_UNAVAILABLE_SNAPSHOT,
  readHeartbeatTenantRolloutGate,
  resolveHeartbeatTenantGateForRuntime,
  toHeartbeatEmailCanaryHealthSummary,
  type HeartbeatEmailCanarySnapshot,
  type HeartbeatEmailCanaryStage,
} from './rollout'
import { heartbeatEmailCanarySettingsService } from '../settings/HeartbeatEmailCanarySettingsService'
import {
  ACTIVITY_EVENT_FUTURE_PARTITION_MONTHS,
  ensureActivityEventPartitions,
} from '../services/ActivityPartitionMaintenanceService'
import {
  getHeartbeatDispatchQueue,
  getHeartbeatMailDispatchQueue,
  getHeartbeatConnectorQueue,
  getHeartbeatSpamQueue,
  getHeartbeatGateQueue,
  getHeartbeatEnrichQueue,
  getHeartbeatFeedQueue,
  getHeartbeatAssetExtractQueue,
  getHeartbeatActivityAggregateQueue,
  getHeartbeatObjectEnrichQueue,
  getHeartbeatPreparedAdvanceQueue,
  getHeartbeatPreparedAdvanceWikiQueue,
  getHeartbeatMemoryFirewallQueue,
  getHeartbeatArtifactRenderQueue,
  getRuntimeHeartbeatQueueName,
} from '../queues'
import { env } from '../config/env'
import { resolvePreparedAdvanceQueuePlan } from '../queues/runtimeQueueNames'
import {
  getConnectorFetchLane,
  getEmailSpamLane,
  getEmailGateLane,
  getEmailEnrichLane,
  getFeedMaterializeLane,
  getAssetExtractLane,
  getActivityAggregateLane,
  getObjectEnrichLane,
  getPreparedAdvanceLane,
  getMemoryFirewallLane,
  type LaneModule,
  type LaneModuleOptions,
} from './lanes'
import {
  ARTIFACT_RENDER_DEFAULT_BATCH_SIZE,
  getArtifactRenderLane,
} from '../artifacts/worker/artifactRenderLane'

/**
 * Tick job data structure.
 * Minimal metadata only - no provider-specific params.
 */
export type TickJobData = HeartbeatTickJobData

/**
 * Tick job processor result.
 */
export type TickJobResult = TickDispatchResult

export interface HeartbeatTickJobPort {
  id?: string
  data: TickJobData
  log(message: string): unknown
  updateProgress(progress: number): unknown
}

interface TickRuntimeMeta {
  workerId: string
  tickNumber: number
  startedAt: Date
}

type HeartbeatLaneResult = TickJobResult['lanes'][number]

const HEARTBEAT_EMAIL_CANARY_STAGE_BY_LANE: Partial<
  Record<HeartbeatLane, HeartbeatEmailCanaryStage>
> = {
  'email.spam_scan': 'spam',
  'email.gate': 'gate',
  'email.enrich': 'enrich',
  'feed.materialize': 'feed',
}

interface BudgetExpiryMaintenanceSummary {
  status: 'success' | 'partial_failure' | 'failure'
  candidateTenantCount: number
  processedTenantCount: number
  failedTenantCount: number
  expiredReservationCount: number
  reservationLimitReachedTenantCount: number
  tenantLimitReached: boolean
  scanFailed: boolean
  nextCursor?: string | null
}

interface ToolBrokerResultRetentionSummary {
  status: 'success' | 'partial_failure' | 'failure'
  candidateTenantCount: number
  processedTenantCount: number
  inspectedVersionCount: number
  removedVersionCount: number
  failedVersionCount: number
  failedTenantCount: number
  tenantLimitReached: boolean
  discoveryLimitReached: boolean
  scanFailed: boolean
  probedTenantCount: number
  agedLateCleanupTombstoneCount: number
  nextTenantCursor: string | null
}

export async function runToolBrokerResultRetentionHeartbeatStep(input: {
  job: Pick<HeartbeatTickJobPort, 'log'>
  tickNumber: number
  enabled: boolean
  loadCursor?: () => Promise<string | null>
  runSweep?: (afterTenantId: string | null) => Promise<ToolBrokerResultRetentionSummary>
}): Promise<HeartbeatLaneResult> {
  const lane: HeartbeatLane = 'tool_broker.result_retention'
  if (!input.enabled) {
    input.job.log(`[Heartbeat Tick ${input.tickNumber}] ${lane}: Skipped by heartbeat lane gate`)
    return {
      lane,
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 0,
      status: 'skipped',
      skip_reason: 'disabled_by_heartbeat_lane_gate',
    }
  }

  let currentCursor: string | null = null
  try {
    const loadCursor =
      input.loadCursor ??
      (() => createHeartbeatHealthStore(getDatabase()).getLatestLaneCursor(lane))
    currentCursor = await loadCursor()
    const runSweep =
      input.runSweep ??
      (async (afterTenantId: string | null) => {
        const { ToolBrokerResultRetentionSweepService } =
          await import('../toolbroker/ToolBrokerResultRetentionSweepService')
        return new ToolBrokerResultRetentionSweepService(getDatabase()).runOnce({ afterTenantId })
      })
    const result = await runSweep(currentCursor)
    const errors =
      result.failedVersionCount + result.failedTenantCount + (result.scanFailed ? 1 : 0)
    input.job.log(
      `[Heartbeat Tick ${input.tickNumber}] ${lane}: probed_tenants=${result.probedTenantCount} candidate_tenants=${result.candidateTenantCount} processed_tenants=${result.processedTenantCount} inspected_versions=${result.inspectedVersionCount} removed_versions=${result.removedVersionCount} failed_versions=${result.failedVersionCount} failed_tenants=${result.failedTenantCount} aged_late_cleanup_tombstones_in_probed_tenants=${result.agedLateCleanupTombstoneCount} tenant_limit_reached=${result.tenantLimitReached} discovery_limit_reached=${result.discoveryLimitReached} scan_failed=${result.scanFailed}`
    )
    const laneResult: HeartbeatLaneResult = {
      lane,
      discovered: result.candidateTenantCount,
      claimed: result.processedTenantCount,
      enqueued: result.removedVersionCount,
      errors,
      status: result.status === 'failure' ? 'failed' : 'ran',
      cursor: result.nextTenantCursor,
      aged_late_cleanup_tombstone_count: result.agedLateCleanupTombstoneCount,
      aged_late_cleanup_tombstone_count_scope: 'probed_tenants' as const,
      ...(result.status === 'failure' ? { error: 'tool_broker_result_retention_failed' } : {}),
    }
    return laneResult
  } catch {
    input.job.log(
      `[Heartbeat Tick ${input.tickNumber}] ${lane}: Error - tool broker result retention failed`
    )
    return {
      lane,
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 1,
      status: 'failed',
      error: 'tool_broker_result_retention_failed',
      cursor: currentCursor,
    }
  }
}

export async function runAIBudgetReservationExpiryHeartbeatStep(input: {
  job: Pick<HeartbeatTickJobPort, 'log'>
  tickNumber: number
  enabled: boolean
  loadCursor?: () => Promise<string | null>
  runMaintenance?: (cursor?: string | null) => Promise<BudgetExpiryMaintenanceSummary>
  refreshUsageDays?: () => Promise<{ due: number; made: number }>
}): Promise<HeartbeatLaneResult> {
  const lane: HeartbeatLane = 'ai_budget.reservation_expiry'
  if (!input.enabled) {
    input.job.log(`[Heartbeat Tick ${input.tickNumber}] ${lane}: Skipped by heartbeat lane gate`)
    return {
      lane,
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 0,
      status: 'skipped',
      skip_reason: 'disabled_by_heartbeat_lane_gate',
    }
  }

  let currentCursor: string | null = null
  try {
    const loadCursor = input.loadCursor ?? (input.runMaintenance
      ? async () => null
      : () => createHeartbeatHealthStore(getDatabase()).getLatestLaneCursor(lane))
    currentCursor = await loadCursor()
    const runMaintenance =
      input.runMaintenance ??
      (async (cursor?: string | null) => {
        const { AIBudgetReservationMaintenanceService } =
          await import('../ai-runtime/usage/budget/AIBudgetReservationMaintenanceService')
        return new AIBudgetReservationMaintenanceService(getDatabase()).runOnce({ cursor })
      })
    const result = await runMaintenance(currentCursor)
    let errors = result.failedTenantCount + (result.scanFailed ? 1 : 0)
    // Settled reservations change days that were already totalled, so the totals follow right here.
    // Without them the usage page is slow but right: it computes such a day itself.
    const refreshUsageDays = input.refreshUsageDays ?? (input.runMaintenance
      ? async () => ({ due: 0, made: 0 })
      : async () => {
          const { refreshAIUsageDayTotals } = await import('../ai-runtime/usage/accounting/AIUsageDayTotals')
          return refreshAIUsageDayTotals(getDatabase())
        })
    try {
      const days = await refreshUsageDays()
      if (days.due > 0) {
        input.job.log(`[Heartbeat Tick ${input.tickNumber}] ${lane}: usage day totals due=${days.due} made=${days.made}`)
      }
    } catch (error) {
      errors += 1
      input.job.log(`[Heartbeat Tick ${input.tickNumber}] ${lane}: usage day totals failed: ${error instanceof Error ? error.message : error}`)
    }
    input.job.log(
      `[Heartbeat Tick ${input.tickNumber}] ${lane}: candidates=${result.candidateTenantCount} processed=${result.processedTenantCount} expired=${result.expiredReservationCount} failed=${errors} tenant_limit_reached=${result.tenantLimitReached} reservation_limit_tenants=${result.reservationLimitReachedTenantCount}`
    )
    return {
      lane,
      discovered: result.candidateTenantCount,
      claimed: result.processedTenantCount,
      enqueued: result.expiredReservationCount,
      errors,
      cursor: result.nextCursor === undefined ? currentCursor : result.nextCursor,
      status: result.status === 'failure' ? 'failed' : 'ran',
      ...(result.status === 'failure' ? { error: 'budget_reservation_expiry_failed' } : {}),
    }
  } catch {
    input.job.log(
      `[Heartbeat Tick ${input.tickNumber}] ${lane}: Error - budget reservation expiry failed`
    )
    return {
      lane,
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 1,
      status: 'failed',
      error: 'budget_reservation_expiry_failed',
      cursor: currentCursor,
    }
  }
}

interface AbandonedSyncRunSweepSummary {
  scanned: number
  closed: number
  tenantsAffected: number
  batchLimitReached: boolean
  oldestAgeMinutes: number | null
  errors: number
}

/**
 * Close abandoned open `sync_run` rows oldest first. App and Dev retain the platform-wide sweep;
 * Demo supplies the contract-bound owner tenant and root-managed source cutoff, so other Demo
 * tenants and pre-activation runs stay untouched.
 *
 * `IntegrationAccountService.startSyncRun` already closes orphans opportunistically, but only for
 * the tenant/account/product it is about to start. Accounts that never sync again keep their open
 * runs forever, which is what this sweep drains. The abandonment predicate itself is not
 * duplicated here - it lives in `AbandonedSyncRunSweepService`.
 *
 * Logging is deliberately asymmetric: the sweep runs on every tick and is a no-op the
 * overwhelming majority of the time, so a clean tick stays silent and every tick that actually
 * closed something (or failed trying) emits one structured line with the counts.
 */
export async function runAbandonedSyncRunSweepHeartbeatStep(input: {
  job: Pick<HeartbeatTickJobPort, 'log'>
  tickNumber: number
  enabled: boolean
  runtimeEnvironment: RuntimeEnvironment
  runSweep?: (scope?: {
    tenantIds?: readonly string[]
    sourceCutoff?: Date
  }) => Promise<AbandonedSyncRunSweepSummary>
}): Promise<HeartbeatLaneResult> {
  const lane: HeartbeatLane = 'integration.sync_run_reaper'
  if (!input.enabled) {
    input.job.log(`[Heartbeat Tick ${input.tickNumber}] ${lane}: Skipped by heartbeat lane gate`)
    return {
      lane,
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 0,
      status: 'skipped',
      skip_reason: 'disabled_by_heartbeat_lane_gate',
    }
  }

  try {
    const scope =
      input.runtimeEnvironment === 'demo'
        ? {
            tenantIds: [
              ...resolveHeartbeatTenantGateForRuntime(
                input.runtimeEnvironment,
                readHeartbeatTenantRolloutGate()
              ).tenantAllowlist,
            ],
            sourceCutoff: resolveBackgroundProcessingCutoff({
              cutoff: process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC,
              required: true,
            })!,
          }
        : undefined
    if (input.runtimeEnvironment === 'demo' && scope?.tenantIds.length !== 1) {
      input.job.log(`[Heartbeat Tick ${input.tickNumber}] ${lane}: Skipped by Demo tenant scope`)
      return {
        lane,
        discovered: 0,
        claimed: 0,
        enqueued: 0,
        errors: 0,
        status: 'skipped',
        skip_reason: 'tenant_scope_denied',
      }
    }

    const runSweep =
      input.runSweep ??
      (async (scopedScope?: { tenantIds?: readonly string[]; sourceCutoff?: Date }) => {
        const { sweepAbandonedSyncRuns, ABANDONED_SYNC_RUN_SWEEP_BATCH_LIMIT } =
          await import('../services/AbandonedSyncRunSweepService')
        return sweepAbandonedSyncRuns({
          db: getDatabase(),
          limit: ABANDONED_SYNC_RUN_SWEEP_BATCH_LIMIT,
          ...(scopedScope?.tenantIds ? { tenantIds: scopedScope.tenantIds } : {}),
          ...(scopedScope?.sourceCutoff ? { sourceCutoff: scopedScope.sourceCutoff } : {}),
        })
      })
    const result = scope ? await runSweep(scope) : await runSweep()

    if (result.closed > 0 || result.errors > 0) {
      input.job.log(
        `[Heartbeat Tick ${input.tickNumber}] ${lane}: scanned=${result.scanned} closed=${result.closed} tenants=${result.tenantsAffected} batch_limit_reached=${result.batchLimitReached} oldest_age_minutes=${result.oldestAgeMinutes ?? 'none'} errors=${result.errors}`
      )
    }

    return {
      lane,
      discovered: result.scanned,
      claimed: result.closed,
      enqueued: result.closed,
      errors: result.errors,
      status: 'ran',
    }
  } catch {
    input.job.log(
      `[Heartbeat Tick ${input.tickNumber}] ${lane}: Error - abandoned sync run sweep failed`
    )
    return {
      lane,
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 1,
      status: 'failed',
      error: 'abandoned_sync_run_sweep_failed',
    }
  }
}

/** Every failed chat purge page names its tenant, database code and text; nothing is truncated. */
function formatChatMessageErrors(
  errors: ReadonlyArray<{ tenant_id: string; code: string | null; message: string }>
): string {
  if (errors.length === 0) return ''
  return ` chat_message_errors=${JSON.stringify(errors)}`
}

export async function runWorkCaptureRetentionHeartbeatStep(input: {
  job: Pick<HeartbeatTickJobPort, 'log'>
  tickNumber: number
  enabled: boolean
  runtimeEnvironment: RuntimeEnvironment
}): Promise<HeartbeatLaneResult> {
  const lane: HeartbeatLane = 'work_capture.purge'
  if (!input.enabled)
    return {
      lane,
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 0,
      status: 'skipped',
      skip_reason: 'disabled_by_heartbeat_lane_gate',
    }
  try {
    // The chat trash is the deletion the user asked for, not AI or background processing, so it
    // runs on every runtime, including Demo, and takes no tenant rollout allowlist.
    const { chatService } = await import('../services/ChatService')
    const messages = await chatService.purgeDueMessages()
    const tenantIds =
      input.runtimeEnvironment === 'demo'
        ? [
            ...resolveHeartbeatTenantGateForRuntime(
              input.runtimeEnvironment,
              readHeartbeatTenantRolloutGate()
            ).tenantAllowlist,
          ]
        : undefined
    if (input.runtimeEnvironment === 'demo' && tenantIds?.length !== 1) {
      if (messages.discovered || messages.failed)
        input.job.log(
          `[Heartbeat Tick ${input.tickNumber}] ${lane}: work_capture_skipped=demo_tenant_scope_unavailable chat_messages_discovered=${messages.discovered} chat_messages_purged=${messages.purged} chat_messages_failed=${messages.failed}${formatChatMessageErrors(messages.errors)}`
        )
      return {
        lane,
        discovered: messages.discovered,
        claimed: messages.discovered,
        enqueued: messages.purged,
        errors: messages.failed,
        status: messages.failed ? 'failed' : 'skipped',
        skip_reason: 'demo_tenant_scope_unavailable',
        ...(messages.errors.length ? { chat_message_errors: messages.errors } : {}),
      }
    }
    const { UploadResourceLifecycleService } =
      await import('../services/UploadResourceLifecycleService')
    const result = await new UploadResourceLifecycleService().reclaimDueWorkCaptures({ tenantIds })
    // The same tick also finishes the chat trash: a message whose purge_at has passed leaves
    // with its attachments and its object_ref marker.
    if (result.discovered || result.failed || messages.discovered || messages.failed)
      input.job.log(
        `[Heartbeat Tick ${input.tickNumber}] ${lane}: discovered=${result.discovered} purged=${result.purged} retained=${result.retained} failed=${result.failed} chat_messages_discovered=${messages.discovered} chat_messages_purged=${messages.purged} chat_messages_failed=${messages.failed}${formatChatMessageErrors(messages.errors)}`
      )
    return {
      lane,
      discovered: result.discovered + messages.discovered,
      claimed: result.discovered + messages.discovered,
      enqueued: result.purged + messages.purged,
      errors: result.failed + messages.failed,
      status: result.failed + messages.failed ? 'failed' : 'ran',
      ...(messages.errors.length ? { chat_message_errors: messages.errors } : {}),
    }
  } catch {
    input.job.log(`[Heartbeat Tick ${input.tickNumber}] ${lane}: capture retention failed`)
    return {
      lane,
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 1,
      status: 'failed',
      error: 'work_capture_retention_failed',
    }
  }
}

export async function runContactRetentionHeartbeatStep(input: {
  job: Pick<HeartbeatTickJobPort, 'log'>
  tickNumber: number
  workerId: string
  enabled: boolean
  runSweep?: () => Promise<{
    due_count: number
    claimed: number
    purged: number
    failed: number
  } | null>
}): Promise<HeartbeatLaneResult> {
  const lane: HeartbeatLane = 'contacts.purge'
  if (!input.enabled) {
    input.job.log(`[Heartbeat Tick ${input.tickNumber}] ${lane}: Skipped by heartbeat lane gate`)
    return {
      lane,
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 0,
      status: 'skipped',
      skip_reason: 'disabled_by_heartbeat_lane_gate',
    }
  }

  try {
    const runSweep =
      input.runSweep ??
      (async () => {
        const { ContactRetentionLane } = await import('./lanes/contactRetentionLane')
        return new ContactRetentionLane(getDatabase()).runScheduled(input.workerId)
      })
    const result = await runSweep()
    if (!result) {
      return {
        lane,
        discovered: 0,
        claimed: 0,
        enqueued: 0,
        errors: 0,
        status: 'skipped',
        skip_reason: 'not_due_or_lease_held',
      }
    }
    input.job.log(
      `[Heartbeat Tick ${input.tickNumber}] ${lane}: due=${result.due_count} claimed=${result.claimed} purged=${result.purged} failed=${result.failed}`
    )
    return {
      lane,
      discovered: result.due_count,
      claimed: result.claimed,
      enqueued: result.purged,
      errors: result.failed,
      status: result.failed > 0 ? 'failed' : 'ran',
      ...(result.failed > 0 ? { error: 'contact_retention_partial_failure' } : {}),
    }
  } catch {
    input.job.log(`[Heartbeat Tick ${input.tickNumber}] ${lane}: Error - retention sweep failed`)
    return {
      lane,
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 1,
      status: 'failed',
      error: 'contact_retention_sweep_failed',
    }
  }
}

/**
 * Process a heartbeat tick.
 *
 * Executes deterministic lane sequence:
 * 1. connector.fetch
 * 2. email.spam_scan
 * 3. email.gate
 * 4. email.enrich
 * 5. feed.materialize
 *
 * For each lane:
 * - discover IDs
 * - attempt claim
 * - dispatch claimed IDs
 *
 * IMPORTANT: Dispatcher-only - no provider connector imports.
 */
/** Task repair stays immediately before runtime reentry, as on the original spine. */
export function heartbeatDispatchTaskLanes(task: HeartbeatDispatchTask): HeartbeatLane[] {
  if (task === 'lagebild.build' || task === 'lagebild.prep') return ['lagebild.refresh']
  if (task === 'ai_employee.runtime_reentry') return ['task_tool.mutation_repair', task]
  if (task === 'email.gate.recovery') return ['email.gate']
  if (!HEARTBEAT_EXPECTED_LANES.includes(task)) throw new Error(`Unknown heartbeat task: ${task}`)
  return [task]
}

/** Existing maintenance dispatch only; report scope and idempotency stay in the handoff service. */
export async function runWorkPlannerHandoffRecoveryHeartbeatStep(input: {
  task: HeartbeatDispatchTask
  runtimeEnvironment: RuntimeEnvironment
  db?: ReturnType<typeof getDatabase>
  recover?: (input: { tenantId: string; limit: number }) => Promise<{
    scanned: number; delivered: number; failed: number
  }>
}): Promise<{ tenants: number; scanned: number; delivered: number; failed: number } | null> {
  if (input.task !== 'automation.schedule_dispatch') return null
  const context = getDatabaseTenantContext()
  if (!context?.isPlatformAdmin || context.tenantRole !== 'platform_worker' || context.tenantId)
    throw new Error('HANDOFF_PLATFORM_MAINTENANCE_REQUIRED')
  const db = input.db ?? getDatabase()
  const tenantIds = input.runtimeEnvironment === 'demo'
    ? [...resolveHeartbeatTenantGateForRuntime('demo', readHeartbeatTenantRolloutGate()).tenantAllowlist]
    : (await db.selectFrom('workplanner_run').select('tenant_id').distinct()
        .orderBy('tenant_id').execute()).map(row => row.tenant_id)
  if (input.runtimeEnvironment === 'demo' && tenantIds.length === 0)
    throw new Error('HANDOFF_DEMO_TENANT_SCOPE_UNAVAILABLE')
  const recover = input.recover ?? await (async () => {
    const [{ workPlannerChatHandoffService }, { workPlannerService }] = await Promise.all([
      import('../workplanner/WorkPlannerChatHandoffService'),
      import('../workplanner/WorkPlannerService'),
    ])
    return async (scope: { tenantId: string; limit: number }) => {
      // Orphaned report work must wake even when no coordinator job exists to run lease recovery.
      // Reuse only the report-run helper here; do not activate the broader node-lease sweep.
      await workPlannerService.recoverOrphanedReportRunLeases(scope)
      return workPlannerChatHandoffService.recoverReadyHandoffs(scope)
    }
  })()
  const result = { tenants: tenantIds.length, scanned: 0, delivered: 0, failed: 0 }
  for (const tenantId of tenantIds) {
    try {
      const recovered = await runWithDatabaseTenantContext({
        tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false,
      }, () => recover({ tenantId, limit: 8 }))
      result.scanned += recovered.scanned
      result.delivered += recovered.delivered
      result.failed += recovered.failed
    } catch {
      result.failed++
    }
  }
  return result
}

/** The tick only makes durable wakeups. No discovery, claims, execution or sweeps here. */
export async function processTickJob(
  job: HeartbeatTickJobPort,
  runtimeMeta?: TickRuntimeMeta
): Promise<TickJobResult> {
  const worker_id = runtimeMeta?.workerId ?? job.data.worker_id
  const tick_number = runtimeMeta?.tickNumber ?? job.data.tick_number
  const startedAt = runtimeMeta?.startedAt ?? new Date()
  const config = createHeartbeatConfig(process.env as any)
  const store = createHeartbeatHealthStore(getDatabase())
  const tasks = HEARTBEAT_EXPECTED_LANES.filter(
    (lane): lane is Exclude<HeartbeatLane, 'task_tool.mutation_repair'> =>
      lane !== 'task_tool.mutation_repair'
  ).filter(
    (task) =>
      config.enabled &&
      (isHeartbeatLaneEnabled(config, task) ||
        task === 'automation.schedule_dispatch' || // also owns existing partition maintenance
        (task === 'ai_employee.runtime_reentry' &&
          isHeartbeatLaneEnabled(config, 'task_tool.mutation_repair')))
  ) as HeartbeatDispatchTask[]
  if (config.enabled && isHeartbeatLaneEnabled(config, 'email.gate'))
    tasks.push('email.gate.recovery')
  const result: TickJobResult = {
    worker_id,
    tick_number,
    started_at: startedAt.toISOString(),
    finished_at: startedAt.toISOString(),
    status: 'success',
    lanes: HEARTBEAT_EXPECTED_LANES.map((lane) => ({
      lane,
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 0,
      status: 'skipped',
      skip_reason: 'disabled_by_heartbeat_lane_gate',
    })),
  }
  for (const lane of result.lanes) {
    if (!tasks.some((task) => heartbeatDispatchTaskLanes(task).includes(lane.lane))) {
      job.log(`[Heartbeat Tick ${tick_number}] ${lane.lane}: Skipped by heartbeat lane gate`)
    }
  }
  const wakeups = tasks.map((task) => {
    const jobId = `dispatch-${randomUUID()}`
    for (const lane of heartbeatDispatchTaskLanes(task)) {
      const state = result.lanes.find((entry) => entry.lane === lane)!
      state.status = 'queued'
      delete state.skip_reason
      state.dispatches ??= {}
      state.dispatches[task] = {
        lane,
        discovered: 0,
        claimed: 0,
        enqueued: 0,
        errors: 0,
        status: 'queued',
        dispatch_job_id: jobId,
      }
    }
    return { task, jobId }
  })
  // Insert before enqueueing: a fast dispatcher must always find its health row.
  await store.persistTick({
    tick: result,
    config: {
      ...config,
      schedulerState: 'dispatching',
      // Lane jobs load and enforce the current snapshot at execution time.
      emailCanary: toHeartbeatEmailCanaryHealthSummary(
        HEARTBEAT_EMAIL_CANARY_SETTINGS_UNAVAILABLE_SNAPSHOT
      ),
    },
  })
  const schedulerResults: SchedulerDispatchResult[] = []
  for (const { task, jobId } of wakeups) {
    try {
      const { dispatched } = await enqueueHeartbeatDispatchTask(
        {
          worker_id,
          tick_number,
          tick_started_at: startedAt.toISOString(),
          task,
        },
        jobId
      )
      if (dispatched.id !== jobId) {
        const states = heartbeatDispatchTaskLanes(task).map((lane) => ({
          lane,
          discovered: 0,
          claimed: 0,
          enqueued: 0,
          errors: 0,
          status: 'skipped' as const,
          skip_reason: 'dispatch_already_pending_or_active',
          dispatch_job_id: dispatched.id,
        }))
        for (const state of states)
          result.lanes = mergeHeartbeatDispatchResult(result.lanes, task, state)
        schedulerResults.push({ task, queuedJobId: jobId, results: states })
      }
    } catch (error) {
      result.status = 'partial_failure'
      const states = heartbeatDispatchTaskLanes(task).map((lane) => ({
        lane,
        discovered: 0,
        claimed: 0,
        enqueued: 0,
        errors: 1,
        status: 'failed' as const,
        error: error instanceof Error ? error.message : String(error),
      }))
      for (const state of states)
        result.lanes = mergeHeartbeatDispatchResult(result.lanes, task, state)
      schedulerResults.push({ task, queuedJobId: jobId, results: states })
    }
  }
  result.finished_at = new Date().toISOString()
  await store.finishTick(result, schedulerResults)
  job.log(
    `[Heartbeat Tick ${tick_number}] Queued ${wakeups.length} dispatchers in ${Date.parse(result.finished_at) - startedAt.getTime()}ms`
  )
  job.updateProgress(100)
  return result
}

/** Minute wakeups and executor completions share one durable dispatcher enqueue path. */
export async function enqueueHeartbeatDispatchTask(
  data: HeartbeatDispatchJobData,
  jobId = `dispatch-${randomUUID()}`
) {
  const queue = [
    'connector.fetch',
    'email.spam_scan',
    'email.gate',
    'email.enrich',
    'feed.materialize',
  ].includes(data.task)
    ? getHeartbeatMailDispatchQueue()
    : getHeartbeatDispatchQueue()
  const dispatched = await queue.add(
    data.task,
    data,
    heartbeatJobOptions({
      jobId,
      attempts: 1,
      // Keep the key until completion: only one dispatcher may reserve executor capacity.
      deduplication: { id: data.task },
      priority: ['connector.fetch', 'email.spam_scan', 'email.gate'].includes(data.task) ? 1 : 2,
    })
  )
  return { dispatched, jobId, accepted: dispatched.id === jobId }
}

export async function processHeartbeatDispatchJob(
  job: HeartbeatTickJobPort & { data: HeartbeatDispatchJobData }
): Promise<TickJobResult> {
  const worker_id = job.data.worker_id
  const tick_number = job.data.tick_number
  const startedAt = new Date()
  const selectedTask = job.data.task
  const selectedLanes = heartbeatDispatchTaskLanes(selectedTask)
  const selected = (lane: HeartbeatLane) => selectedLanes.includes(lane)

  job.log(`[Heartbeat Dispatch ${selectedTask} / Tick ${tick_number}] Started by ${worker_id}`)
  job.updateProgress(10)
  const config = createHeartbeatConfig(process.env as any)
  const runtimeEnvironment = getCapturedRuntimeEnvironment()
  const artifactRenderQueueName = getRuntimeHeartbeatQueueName(
    'artifact_render',
    runtimeEnvironment
  )
  const preparedAdvanceQueuePlan = resolvePreparedAdvanceQueuePlan(
    runtimeEnvironment,
    env.HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY
  )

  const lagebildDisabled = (selectedTask === 'lagebild.refresh' || selectedTask === 'lagebild.build' || selectedTask === 'lagebild.prep') &&
    !isHeartbeatLaneEnabled(config, 'lagebild.refresh')
  if (!config.enabled || lagebildDisabled) {
    const results = selectedLanes.map((lane) => ({
      lane,
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 0,
      status: 'skipped' as const,
      skip_reason: lagebildDisabled ? 'disabled_by_heartbeat_lane_gate' : 'heartbeat_disabled',
    }))
    if (selectedTask !== 'lagebild.build' && selectedTask !== 'lagebild.prep') await createHeartbeatHealthStore(getDatabase()).recordDispatchResult({
      workerId: worker_id,
      tickNumber: tick_number,
      task: selectedTask,
      results: results.map((result) => ({ ...result, ...(job.id ? { dispatch_job_id: job.id } : {}) })),
      accumulate: job.data.trigger === 'executor_capacity_refill',
    })
    return {
      worker_id,
      tick_number,
      started_at: startedAt.toISOString(),
      finished_at: new Date().toISOString(),
      lanes: results,
      status: 'success',
    }
  }

  if (selectedTask === 'lagebild.refresh' || selectedTask === 'lagebild.build' || selectedTask === 'lagebild.prep') {
    const { dispatchLagebild, buildLagebild, prepareLagebildCalendar } = await import('./lanes/lagebildLane')
    const enqueued = selectedTask === 'lagebild.refresh'
      ? await dispatchLagebild(getDatabase(), getHeartbeatDispatchQueue(), job.data)
      : selectedTask === 'lagebild.prep'
        ? (await prepareLagebildCalendar(getDatabase(), job.data)).sent ? 1 : 0
        : (await buildLagebild(getDatabase(), job.data)).built ? 1 : 0
    const results = [{ lane: 'lagebild.refresh' as const, discovered: enqueued, claimed: enqueued,
      enqueued, errors: 0, status: 'ran' as const }]
    if (selectedTask === 'lagebild.refresh') {
      await createHeartbeatHealthStore(getDatabase()).recordDispatchResult({workerId:worker_id, tickNumber:tick_number, task:selectedTask, results})
    }
    return { worker_id, tick_number, started_at:startedAt.toISOString(), finished_at:new Date().toISOString(), lanes:results, status:'success' }
  }

  // Prepare lane module options
  const db = getDatabase()
  let emailCanarySnapshot: HeartbeatEmailCanarySnapshot
  try {
    emailCanarySnapshot = await heartbeatEmailCanarySettingsService.getSnapshot(startedAt)
  } catch {
    emailCanarySnapshot = HEARTBEAT_EMAIL_CANARY_SETTINGS_UNAVAILABLE_SNAPSHOT
    job.log(
      `[Heartbeat Tick ${tick_number}] Email canary settings unavailable; controlled lanes fail closed`
    )
  }
  const emailCanaryHealthSummary = toHeartbeatEmailCanaryHealthSummary(emailCanarySnapshot)
  const baseOptions: Omit<LaneModuleOptions, 'queue'> = {
    db,
    worker_id,
    batch_size: 20, // Will be overridden per lane
    lease_duration_seconds: config.leaseSeconds,
  }

  // Define lane sequence (deterministic order)
  const lanes: Array<{
    module: LaneModule & { readonly lane: HeartbeatLane }
    queueName: string
    batchSize: number
    leaseSeconds: number
  }> = [
    {
      module: getConnectorFetchLane(),
      queueName: getRuntimeHeartbeatQueueName('connector', runtimeEnvironment),
      batchSize: config.batchSizes.connector,
      leaseSeconds: config.leaseSeconds,
    },
    {
      module: getEmailSpamLane(),
      queueName: getRuntimeHeartbeatQueueName('spam', runtimeEnvironment),
      batchSize: config.batchSizes.spam,
      leaseSeconds: config.leaseSeconds,
    },
    {
      module: getEmailGateLane(),
      queueName: getRuntimeHeartbeatQueueName('gate', runtimeEnvironment),
      batchSize: config.batchSizes.gate,
      leaseSeconds: config.leaseSeconds,
    },
    {
      module: getEmailEnrichLane(),
      queueName: getRuntimeHeartbeatQueueName('enrich', runtimeEnvironment),
      batchSize: config.batchSizes.enrich,
      leaseSeconds: config.leaseSeconds,
    },
    {
      module: getFeedMaterializeLane(),
      queueName: getRuntimeHeartbeatQueueName('feed', runtimeEnvironment),
      batchSize: config.batchSizes.feed,
      leaseSeconds: config.leaseSeconds,
    },
    {
      module: getAssetExtractLane(),
      queueName: getRuntimeHeartbeatQueueName('asset_extract', runtimeEnvironment),
      batchSize: config.batchSizes.assetExtract,
      leaseSeconds: config.leaseSeconds,
    },
    {
      module: getActivityAggregateLane(),
      queueName: getRuntimeHeartbeatQueueName('activity_aggregate', runtimeEnvironment),
      batchSize: config.batchSizes.activityAggregate,
      leaseSeconds: config.leaseSeconds,
    },
    {
      module: getObjectEnrichLane(),
      queueName: getRuntimeHeartbeatQueueName('object_enrich', runtimeEnvironment),
      batchSize: config.batchSizes.objectEnrich,
      leaseSeconds: config.leaseSeconds,
    },
    {
      module: getPreparedAdvanceLane(),
      queueName: getRuntimeHeartbeatQueueName('prepared_advance', runtimeEnvironment),
      batchSize: config.batchSizes.preparedAdvance,
      leaseSeconds: config.leaseSeconds,
    },
    {
      module: getMemoryFirewallLane(),
      queueName: getRuntimeHeartbeatQueueName('memory_firewall', runtimeEnvironment),
      batchSize: config.batchSizes.memoryFirewall,
      leaseSeconds: config.leaseSeconds,
    },
    {
      module: getArtifactRenderLane(),
      queueName: artifactRenderQueueName,
      // `createHeartbeatConfig` does not populate `artifactRender` yet (its file is outside this
      // train); the lane module owns the default.
      batchSize: config.batchSizes.artifactRender ?? ARTIFACT_RENDER_DEFAULT_BATCH_SIZE,
      leaseSeconds: config.leaseSeconds,
    },
  ]

  job.log(`[Heartbeat Tick ${tick_number}] Processing ${lanes.length} lanes`)
  job.updateProgress(20)

  const laneResults: HeartbeatLaneDispatchResult[] = []

  let overallStatus: 'success' | 'partial_failure' | 'failure' = 'success'

  if (selectedTask === 'automation.schedule_dispatch') {
    try {
      const { maintainAbandonedAgentSessions } = await import('../services/AgentSessionAbandonmentService')
      const retired = await maintainAbandonedAgentSessions({ runtimeEnvironment, db })
      job.log(`[Heartbeat Tick ${tick_number}] agent_runtime_abandonment: tenants=${retired.tenants} runs=${retired.runs} sessions=${retired.sessions} deadline_minutes=${retired.deadline_minutes}`)
    } catch (error) {
      job.log(`[Heartbeat Tick ${tick_number}] agent_runtime_abandonment: maintenance_failed`)
      overallStatus = 'partial_failure'
    }
    try {
      const createdPartitionCount = await ensureActivityEventPartitions(
        db,
        ACTIVITY_EVENT_FUTURE_PARTITION_MONTHS
      )
      job.log(
        `[Heartbeat Tick ${tick_number}] Activity partition maintenance: created=${createdPartitionCount} future_months=${ACTIVITY_EVENT_FUTURE_PARTITION_MONTHS}`
      )
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      job.log(
        `[Heartbeat Tick ${tick_number}] Activity partition maintenance: Error - ${errorMessage}`
      )
      overallStatus = 'partial_failure'
    }
  }

  const recordSkippedLane = (lane: HeartbeatLane) => {
    job.log(`[Heartbeat Tick ${tick_number}] ${lane}: Skipped by heartbeat lane gate`)
    laneResults.push({
      lane,
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 0,
      status: 'skipped',
      skip_reason: 'disabled_by_heartbeat_lane_gate',
    })
  }

  // Process each lane in sequence
  for (let i = 0; i < lanes.length; i++) {
    const { module, queueName, batchSize, leaseSeconds } = lanes[i]
    const laneName = module.lane
    if (!selected(laneName)) continue

    if (!isHeartbeatLaneEnabled(config, laneName)) {
      recordSkippedLane(laneName)
      continue
    }

    // Flag commands share the existing connector queue; they never activate the send drain.
    if (laneName === 'connector.fetch') {
      try {
        const { emailReadStateService } = await import('../services/EmailReadStateService')
        const commands = await emailReadStateService.enqueueDueCommands(getHeartbeatConnectorQueue(), worker_id)
        if (commands.due || commands.errors) console.info('MAIL_ACTION_DISCOVERY ' + JSON.stringify({
          ts: new Date().toISOString(), ...commands, held_reason: 'outside_owner_authorized_test_cohort',
        }))
      } catch {
        // Command discovery must not prevent mail/calendar sync for the same account.
        console.error('MAIL_ACTION_DISCOVERY ' + JSON.stringify({ ts: new Date().toISOString(), error: 'MAIL_ACTION_DISCOVERY_FAILED' }))
      }
    }

    const claimsRefused: NonNullable<HeartbeatLaneDispatchResult['claims_refused']> = {}
    try {
      job.log(`[Heartbeat Tick ${tick_number}] Lane ${i + 1}/${lanes.length}: ${laneName}`)
      job.updateProgress(20 + Math.floor((i / lanes.length) * 70))

      const queue =
        queueName === getRuntimeHeartbeatQueueName('connector', runtimeEnvironment)
          ? getHeartbeatConnectorQueue()
          : queueName === getRuntimeHeartbeatQueueName('spam', runtimeEnvironment)
            ? getHeartbeatSpamQueue()
            : queueName === getRuntimeHeartbeatQueueName('gate', runtimeEnvironment)
              ? getHeartbeatGateQueue()
              : queueName === getRuntimeHeartbeatQueueName('enrich', runtimeEnvironment)
                ? getHeartbeatEnrichQueue()
                : queueName === getRuntimeHeartbeatQueueName('feed', runtimeEnvironment)
                  ? getHeartbeatFeedQueue()
                  : queueName === getRuntimeHeartbeatQueueName('asset_extract', runtimeEnvironment)
                    ? getHeartbeatAssetExtractQueue()
                    : queueName ===
                        getRuntimeHeartbeatQueueName('activity_aggregate', runtimeEnvironment)
                      ? getHeartbeatActivityAggregateQueue()
                      : queueName ===
                          getRuntimeHeartbeatQueueName('object_enrich', runtimeEnvironment)
                        ? getHeartbeatObjectEnrichQueue()
                        : queueName ===
                            getRuntimeHeartbeatQueueName('prepared_advance', runtimeEnvironment)
                          ? getHeartbeatPreparedAdvanceQueue()
                          : queueName === artifactRenderQueueName
                            ? getHeartbeatArtifactRenderQueue()
                            : getHeartbeatMemoryFirewallQueue()

      const options: LaneModuleOptions = {
        ...baseOptions,
        queue,
        batch_size: batchSize,
        lease_duration_seconds: leaseSeconds,
        ...(HEARTBEAT_EMAIL_CANARY_STAGE_BY_LANE[laneName]
          ? { email_canary_snapshot: emailCanarySnapshot }
          : {}),
        ...(laneName === 'prepared.advance'
          ? {
              prepared_advance_work_lanes: config.preparedAdvanceWorkLanes,
              prepared_advance_dispatch: { tick_number, trigger: job.data.trigger },
              ...(preparedAdvanceQueuePlan.isolated
                ? { prepared_advance_wiki_queue: getHeartbeatPreparedAdvanceWikiQueue() }
                : {}),
            }
          : {}),
      }

      // Discover items
      if (laneName === 'prepared.advance') {
        // Maximum runtime transparency: the effective work-lane set decides which prepared jobs
        // this lane can even see, so a tick must never leave it implicit.
        job.log(
          `[Heartbeat Tick ${tick_number}] ${laneName}: work lanes ${describePreparedAdvanceWorkLanes(
            config.preparedAdvanceWorkLanes
          )}; inputs ${preparedAdvanceQueuePlan.inputs
            .map((input) => `${input.kind}:${input.queueName}@${input.concurrency}`)
            .join(
              ','
            )}; total concurrency ${preparedAdvanceQueuePlan.totalConcurrency}; isolation ${preparedAdvanceQueuePlan.isolated ? 'active' : 'inactive'}`
        )
      }

      const discoveryResult =
        selectedTask === 'email.gate.recovery'
          ? await (async () => {
              const gate = getEmailGateLane()
              await gate.recover(options)
              return gate.discoverLaneERetries(options)
            })()
          : await module.discover(options)
      job.log(
        `[Heartbeat Tick ${tick_number}] ${laneName}: Discovered ${discoveryResult.items.length} items`
      )

      // Claim leases on discovered items
      const claimedItems: typeof discoveryResult.items = []
      const refusalCounts = new Map<string, number>()
      for (const item of discoveryResult.items) {
        const claimResult = await module.claim(item, options)
        if (claimResult.claimed) {
          claimedItems.push(item)
        } else {
          const reason = claimResult.reason ?? 'unknown'
          refusalCounts.set(reason, (refusalCounts.get(reason) ?? 0) + 1)
          const workLane = 'prepared_lane' in item && typeof item.prepared_lane === 'string'
            ? item.prepared_lane : laneName
          const reasons = claimsRefused[workLane] ??= {}
          reasons[reason] = (reasons[reason] ?? 0) + 1
        }
      }
      // The cheapest observability line in the system: a lane that keeps
      // discovering work and claiming none was previously indistinguishable from an idle lane.
      const claimSkipReason =
        discoveryResult.items.length > 0 && claimedItems.length === 0
          ? `claims_refused:${[...refusalCounts.entries()]
              .sort((left, right) => right[1] - left[1])
              .map(([reason, count]) => `${reason}x${count}`)
              .join(',')}`
          : undefined

      const claimLogLine = `[Heartbeat Tick ${tick_number}] ${laneName}: Claimed ${claimedItems.length}/${discoveryResult.items.length} items; claims_refused=${JSON.stringify(claimsRefused)}`
      job.log(claimLogLine)
      // BullMQ job logs alone do not appear in the worker's ordinary stdout log.
      if (laneName === 'prepared.advance' || refusalCounts.size > 0) console.info(claimLogLine)

      // Dispatch executor jobs for claimed items
      if (claimedItems.length > 0) {
        const dispatchResult = await module.dispatch(claimedItems, options)
        job.log(
          `[Heartbeat Tick ${tick_number}] ${laneName}: Dispatched ${dispatchResult.dispatched} jobs`
        )

        laneResults.push({
          lane: laneName,
          discovered: discoveryResult.items.length,
          claimed: claimedItems.length,
          enqueued: dispatchResult.dispatched,
          errors: dispatchResult.errors.length,
          status: 'ran',
          claims_refused: claimsRefused,
        })

        if (dispatchResult.errors.length > 0) {
          overallStatus = 'partial_failure'
        }
      } else {
        laneResults.push({
          lane: laneName,
          discovered: discoveryResult.items.length,
          claimed: claimedItems.length,
          enqueued: 0,
          errors: 0,
          status: 'ran',
          ...(claimSkipReason ? { skip_reason: claimSkipReason } : {}),
          claims_refused: claimsRefused,
        })
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      job.log(`[Heartbeat Tick ${tick_number}] ${laneName}: Error - ${errorMessage}`)

      laneResults.push({
        lane: laneName,
        discovered: 0,
        claimed: 0,
        enqueued: 0,
        errors: 1,
        status: 'failed',
        error: errorMessage,
        claims_refused: claimsRefused,
      })

      overallStatus = overallStatus === 'success' ? 'partial_failure' : overallStatus
    }
  }

  // Dispatch workflow schedules from heartbeat (single scheduler spine).
  if (selected('automation.schedule_dispatch')) {
    if (!isHeartbeatLaneEnabled(config, 'automation.schedule_dispatch')) {
      recordSkippedLane('automation.schedule_dispatch')
    } else {
      try {
        job.log(`[Heartbeat Tick ${tick_number}] Lane automation.schedule_dispatch: start`)
        const { automationService } = await import('../services/AutomationService')
        const scheduleResult = await automationService.runDueScheduledAutomations()
        laneResults.push({
          lane: 'automation.schedule_dispatch',
          discovered: scheduleResult.checked,
          claimed: scheduleResult.triggered,
          enqueued: scheduleResult.triggered,
          errors: scheduleResult.failed,
          status: 'ran',
        })
        job.log(
          `[Heartbeat Tick ${tick_number}] automation.schedule_dispatch: checked=${scheduleResult.checked} triggered=${scheduleResult.triggered} failed=${scheduleResult.failed} skipped=${scheduleResult.skipped}`
        )
        if (scheduleResult.failed > 0) {
          overallStatus = overallStatus === 'success' ? 'partial_failure' : overallStatus
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error)
        laneResults.push({
          lane: 'automation.schedule_dispatch',
          discovered: 0,
          claimed: 0,
          enqueued: 0,
          errors: 1,
          status: 'failed',
          error: errorMessage,
        })
        job.log(
          `[Heartbeat Tick ${tick_number}] automation.schedule_dispatch: Error - ${errorMessage}`
        )
        overallStatus = overallStatus === 'success' ? 'partial_failure' : overallStatus
      }
    }
  }

  try {
    const recovered = await runWorkPlannerHandoffRecoveryHeartbeatStep({ task: selectedTask, runtimeEnvironment, db })
    if (recovered) {
      job.log(`[Heartbeat Tick ${tick_number}] handoff_recovery: tenants=${recovered.tenants} scanned=${recovered.scanned} delivered=${recovered.delivered} failed=${recovered.failed}`)
      if (recovered.failed) overallStatus = overallStatus === 'success' ? 'partial_failure' : overallStatus
    }
  } catch {
    job.log(`[Heartbeat Tick ${tick_number}] handoff_recovery: maintenance_failed`)
    overallStatus = overallStatus === 'success' ? 'partial_failure' : overallStatus
  }

  // Independent of the automation feature gate: this existing asynchronous maintenance
  // task is dispatched even with no enabled workflows. Never run provider GETs in the tick.
  if (selectedTask === 'automation.schedule_dispatch') {
    let failureReason: ((error: unknown) => string) | undefined
    try {
      const { refreshActiveTenantModelCatalogsIfDue, modelCatalogFailureReason } = await import('../services/ApiKeyService')
      failureReason = modelCatalogFailureReason
      const catalogs = await refreshActiveTenantModelCatalogsIfDue(db)
      job.log(`[Heartbeat Tick ${tick_number}] model_catalog: tenants=${catalogs.candidateTenants} checked=${catalogs.checked} unavailable=${catalogs.unavailable} failed=${catalogs.failedTenants}`)
      for (const [reason, count] of Object.entries(catalogs.failureReasons)) {
        job.log(`[Heartbeat Tick ${tick_number}] model_catalog: reason=${reason} tenants=${count}`)
      }
      if (catalogs.unavailable || catalogs.failedTenants) overallStatus = overallStatus === 'success' ? 'partial_failure' : overallStatus
    } catch (error) {
      job.log(`[Heartbeat Tick ${tick_number}] model_catalog: maintenance_failed reason=${failureReason?.(error) ?? 'module_load_failed'}`)
      overallStatus = overallStatus === 'success' ? 'partial_failure' : overallStatus
    }
  }

  if (selected('task_tool.mutation_repair')) {
    if (!isHeartbeatLaneEnabled(config, 'task_tool.mutation_repair')) {
      recordSkippedLane('task_tool.mutation_repair')
    } else {
      try {
        job.log(`[Heartbeat Tick ${tick_number}] Lane task_tool.mutation_repair: start`)
        const { taskMutationRepairService } = await import('../services/TaskMutationRepairService')
        const repairResult = await taskMutationRepairService.processPendingTaskMutationRepairs({
          limit: 25,
        })
        laneResults.push({
          lane: 'task_tool.mutation_repair',
          discovered: repairResult.scanned,
          claimed: repairResult.repaired + repairResult.reconciled + repairResult.blocked,
          enqueued: repairResult.repaired,
          errors: repairResult.failed,
          status: 'ran',
        })
        job.log(
          `[Heartbeat Tick ${tick_number}] task_tool.mutation_repair: scanned=${repairResult.scanned} repaired=${repairResult.repaired} reconciled=${repairResult.reconciled} blocked=${repairResult.blocked} failed=${repairResult.failed}`
        )
        if (repairResult.failed > 0) {
          overallStatus = overallStatus === 'success' ? 'partial_failure' : overallStatus
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error)
        laneResults.push({
          lane: 'task_tool.mutation_repair',
          discovered: 0,
          claimed: 0,
          enqueued: 0,
          errors: 1,
          status: 'failed',
          error: errorMessage,
        })
        job.log(
          `[Heartbeat Tick ${tick_number}] task_tool.mutation_repair: Error - ${errorMessage}`
        )
        overallStatus = overallStatus === 'success' ? 'partial_failure' : overallStatus
      }
    }
  }

  if (selected('ai_employee.runtime_reentry')) {
    if (!isHeartbeatLaneEnabled(config, 'ai_employee.runtime_reentry')) {
      recordSkippedLane('ai_employee.runtime_reentry')
    } else {
      let nextTaskCursor: string | null = null
      try {
        job.log(`[Heartbeat Tick ${tick_number}] Lane ai_employee.runtime_reentry: start`)
        const { processAiEmployeeRuntimeReentry } = await import('../ai-employees/agentTrigger')
        const taskCursor = await createHeartbeatHealthStore(db).getLatestLaneCursor(
          'ai_employee.runtime_reentry'
        )
        const reentryResult = await processAiEmployeeRuntimeReentry({
          limit: 50,
          taskCursor,
          taskSafetySweepSeconds: Number(process.env.HEARTBEAT_TASK_SAFETY_SWEEP_SECONDS || '900'),
        })
        nextTaskCursor = reentryResult.nextTaskCursor
        // P06 durable-step recovery must settle/park exact steps before the legacy chat watchdog can
        // terminalize a run. The watchdog independently fails closed on remaining durable state.
        const { aiEmployeeChatRunRecoveryService } =
          await import('../services/AiEmployeeChatRunRecoveryService')
        const recoveryResult = await aiEmployeeChatRunRecoveryService.recoverStuckChatRuns()
        laneResults.push({
          lane: 'ai_employee.runtime_reentry',
          discovered:
            reentryResult.scanned +
            reentryResult.waitSweep.scanned +
            reentryResult.resultDeliverySweep.scanned +
            recoveryResult.scanned_active +
            recoveryResult.scanned_orphaned_active +
            recoveryResult.scanned_waiting,
          claimed:
            reentryResult.dispatched +
            reentryResult.waitSweep.sessionsWoken +
            reentryResult.resultDeliverySweep.delivered +
            reentryResult.resultDeliverySweep.deliveryBlocked +
            recoveryResult.recovered_active +
            recoveryResult.recovered_orphaned_active +
            recoveryResult.recovered_waiting,
          enqueued: reentryResult.dispatched,
          cursor: nextTaskCursor,
          task_candidates: reentryResult.taskCandidates,
          task_safety_candidates: reentryResult.taskSafetyCandidates,
          errors:
            reentryResult.errors + reentryResult.resultDeliverySweep.errors + recoveryResult.errors,
          status: 'ran',
        })
        job.log(
          `[Heartbeat Tick ${tick_number}] ai_employee.runtime_reentry: task_candidates=${reentryResult.taskCandidates} task_safety_candidates=${reentryResult.taskSafetyCandidates} scanned=${reentryResult.scanned} dispatched=${reentryResult.dispatched} skipped=${reentryResult.skipped} wait_scanned=${reentryResult.waitSweep.scanned} wait_timers_resolved=${reentryResult.waitSweep.timersResolved} wait_dependencies_resolved=${reentryResult.waitSweep.dependenciesResolved} wait_expired=${reentryResult.waitSweep.expired} wait_sessions_woken=${reentryResult.waitSweep.sessionsWoken} subprocess_results_scanned=${reentryResult.resultDeliverySweep.scanned} subprocess_results_leased=${reentryResult.resultDeliverySweep.leased} subprocess_results_delivered=${reentryResult.resultDeliverySweep.delivered} subprocess_delivery_blocked=${reentryResult.resultDeliverySweep.deliveryBlocked} subprocess_delivery_retried=${reentryResult.resultDeliverySweep.retried} subprocess_waits_resolved=${reentryResult.resultDeliverySweep.waitsResolved} subprocess_sessions_woken=${reentryResult.resultDeliverySweep.sessionsWoken} recovered_active=${recoveryResult.recovered_active} recovered_orphaned_active=${recoveryResult.recovered_orphaned_active} recovered_waiting=${recoveryResult.recovered_waiting} errors=${reentryResult.errors + reentryResult.resultDeliverySweep.errors + recoveryResult.errors}`
        )
        if (
          reentryResult.errors + reentryResult.resultDeliverySweep.errors + recoveryResult.errors >
          0
        ) {
          overallStatus = overallStatus === 'success' ? 'partial_failure' : overallStatus
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error)
        laneResults.push({
          lane: 'ai_employee.runtime_reentry',
          discovered: 0,
          claimed: 0,
          enqueued: 0,
          errors: 1,
          status: 'failed',
          error: errorMessage,
          cursor: nextTaskCursor,
        })
        job.log(
          `[Heartbeat Tick ${tick_number}] ai_employee.runtime_reentry: Error - ${errorMessage}`
        )
        overallStatus = overallStatus === 'success' ? 'partial_failure' : overallStatus
      }
    }
  }

  if (selected('ai_budget.reservation_expiry')) {
    const budgetExpiryResult = await runAIBudgetReservationExpiryHeartbeatStep({
      job,
      tickNumber: tick_number,
      enabled: isHeartbeatLaneEnabled(config, 'ai_budget.reservation_expiry'),
    })
    laneResults.push(budgetExpiryResult)
    if (budgetExpiryResult.errors > 0) {
      overallStatus = overallStatus === 'success' ? 'partial_failure' : overallStatus
    }
  }

  if (selected('tool_broker.result_retention')) {
    const toolBrokerRetentionResult = await runToolBrokerResultRetentionHeartbeatStep({
      job,
      tickNumber: tick_number,
      enabled: isHeartbeatLaneEnabled(config, 'tool_broker.result_retention'),
    })
    laneResults.push(toolBrokerRetentionResult)
    if (toolBrokerRetentionResult.errors > 0) {
      overallStatus = overallStatus === 'success' ? 'partial_failure' : overallStatus
    }
  }

  if (selected('integration.sync_run_reaper')) {
    const syncRunReaperResult = await runAbandonedSyncRunSweepHeartbeatStep({
      job,
      tickNumber: tick_number,
      enabled: isHeartbeatLaneEnabled(config, 'integration.sync_run_reaper'),
      runtimeEnvironment,
    })
    laneResults.push(syncRunReaperResult)
    if (syncRunReaperResult.errors > 0) {
      overallStatus = overallStatus === 'success' ? 'partial_failure' : overallStatus
    }
  }

  if (selected('work_capture.purge')) {
    const captureRetentionResult = await runWorkCaptureRetentionHeartbeatStep({
      job,
      tickNumber: tick_number,
      runtimeEnvironment,
      enabled: isHeartbeatLaneEnabled(config, 'work_capture.purge'),
    })
    laneResults.push(captureRetentionResult)
    if (captureRetentionResult.errors > 0) {
      overallStatus = overallStatus === 'success' ? 'partial_failure' : overallStatus
    }
  }

  if (selected('contacts.purge')) {
    const contactRetentionResult = await runContactRetentionHeartbeatStep({
      job,
      tickNumber: tick_number,
      workerId: worker_id,
      enabled:
        process.env.HEARTBEAT_CONTACT_RETENTION_ENABLED === 'true' &&
        isHeartbeatLaneEnabled(config, 'contacts.purge'),
    })
    laneResults.push(contactRetentionResult)
    if (contactRetentionResult.errors > 0) {
      overallStatus = overallStatus === 'success' ? 'partial_failure' : overallStatus
    }
  }

  if (selected('outbound.send_drain')) {
    // Sends real mail: off unless HEARTBEAT_OUTBOUND_DRAIN_ENABLED=true (owner activation D8).
    const { drainOutboundSends, isOutboundDrainActivated, runOutboundSendDrainHeartbeatStep } =
      await import('../services/outbound/delivery/OutboundSendDrain')
    const outboundDrainResult = await runOutboundSendDrainHeartbeatStep({
      job,
      tickNumber: tick_number,
      enabled: isOutboundDrainActivated() && isHeartbeatLaneEnabled(config, 'outbound.send_drain'),
      runDrain: async () => {
        const { outboundSendService } = await import('../services/OutboundSendService')
        return drainOutboundSends({ db, service: outboundSendService })
      },
    })
    laneResults.push(outboundDrainResult)
    if (outboundDrainResult.errors > 0) {
      overallStatus = overallStatus === 'success' ? 'partial_failure' : overallStatus
    }
  }

  if (selected('contacts.waiting_assessor')) {
    // Writes derived waiting assessments: off unless HEARTBEAT_CONTACTS_WAITING_ASSESSOR_ENABLED=true
    // (owner activation D3), and inert until its migration is applied.
    const { isWaitingAssessorActivated, runWaitingAssessor, runWaitingAssessorHeartbeatStep } =
      await import('../services/contacts/attention/WaitingAssessorLane')
    const waitingAssessorResult = await runWaitingAssessorHeartbeatStep({
      job,
      tickNumber: tick_number,
      enabled:
        isWaitingAssessorActivated() && isHeartbeatLaneEnabled(config, 'contacts.waiting_assessor'),
      runAssessor: async () => runWaitingAssessor({ db }),
    })
    laneResults.push(waitingAssessorResult)
    if (waitingAssessorResult.errors > 0) {
      overallStatus = overallStatus === 'success' ? 'partial_failure' : overallStatus
    }
  }

  job.updateProgress(100)

  const now = new Date()
  if (job.id) for (const lane of laneResults) lane.dispatch_job_id = job.id
  const result: TickJobResult = {
    tick_number,
    worker_id,
    started_at: startedAt.toISOString(),
    finished_at: now.toISOString(),
    lanes: laneResults,
    status: overallStatus,
  }

  job.log(
    `[Heartbeat Dispatch ${selectedTask} / Tick ${tick_number}] Completed in ${now.getTime() - startedAt.getTime()}ms - Status: ${overallStatus}`
  )

  await createHeartbeatHealthStore(db).recordDispatchResult({
    workerId: worker_id,
    tickNumber: tick_number,
    task: selectedTask,
    results: laneResults,
    accumulate: job.data.trigger === 'executor_capacity_refill',
    status: overallStatus,
    emailCanary: emailCanaryHealthSummary,
  })

  return result
}

/**
 * Create a tick job payload.
 */
export function createTickJobData(workerId: string, tickNumber: number): TickJobData {
  return {
    worker_id: workerId,
    tick_number: tickNumber,
    tick_started_at: new Date().toISOString(),
  }
}

/**
 * Deduplication key for repeatable tick jobs.
 * Ensures only one repeatable job exists across restarts.
 */
export const TICK_JOB_KEY = 'heartbeat-tick-repeatable'

/**
 * Tick job options for repeatable registration.
 */
export interface TickJobOptions {
  every: number // Interval in milliseconds
  jobId?: string // Custom job ID (defaults to TICK_JOB_KEY)
}

/**
 * Default tick job options.
 */
export function getDefaultTickJobOptions(intervalSeconds: number): TickJobOptions {
  return {
    every: intervalSeconds * 1000,
    jobId: TICK_JOB_KEY,
  }
}

/**
 * Ensure heartbeat tick is registered as a single repeatable job.
 */
export async function ensureHeartbeatTickRepeatable(
  queue: Queue<HeartbeatTickJobData>,
  config: { intervalSeconds: number; workerId: string }
): Promise<void> {
  const options = getDefaultTickJobOptions(config.intervalSeconds)

  if (
    typeof queue.getRepeatableJobs === 'function' &&
    typeof queue.removeRepeatableByKey === 'function'
  ) {
    const repeatableJobs = await queue.getRepeatableJobs()
    const staleTickJobs = repeatableJobs.filter((job) => job.name === TICK_JOB_NAME)

    if (staleTickJobs.length > 0) {
      await Promise.all(
        staleTickJobs.map(async (job) => {
          await queue.removeRepeatableByKey(job.key)
        })
      )
    }
  }

  await queue.add(
    TICK_JOB_NAME,
    {
      worker_id: config.workerId,
      tick_number: 0,
      tick_started_at: new Date(0).toISOString(),
    },
    {
      ...heartbeatJobOptions({
        jobId: options.jobId,
        repeat: {
          every: options.every,
          jobId: options.jobId,
        },
      }),
    }
  )
}

/**
 * Tick job name constant.
 */
export const TICK_JOB_NAME = HEARTBEAT_TICK_QUEUE
