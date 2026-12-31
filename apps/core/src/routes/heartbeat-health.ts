import type { FastifyInstance } from 'fastify'
import type {} from '@fastify/swagger'
import { sql } from 'kysely'
import { env } from '../config/env'
import {
  getCapturedRuntimeEnvironmentIfPresent,
  type RuntimeEnvironment,
} from '../config/runtimeEnvironment'
import { requireAuth } from '../middleware/auth'
import { requirePlatformDiagnostics } from '../middleware/settingsCapabilities'
import { createHeartbeatConfig } from '../heartbeat/config'
import {
  parseHeartbeatEmailCanaryHealthSummary,
  type HeartbeatEmailCanaryHealthSummary,
} from '../heartbeat/rollout'
import { HEARTBEAT_EXPECTED_LANES, type HeartbeatLane } from '../heartbeat/types'
import { createHeartbeatHealthStore } from '../heartbeat/healthStore'
import { createHeartbeatQueueMetricsService } from '../services/HeartbeatQueueMetricsService'
import { getDatabase } from '../config/database'
import { getRuntimeBuildMetadata } from '../services/RuntimeInstanceHeartbeatService'
import { pipelineRunAllTable } from '../heartbeat/pipelineRunReadSource'
import {
  getRuntimeHeartbeatQueueName,
  resolveCapturedInteractiveObserverQueueNames,
  type RuntimeHeartbeatQueueKind,
} from '../queues/runtimeQueueNames'

const RUNTIME_WORKER_STALE_MS = 90 * 1000
const WORKFLOW_QUEUE = 'queue.workflow.run'

type HeartbeatHealthWarning = { key: string; message: string }

type RuntimeWorkerQueueOwnership = {
  ok: boolean
  live: boolean
  runtime_status: string | null
  process_name: string | null
  instance_id: string | null
  last_seen_at: string | null
  heartbeat_enabled: boolean | null
  owned_queues: string[]
  ownedQueues: Set<string>
  warning: HeartbeatHealthWarning | null
}

type LatestTickLike = {
  lanes?: unknown
  config?: unknown
}

const HEARTBEAT_QUEUE_KIND_BY_LANE: Partial<Record<HeartbeatLane, RuntimeHeartbeatQueueKind>> = {
  'connector.fetch': 'connector',
  'email.spam_scan': 'spam',
  'email.gate': 'gate',
  'email.enrich': 'enrich',
  'feed.materialize': 'feed',
  'asset.extract': 'asset_extract',
  'activity.aggregate': 'activity_aggregate',
  'object.enrich': 'object_enrich',
  'prepared.advance': 'prepared_advance',
  'memory.firewall': 'memory_firewall',
}

const HEARTBEAT_TICK_REQUIRED_LANES = new Set<HeartbeatLane>([
  'ai_budget.reservation_expiry',
  'tool_broker.result_retention',
  'integration.sync_run_reaper',
  'contacts.purge',
  'outbound.send_drain',
  'contacts.waiting_assessor',
])

