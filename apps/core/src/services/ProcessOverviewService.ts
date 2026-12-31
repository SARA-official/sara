import { statfs } from 'node:fs/promises'
import * as os from 'node:os'
import { Queue } from 'bullmq'
import { sql, type Kysely, type RawBuilder } from 'kysely'
import { getBullMQRedisConnection } from '../config/redis'
import { databaseService } from './DatabaseService'
import { processReconciliationService } from './ProcessReconciliationService'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { getHeartbeatLaneContractByFamily } from '../heartbeat/laneContracts'
import type { HeartbeatLane } from '../heartbeat/types'
import type { Database } from '../config/database'
import { getProcessRegistry } from '../processes/processRegistry'
import { getCapturedRuntimeEnvironment, type RuntimeEnvironment } from '../config/runtimeEnvironment'
import {
  getRuntimeHeartbeatQueueName,
  resolveCapturedInteractiveObserverQueueNames,
} from '../queues/runtimeQueueNames'
import {
  combineProcessStatuses,
  normalizeLedgerStatus,
  PROCESS_CLASSIFICATIONS,
  PROCESS_STATUSES,
  type ProcessClassification,
  type ProcessStatus,
} from '../processes/processStatusVocabulary'
import type {
  ProcessCounts,
  ProcessLaneOverview,
  ProcessOverviewItem,
  ProcessOverviewOptions,
  ProcessOverviewResponse,
  ProcessOverviewSummary,
  ProcessOverviewWarning,
  ProcessQueueOverview,
  ProcessRegistryEntry,
  ProcessSourceFreshness,
} from '../processes/processTypes'
import { describeFailedRetention } from '../queues/failedRetention'
import { readOutcomeCounters } from '../workers/expectedOutcomes'
import { terminalQueueFailureReason } from '../processes/terminalQueueFailure'
import { queueHasWaitingWithoutConsumer } from '../processes/queueConsumerFindings'
import { buildLaneInventory, HEARTBEAT_LANE_FRESHNESS_MS } from '../processes/laneInventory'

const OVERVIEW_CACHE_TTL_MS = 45_000
const COUNTER_DRIFT_INTERVAL_MS = 60 * 60 * 1000
const ACTIVE_STALE_MS = 15 * 60 * 1000
// pipeline_run statuses that are not finished: these groups keep an exact
// oldest-pending / last-activity from the table; every other status is served by the counter.
const PIPELINE_PENDING_STATUSES = ['pending', 'queued', 'waiting'] as const
const PIPELINE_OPEN_STATUSES = [
  ...PIPELINE_PENDING_STATUSES,
  'scheduled',
  'running',
  'processing',
  'in_progress',
  'active',
] as const

/** The four email_message processing lanes. Static: every value is spliced into SQL as code. */
const EMAIL_LANES = [
  {
    key: 'spam', family: 'heartbeat.email_spam_scan', label: 'Email spam scan',
    stateColumn: 'spam_state', leaseColumn: 'spam_lease_until', pendingState: 'pending', errorState: 'error',
    activity: 'coalesce(em.spam_lease_until, em.rspamd_scanned_at, em.updated_at, em.ingested_at)',
    errorMessage: "coalesce(em.spam_error->>'code', em.spam_error->>'error_code', em.spam_error->>'message', em.spam_error->>'error', 'spam scan error')",
    staleSince: 'coalesce(em.spam_lease_until, em.updated_at, em.ingested_at)',
  },
  {
    key: 'gate', family: 'heartbeat.email_gate', label: 'Email gate',
    stateColumn: 'gate_state', leaseColumn: 'gate_lease_until', pendingState: 'pending', errorState: 'error',
    activity: 'coalesce(em.gate_lease_until, em.gate_processed_at, em.updated_at, em.ingested_at)',
    errorMessage: "coalesce(em.gate_error->>'code', em.gate_error->>'error_code', em.gate_error->>'message', em.gate_error->>'error', 'email gate error')",
    staleSince: 'coalesce(em.gate_lease_until, em.updated_at, em.ingested_at)',
  },
  {
    key: 'enrich', family: 'heartbeat.email_enrich', label: 'Email enrich',
    stateColumn: 'ai_processing_state', leaseColumn: 'enrich_lease_until', pendingState: 'pending', errorState: 'failed',
    activity: 'coalesce(em.enrich_lease_until, em.ai_last_processed_at, em.updated_at, em.ingested_at)',
    errorMessage: "coalesce(em.ai_error->>'code', em.ai_error->>'error_code', em.ai_error->>'message', em.ai_error->>'error', 'email enrich error')",
    staleSince: 'coalesce(em.enrich_lease_until, em.updated_at, em.ingested_at)',
  },
  {
    key: 'feed', family: 'heartbeat.feed_materialize', label: 'Feed materialize',
    stateColumn: 'feed_state', leaseColumn: 'feed_lease_until', pendingState: 'pending', errorState: 'error',
    activity: 'coalesce(em.feed_lease_until, em.feed_materialized_at, em.updated_at, em.ingested_at)',
    errorMessage: "coalesce(em.feed_error->>'code', em.feed_error->>'error_code', em.feed_error->>'message', em.feed_error->>'error', 'feed materialize error')",
    staleSince: 'coalesce(em.feed_lease_until, em.updated_at, em.ingested_at)',
  },
] as const
const HEARTBEAT_STALE_MS = 10 * 60 * 1000
const RUNTIME_INSTANCE_STALE_MS = 90 * 1000
const QUEUE_SAMPLE_LIMIT = 3
const RUNTIME_CAPACITY_DISK_WARN_PERCENT = 80
const RUNTIME_CAPACITY_DISK_BLOCK_PERCENT = 90
const RUNTIME_CAPACITY_MEMORY_WARN_PERCENT = 15
const RUNTIME_CAPACITY_MEMORY_BLOCK_PERCENT = 8
const RUNTIME_CAPACITY_DB_WARN_BYTES = 80 * 1024 * 1024 * 1024
const RUNTIME_CAPACITY_FAILED_JOB_WARN_COUNT = 500
const LIMITED_SAFE_HEARTBEAT_QUEUE_KINDS = ['tick', 'connector'] as const
const LIMITED_SAFE_HEARTBEAT_LANES = new Set(['connector.fetch'])
const HEARTBEAT_ENTRY_LANES: Record<string, HeartbeatLane> = {
  'heartbeat.connector_fetch': 'connector.fetch',
  'heartbeat.email_spam_scan': 'email.spam_scan',
  'heartbeat.email_gate': 'email.gate',
  'heartbeat.email_enrich': 'email.enrich',
  'heartbeat.feed_materialize': 'feed.materialize',
  'heartbeat.asset_extract': 'asset.extract',
  'heartbeat.object_enrich': 'object.enrich',
  'heartbeat.activity_aggregate': 'activity.aggregate',
  'heartbeat.automation_schedule_dispatch': 'automation.schedule_dispatch',
  'heartbeat.task_tool_mutation_repair': 'task_tool.mutation_repair',
  'heartbeat.ai_employee_runtime_reentry': 'ai_employee.runtime_reentry',
}
const HEAVY_HEARTBEAT_QUEUE_KINDS = [
  'spam',
  'gate',
  'enrich',
  'feed',
  'asset_extract',
  'activity_aggregate',
  'object_enrich',
] as const

type TenantRow = {
  tenant_id: string
  tenant_name: string
  status: string | null
}

type QueueSnapshot = {
  queue: string
  ok: boolean
  counts: ProcessCounts
  oldest_pending_at: string | null
  last_activity_at: string | null
  stale_reason: string | null
  last_error_message_safe: string | null
  status: ProcessStatus
  consumer_count: number | null
  oldest_pending_complete: boolean
  expected_outcomes: ProcessQueueOverview['expected_outcomes']
  terminal_failures: ProcessQueueOverview['terminal_failures']
}

export function resolveProcessOverviewQueueNames(
  runtime: RuntimeEnvironment,
  registryQueues: string[],
  workerQueues: string[]
): string[] {
  return [...new Set([...registryQueues, ...workerQueues])]
    .filter(queue => runtime !== 'demo' || queue.startsWith('queue.demo.'))
    .sort()
}

/** Called only by the saved overview's background collector, never on a page request. */
export async function readQueuePendingAge(queue: Pick<Queue, 'client' | 'toKey'>): Promise<{
  oldest_pending_at: string | null
  oldest_pending_complete: boolean
}> {
  const client = await queue.client
  // Capture all pending IDs atomically. Ordering by priority/due date is not ordering by age.
  // Read only timestamp fields afterwards, in bounded pipelines, rather than entire job payloads.
  const ranges = await client.multi()
    .lrange(queue.toKey('wait'), 0, -1)
    .lrange(queue.toKey('paused'), 0, -1)
    .zrange(queue.toKey('delayed'), 0, -1)
    .zrange(queue.toKey('prioritized'), 0, -1)
    .zrange(queue.toKey('waiting-children'), 0, -1)
    .exec()
  if (!ranges || ranges.some(([error]) => error)) throw new Error('Queue pending-ID read failed')
  const ids = [...new Set(ranges.flatMap(([, values]) => values as string[]))]
    .filter(id => !/^0:\d+$/.test(id)) // BullMQ's deprecated wait-list marker is not a job.
  let oldest: number | null = null
  let complete = true
  for (let offset = 0; offset < ids.length; offset += 100) {
    const pipeline = client.pipeline()
    for (const id of ids.slice(offset, offset + 100)) pipeline.hget(queue.toKey(id), 'timestamp')
    const timestamps = await pipeline.exec()
    if (!timestamps) throw new Error('Queue timestamp read failed')
    for (const [error, value] of timestamps) {
      const timestamp = value == null ? NaN : Number(value)
      if (error || !Number.isFinite(timestamp) || timestamp <= 0) {
        // A job may have completed between ID capture and timestamp read. Never claim completeness.
        complete = false
      } else {
        oldest = oldest === null ? timestamp : Math.min(oldest, timestamp)
      }
    }
  }
  return { oldest_pending_at: oldest === null ? null : toIso(oldest), oldest_pending_complete: complete }
}

type DbStatusRow = {
  tenant_id: string
  tenant_name: string
  status: string | null
  count: string | number | bigint | null
  last_activity_at: Date | string | null
  oldest_pending_at: Date | string | null
  last_error_message_safe: string | null
}

type AssetJobStatusRow = DbStatusRow & {
  job_type: string | null
}

type AccountRow = {
  tenant_id: string
  tenant_name: string
  account_id: string
  account_label: string | null
  account_email: string | null
  provider: string
  account_status: string | null
  heartbeat_sync_enabled: boolean | null
  next_sync_at: Date | string | null
  processing_lease_until: Date | string | null
  last_heartbeat_error: unknown
  email_count: string | number | bigint | null
  latest_email_at: Date | string | null
  latest_sync_status: string | null
  latest_sync_product: string | null
  latest_sync_finished_at: Date | string | null
  latest_sync_error: unknown
}

type HeartbeatRow = {
  status: string | null
  finished_at: Date | string | null
  created_at: Date | string | null
  lanes: unknown
  config: unknown
}

type RuntimeInstanceRow = {
  instance_id: string
  runtime_role: 'core_api' | 'core_worker' | string
  process_name: string
  hostname: string | null
  pid: number | null
  status: string | null
  heartbeat_enabled: boolean | null
  queues: string[] | null
  config: unknown
  started_at: Date | string | null
  last_seen_at: Date | string | null
  stopped_at: Date | string | null
  last_error_class: string | null
  last_error_message_safe: string | null
}

type PipelineRow = DbStatusRow & {
  lane: string | null
}

type EmailLaneStatusRow = DbStatusRow & {
  family: string
  label: string
  stale_count: string | number | bigint | null
  oldest_stale_at: Date | string | null
}

type DatabaseSizeRow = {
  database_size_bytes: string | number | bigint | null
}

type TopDbRelationRow = {
  relation_name: string
  total_bytes: string | number | bigint | null
  live_rows: string | number | bigint | null
}

type RuntimeCapacitySnapshot = {
  status: ProcessStatus
  counts: ProcessCounts
  warnings: string[]
  topRelations: TopDbRelationRow[]
  generatedAt: string
}

function toIso(value: Date | string | number | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return date.toISOString()
}

function toNumber(value: string | number | bigint | null | undefined): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

function bytesToMegabytes(value: number): number {
  return Math.round(value / 1024 / 1024)
}

function bytesToGigabytes(value: number): number {
  return Math.round(value / 1024 / 1024 / 1024)
}

function percent(part: number, total: number): number {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) return 0
  return Math.round((part / total) * 100)
}

function stringArrayFromUnknown(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
}

function objectFromUnknown(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function safeMessage(value: unknown): string | null {
  if (value == null) return null
  let raw: string
  if (typeof value === 'string') {
    raw = value
  } else if (value instanceof Error) {
    raw = value.message
  } else if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const candidate =
      record.code ??
      record.error_code ??
      record.errorClass ??
      record.error_class ??
      record.name ??
      record.type ??
      record.status ??
      record.reason ??
      record.message ??
      record.error
    raw = candidate == null ? 'Structured error' : String(candidate)
  } else {
    raw = String(value)
  }
  return raw
    .replace(
      /(access[_-]?token|refresh[_-]?token|password|secret|client[_-]?secret)["'=:\s]+[^,\s}]+/gi,
      '$1=[redacted]'
    )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 280)
}

function isTestTenantName(name: string | null | undefined): boolean {
  const normalized = String(name ?? '').toLowerCase()
  return (
    normalized.includes('test tenant') ||
    normalized.includes('fixture') ||
    normalized.includes('heartbeat-schema-tests') ||
    normalized.startsWith('hb-')
  )
}

function emptyCounts(): Record<ProcessStatus, number> {
  return PROCESS_STATUSES.reduce(
    (acc, status) => {
      acc[status] = 0
      return acc
    },
    {} as Record<ProcessStatus, number>
  )
}

function emptyClassificationCounts(): Record<ProcessClassification, number> {
  return PROCESS_CLASSIFICATIONS.reduce(
    (acc, classification) => {
      acc[classification] = 0
      return acc
    },
    {} as Record<ProcessClassification, number>
  )
}

function ownerFromEntry(entry: ProcessRegistryEntry) {
  return {
    layer: entry.ownerLayer,
    service: entry.ownerService,
    queues: entry.queues,
    dbLedgers: entry.dbLedgers,
  }
}

function visibilityFromEntry(entry: ProcessRegistryEntry) {
  return {
    hiddenByDefault: entry.hiddenByDefault,
    apiSurfaces: entry.apiSurfaces,
    uiSurfaces: entry.uiSurfaces,
  }
}

/** Complete collection data; warnings from source reads remain separate from scoped findings. */
export interface ProcessOverviewSnapshotData {
  generated_at: string
  source_freshness: ProcessSourceFreshness
  tenants: TenantRow[]
  items: ProcessOverviewItem[]
  queues?: ProcessQueueOverview[]
  lanes?: ProcessLaneOverview[]
  source_warnings: ProcessOverviewWarning[]
}

export class ProcessOverviewService {
  private nextCounterDriftAt = 0
  private counterDriftWarnings: ProcessOverviewWarning[] = []
  private readonly snapshotCache = new Map<string, {
    expiresAt: number; promise: Promise<ProcessOverviewSnapshotData>
  }>()

  /** Scope and privilege are part of the key; failed collection is never retained. */
  private async cachedSnapshot(options: ProcessOverviewOptions, signal?: AbortSignal): Promise<ProcessOverviewSnapshotData> {
    const now = Date.now()
    for (const [key, entry] of this.snapshotCache) {
      if (entry.expiresAt <= now) this.snapshotCache.delete(key)
    }
    const key = JSON.stringify([getCapturedRuntimeEnvironment(), options.tenantId, options.isPlatformAdmin,
      Boolean(options.includeLegacy), Boolean(options.includeTestTenants)])
    let entry = this.snapshotCache.get(key)
    if (!entry) {
      entry = { expiresAt: now + OVERVIEW_CACHE_TTL_MS,
        promise: this.getOverviewWithTenantContext(options) }
      this.snapshotCache.set(key, entry)
    }
    const discard = () => {
      if (this.snapshotCache.get(key) === entry) this.snapshotCache.delete(key)
    }
    // At a shorter configured interval, the abandoned collection can still be cached.
    signal?.addEventListener('abort', discard, { once: true })
    try {
      return structuredClone(await entry.promise)
    } catch (error) {
      discard()
      throw error
    } finally {
      signal?.removeEventListener('abort', discard)
    }
  }

  private runtimeScopedConfigValue:
    | {
        runtimeEnvironment: ReturnType<typeof getCapturedRuntimeEnvironment>
        aiEmployeeQueues: string[]
        registry: ProcessRegistryEntry[]
      }
    | undefined

  constructor(private readonly db: Kysely<Database> = databaseService.getDb()) {}

  private get runtimeScopedConfig() {
    if (!this.runtimeScopedConfigValue) {
      const runtimeEnvironment = getCapturedRuntimeEnvironment()
      const aiEmployeeQueues = resolveCapturedInteractiveObserverQueueNames('ai_employee')
      this.runtimeScopedConfigValue = {
        runtimeEnvironment,
        aiEmployeeQueues,
        registry: getProcessRegistry(aiEmployeeQueues, runtimeEnvironment),
      }
    }
    return this.runtimeScopedConfigValue
  }

  private get aiEmployeeQueues(): string[] {
    return this.runtimeScopedConfig.aiEmployeeQueues
  }

  private get registry(): ProcessRegistryEntry[] {
    return this.runtimeScopedConfig.registry
  }

  async getOverview(options: ProcessOverviewOptions): Promise<ProcessOverviewResponse> {
    return runWithDatabaseTenantContext(
      {
        tenantId: options.tenantId,
        userId: null,
        tenantRole: options.isPlatformAdmin ? 'platform_admin' : 'tenant_user',
        isPlatformAdmin: options.isPlatformAdmin,
      },
      async () => this.projectSnapshot(await this.cachedSnapshot(options), options)
    )
  }

  /** Background-only full collection. Request handlers must read the saved snapshot instead. */
  async buildSnapshot(signal?: AbortSignal): Promise<ProcessOverviewSnapshotData> {
    return runWithDatabaseTenantContext(
      { tenantId: null, userId: null, tenantRole: 'platform_admin', isPlatformAdmin: true },
      () => this.cachedSnapshot({
        tenantId: null, isPlatformAdmin: true, includeLegacy: true, includeTestTenants: true,
      }, signal)
    )
  }

  /** Keep the saved collection and its timestamp. The trigger-maintained counters
   * can change between refreshes, including a sync status disappearing entirely. */
  async projectSavedSnapshot(
    snapshot: ProcessOverviewSnapshotData,
    options: ProcessOverviewOptions
  ): Promise<ProcessOverviewResponse> {
    if (!options.isPlatformAdmin) throw new Error('Platform admin required for process overview snapshots.')
    const tenants = this.visibleTenants(snapshot.tenants, options)
    const needsCounters = !options.family || options.family === 'import.email' ||
      snapshot.items.some(item => item.family === options.family && item.latest_email_at !== undefined)
    if (!tenants.length || !needsCounters) return this.projectSnapshot(snapshot, options)

    const warnings: ProcessOverviewWarning[] = []
    const counters = await runWithDatabaseTenantContext(
      { tenantId: options.tenantId, userId: null, tenantRole: 'platform_admin', isPlatformAdmin: true },
      () => this.executeRows<DbStatusRow & { account_id: string | null }>(sql`
        select sync.*, null::text as account_id
        from (${this.syncRunCountersQuery(options.tenantId)}) sync
        union all
        select tenant_id::text, null, null, row_count::text, latest_ingested_at,
               null, null, source_account_id::text
        from email_message_account_counter
        where ${options.tenantId ? sql`tenant_id = ${options.tenantId}::uuid` : sql`true`}
      `, 'process-overview.counters', warnings)
    )
    if (warnings.length) {
      return this.projectSnapshot({ ...snapshot, source_warnings: [...snapshot.source_warnings, ...warnings] }, options)
    }

    const mail = new Map(counters.filter(row => row.account_id)
      .map(row => [`${row.tenant_id}:${row.account_id}`, row] as const))
    const items = snapshot.items
      .filter(item => !item.process_id.startsWith('import.email:'))
      .map(item => {
        if (!item.account_id || item.latest_email_at === undefined) return item
        const counter = mail.get(`${item.tenant_id}:${item.account_id}`)
        const count = toNumber(counter?.count ?? 0)
        return { ...item, counts: { ...item.counts, total: count, email_messages: count },
          latest_email_at: toIso(counter?.last_activity_at ?? null) }
      })
    const visible = new Set(tenants.map(tenant => tenant.tenant_id))
    items.push(...this.buildLedgerItems('import.email', 'Email sync runs',
      counters.filter(row => row.account_id === null && visible.has(row.tenant_id))))
    return this.projectSnapshot({ ...snapshot, items }, options)
  }

  /** The same tenant selection, filters, ordering, summary and findings for live and saved data. */
  projectSnapshot(
    snapshot: ProcessOverviewSnapshotData,
    options: ProcessOverviewOptions
  ): ProcessOverviewResponse {
    const visibleIds = new Set(this.visibleTenants(snapshot.tenants, options).map(tenant => tenant.tenant_id))
    const items = this.applyFilters(snapshot.items.filter(item =>
      item.tenant_id === null || visibleIds.has(item.tenant_id)), options)
    const queues = snapshot.queues?.map(queue => ({
      ...queue, no_consumer_pending: queueHasWaitingWithoutConsumer(queue),
    }))
    const queuesByName = new Map(queues?.map(queue => [queue.queue_name, queue]))
    return {
      generated_at: snapshot.generated_at,
      source_freshness: snapshot.source_freshness,
      summary: this.buildSummary(items),
      items,
      queues,
      lanes: snapshot.lanes?.map(lane => ({
        ...lane,
        no_consumer_pending: lane.queue_name === null
          ? false
          : queuesByName.get(lane.queue_name)?.no_consumer_pending ?? false,
      })),
      warnings: [
        ...snapshot.source_warnings,
        ...processReconciliationService.buildFindings(items, snapshot.source_freshness),
      ],
    }
  }