function requiredQueuesForLane(
  lane: HeartbeatLane,
  aiEmployeeQueues: string[],
  runtimeEnvironment: RuntimeEnvironment
): string[] {
  if (lane === 'task_tool.mutation_repair' || lane === 'ai_employee.runtime_reentry') {
    return aiEmployeeQueues
  }
  if (lane === 'artifact.render')
    return [getRuntimeHeartbeatQueueName('artifact_render', runtimeEnvironment)]
  const heartbeatQueueKind = HEARTBEAT_QUEUE_KIND_BY_LANE[lane]
  if (heartbeatQueueKind)
    return [getRuntimeHeartbeatQueueName(heartbeatQueueKind, runtimeEnvironment)]
  if (HEARTBEAT_TICK_REQUIRED_LANES.has(lane)) {
    return [getRuntimeHeartbeatQueueName('tick', runtimeEnvironment)]
  }
  return lane === 'automation.schedule_dispatch' ? [WORKFLOW_QUEUE] : []
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function safeMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function stringArrayFromUnknown(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map(String)
    .map((item) => item.trim())
    .filter(Boolean)
}

function objectFromUnknown(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

/**
 * Health rows are persisted JSON and may predate the current content-free contract. Re-project
 * the canary field through its strict summary schema before returning either latest or historical
 * tick data, so an old or malformed row cannot leak exact cohort IDs or message content.
 */
export function sanitizeHeartbeatTickForDiagnostics<T>(tick: T): T {
  if (!tick || typeof tick !== 'object' || Array.isArray(tick)) return tick
  const record = tick as Record<string, unknown>
  const config = objectFromUnknown(record.config)
  if (!Object.prototype.hasOwnProperty.call(config, 'email_canary')) return tick
  return {
    ...record,
    config: {
      ...config,
      email_canary: parseHeartbeatEmailCanaryHealthSummary(config.email_canary),
    },
  } as T
}

function appliedHeartbeatEmailCanarySummary(
  latestTick: LatestTickLike | null
): HeartbeatEmailCanaryHealthSummary | null {
  return parseHeartbeatEmailCanaryHealthSummary(objectFromUnknown(latestTick?.config).email_canary)
}

function latestTickLaneMap(
  latestTick: LatestTickLike | null
): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>()
  if (!Array.isArray(latestTick?.lanes)) return map

  for (const lane of latestTick.lanes) {
    if (!lane || typeof lane !== 'object' || !('lane' in lane)) continue
    const record = lane as Record<string, unknown>
    const laneId = String(record.lane ?? '').trim()
    if (laneId) {
      map.set(laneId, record)
    }
  }

  return map
}

function laneDisabledReason(
  lane: HeartbeatLane,
  tickConfig: Record<string, unknown>,
  laneResult: Record<string, unknown> | undefined
): string | null {
  if (laneResult?.status === 'skipped') {
    return String(laneResult.skip_reason ?? 'skipped_by_heartbeat_tick')
  }
  if (tickConfig.enabled === false) {
    return 'heartbeat_disabled'
  }

  const enabledLanes = stringArrayFromUnknown(tickConfig.enabled_lanes)
  if (enabledLanes.length > 0 && !enabledLanes.includes(lane)) {
    return 'not_in_enabled_lanes'
  }

  if (lane === 'asset.extract' && tickConfig.asset_extract_enabled === false) {
    return 'asset_extract_disabled'
  }
  if (lane === 'activity.aggregate' && tickConfig.activity_aggregate_enabled === false) {
    return 'activity_aggregate_disabled'
  }
  if (lane === 'object.enrich' && tickConfig.object_enrich_enabled === false) {
    return 'object_enrich_disabled'
  }
  if (lane === 'memory.firewall' && tickConfig.memory_firewall_enabled === false) {
    return 'memory_firewall_disabled'
  }

  return null
}

export function buildHeartbeatLaneDiagnostics(
  latestTick: LatestTickLike | null,
  workerOwnership?: RuntimeWorkerQueueOwnership,
  aiEmployeeQueues = resolveCapturedInteractiveObserverQueueNames('ai_employee'),
  runtimeEnvironment: RuntimeEnvironment = getCapturedRuntimeEnvironmentIfPresent() ?? 'production'
) {
  const heartbeatTickQueueName = getRuntimeHeartbeatQueueName('tick', runtimeEnvironment)
  const observedLaneMap = latestTickLaneMap(latestTick)
  const observedLanes = Array.from(observedLaneMap.keys())
  const tickConfig = objectFromUnknown(latestTick?.config)
  const laneStates = HEARTBEAT_EXPECTED_LANES.map((lane) => {
    const laneResult = observedLaneMap.get(lane)
    const disabledReason = laneDisabledReason(lane, tickConfig, laneResult)
    const requiredQueues = requiredQueuesForLane(lane, aiEmployeeQueues, runtimeEnvironment)
    const missingWorkerQueues =
      requiredQueues.length > 0 && workerOwnership
        ? requiredQueues.filter((queue) => !workerOwnership.ownedQueues.has(queue))
        : []
    const noLiveWorker =
      requiredQueues.length > 0 && workerOwnership?.ok === true && workerOwnership.live === false
    const noWorker = Boolean(
      !disabledReason &&
      laneResult &&
      workerOwnership?.ok === true &&
      (noLiveWorker || missingWorkerQueues.length > 0)
    )
    const unknownWorker =
      !disabledReason && laneResult && requiredQueues.length > 0 && workerOwnership?.ok === false
    const errors = Number(laneResult?.errors ?? 0)
    const rawAgedLateCleanupTombstoneCount = laneResult?.aged_late_cleanup_tombstone_count
    const agedLateCleanupTombstoneCount =
      lane === 'tool_broker.result_retention' &&
      typeof rawAgedLateCleanupTombstoneCount === 'number' &&
      Number.isSafeInteger(rawAgedLateCleanupTombstoneCount) &&
      rawAgedLateCleanupTombstoneCount >= 0
        ? rawAgedLateCleanupTombstoneCount
        : null
    const status = disabledReason
      ? laneResult?.status === 'skipped'
        ? 'skipped'
        : 'disabled'
      : !laneResult
        ? 'missing'
        : noWorker
          ? 'no_worker'
          : unknownWorker
            ? 'unknown_worker'
            : errors > 0 || laneResult.status === 'failed'
              ? 'failed'
              : 'observed'

    return {
      lane,
      status,
      required_queues: requiredQueues,
      missing_worker_queues: noLiveWorker ? requiredQueues : missingWorkerQueues,
      disabled_reason: disabledReason,
      discovered: Number(laneResult?.discovered ?? 0),
      claimed: Number(laneResult?.claimed ?? 0),
      enqueued: Number(laneResult?.enqueued ?? 0),
      errors,
      ...(lane === 'tool_broker.result_retention'
        ? {
            aged_late_cleanup_tombstone_count: agedLateCleanupTombstoneCount,
            aged_late_cleanup_tombstone_count_scope:
              agedLateCleanupTombstoneCount !== null &&
              laneResult?.aged_late_cleanup_tombstone_count_scope === 'probed_tenants'
                ? 'probed_tenants'
                : 'unavailable',
          }
        : {}),
    }
  })
  const missingLanes = laneStates
    .filter((lane) => lane.status === 'missing')
    .map((lane) => lane.lane)
  const disabledLanes = laneStates
    .filter((lane) => lane.status === 'disabled' || lane.status === 'skipped')
    .map((lane) => lane.lane)
  const noWorkerLanes = laneStates
    .filter((lane) => lane.status === 'no_worker')
    .map((lane) => lane.lane)

  return {
    tick_queue: heartbeatTickQueueName,
    expected_lanes: HEARTBEAT_EXPECTED_LANES,
    observed_lanes: observedLanes,
    missing_lanes: missingLanes,
    disabled_lanes: disabledLanes,
    no_worker_lanes: noWorkerLanes,
    lane_states: laneStates,
    worker_queue_ownership: workerOwnership
      ? {
          ok: workerOwnership.ok,
          live: workerOwnership.live,
          runtime_status: workerOwnership.runtime_status,
          process_name: workerOwnership.process_name,
          instance_id: workerOwnership.instance_id,
          last_seen_at: workerOwnership.last_seen_at,
          heartbeat_enabled: workerOwnership.heartbeat_enabled,
          owned_queues: workerOwnership.owned_queues,
        }
      : null,
    ai_employee_runtime_reentry_present: observedLanes.includes('ai_employee.runtime_reentry'),
  }
}

function appendHeartbeatLaneWarnings(
  warnings: HeartbeatHealthWarning[],
  laneDiagnostics: ReturnType<typeof buildHeartbeatLaneDiagnostics>
) {
  if (laneDiagnostics.missing_lanes.length) {
    warnings.push({
      key: 'heartbeat_missing_lanes',
      message: `Latest heartbeat tick is missing expected lanes: ${laneDiagnostics.missing_lanes.join(', ')}`,
    })
  }
  if (laneDiagnostics.no_worker_lanes.length) {
    warnings.push({
      key: 'heartbeat_no_worker_lanes',
      message: `Latest heartbeat tick includes lanes whose worker queue is not owned by a live worker: ${laneDiagnostics.no_worker_lanes.join(', ')}`,
    })
  }
}

async function readRuntimeWorkerQueueOwnership(
  db: ReturnType<typeof getDatabase>
): Promise<RuntimeWorkerQueueOwnership> {
  try {
    const row = await db
      .selectFrom('runtime_instance_heartbeat')
      .select([
        'instance_id',
        'process_name',
        'status',
        'last_seen_at',
        'heartbeat_enabled',
        'queues',
      ])
      .where('runtime_role', '=', 'core_worker')
      .orderBy('last_seen_at', 'desc')
      .limit(1)
      .executeTakeFirst()

    const lastSeenAt = toIso(row?.last_seen_at)
    const runtimeStatus = row?.status ? String(row.status) : null
    const live = Boolean(
      row &&
      runtimeStatus === 'running' &&
      lastSeenAt &&
      Date.now() - new Date(lastSeenAt).getTime() <= RUNTIME_WORKER_STALE_MS
    )
    const ownedQueues = stringArrayFromUnknown(row?.queues)

    return {
      ok: true,
      live,
      runtime_status: runtimeStatus,
      process_name: row?.process_name ? String(row.process_name) : null,
      instance_id: row?.instance_id ? String(row.instance_id) : null,
      last_seen_at: lastSeenAt,
      heartbeat_enabled: typeof row?.heartbeat_enabled === 'boolean' ? row.heartbeat_enabled : null,
      owned_queues: ownedQueues,
      ownedQueues: new Set(ownedQueues),
      warning: row
        ? null
        : {
            key: 'runtime_worker_heartbeat_missing',
            message:
              'No core_worker runtime heartbeat row is available for worker queue ownership.',
          },
    }
  } catch (error) {
    return {
      ok: false,
      live: false,
      runtime_status: null,
      process_name: null,
      instance_id: null,
      last_seen_at: null,
      heartbeat_enabled: null,
      owned_queues: [],
      ownedQueues: new Set(),
      warning: {
        key: 'runtime_worker_heartbeat_read_failed',
        message: safeMessage(error),
      },
    }
  }
}

function annotateQueueMetrics<T extends { queue?: unknown }>(
  queueMetrics: T[],
  ownership: RuntimeWorkerQueueOwnership
): Array<T & { worker: Record<string, unknown> }> {
  return queueMetrics.map((metric) => {
    const queueName = String(metric.queue ?? '')
    const owned = ownership.live && ownership.ownedQueues.has(queueName)
    return {
      ...metric,
      worker: {
        owned_by_live_worker: owned,
        state: ownership.ok
          ? ownership.live
            ? owned
              ? 'owned'
              : 'no_worker'
            : 'no_live_worker'
          : 'unknown',
        runtime_status: ownership.runtime_status,
        process_name: ownership.process_name,
        last_seen_at: ownership.last_seen_at,
      },
    }
  })
}

export async function heartbeatHealthRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/api/heartbeat/health',
    {
      preHandler: [requireAuth, requirePlatformDiagnostics],
      schema: {
        tags: ['health'],
        description: 'Heartbeat runtime health and observability snapshot',
      },
    },
    async (_request, reply) => {
      try {
        const config = createHeartbeatConfig(process.env as any)
        const healthStore = createHeartbeatHealthStore()
        const queueMetricsService = createHeartbeatQueueMetricsService()
        const db = getDatabase()

        const results = await Promise.allSettled([
          healthStore.getLatestTick(),
          queueMetricsService.getQueueDepthMetrics(),
          healthStore.getStuckLeaseCounts(),
          db
            .selectFrom('communication_rebuild_job')
            .select((eb) => [
              eb.fn.count('id').as('total'),
              sql<number>`COUNT(*) FILTER (WHERE status = 'pending')`.as('pending'),
              sql<number>`COUNT(*) FILTER (WHERE status = 'running')`.as('running'),
              sql<number>`COUNT(*) FILTER (WHERE status = 'completed')`.as('completed'),
              sql<number>`COUNT(*) FILTER (WHERE status = 'failed')`.as('failed'),
              eb.fn.max('updated_at').as('latest_updated_at'),
            ])
            .executeTakeFirst(),
          readRuntimeWorkerQueueOwnership(db),
        ])

        const warnings: HeartbeatHealthWarning[] = []
        const readResult = <T>(index: number, key: string, fallback: T): T => {
          const result = results[index]
          if (result.status === 'fulfilled') {
            return result.value as T
          }
          warnings.push({
            key,
            message: safeMessage(result.reason),
          })
          return fallback
        }

        const latestTick = sanitizeHeartbeatTickForDiagnostics(
          readResult<LatestTickLike | null>(0, 'latest_tick', null)
        )
        const queueMetrics = readResult<Array<Record<string, unknown>>>(1, 'queues', [])
        const stuckLeases = readResult<Record<string, number>>(2, 'stuck_leases', {
          connector_fetch: 0,
          email_spam_scan: 0,
          email_gate: 0,
          email_enrich: 0,
          feed_materialize: 0,
          activity_aggregate: 0,
        })
        const communicationRebuildSummary = readResult<Record<string, unknown> | null>(
          3,
          'communication_rebuild_summary',
          null
        )
        const workerOwnership = readResult<RuntimeWorkerQueueOwnership>(
          4,
          'runtime_worker_heartbeat',
          {
            ok: false,
            live: false,
            runtime_status: null,
            process_name: null,
            instance_id: null,
            last_seen_at: null,
            heartbeat_enabled: null,
            owned_queues: [],
            ownedQueues: new Set(),
            warning: {
              key: 'runtime_worker_heartbeat_unavailable',
              message: 'Worker queue ownership could not be read.',
            },
          }
        )
        if (workerOwnership.warning) warnings.push(workerOwnership.warning)

        const annotatedQueueMetrics = annotateQueueMetrics(queueMetrics, workerOwnership)
        const communicationQueue = annotatedQueueMetrics.find(
          (queue) => queue.queue === 'queue.communication.rebuild'
        )
        const laneDiagnostics = buildHeartbeatLaneDiagnostics(latestTick, workerOwnership)
        appendHeartbeatLaneWarnings(warnings, laneDiagnostics)

        return reply.send({
          enabled: env.HEARTBEAT_ENABLED,
          build: getRuntimeBuildMetadata(),
          config: {
            interval_seconds: config.intervalSeconds,
            lease_seconds: config.leaseSeconds,
            max_attempts: config.maxAttempts,
            enabled_lanes: config.enabledLanes,
            asset_extract_enabled: config.assetExtractEnabled,
            activity_aggregate_enabled: config.activityAggregateEnabled,
            object_enrich_enabled: config.objectEnrichEnabled,
            memory_firewall_enabled: config.memoryFirewallEnabled,
            batch_sizes: config.batchSizes,
            prepared_advance_work_lanes: config.preparedAdvanceWorkLanes,
            email_canary: appliedHeartbeatEmailCanarySummary(latestTick),
          },
          latest_tick: latestTick,
          heartbeat_lanes: laneDiagnostics,
          warnings,
          queues: annotatedQueueMetrics,
          stuck_leases: stuckLeases,
          communication_rebuild: {
            queue: communicationQueue || null,
            summary: {
              total: Number(communicationRebuildSummary?.total || 0),
              pending: Number(communicationRebuildSummary?.pending || 0),
              running: Number(communicationRebuildSummary?.running || 0),
              completed: Number(communicationRebuildSummary?.completed || 0),
              failed: Number(communicationRebuildSummary?.failed || 0),
              latest_updated_at:
                communicationRebuildSummary?.latest_updated_at instanceof Date
                  ? communicationRebuildSummary.latest_updated_at.toISOString()
                  : communicationRebuildSummary?.latest_updated_at
                    ? new Date(String(communicationRebuildSummary.latest_updated_at)).toISOString()
                    : null,
            },
          },
          generated_at: new Date().toISOString(),
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return reply.status(500).send({
          error: {
            code: 'HEARTBEAT_HEALTH_ERROR',
            message,
          },
        })
      }
    }
  )

  fastify.get(
    '/api/heartbeat/system',
    {
      preHandler: [requireAuth, requirePlatformDiagnostics],
      schema: {
        tags: ['health'],
        description: 'Heartbeat system diagnostics for settings/testing',
      },
    },
    async (request, reply) => {
      try {
        const rawLimit = Number((request.query as Record<string, unknown> | undefined)?.limit ?? 15)
        const limit = Number.isFinite(rawLimit)
          ? Math.min(Math.max(Math.trunc(rawLimit), 5), 50)
          : 15

        const config = createHeartbeatConfig(process.env as any)
        const healthStore = createHeartbeatHealthStore()
        const queueMetricsService = createHeartbeatQueueMetricsService()
        const db = getDatabase()

        const results = await Promise.allSettled([
          healthStore.getLatestTick(),
          queueMetricsService.getQueueDepthMetrics(),
          healthStore.getStuckLeaseCounts(),
          db
            .selectFrom('heartbeat_tick_health')
            .selectAll()
            .orderBy('created_at', 'desc')
            .limit(limit)
            .execute(),
          db
            .selectFrom(pipelineRunAllTable())
            .select([
              'id',
              'tenant_id',
              'lane',
              'status',
              sql<number>`attempt`.as('retries'),
              'object_type',
              'object_id',
              'step_name',
              'step_version',
              'worker_id',
              'last_started_at',
              'last_finished_at',
              'duration_ms',
              'last_error_code',
              'last_error_message',
              'updated_at',
            ])
            .orderBy('updated_at', 'desc')
            .limit(limit)
            .execute(),
          db
            .selectFrom('communication_rebuild_job')
            .select((eb) => [
              eb.fn.count('id').as('total'),
              sql<number>`COUNT(*) FILTER (WHERE status = 'pending')`.as('pending'),
              sql<number>`COUNT(*) FILTER (WHERE status = 'running')`.as('running'),
              sql<number>`COUNT(*) FILTER (WHERE status = 'completed')`.as('completed'),
              sql<number>`COUNT(*) FILTER (WHERE status = 'failed')`.as('failed'),
              eb.fn.max('updated_at').as('latest_updated_at'),
            ])
            .executeTakeFirst(),
          db
            .selectFrom('communication_rebuild_job')
            .selectAll()
            .orderBy('created_at', 'desc')
            .limit(limit)
            .execute(),
          readRuntimeWorkerQueueOwnership(db),
        ])

        const warnings: Array<{ key: string; message: string }> = []
        const readResult = <T>(index: number, key: string, fallback: T): T => {
          const result = results[index]
          if (result.status === 'fulfilled') {
            return result.value as T
          }
          warnings.push({
            key,
            message: result.reason instanceof Error ? result.reason.message : String(result.reason),
          })
          return fallback
        }

        const latestTick = sanitizeHeartbeatTickForDiagnostics(
          readResult<Record<string, unknown> | null>(0, 'latest_tick', null)
        )
        const queueMetrics = readResult<Array<Record<string, unknown>>>(1, 'queues', [])
        const stuckLeases = readResult<Record<string, number>>(2, 'stuck_leases', {
          connector_fetch: 0,
          email_spam_scan: 0,
          email_gate: 0,
          email_enrich: 0,
          feed_materialize: 0,
          activity_aggregate: 0,
        })
        const recentTicks = readResult<Array<Record<string, unknown>>>(3, 'recent_ticks', []).map(
          sanitizeHeartbeatTickForDiagnostics
        )
        const recentPipelineRuns = readResult<Array<Record<string, unknown>>>(
          4,
          'recent_pipeline_runs',
          []
        )
        const communicationRebuildSummary = readResult<Record<string, unknown> | null>(
          5,
          'communication_rebuild_summary',
          null
        )
        const recentCommunicationRebuildJobs = readResult<Array<Record<string, unknown>>>(
          6,
          'recent_communication_rebuild_jobs',
          []
        )
        const workerOwnership = readResult<RuntimeWorkerQueueOwnership>(
          7,
          'runtime_worker_heartbeat',
          {
            ok: false,
            live: false,
            runtime_status: null,
            process_name: null,
            instance_id: null,
            last_seen_at: null,
            heartbeat_enabled: null,
            owned_queues: [],
            ownedQueues: new Set(),
            warning: {
              key: 'runtime_worker_heartbeat_unavailable',
              message: 'Worker queue ownership could not be read.',
            },
          }
        )
        if (workerOwnership.warning) warnings.push(workerOwnership.warning)
        const annotatedQueueMetrics = annotateQueueMetrics(queueMetrics, workerOwnership)
        const communicationQueue =
          annotatedQueueMetrics.find((queue) => queue.queue === 'queue.communication.rebuild') ||
          null
        const laneDiagnostics = buildHeartbeatLaneDiagnostics(latestTick, workerOwnership)
        appendHeartbeatLaneWarnings(warnings, laneDiagnostics)

        return reply.send({
          enabled: env.HEARTBEAT_ENABLED,
          build: getRuntimeBuildMetadata(),
          rollout: {
            tools_prepared_enabled: env.HEARTBEAT_TOOLS_PREPARED_ENABLED,
            chat_prepared_reads_enabled: env.HEARTBEAT_CHAT_PREPARED_READS_ENABLED,
            canary_tenant_ids: env.HEARTBEAT_CANARY_TENANT_IDS,
            email_triage_enabled: env.EMAIL_TRIAGE_ENABLED,
            email_triage_ai_step_enabled: env.EMAIL_TRIAGE_AI_STEP_ENABLED,
            email_triage_rspamd_enabled: env.EMAIL_TRIAGE_RSPAMD_ENABLED,
            legacy_sync_queue_enabled: env.LEGACY_SYNC_QUEUE_ENABLED,
            legacy_sync_queue_emergency_enabled: env.LEGACY_SYNC_QUEUE_EMERGENCY_ENABLED,
          },
          config: {
            interval_seconds: config.intervalSeconds,
            lease_seconds: config.leaseSeconds,
            max_attempts: config.maxAttempts,
            retry_schedule_seconds: config.retryScheduleSeconds,
            enabled_lanes: config.enabledLanes,
            asset_extract_enabled: config.assetExtractEnabled,
            activity_aggregate_enabled: config.activityAggregateEnabled,
            object_enrich_enabled: config.objectEnrichEnabled,
            memory_firewall_enabled: config.memoryFirewallEnabled,
            batch_sizes: config.batchSizes,
            prepared_advance_work_lanes: config.preparedAdvanceWorkLanes,
            worker_id: config.workerId,
            email_canary: appliedHeartbeatEmailCanarySummary(latestTick),
          },
          latest_tick: latestTick,
          heartbeat_lanes: laneDiagnostics,
          queues: annotatedQueueMetrics,
          stuck_leases: stuckLeases,
          communication_rebuild: {
            queue: communicationQueue,
            summary: {
              total: Number(communicationRebuildSummary?.total || 0),
              pending: Number(communicationRebuildSummary?.pending || 0),
              running: Number(communicationRebuildSummary?.running || 0),
              completed: Number(communicationRebuildSummary?.completed || 0),
              failed: Number(communicationRebuildSummary?.failed || 0),
              latest_updated_at:
                communicationRebuildSummary?.latest_updated_at instanceof Date
                  ? communicationRebuildSummary.latest_updated_at.toISOString()
                  : communicationRebuildSummary?.latest_updated_at
                    ? new Date(String(communicationRebuildSummary.latest_updated_at)).toISOString()
                    : null,
            },
            recent_jobs: recentCommunicationRebuildJobs,
          },
          recent_ticks: recentTicks,
          recent_pipeline_runs: recentPipelineRuns,
          warnings,
          generated_at: new Date().toISOString(),
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return reply.status(500).send({
          error: {
            code: 'HEARTBEAT_SYSTEM_ERROR',
            message,
          },
        })
      }
    }
  )
}