  private async getOverviewWithTenantContext(
    options: ProcessOverviewOptions
  ): Promise<ProcessOverviewSnapshotData> {
    const generatedAt = new Date().toISOString()
    const warnings: ProcessOverviewWarning[] = []
    const tenants = await this.readTenants(warnings)
    const visibleTenants = this.visibleTenants(tenants, options)
    const visibleTenantIds = new Set(visibleTenants.map((tenant) => tenant.tenant_id))
    const requestedTenantId = options.tenantId

    const [
      heartbeat,
      { latest: runtimeInstances, workerRows },
      accounts,
      syncRows,
      pipelineRows,
      emailLaneRows,
      assetRows,
      objectRows,
      knowledgeRows,
      agentRows,
      automationRows,
      communicationRows,
      hintJudgmentRows,
      hintCompositionRows,
    ] = await Promise.all([
      this.readLatestHeartbeat(warnings),
      this.readRuntimeInstances(generatedAt, warnings),
      this.readAccounts(requestedTenantId, warnings),
      this.readSyncRunCounters(requestedTenantId, warnings),
      this.readPipelineRuns(requestedTenantId, warnings),
      this.readEmailLaneRows(requestedTenantId, warnings),
      this.readAssetJobRows(requestedTenantId, warnings),
      this.readLedgerStatus(
        'object_enrichment_job',
        'x.status',
        'coalesce(x.updated_at, x.completed_at, x.started_at, x.created_at)',
        "coalesce(x.error->>'code', x.error->>'error_code', x.error->>'message', x.error->>'error', 'object enrichment error')",
        requestedTenantId,
        warnings
      ),
      this.readLedgerStatus(
        'ai_knowledge_job',
        'x.status',
        'coalesce(x.updated_at, x.finished_at, x.started_at, x.created_at)',
        'x.error_message',
        requestedTenantId,
        warnings,
        undefined,
        'ai_knowledge_job_archive'
      ),
      this.readLedgerStatus(
        'agent_runs',
        'x.status',
        'x.updated_at',
        'null::text',
        requestedTenantId,
        warnings
      ),
      this.readLedgerStatus(
        'automation_run',
        'x.status',
        'coalesce(x.finished_at, x.started_at, x.created_at)',
        "coalesce(x.error->>'code', x.error->>'error_code', x.error->>'message', x.error->>'error', 'automation error')",
        requestedTenantId,
        warnings
      ),
      this.readLedgerStatus(
        'communication_rebuild_job',
        'x.status',
        'coalesce(x.updated_at, x.finished_at, x.started_at, x.created_at)',
        'x.error_message',
        requestedTenantId,
        warnings
      ),
      this.readLedgerStatus('lagebild_hint_judgment','x.status','x.updated_at','x.error_code',requestedTenantId,warnings,'lagebild.hint_judgment'),
      this.readLedgerStatus('lagebild_hint_judgment','x.status','x.updated_at','x.error_code',requestedTenantId,warnings,'lagebild.hint_semantics'),
    ])
    if (options.isPlatformAdmin && options.tenantId === null) {
      await this.readCounterDrift(warnings)
    }
    const runtimeQueueNames = [...runtimeInstances, ...(workerRows ?? [])]
      .flatMap(runtime => runtime.queues ?? [])
    const queueSnapshots = await this.readQueueSnapshots(warnings, runtimeQueueNames)
    const capacity = await this.readRuntimeCapacitySnapshot(
      queueSnapshots,
      runtimeInstances,
      generatedAt,
      warnings
    )

    let items: ProcessOverviewItem[] = []

    items.push(...this.buildRegistryItems(queueSnapshots, heartbeat, runtimeInstances, options))
    items.push(...this.buildLedgerItems('lagebild.hint_judgment','Heute: Hinweisprüfung',hintJudgmentRows.filter(row=>visibleTenantIds.has(row.tenant_id))))
    items.push(...this.buildLedgerItems('lagebild.hint_semantics','Heute: Hinweise zusammenstellen',hintCompositionRows.filter(row=>visibleTenantIds.has(row.tenant_id))))
    items.push(...this.buildRuntimeCapacityItems(capacity))
    items.push(...this.buildHeartbeatItem(heartbeat))
    items.push(
      ...this.buildAccountItems(accounts.filter((row) => visibleTenantIds.has(row.tenant_id)))
    )
    items.push(
      ...this.buildLedgerItems(
        'import.email',
        'Email sync runs',
        syncRows.filter((row) => visibleTenantIds.has(row.tenant_id))
      )
    )
    items.push(
      ...this.buildPipelineItems(pipelineRows.filter((row) => visibleTenantIds.has(row.tenant_id)))
    )
    items.push(
      ...this.buildEmailLaneItems(
        emailLaneRows.filter((row) => visibleTenantIds.has(row.tenant_id))
      )
    )
    items.push(
      ...this.buildAssetJobItems(assetRows.filter((row) => visibleTenantIds.has(row.tenant_id)))
    )
    items.push(
      ...this.buildLedgerItems(
        'heartbeat.object_enrich',
        'Object enrichment',
        objectRows.filter((row) => visibleTenantIds.has(row.tenant_id))
      )
    )
    items.push(
      ...this.buildLedgerItems(
        'knowledge.job',
        'Knowledge jobs',
        knowledgeRows.filter((row) => visibleTenantIds.has(row.tenant_id))
      )
    )
    items.push(
      ...this.buildLedgerItems(
        'agentic.run',
        'Agentic runs',
        agentRows.filter((row) => visibleTenantIds.has(row.tenant_id))
      )
    )
    items.push(
      ...this.buildLedgerItems(
        'automation.run',
        'Automation runs',
        automationRows.filter((row) => visibleTenantIds.has(row.tenant_id))
      )
    )
    items.push(
      ...this.buildLedgerItems(
        'communication.rebuild',
        'Communication rebuild',
        communicationRows.filter((row) => visibleTenantIds.has(row.tenant_id))
      )
    )

    const sourceFreshness = this.buildSourceFreshness(
      generatedAt,
      queueSnapshots,
      heartbeat,
      runtimeInstances
    )
    const queues: ProcessQueueOverview[] = Array.from(queueSnapshots.values(), snapshot => ({
      queue_name: snapshot.queue,
      read_ok: snapshot.ok,
      consumer_count: snapshot.consumer_count,
      counts: snapshot.counts,
      oldest_pending_at: snapshot.oldest_pending_at,
      oldest_pending_complete: snapshot.oldest_pending_complete,
      failed_retention: describeFailedRetention(snapshot.queue),
      terminal_failures: snapshot.terminal_failures,
      expected_outcomes: snapshot.expected_outcomes,
    }))
    return {
      generated_at: generatedAt,
      source_freshness: sourceFreshness,
      tenants,
      items,
      queues,
      lanes: workerRows && buildLaneInventory({
        workerRows,
        queues,
        runtimeEnvironment: this.runtimeScopedConfig.runtimeEnvironment,
        measuredAt: Date.parse(generatedAt),
      }),
      source_warnings: warnings,
    }
  }

  private visibleTenants(tenants: TenantRow[], options: ProcessOverviewOptions): TenantRow[] {
    if (options.tenantId) {
      return tenants.filter((tenant) => tenant.tenant_id === options.tenantId)
    }

    if (options.isPlatformAdmin) {
      return options.includeTestTenants
        ? tenants
        : tenants.filter((tenant) => !isTestTenantName(tenant.tenant_name))
    }

    return []
  }

  private async executeRows<T>(
    query: RawBuilder<T>,
    source: string,
    warnings: ProcessOverviewWarning[]
  ): Promise<T[]> {
    try {
      const result = await query.execute(this.db)
      return result.rows as T[]
    } catch (error) {
      warnings.push({
        source,
        message: safeMessage(error) ?? 'Read failed',
      })
      return []
    }
  }

  private async tableExists(
    tableName: string,
    warnings: ProcessOverviewWarning[]
  ): Promise<boolean> {
    const rows = await this.executeRows<{ exists: boolean }>(
      sql`
        select exists (
          select 1
          from information_schema.tables
          where table_schema = 'public'
            and table_name = ${tableName}
        ) as exists
      `,
      `table:${tableName}`,
      warnings
    )
    return Boolean(rows[0]?.exists)
  }

  private async readTenants(warnings: ProcessOverviewWarning[]): Promise<TenantRow[]> {
    return this.executeRows<TenantRow>(
      sql`
        select id::text as tenant_id, name::text as tenant_name, status::text as status
        from tenant
        order by name asc
      `,
      'tenant',
      warnings
    )
  }

  private async readQueueSnapshots(
    warnings: ProcessOverviewWarning[],
    runtimeQueueNames: string[] = []
  ): Promise<Map<string, QueueSnapshot>> {
    const registeredQueues = this.registry.flatMap((entry) => entry.queues)
    const queueNames = resolveProcessOverviewQueueNames(
      this.runtimeScopedConfig.runtimeEnvironment, registeredQueues, runtimeQueueNames)
    if (this.runtimeScopedConfig.runtimeEnvironment === 'demo' &&
        registeredQueues.some(queue => !queue.startsWith('queue.demo.'))) {
      warnings.push({ source: 'queue:runtime-scope',
        message: 'Legacy registry queues outside the Demo namespace are not observed; their queue state remains unknown.' })
    }
    const connection = getBullMQRedisConnection()
    const snapshots = new Map<string, QueueSnapshot>()

    await Promise.all(
      queueNames.map(async (queueName) => {
        const queue = new Queue(queueName, { connection })
        try {
          const [counts, pendingAge, consumerCount, activeJobs, failedJobs, expectedOutcomes] = await Promise.all([
            queue.getJobCounts('waiting', 'active', 'delayed', 'prioritized', 'waiting-children', 'completed', 'failed', 'paused'),
            readQueuePendingAge(queue),
            queue.getWorkersCount().catch(() => {
              warnings.push({ source: `queue:${queueName}:consumers`, message: 'Queue consumer count could not be read.' })
              return null
            }),
            queue.getJobs(['active'], 0, QUEUE_SAMPLE_LIMIT - 1, true),
            queue.getJobs(['failed'], 0, QUEUE_SAMPLE_LIMIT - 1, true),
            readOutcomeCounters(connection, queueName).catch(() => null),
          ])

          const now = Date.now()
          const lastActive = activeJobs
            .map((job) => job.processedOn || job.timestamp)
            .filter(Boolean)
            .sort((a, b) => b - a)[0]
          const staleActive = activeJobs.find((job) => {
            const processedOn = job.processedOn || job.timestamp
            return processedOn ? now - processedOn > ACTIVE_STALE_MS : false
          })
          const failedReason = failedJobs
            .map((job) => safeMessage(job.failedReason))
            .find((message): message is string => Boolean(message))
          const terminalFailures = failedJobs.map(job => {
            const rawReason = safeMessage(job.failedReason)
            const attempts = Number(job.attemptsMade ?? 0)
            const maxAttempts = Number(job.opts.attempts ?? 1) || 1
            return { job_id: String(job.id), reason: terminalQueueFailureReason(rawReason, attempts, maxAttempts),
              raw_reason: rawReason, attempts, max_attempts: maxAttempts }
          })

          const snapshot: QueueSnapshot = {
            queue: queueName,
            ok: true,
            counts: {
              waiting: toNumber(counts.waiting),
              active: toNumber(counts.active),
              delayed: toNumber(counts.delayed),
              prioritized: toNumber(counts.prioritized),
              waiting_children: toNumber(counts['waiting-children']),
              completed: toNumber(counts.completed),
              failed: toNumber(counts.failed),
              paused: toNumber(counts.paused),
            },
            ...pendingAge,
            consumer_count: consumerCount,
            last_activity_at: lastActive ? toIso(lastActive) : null,
            stale_reason: staleActive
              ? `Active BullMQ job ${staleActive.id ?? 'unknown'} is older than ${ACTIVE_STALE_MS / 60000} minutes`
              : null,
            last_error_message_safe: failedReason ?? null,
            status: this.statusFromQueueCounts(counts, Boolean(staleActive)),
            expected_outcomes: expectedOutcomes,
            terminal_failures: terminalFailures,
          }
          snapshots.set(queueName, snapshot)
        } catch (error) {
          warnings.push({
            source: `queue:${queueName}`,
            message: safeMessage(error) ?? 'Queue read failed',
          })
          snapshots.set(queueName, {
            queue: queueName,
            ok: false,
            counts: {},
            oldest_pending_at: null,
            oldest_pending_complete: false,
            consumer_count: null,
            last_activity_at: null,
            stale_reason: null,
            last_error_message_safe: safeMessage(error),
            status: 'unknown',
            expected_outcomes: null,
            terminal_failures: [],
          })
        } finally {
          await queue.close()
        }
      })
    )

    return snapshots
  }

  private statusFromQueueCounts(
    counts: Record<string, number>,
    staleActive: boolean
  ): ProcessStatus {
    if (staleActive) return 'stale'
    if (toNumber(counts.active) > 0) return 'running'
    if (toNumber(counts.failed) > 0 && toNumber(counts.waiting) + toNumber(counts.delayed) === 0) {
      return 'failed'
    }
    if (toNumber(counts.waiting) + toNumber(counts.delayed) > 0) return 'waiting'
    if (toNumber(counts.paused) > 0) return 'paused'
    if (toNumber(counts.completed) > 0) return 'completed'
    return 'unknown'
  }

  private async readLatestHeartbeat(
    warnings: ProcessOverviewWarning[]
  ): Promise<HeartbeatRow | null> {
    if (!(await this.tableExists('heartbeat_tick_health', warnings))) {
      warnings.push({
        source: 'heartbeat_tick_health',
        message: 'Table does not exist; heartbeat freshness is unknown',
      })
      return null
    }

    const rows = await this.executeRows<HeartbeatRow>(
      sql`
        select status::text as status, finished_at, created_at, lanes, config
        from heartbeat_tick_health
        order by coalesce(finished_at, created_at) desc
        limit 1
      `,
      'heartbeat_tick_health',
      warnings
    )

    return rows[0] ?? null
  }

  private async readRuntimeInstances(
    generatedAt: string,
    warnings: ProcessOverviewWarning[]
  ): Promise<{ latest: RuntimeInstanceRow[]; workerRows?: RuntimeInstanceRow[] }> {
    if (!(await this.tableExists('runtime_instance_heartbeat', warnings))) {
      warnings.push({
        source: 'runtime_instance_heartbeat',
        message: 'Table does not exist; app-owned runtime liveness is unknown',
      })
      return { latest: [] }
    }

    const columns = sql`
      instance_id,
      runtime_role::text as runtime_role,
      process_name::text as process_name,
      hostname::text as hostname,
      pid,
      status::text as status,
      heartbeat_enabled,
      queues,
      config,
      started_at,
      last_seen_at,
      stopped_at,
      last_error_class::text as last_error_class,
      last_error_message_safe::text as last_error_message_safe
    `
    const freshSince = new Date(Date.parse(generatedAt) - HEARTBEAT_LANE_FRESHNESS_MS).toISOString()
    const laneWarnings: ProcessOverviewWarning[] = []
    const [latest, workerRows] = await Promise.all([
      this.executeRows<RuntimeInstanceRow>(
        sql`
          select distinct on (runtime_role) ${columns}
          from runtime_instance_heartbeat
          where runtime_role in ('core_api', 'core_worker')
          order by runtime_role, last_seen_at desc
        `,
        'runtime_instance_heartbeat',
        warnings
      ),
      this.executeRows<RuntimeInstanceRow>(
        sql`
          select ${columns}
          from runtime_instance_heartbeat
          where runtime_role = 'core_worker' and last_seen_at >= ${freshSince}::timestamptz
        `,
        'runtime_instance_heartbeat:lanes',
        laneWarnings
      ),
    ])
    warnings.push(...laneWarnings)
    return { latest, workerRows: laneWarnings.length === 0 ? workerRows : undefined }
  }

  private async readRuntimeCapacitySnapshot(
    queueSnapshots: Map<string, QueueSnapshot>,
    runtimeInstances: RuntimeInstanceRow[],
    generatedAt: string,
    warnings: ProcessOverviewWarning[]
  ): Promise<RuntimeCapacitySnapshot> {
    const runtimeEnvironment = this.runtimeScopedConfig.runtimeEnvironment
    const runtimeLimitedSafeQueues = new Set(
      LIMITED_SAFE_HEARTBEAT_QUEUE_KINDS.map((kind) =>
        getRuntimeHeartbeatQueueName(kind, runtimeEnvironment)
      )
    )
    const heavyHeartbeatQueues = new Set(
      HEAVY_HEARTBEAT_QUEUE_KINDS.map((kind) =>
        getRuntimeHeartbeatQueueName(kind, runtimeEnvironment)
      )
    )
    const capacityWarnings: string[] = []

    let diskTotalBytes = 0
    let diskAvailableBytes = 0
    try {
      const stats = await statfs('/')
      diskTotalBytes = Number(stats.blocks) * Number(stats.bsize)
      diskAvailableBytes = Number(stats.bavail) * Number(stats.bsize)
    } catch (error) {
      const message = safeMessage(error) ?? 'Unable to read filesystem capacity for /'
      warnings.push({ source: 'runtime.capacity.disk', message })
      capacityWarnings.push(message)
    }

    const diskUsedBytes = Math.max(0, diskTotalBytes - diskAvailableBytes)
    const diskUsedPercent = percent(diskUsedBytes, diskTotalBytes)
    const memoryTotalBytes = os.totalmem()
    const memoryFreeBytes = os.freemem()
    const memoryAvailablePercent = percent(memoryFreeBytes, memoryTotalBytes)
    const [load1mRaw, load5mRaw, load15mRaw] = os.loadavg()
    const cpuCount =
      typeof os.availableParallelism === 'function'
        ? os.availableParallelism()
        : Math.max(1, os.cpus().length)
    const load1m = Number.isFinite(load1mRaw) ? load1mRaw : 0
    const load5m = Number.isFinite(load5mRaw) ? load5mRaw : 0
    const load15m = Number.isFinite(load15mRaw) ? load15mRaw : 0
    const load5mPercentOfCpu = percent(load5m, cpuCount)

    const dbSizeRows = await this.executeRows<DatabaseSizeRow>(
      sql`select pg_database_size(current_database())::text as database_size_bytes`,
      'pg_database_size',
      warnings
    )
    const dbSizeBytes = toNumber(dbSizeRows[0]?.database_size_bytes)
    const topRelations = await this.executeRows<TopDbRelationRow>(
      sql`
        select
          format('%I.%I', n.nspname, c.relname)::text as relation_name,
          pg_total_relation_size(c.oid)::text as total_bytes,
          pg_stat_get_live_tuples(c.oid)::text as live_rows
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r', 't', 'm', 'p')
        order by pg_total_relation_size(c.oid) desc
        limit 5
      `,
      'pg_stat_user_tables_top_relations',
      warnings
    )

    const queueCounts = Array.from(queueSnapshots.values()).reduce(
      (acc, snapshot) => {
        acc.waiting += toNumber(snapshot.counts.waiting)
        acc.active += toNumber(snapshot.counts.active)
        acc.delayed += toNumber(snapshot.counts.delayed)
        acc.failed += toNumber(snapshot.counts.failed)
        acc.completed += toNumber(snapshot.counts.completed)
        if (heavyHeartbeatQueues.has(snapshot.queue)) {
          acc.heavy_waiting += toNumber(snapshot.counts.waiting)
          acc.heavy_active += toNumber(snapshot.counts.active)
          acc.heavy_delayed += toNumber(snapshot.counts.delayed)
          acc.heavy_failed += toNumber(snapshot.counts.failed)
        }
        return acc
      },
      {
        waiting: 0,
        active: 0,
        delayed: 0,
        failed: 0,
        completed: 0,
        heavy_waiting: 0,
        heavy_active: 0,
        heavy_delayed: 0,
        heavy_failed: 0,
      }
    )

    const workerRuntime =
      runtimeInstances.find((runtime) => runtime.runtime_role === 'core_worker') ?? null
    const workerQueues = workerRuntime?.queues ?? []
    const workerConfig =
      workerRuntime?.config && typeof workerRuntime.config === 'object'
        ? (workerRuntime.config as Record<string, unknown>)
        : {}
    const workerLanes = stringArrayFromUnknown(workerConfig.heartbeat_enabled_lanes)
    const limitedSafeQueues = new Set([...runtimeLimitedSafeQueues, ...this.aiEmployeeQueues])
    const nonLimitedSafeQueues = workerQueues.filter((queue) => !limitedSafeQueues.has(queue))
    const nonLimitedSafeLanes = workerLanes.filter(
      (lane) => !LIMITED_SAFE_HEARTBEAT_LANES.has(lane)
    )

    if (diskUsedPercent >= RUNTIME_CAPACITY_DISK_BLOCK_PERCENT) {
      capacityWarnings.push(
        `Disk / is ${diskUsedPercent}% used (critical threshold ${RUNTIME_CAPACITY_DISK_BLOCK_PERCENT}%).`
      )
    } else if (diskUsedPercent >= RUNTIME_CAPACITY_DISK_WARN_PERCENT) {
      capacityWarnings.push(
        `Disk / is ${diskUsedPercent}% used (warning threshold ${RUNTIME_CAPACITY_DISK_WARN_PERCENT}%).`
      )
    }

    if (memoryAvailablePercent <= RUNTIME_CAPACITY_MEMORY_BLOCK_PERCENT) {
      capacityWarnings.push(
        `Memory available is ${memoryAvailablePercent}% (critical threshold ${RUNTIME_CAPACITY_MEMORY_BLOCK_PERCENT}%).`
      )
    } else if (memoryAvailablePercent <= RUNTIME_CAPACITY_MEMORY_WARN_PERCENT) {
      capacityWarnings.push(
        `Memory available is ${memoryAvailablePercent}% (warning threshold ${RUNTIME_CAPACITY_MEMORY_WARN_PERCENT}%).`
      )
    }

    if (load5m > cpuCount * 2) {
      capacityWarnings.push(
        `5m load ${load5m.toFixed(2)} is above 2x available CPU count ${cpuCount}.`
      )
    } else if (load5m > cpuCount) {
      capacityWarnings.push(
        `5m load ${load5m.toFixed(2)} is above available CPU count ${cpuCount}.`
      )
    }

    if (dbSizeBytes >= RUNTIME_CAPACITY_DB_WARN_BYTES) {
      const topRelationSummary = topRelations
        .slice(0, 3)
        .map(
          (row) =>
            `${row.relation_name} ${bytesToGigabytes(toNumber(row.total_bytes))}GB/${toNumber(row.live_rows)} rows`
        )
        .join(', ')
      capacityWarnings.push(
        `Database size is ${bytesToGigabytes(dbSizeBytes)}GB (review threshold ${bytesToGigabytes(
          RUNTIME_CAPACITY_DB_WARN_BYTES
        )}GB).${topRelationSummary ? ` Top relations: ${topRelationSummary}.` : ''}`
      )
    }

    if (queueCounts.failed >= RUNTIME_CAPACITY_FAILED_JOB_WARN_COUNT) {
      capacityWarnings.push(
        `BullMQ has ${queueCounts.failed} failed jobs across inspected queues (review threshold ${RUNTIME_CAPACITY_FAILED_JOB_WARN_COUNT}).`
      )
    }

    if (queueCounts.heavy_active + queueCounts.heavy_waiting + queueCounts.heavy_delayed > 0) {
      capacityWarnings.push(
        `Heavy heartbeat queues have active/waiting/delayed work (${queueCounts.heavy_active}/${queueCounts.heavy_waiting}/${queueCounts.heavy_delayed}); keep worker profile intentional before enabling more lanes.`
      )
    }

    if (nonLimitedSafeQueues.length || nonLimitedSafeLanes.length) {
      capacityWarnings.push(
        `Worker profile is not limited-safe: queues beyond tick/connector/AI employee=[${nonLimitedSafeQueues.join(', ') || 'none'}], lanes beyond connector.fetch=[${nonLimitedSafeLanes.join(', ') || 'none'}].`
      )
    }

    const critical = capacityWarnings.some(
      (warning) => warning.includes('critical threshold') || warning.includes('not limited-safe')
    )
    const status: ProcessStatus = critical
      ? 'blocked'
      : capacityWarnings.length
        ? 'stale'
        : 'healthy'

    for (const message of capacityWarnings) {
      warnings.push({ source: 'runtime.capacity', message })
    }

    return {
      status,
      warnings: capacityWarnings,
      topRelations,
      generatedAt,
      counts: {
        disk_used_percent: diskUsedPercent,
        disk_total_gb: bytesToGigabytes(diskTotalBytes),
        disk_available_gb: bytesToGigabytes(diskAvailableBytes),
        memory_available_percent: memoryAvailablePercent,
        memory_total_gb: bytesToGigabytes(memoryTotalBytes),
        load_1m_x100: Math.round(load1m * 100),
        load_5m_x100: Math.round(load5m * 100),
        load_15m_x100: Math.round(load15m * 100),
        load_5m_percent_of_cpu: load5mPercentOfCpu,
        cpu_count: cpuCount,
        db_size_mb: bytesToMegabytes(dbSizeBytes),
        top_relation_count: topRelations.length,
        top_relation_1_mb: bytesToMegabytes(toNumber(topRelations[0]?.total_bytes)),
        top_relation_2_mb: bytesToMegabytes(toNumber(topRelations[1]?.total_bytes)),
        top_relation_3_mb: bytesToMegabytes(toNumber(topRelations[2]?.total_bytes)),
        waiting: queueCounts.waiting,
        active: queueCounts.active,
        delayed: queueCounts.delayed,
        failed: queueCounts.failed,
        completed: queueCounts.completed,
        heavy_waiting: queueCounts.heavy_waiting,
        heavy_active: queueCounts.heavy_active,
        heavy_delayed: queueCounts.heavy_delayed,
        heavy_failed: queueCounts.heavy_failed,
        worker_enabled_queues: workerQueues.length,
        worker_enabled_lanes: workerLanes.length,
        worker_non_limited_safe_queues: nonLimitedSafeQueues.length,
        worker_non_limited_safe_lanes: nonLimitedSafeLanes.length,
        worker_non_connector_queues: nonLimitedSafeQueues.length,
        worker_non_connector_lanes: nonLimitedSafeLanes.length,
      },
    }
  }

  private async readAccounts(
    tenantId: string | null,
    warnings: ProcessOverviewWarning[]
  ): Promise<AccountRow[]> {
    if (!(await this.tableExists('integration_account', warnings))) return []

    return this.executeRows<AccountRow>(
      sql`
        /* process_overview_accounts_v2 */
        select
          ia.tenant_id::text as tenant_id,
          t.name::text as tenant_name,
          ia.id::text as account_id,
          ia.account_label::text as account_label,
          ia.account_email::text as account_email,
          ia.provider::text as provider,
          ia.status::text as account_status,
          ia.heartbeat_sync_enabled as heartbeat_sync_enabled,
          ia.next_sync_at as next_sync_at,
          ia.processing_lease_until as processing_lease_until,
          ia.last_heartbeat_error as last_heartbeat_error,
          coalesce(em.row_count, 0)::text as email_count,
          em.latest_ingested_at as latest_email_at,
          sr.status::text as latest_sync_status,
          sr.product::text as latest_sync_product,
          sr.finished_at as latest_sync_finished_at,
          sr.error as latest_sync_error
        from integration_account ia
        join tenant t on t.id = ia.tenant_id
        left join email_message_account_counter em on em.source_account_id = ia.id and em.tenant_id = ia.tenant_id
        left join lateral (
          select latest.status, latest.product, latest.finished_at, latest.error
          from unnest(enum_range(NULL::public.product_enum)) as p(product)
          cross join lateral (
            select status, product, started_at, finished_at, error
            from sync_run sr
            where sr.integration_account_id = ia.id and sr.product = p.product::text
            order by sr.started_at desc
            limit 1
          ) latest
          order by latest.started_at desc
          limit 1
        ) sr on true
        where ${tenantId ? sql`ia.tenant_id::text = ${tenantId}` : sql`true`}
        order by t.name asc, ia.provider asc, ia.account_label asc
      `,
      'integration_account',
      warnings
    )
  }

  private async readSyncRunCounters(
    tenantId: string | null,
    warnings: ProcessOverviewWarning[]
  ): Promise<DbStatusRow[]> {
    return this.executeRows<DbStatusRow>(this.syncRunCountersQuery(tenantId), 'sync_run_counter', warnings)
  }

  private syncRunCountersQuery(tenantId: string | null): RawBuilder<DbStatusRow> {
    return sql<DbStatusRow>`
      with open_runs as (
        select tenant_id, status, min(coalesce(finished_at, started_at)) as oldest_pending_at
        from sync_run
        where status in ('pending', 'queued', 'waiting')
          and ${tenantId ? sql`tenant_id = ${tenantId}::uuid` : sql`true`}
        group by tenant_id, status
      )
      select c.tenant_id::text as tenant_id, t.name::text as tenant_name,
        nullif(c.status, '') as status, c.run_count::text as count,
        c.last_activity_at, o.oldest_pending_at, c.last_error_message as last_error_message_safe
      from sync_run_counter c
      join tenant t on t.id = c.tenant_id
      left join open_runs o on o.tenant_id = c.tenant_id and o.status = c.status
      where c.run_count > 0 and ${tenantId ? sql`c.tenant_id = ${tenantId}::uuid` : sql`true`}
    `
  }

  private async readCounterDrift(warnings: ProcessOverviewWarning[]): Promise<void> {
    const now = Date.now()
    if (now >= this.nextCounterDriftAt) {
      this.nextCounterDriftAt = now + COUNTER_DRIFT_INTERVAL_MS
      const scanWarnings: ProcessOverviewWarning[] = []
      const rows = await this.executeRows<{ source: string }>(
        sql`select source from process_overview_counter_drift()`,
        'process-overview.counter_drift', scanWarnings
      )
      this.counterDriftWarnings = [
        ...scanWarnings,
        ...rows.map(row => ({ source: 'process-overview.counter_drift',
          message: `Counter drift detected in ${row.source}` })),
      ]
    }
    warnings.push(...this.counterDriftWarnings)
  }

  private async readLedgerStatus(
    tableName: string,
    statusExpression: string,
    activityExpression: string,
    errorExpression: string,
    tenantId: string | null,
    warnings: ProcessOverviewWarning[],
    workload?: string,
    archiveTable?: string
  ): Promise<DbStatusRow[]> {
    if (!(await this.tableExists(tableName, warnings))) {
      warnings.push({
        source: tableName,
        message: `Table ${tableName} does not exist; related process family is unknown`,
      })
      return []
    }

    const source = archiveTable
      ? sql`(
          select tenant_id, status, updated_at, finished_at, started_at, created_at, error_message
            from ${sql.raw(tableName)}
          union all
          select tenant_id, status, updated_at, finished_at, started_at, created_at, error_message
            from ${sql.raw(archiveTable)}
        )`
      : sql.raw(tableName)

    return this.executeRows<DbStatusRow>(
      sql`
        select
          grouped.tenant_id::text as tenant_id,
          t.name::text as tenant_name,
          grouped.status::text as status,
          grouped.count,
          grouped.last_activity_at,
          grouped.oldest_pending_at,
          grouped.last_error_message_safe
        from (
          -- Group native keys before adding tenant names or carrying wide source rows through a sort.
          select x.tenant_id, ${sql.raw(statusExpression)} as status,
                 count(*)::text as count,
                 max(${sql.raw(activityExpression)}) as last_activity_at,
                 min(case
                   when ${sql.raw(statusExpression)}::text in ('pending', 'queued', 'waiting')
                   then ${sql.raw(activityExpression)}
                   else null
                 end) as oldest_pending_at,
                 max(case
                   when ${sql.raw(statusExpression)}::text in ('error', 'failed', 'dead_letter', 'permanent_error', 'blocked')
                   then left(coalesce((${sql.raw(errorExpression)})::text, ''), 280)
                   else null
                 end) as last_error_message_safe
            from ${source} x
           where ${tenantId ? sql`x.tenant_id::text = ${tenantId}` : sql`true`}
             AND ${workload ? sql`x.workload=${workload}` : sql`true`}
           group by x.tenant_id, ${sql.raw(statusExpression)}
        ) grouped
        join tenant t on t.id = grouped.tenant_id
      `,
      tableName,
      warnings
    )
  }

  private async readAssetJobRows(
    tenantId: string | null,
    warnings: ProcessOverviewWarning[]
  ): Promise<AssetJobStatusRow[]> {
    if (!(await this.tableExists('asset_processing_jobs', warnings))) {
      warnings.push({
        source: 'asset_processing_jobs',
        message: 'Table asset_processing_jobs does not exist; asset processing state is unknown',
      })
      return []
    }

    return this.executeRows<AssetJobStatusRow>(
      sql`
        select
          grouped.tenant_id::text as tenant_id,
          t.name::text as tenant_name,
          grouped.job_type::text as job_type,
          grouped.status::text as status,
          grouped.count,
          grouped.last_activity_at,
          grouped.oldest_pending_at,
          grouped.last_error_message_safe
        from (
          select x.tenant_id, x.job_type, x.status,
                 count(*)::text as count,
                 max(x.activity_at) as last_activity_at,
                 min(case
                   when x.status::text in ('pending', 'queued', 'waiting')
                   then x.activity_at
                   else null
                 end) as oldest_pending_at,
                 max(x.safe_error) as last_error_message_safe
            from (
              -- Allow pull-up so grouping can consume the native index order directly.
              select x.tenant_id, x.job_type, x.status,
                     coalesce(x.updated_at, x.finished_at, x.started_at, x.created_at) as activity_at,
                     case
                       when x.status::text in ('error', 'failed', 'dead_letter', 'permanent_error', 'blocked')
                       then left(coalesce(x.last_error->>'code', x.last_error->>'error_code', x.last_error->>'message', x.last_error->>'error', 'asset processing error'), 280)
                       else null
                     end as safe_error
                from (
                  select tenant_id, job_type, status, updated_at, finished_at, started_at, created_at, last_error
                    from asset_processing_jobs
                  union all
                  select tenant_id, job_type, status, updated_at, finished_at, started_at, created_at, last_error
                    from asset_processing_jobs_archive
                ) x
               where ${tenantId ? sql`x.tenant_id::text = ${tenantId}` : sql`true`}
            ) x
           group by x.tenant_id, x.job_type, x.status
        ) grouped
        join tenant t on t.id = grouped.tenant_id
      `,
      'asset_processing_jobs',
      warnings
    )
  }

  private async readPipelineRuns(
    tenantId: string | null,
    warnings: ProcessOverviewWarning[]
  ): Promise<PipelineRow[]> {
    if (!(await this.tableExists('pipeline_run', warnings))) {
      warnings.push({
        source: 'pipeline_run',
        message: 'Table pipeline_run does not exist; heartbeat lane history is unknown',
      })
      return []
    }

    // Counts come from public.pipeline_run_counter (V20261113190000): one row per
    // (tenant, lane, status), kept exact by triggers, hot + archived. Counting pipeline_run itself
    // through row level security cost about 6.6 s per refresh on 908k rows (measured on Demo).
    // Open (non-terminal) statuses are small and need an exact oldest-pending / last-activity for
    // stale detection, so those groups are still read from the table through the status index and
    // the counter only adds the archived rows. The counter's last_activity_at is the latest time a
    // run entered the status (it is not lowered when rows leave); last_error_message_safe is the
    // message of the latest run that entered that error status.
    const open = sql.join(
      PIPELINE_OPEN_STATUSES.map((status) => sql.lit(status)),
      sql`, `
    )
    const pending = sql.join(
      PIPELINE_PENDING_STATUSES.map((status) => sql.lit(status)),
      sql`, `
    )
    const activity = sql`coalesce(p.updated_at, p.last_finished_at, p.last_started_at, p.created_at)`
    return this.executeRows<PipelineRow>(
      sql`
        with live_open as (
          select
            p.tenant_id,
            p.lane,
            p.status,
            count(*) as cnt,
            max(${activity}) as last_activity_at,
            min(case when p.status in (${pending}) then ${activity} else null end) as oldest_pending_at
          from pipeline_run p
          where p.status in (${open})
            and ${tenantId ? sql`p.tenant_id = ${tenantId}::uuid` : sql`true`}
          group by p.tenant_id, p.lane, p.status
        ),
        counted as (
          select c.tenant_id, c.lane, c.status, c.hot_count, c.archived_count,
                 c.last_activity_at, c.last_error_message
          from pipeline_run_counter c
          where ${tenantId ? sql`c.tenant_id = ${tenantId}::uuid` : sql`true`}
        ),
        merged as (
          select
            coalesce(c.tenant_id, o.tenant_id) as tenant_id,
            coalesce(c.lane, o.lane) as lane,
            coalesce(c.status, o.status) as status,
            (case when o.tenant_id is not null or c.status in (${open})
                  then coalesce(o.cnt, 0) else coalesce(c.hot_count, 0) end
              + coalesce(c.archived_count, 0)) as cnt,
            case when o.tenant_id is not null then o.last_activity_at else c.last_activity_at end
              as last_activity_at,
            o.oldest_pending_at,
            c.last_error_message
          from counted c
          full join live_open o
            on o.tenant_id = c.tenant_id and o.lane = c.lane and o.status = c.status
        )
        select
          m.tenant_id::text as tenant_id,
          t.name::text as tenant_name,
          m.lane::text as lane,
          m.status::text as status,
          m.cnt::text as count,
          m.last_activity_at,
          m.oldest_pending_at,
          left(m.last_error_message, 280) as last_error_message_safe
        from merged m
        join tenant t on t.id = m.tenant_id
        where m.cnt > 0
      `,
      'pipeline_run',
      warnings
    )
  }

  private async readEmailLaneRows(
    tenantId: string | null,
    warnings: ProcessOverviewWarning[]
  ): Promise<EmailLaneStatusRow[]> {
    if (!(await this.tableExists('email_message', warnings))) {
      warnings.push({
        source: 'email_message',
        message: 'Table email_message does not exist; email lane state is unknown',
      })
      return []
    }

    // One scan of email_message, pre-aggregated per (tenant, the four lane states). Every aggregate
    // below is decomposable (count, max, min), so the second step only merges the few state groups
    // into one row per lane/status, with the same result as grouping each lane per message row.
    // Measured on Demo (sara_app, 141k rows): about 6.6 s per run before, about 1.5 s after.
    // The lane list is static code; only the tenant filter is a bound value.
    const staleProcessingInterval = sql`${ACTIVE_STALE_MS}::integer * interval '1 millisecond'`
    const laneAggregates = EMAIL_LANES.map((lane) => {
      const state = sql.raw(`em.${lane.stateColumn}`)
      const lease = sql.raw(`em.${lane.leaseColumn}`)
      const stale = sql`${state} = 'processing' and (${lease} is null or ${lease} < now() - ${staleProcessingInterval})`
      return sql`
          max(${sql.raw(lane.activity)}) as ${sql.raw(`${lane.key}_activity`)},
          min(case when ${state} = ${sql.lit(lane.pendingState)} then coalesce(em.received_at, em.ingested_at) else null end) as ${sql.raw(`${lane.key}_pending`)},
          max(case when ${state} = ${sql.lit(lane.errorState)} then left(${sql.raw(lane.errorMessage)}, 280) else null end) as ${sql.raw(`${lane.key}_error`)},
          count(*) filter (where ${stale}) as ${sql.raw(`${lane.key}_stale`)},
          min(case when ${stale} then ${sql.raw(lane.staleSince)} else null end) as ${sql.raw(`${lane.key}_stale_since`)}`
    })
    const laneValues = EMAIL_LANES.map((lane) => sql`(
              ${sql.lit(lane.family)}::text,
              ${sql.lit(lane.label)}::text,
              g.${sql.raw(lane.stateColumn)}::text,
              g.${sql.raw(`${lane.key}_activity`)},
              g.${sql.raw(`${lane.key}_pending`)},
              g.${sql.raw(`${lane.key}_error`)},
              g.${sql.raw(`${lane.key}_stale`)},
              g.${sql.raw(`${lane.key}_stale_since`)}
            )`)

    return this.executeRows<EmailLaneStatusRow>(
      sql`
        with g as (
          select
            em.tenant_id,
            em.spam_state, em.gate_state, em.ai_processing_state, em.feed_state,
            count(*) as n,
            ${sql.join(laneAggregates, sql`,`)}
          from email_message em
          where em.deleted_at is null
            and ${tenantId ? sql`em.tenant_id::text = ${tenantId}` : sql`true`}
          group by em.tenant_id, em.spam_state, em.gate_state, em.ai_processing_state, em.feed_state
        )
        select
          lane.family,
          lane.label,
          g.tenant_id::text as tenant_id,
          t.name::text as tenant_name,
          lane.status,
          sum(g.n)::text as count,
          max(lane.last_activity_at) as last_activity_at,
          min(lane.oldest_pending_at) as oldest_pending_at,
          max(lane.error_message) as last_error_message_safe,
          sum(lane.stale_count)::text as stale_count,
          min(lane.oldest_stale_at) as oldest_stale_at
        from g
        join tenant t on t.id = g.tenant_id
        cross join lateral (
          values
            ${sql.join(laneValues, sql`,`)}
        ) as lane(
          family,
          label,
          status,
          last_activity_at,
          oldest_pending_at,
          error_message,
          stale_count,
          oldest_stale_at
        )
        group by g.tenant_id, t.name, lane.family, lane.label, lane.status
      `,
      'email_message_lanes',
      warnings
    )
  }

  private buildRegistryItems(
    queueSnapshots: Map<string, QueueSnapshot>,
    heartbeat: HeartbeatRow | null,
    runtimeInstances: RuntimeInstanceRow[],
    _options: ProcessOverviewOptions
  ): ProcessOverviewItem[] {
    return this.registry
      .filter((entry) => entry.id !== 'runtime.capacity')
      .map((entry) => {
        const runtime = this.runtimeForRegistryEntry(entry.id, runtimeInstances)
        const queueStatuses = entry.queues
          .map((queueName) => queueSnapshots.get(queueName)?.status)
          .filter((status): status is ProcessStatus => Boolean(status))
        const queueCounts = this.mergeQueueCounts(entry.queues, queueSnapshots)
        const heartbeatStatus =
          entry.id === 'heartbeat.tick' ? this.statusFromHeartbeat(heartbeat) : null
        const runtimeStatus = runtime ? this.statusFromRuntimeInstance(runtime) : null
        const heartbeatGateStatus = this.heartbeatGateStatus(entry, heartbeat, queueCounts)
        const workerQueueGateStatus = heartbeatGateStatus
          ? null
          : this.workerQueueGateStatus(entry, runtimeInstances, queueCounts)
        const statuses = [...queueStatuses]
        if (heartbeatStatus) statuses.push(heartbeatStatus)
        if (runtimeStatus) statuses.push(runtimeStatus)
        if (heartbeatGateStatus) statuses.push(heartbeatGateStatus.status)
        if (workerQueueGateStatus) statuses.push(workerQueueGateStatus.status)
        const combinedStatus = statuses.length ? combineProcessStatuses(statuses) : 'unknown'
        const status =
          entry.classification === 'legacy'
            ? 'legacy'
            : heartbeatGateStatus
              ? heartbeatGateStatus.status
              : workerQueueGateStatus
                ? workerQueueGateStatus.status
                : runtimeStatus && entry.ownerLayer === 'runtime'
                  ? runtimeStatus
                  : combinedStatus
        const staleReason =
          heartbeatGateStatus?.reason ??
          workerQueueGateStatus?.reason ??
          (runtime && runtimeStatus === 'stale'
            ? `Runtime instance last checked in at ${toIso(runtime.last_seen_at) ?? 'unknown'}`
            : entry.id === 'heartbeat.tick' && heartbeatStatus === 'stale'
              ? 'Latest heartbeat tick is older than the expected freshness threshold'
              : (entry.queues
                  .map((queueName) => queueSnapshots.get(queueName)?.stale_reason)
                  .find((reason): reason is string => Boolean(reason)) ?? null))
        const lastError =
          entry.queues
            .map((queueName) => queueSnapshots.get(queueName)?.last_error_message_safe)
            .find((message): message is string => Boolean(message)) ?? null

        return this.itemFromEntry(entry, {
          process_id: `registry:${entry.id}`,
          status,
          classification: staleReason && status !== 'disabled' ? 'stale' : entry.classification,
          counts: queueCounts,
          last_activity_at:
            toIso(runtime?.last_seen_at) ??
            entry.queues
              .map((queueName) => queueSnapshots.get(queueName)?.last_activity_at)
              .find((value): value is string => Boolean(value)) ??
            (entry.id === 'heartbeat.tick'
              ? toIso(heartbeat?.finished_at ?? heartbeat?.created_at)
              : null),
          oldest_pending_at:
            entry.queues
              .map((queueName) => queueSnapshots.get(queueName)?.oldest_pending_at)
              .find((value): value is string => Boolean(value)) ?? null,
          stale_reason: staleReason,
          last_error_message_safe: lastError,
          source_statuses: {
            registry: entry.classification,
            queue: queueStatuses.length ? combineProcessStatuses(queueStatuses) : undefined,
            db: heartbeatStatus ?? undefined,
            runtime: runtimeStatus ?? workerQueueGateStatus?.status ?? undefined,
            health: heartbeatGateStatus?.status ?? undefined,
          },
        })
      })
  }

  private buildRuntimeCapacityItems(snapshot: RuntimeCapacitySnapshot): ProcessOverviewItem[] {
    const entry = this.entry('runtime.capacity')
    return [
      this.itemFromEntry(entry, {
        process_id: 'runtime.capacity:current',
        status: snapshot.status,
        classification: snapshot.status === 'healthy' ? entry.classification : 'stale',
        counts: snapshot.counts,
        last_activity_at: snapshot.generatedAt,
        oldest_pending_at: null,
        stale_reason: snapshot.warnings.length ? snapshot.warnings.join(' ') : null,
        last_error_message_safe: null,
        source_statuses: {
          registry: entry.classification,
          health: snapshot.status,
        },
      }),
    ]
  }

  private heartbeatGateStatus(
    entry: ProcessRegistryEntry,
    heartbeat: HeartbeatRow | null,
    queueCounts: ProcessCounts
  ): { status: ProcessStatus; reason: string } | null {
    const lane = HEARTBEAT_ENTRY_LANES[entry.id]
    if (!lane || !heartbeat) return null

    const tickConfig = objectFromUnknown(heartbeat.config)
    const enabledLanes = stringArrayFromUnknown(tickConfig.enabled_lanes)
    const tickLane = Array.isArray(heartbeat.lanes)
      ? heartbeat.lanes.find((candidate) => {
          return (
            candidate &&
            typeof candidate === 'object' &&
            String((candidate as Record<string, unknown>).lane ?? '') === lane
          )
        })
      : null
    const tickLaneRecord = objectFromUnknown(tickLane)
    const tickStatus = typeof tickLaneRecord.status === 'string' ? tickLaneRecord.status : null
    const skipReason =
      typeof tickLaneRecord.skip_reason === 'string' ? tickLaneRecord.skip_reason : null

    let disabledReason: string | null = null
    if (tickConfig.enabled === false) {
      disabledReason = 'Heartbeat is disabled.'
    } else if (enabledLanes.length > 0 && !enabledLanes.includes(lane)) {
      disabledReason = `Heartbeat lane ${lane} is not enabled in the effective runtime profile.`
    } else if (lane === 'asset.extract' && tickConfig.asset_extract_enabled === false) {
      disabledReason = 'Asset extraction lane is disabled by runtime settings.'
    } else if (lane === 'activity.aggregate' && tickConfig.activity_aggregate_enabled === false) {
      disabledReason = 'Activity aggregate lane is disabled by runtime settings.'
    } else if (lane === 'object.enrich' && tickConfig.object_enrich_enabled === false) {
      disabledReason = 'Object enrichment lane is disabled by runtime settings.'
    } else if (tickStatus === 'skipped') {
      disabledReason = skipReason
        ? `Heartbeat lane ${lane} was skipped: ${skipReason}.`
        : `Heartbeat lane ${lane} was skipped by the latest tick.`
    }

    if (!disabledReason) return null

    const hasBacklog =
      toNumber(queueCounts.waiting) + toNumber(queueCounts.active) + toNumber(queueCounts.delayed) >
      0
    return {
      status: hasBacklog ? 'blocked' : 'disabled',
      reason: hasBacklog
        ? `${disabledReason} Queue still has active/waiting/delayed work.`
        : disabledReason,
    }
  }

  private workerQueueGateStatus(
    entry: ProcessRegistryEntry,
    runtimeInstances: RuntimeInstanceRow[],
    queueCounts: ProcessCounts
  ): { status: ProcessStatus; reason: string } | null {
    if (
      !entry.queues.length ||
      entry.ownerLayer === 'runtime' ||
      entry.classification === 'legacy'
    ) {
      return null
    }

    const worker = runtimeInstances.find((runtime) => runtime.runtime_role === 'core_worker')
    if (!worker) {
      return null
    }

    const workerStatus = this.statusFromRuntimeInstance(worker)
    const ownedQueues = new Set(worker.queues ?? [])
    const missingQueues = entry.queues.filter((queue) => !ownedQueues.has(queue))
    if (missingQueues.length === 0 && workerStatus !== 'stale') {
      return null
    }

    const hasBacklog =
      toNumber(queueCounts.waiting) + toNumber(queueCounts.active) + toNumber(queueCounts.delayed) >
      0
    if (workerStatus === 'stale') {
      return {
        status: hasBacklog ? 'blocked' : 'stale',
        reason: `Core worker heartbeat is stale; queue ownership for ${entry.label} cannot be trusted.`,
      }
    }

    return {
      status: hasBacklog ? 'blocked' : 'disabled',
      reason: hasBacklog
        ? `No live worker currently owns ${missingQueues.join(', ')} while this process has queued work.`
        : `No live worker currently owns ${missingQueues.join(', ')}; process is intentionally inactive until its worker lane is enabled.`,
    }
  }

  private buildHeartbeatItem(heartbeat: HeartbeatRow | null): ProcessOverviewItem[] {
    const entry = this.entry('heartbeat.tick')
    if (!entry) return []
    const status = this.statusFromHeartbeat(heartbeat)
    return [
      this.itemFromEntry(entry, {
        process_id: 'heartbeat.tick:latest',
        status,
        classification: status === 'stale' ? 'stale' : entry.classification,
        counts: {},
        last_activity_at: toIso(heartbeat?.finished_at ?? heartbeat?.created_at),
        oldest_pending_at: null,
        stale_reason:
          status === 'stale'
            ? 'Latest heartbeat tick is older than the expected freshness threshold'
            : null,
        last_error_message_safe: null,
        source_statuses: { registry: entry.classification, db: status },
      }),
    ]
  }

  private buildAccountItems(rows: AccountRow[]): ProcessOverviewItem[] {
    return rows.map((row) => {
      const family =
        row.provider === 'google'
          ? 'import.google'
          : row.provider === 'imap'
            ? 'import.imap'
            : row.provider === 'microsoft'
              ? 'import.microsoft'
              : 'heartbeat.connector_fetch'
      const entry = this.entry(family) ?? this.entry('heartbeat.connector_fetch')
      const accountStatus = normalizeLedgerStatus(row.account_status)
      const latestSyncStatus = normalizeLedgerStatus(row.latest_sync_status)
      const heartbeatDisabled = row.heartbeat_sync_enabled === false
      const leaseUntil = toIso(row.processing_lease_until)
      const expiredLease =
        leaseUntil && new Date(leaseUntil).getTime() < Date.now() && accountStatus === 'running'
      const status = expiredLease
        ? 'stale'
        : heartbeatDisabled
          ? 'disabled'
          : combineProcessStatuses([accountStatus, latestSyncStatus])
      const label = row.account_label || row.account_email || row.account_id
      const item = this.itemFromEntry(entry, {
        process_id: `${family}:${row.account_id}`,
        tenant_id: row.tenant_id,
        tenant_name: row.tenant_name,
        account_id: row.account_id,
        account_label: label,
        provider: row.provider,
        status,
        classification: status === 'stale' ? 'stale' : entry.classification,
        counts: { total: toNumber(row.email_count), email_messages: toNumber(row.email_count) },
        last_activity_at: toIso(row.latest_sync_finished_at ?? row.latest_email_at),
        oldest_pending_at: null,
        stale_reason: expiredLease ? 'Integration account processing lease is expired' : null,
        last_error_message_safe:
          safeMessage(row.latest_sync_error) ?? safeMessage(row.last_heartbeat_error),
        source_statuses: {
          registry: entry.classification,
          db: latestSyncStatus,
          runtime: heartbeatDisabled ? 'disabled' : undefined,
        },
      })
      return { ...item, latest_email_at: toIso(row.latest_email_at) }
    })
  }

  private buildPipelineItems(rows: PipelineRow[]): ProcessOverviewItem[] {
    return rows.map((row) => {
      const family = this.familyForPipelineLane(row.lane)
      const label = row.lane ? `Pipeline ${row.lane}` : 'Pipeline run'
      return this.buildLedgerItem(family, label, row)
    })
  }

  private buildEmailLaneItems(rows: EmailLaneStatusRow[]): ProcessOverviewItem[] {
    return rows.map((row) => {
      const entry = this.entry(row.family)
      const normalizedStatus = normalizeLedgerStatus(row.status)
      const count = toNumber(row.count)
      const staleCount = toNumber(row.stale_count)
      const status: ProcessStatus = staleCount > 0 ? 'stale' : normalizedStatus
      const rawStatus = String(row.status ?? 'unknown')

      return this.itemFromEntry(entry, {
        process_id: `${row.family}:${row.tenant_id}:email_message:${rawStatus}`,
        label: `${row.label} ${this.humanizeKey(rawStatus)}`,
        tenant_id: row.tenant_id,
        tenant_name: row.tenant_name,
        status,
        classification: staleCount > 0 ? 'stale' : entry.classification,
        counts: {
          total: count,
          [normalizedStatus]: count,
          ...(staleCount > 0 ? { stale: staleCount } : {}),
        },
        last_activity_at: toIso(row.last_activity_at),
        oldest_pending_at: toIso(row.oldest_stale_at ?? row.oldest_pending_at),
        stale_reason:
          staleCount > 0
            ? `${staleCount} email_message rows are processing with expired or missing leases`
            : null,
        last_error_message_safe: safeMessage(row.last_error_message_safe),
        source_statuses: {
          registry: entry.classification,
          db: status,
        },
      })
    })
  }

  private buildLedgerItems(
    family: string,
    label: string,
    rows: DbStatusRow[]
  ): ProcessOverviewItem[] {
    return rows.map((row) => this.buildLedgerItem(family, label, row))
  }

  private buildAssetJobItems(rows: AssetJobStatusRow[]): ProcessOverviewItem[] {
    return rows.map((row) =>
      this.buildLedgerItem(
        'asset.processing',
        `Asset ${this.humanizeKey(row.job_type ?? 'job')}`,
        row,
        row.job_type ?? 'unknown'
      )
    )
  }

  private buildLedgerItem(
    family: string,
    label: string,
    row: DbStatusRow,
    idPart?: string
  ): ProcessOverviewItem {
    const entry = this.entry(family) ?? this.entry('runtime.core')
    const status = normalizeLedgerStatus(row.status)
    const stale =
      status === 'running' &&
      row.last_activity_at &&
      Date.now() - new Date(row.last_activity_at).getTime() > ACTIVE_STALE_MS
    const processIdStatus = String(row.status ?? 'unknown')
    const processId = idPart
      ? `${family}:${row.tenant_id}:${idPart}:${processIdStatus}`
      : `${family}:${row.tenant_id}:${processIdStatus}`

    return this.itemFromEntry(entry, {
      process_id: processId,
      label,
      tenant_id: row.tenant_id,
      tenant_name: row.tenant_name,
      status: stale ? 'stale' : status,
      classification: stale ? 'stale' : entry.classification,
      counts: {
        total: toNumber(row.count),
        [status]: toNumber(row.count),
      },
      last_activity_at: toIso(row.last_activity_at),
      oldest_pending_at: toIso(row.oldest_pending_at),
      stale_reason: stale ? 'Durable ledger row is running but has no recent activity' : null,
      last_error_message_safe: safeMessage(row.last_error_message_safe),
      source_statuses: {
        registry: entry.classification,
        db: stale ? 'stale' : status,
      },
    })
  }

  private humanizeKey(value: string): string {
    const title = value
      .replace(/[_-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/\b\w/g, (letter) => letter.toUpperCase())

    return title.replace(/\bOcr\b/g, 'OCR').replace(/\bPdf\b/g, 'PDF')
  }

  private itemFromEntry(
    entry: ProcessRegistryEntry,
    overrides: Partial<ProcessOverviewItem> & {
      process_id: string
      status: ProcessStatus
      counts: ProcessCounts
    }
  ): ProcessOverviewItem {
    const laneContract = getHeartbeatLaneContractByFamily(entry.id)

    return {
      process_id: overrides.process_id,
      family: entry.id,
      label: overrides.label ?? entry.label,
      scope: entry.scope,
      tenant_id: overrides.tenant_id ?? null,
      tenant_name: overrides.tenant_name ?? null,
      account_id: overrides.account_id ?? null,
      account_label: overrides.account_label ?? null,
      provider: overrides.provider ?? null,
      status: overrides.status,
      classification: overrides.classification ?? entry.classification,
      source_statuses: overrides.source_statuses ?? { registry: entry.classification },
      counts: overrides.counts,
      last_activity_at: overrides.last_activity_at ?? null,
      oldest_pending_at: overrides.oldest_pending_at ?? null,
      stale_reason: overrides.stale_reason ?? null,
      last_error_class: overrides.last_error_class ?? null,
      last_error_message_safe: safeMessage(overrides.last_error_message_safe),
      owner: ownerFromEntry(entry),
      visibility: visibilityFromEntry(entry),
      detail_links: {
        api: entry.apiSurfaces,
        ui: entry.uiSurfaces,
      },
      recovery: {
        lane_id: laneContract?.id ?? null,
        dry_run_available: Boolean(laneContract?.dryRunActions.length),
        dry_run_actions: laneContract?.dryRunActions ?? [],
        expired_lease_recovery: laneContract?.expiredLeaseRecovery ?? null,
        lease_table: laneContract?.leaseTable ?? null,
        lease_owner_field: laneContract?.leaseOwnerField ?? null,
        lease_until_field: laneContract?.leaseUntilField ?? null,
        contract_notes: laneContract?.notes ?? null,
      },
      future_actions: entry.futureActions,
    }
  }

  private mergeQueueCounts(
    queueNames: string[],
    queueSnapshots: Map<string, QueueSnapshot>
  ): ProcessCounts {
    return queueNames.reduce((acc, queueName) => {
      const counts = queueSnapshots.get(queueName)?.counts ?? {}
      for (const [key, value] of Object.entries(counts)) {
        acc[key] = toNumber(acc[key]) + toNumber(value)
      }
      return acc
    }, {} as ProcessCounts)
  }

  private statusFromHeartbeat(heartbeat: HeartbeatRow | null): ProcessStatus {
    if (!heartbeat) return 'unknown'
    const latestAt = toIso(heartbeat.finished_at ?? heartbeat.created_at)
    if (!latestAt) return 'unknown'
    if (Date.now() - new Date(latestAt).getTime() > HEARTBEAT_STALE_MS) return 'stale'
    return normalizeLedgerStatus(heartbeat.status)
  }

  private runtimeForRegistryEntry(
    entryId: string,
    runtimeInstances: RuntimeInstanceRow[]
  ): RuntimeInstanceRow | null {
    if (entryId === 'runtime.core') {
      return runtimeInstances.find((runtime) => runtime.runtime_role === 'core_api') ?? null
    }
    if (entryId === 'runtime.worker') {
      return runtimeInstances.find((runtime) => runtime.runtime_role === 'core_worker') ?? null
    }
    return null
  }

  private statusFromRuntimeInstance(runtime: RuntimeInstanceRow): ProcessStatus {
    const status = normalizeLedgerStatus(runtime.status)
    const lastSeenAt = toIso(runtime.last_seen_at)
    if (!lastSeenAt) return 'unknown'
    if (
      runtime.status === 'running' &&
      Date.now() - new Date(lastSeenAt).getTime() > RUNTIME_INSTANCE_STALE_MS
    ) {
      return 'stale'
    }
    if (runtime.status === 'error') return 'failed'
    if (runtime.status === 'stopped') return 'disabled'
    return status
  }

  private familyForPipelineLane(lane: string | null): string {
    switch (lane) {
      case 'connector.fetch':
        return 'heartbeat.connector_fetch'
      case 'email.spam_scan':
        return 'heartbeat.email_spam_scan'
      case 'email.gate':
        return 'heartbeat.email_gate'
      case 'email.enrich':
        return 'heartbeat.email_enrich'
      case 'feed.materialize':
        return 'heartbeat.feed_materialize'
      case 'asset.extract':
        return 'heartbeat.asset_extract'
      case 'object.enrich':
        return 'heartbeat.object_enrich'
      case 'activity.aggregate':
        return 'heartbeat.activity_aggregate'
      case 'automation.schedule_dispatch':
        return 'heartbeat.automation_schedule_dispatch'
      case 'task_tool.mutation_repair':
        return 'heartbeat.task_tool_mutation_repair'
      case 'ai_employee.runtime_reentry':
        return 'heartbeat.ai_employee_runtime_reentry'
      default:
        return 'runtime.core'
    }
  }

  private applyFilters(
    items: ProcessOverviewItem[],
    options: ProcessOverviewOptions
  ): ProcessOverviewItem[] {
    return items
      .filter((item) => options.includeLegacy || !item.visibility.hiddenByDefault)
      .filter((item) => !options.family || item.family === options.family)
      .filter((item) => !options.classification || item.classification === options.classification)
      .filter((item) => !options.status || item.status === options.status)
      .sort((a, b) => {
        const statusOrder: ProcessStatus[] = [
          'stale',
          'failed',
          'blocked',
          'running',
          'waiting',
          'partial',
          'unknown',
          'paused',
          'disabled',
          'healthy',
          'completed',
          'legacy',
        ]
        const statusDiff = statusOrder.indexOf(a.status) - statusOrder.indexOf(b.status)
        if (statusDiff !== 0) return statusDiff
        return a.label.localeCompare(b.label)
      })
  }

  private buildSummary(items: ProcessOverviewItem[]): ProcessOverviewSummary {
    const byStatus = emptyCounts()
    const byClassification = emptyClassificationCounts()

    for (const item of items) {
      byStatus[item.status] += 1
      byClassification[item.classification] += 1
    }

    return {
      total: items.length,
      by_status: byStatus,
      by_classification: byClassification,
      stale_count: byStatus.stale,
      failed_count: byStatus.failed,
      blocked_count: byStatus.blocked,
      running_count: byStatus.running,
      waiting_count: byStatus.waiting,
    }
  }

  private buildSourceFreshness(
    generatedAt: string,
    queueSnapshots: Map<string, QueueSnapshot>,
    heartbeat: HeartbeatRow | null,
    runtimeInstances: RuntimeInstanceRow[]
  ): ProcessSourceFreshness {
    const latestCore = runtimeInstances.find((runtime) => runtime.runtime_role === 'core_api')
    const latestWorker = runtimeInstances.find((runtime) => runtime.runtime_role === 'core_worker')

    return {
      generated_at: generatedAt,
      db: {
        ok: true,
        latest_heartbeat_tick_at: toIso(heartbeat?.finished_at ?? heartbeat?.created_at),
        runtime_instances: runtimeInstances.length,
        latest_worker_seen_at: toIso(latestWorker?.last_seen_at),
        latest_core_seen_at: toIso(latestCore?.last_seen_at),
      },
      redis: {
        ok: Array.from(queueSnapshots.values()).every((snapshot) => snapshot.ok),
        queues_checked: queueSnapshots.size,
      },
      registry: {
        entries: this.registry.length,
      },
    }
  }

  private entry(id: string): ProcessRegistryEntry {
    return (
      this.registry.find((entry) => entry.id === id) ??
      this.registry.find((entry) => entry.id === 'runtime.core')!
    )
  }
}

export const processOverviewService = new ProcessOverviewService()
