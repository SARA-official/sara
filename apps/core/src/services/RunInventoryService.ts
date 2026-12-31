import * as agentSessionRepository from '../db/repositories/agentSession'
import { runInventoryCutoffCtes } from '../db/repositories/emailMessage'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { RuntimeProfileResolver } from '../ai-runtime/profiles'
import {
  AI_WORKLOAD_CATALOG,
  AI_WORKLOAD_CATALOG_VERSION,
  AI_WORKLOAD_RESERVATIONS,
} from '../ai-runtime/workloads/catalog'
import { buildAIWorkloadSettingsProjection } from '../ai-runtime/workloads/settingsProjection'
import { HEARTBEAT_EXPECTED_LANES, PREPARED_ADVANCE_WORK_LANES } from '../heartbeat/types'
import { getHeartbeatLaneContracts } from '../heartbeat/laneContracts'
import {
  getPreparationLaneDefinitions,
  getPreparationRuntimeAdapter,
} from './prepared-work/PreparationLaneRegistry'
import { HEARTBEAT_WORKER_QUEUE_KEYS } from '../workers/queueSelection'
import { parseBackgroundProcessingCutoff } from '../workers/processingCutoff'
import { preparedPolicyCheckpointAfterCutoff } from './prepared-work/PreparedWorkAdmissionService'
import { preparedContactOverviewAfterCutoff } from './prepared-work/PreparedContactOverviewRefresh'
import { objectEnrichSourceArrivedAfter } from './prepared-metadata/PreparedObjectMetadataService'
import { getCapturedRuntimeEnvironmentIfPresent } from '../config/runtimeEnvironment'
import { getPipelineMonitoringView, type PipelineMonitoringView } from '../processes/pipelineMonitoring'
import { DEMO_NON_HEARTBEAT_QUEUE_KEYS } from '../workers/WorkerRuntimeOwnership'
import { readJevOutageState } from './JevOutageState'
import { SETUP_SESSION_STATUS_SQL } from './CompanySetupService'

/**
 * Run inventory: one row per AI run type / background process SARA knows, with three separate
 * layers per row (owner audit T004: "konfigurierten Wert, Resolver-Ergebnis, beobachteten
 * Runtime-Wert" must not be merged into one green light):
 *
 * - CONFIGURED: what the code registry and the stored gate say.
 * - RENDERED: what the running worker recorded about itself in `runtime_instance_heartbeat`
 *   (its parsed queue keys, heartbeat lanes and prepared work lanes) and what its latest tick
 *   reported per lane. Never read from environment variables of this API process.
 * - OBSERVED: rows that finished, from the job / run / attempt tables. Never from start logs and
 *   never from BullMQ lifetime counters.
 *
 * The list of rows comes from the registries in code, so a new workload, lane, prepared lane or
 * worker queue appears without touching this file. Anything that is measured but in no registry is
 * listed too, marked `in_registry: false`. Read-only: this service changes nothing.
 */

export type RunInventoryKind =
  | 'agent_run'
  | 'ai_workload'
  | 'heartbeat_lane'
  | 'scheduled_job'
  | 'prepared_lane'
  | 'queue_worker'
  | 'tool_run'
  | 'automation'

export type RunInventoryVerdict = 'active' | 'waiting' | 'not_running' | 'off' | 'unknown'

/** Machine-readable reason; the web page owns the wording. `detail` carries the measured value. */
export interface RunInventoryReason {
  code:
    | 'queue_not_rendered'
    | 'lane_gate_off'
    | 'lane_skipped'
    | 'parent_lane_off'
    | 'work_lane_not_selected'
    | 'tenant_not_allowlisted'
    | 'reserved_disabled'
    | 'declared_only'
    | 'no_enabled_record'
    | 'backlog_not_draining'
    | 'backlog_never_started'
    | 'only_failures'
    | 'no_run_in_window'
    | 'never_ran'
    | 'no_work_found'
    | 'worker_not_seen'
    | 'tick_stale'
    | 'no_ledger'
    | 'accounted_under_runtime_key'
    | 'measurement_running'
    | 'probe_failed'
    | 'not_in_registry'
    | 'extra_env_gate'
    | 'stale_running_rows'
    /** Jobs parked because the tenant's AI budget is spent; detail = "<count> · <ISO resume time>". */
    | 'waiting_for_budget'
    /** Waiting jobs whose source arrived before the Demo processing cutoff; detail = the count. */
    | 'blocked_by_cutoff'
    /** Extraction jobs waiting for their mail's segments; detail = the count. */
    | 'waiting_for_source'
    /** Jobs waiting because the provider refused the stored key; detail = the count. */
    | 'waiting_for_provider_key'
  detail: string | null
}

export interface RunInventoryBreakdownRow {
  key: string
  status: string | null
  count: number
  count_24h: number | null
  count_7d: number | null
  last_at: string | null
  oldest_at: string | null
  /** Monitoring projection only; the source ledger is retained unchanged. */
  skip_reason?: string | null
  source_status?: string | null
}

export interface RunInventoryEntry {
  id: string
  kind: RunInventoryKind
  key: string
  /** English fallback from the registry; the page translates known keys. */
  label: string
  description: string | null
  parent_key: string | null
  in_registry: boolean
  defined_in: string | null
  trigger: {
    kind: 'heartbeat' | 'event' | 'request' | 'tool' | 'schedule' | 'manual' | null
    detail: string | null
  }
  executor: {
    queue: string | null
    workload: string | null
    provider: string | null
    model: string | null
    requires_ai: boolean | null
  }
  configured: { value: boolean | null; source: string | null; detail: string | null }
  rendered: { value: boolean | null; source: string | null; detail: string | null }
  observed: {
    measured: boolean
    source: string | null
    scope: 'tenant' | 'worker' | null
    window_days: number | null
    last_success_at: string | null
    last_failure_at: string | null
    last_activity_at: string | null
    count_24h: number | null
    count_7d: number | null
    failed_24h: number | null
    failed_7d: number | null
    pending: number | null
    never_started: number | null
    /** Retained obsolete source rows excluded from pending, including stale in-progress rows. */
    stale_in_progress: number | null
    oldest_pending_at: string | null
    /** Source-time eligibility only, not proof of current policy/registry admission. Raw counts stay above. */
    source_cutoff?: {
      cutoff_utc: string
      eligible_pending: number
      fenced_pending: number
      unknown_pending: number
      oldest_eligible_pending_at: string | null
    }
  }
  cost: {
    amount_micros_24h: number | null
    amount_micros_7d: number | null
    currency: 'USD' | null
    quality: 'estimated' | 'partial' | 'unknown'
  }
  verdict: RunInventoryVerdict
  reasons: RunInventoryReason[]
  output: { state: 'route' | 'none' | 'unknown'; route: string | null }
  control: {
    scope: 'owner' | 'platform' | 'worker_env' | 'code' | 'none' | 'unknown'
    where: string | null
  }
  breakdown: RunInventoryBreakdownRow[]
}

export interface RunInventoryProbe {
  source: string
  ok: boolean
  ms: number | null
  measured_at: string | null
  cached: boolean
  pending: boolean
}

export interface RunInventoryResponse {
  generated_at: string
  monitoring: PipelineMonitoringView
  jev?: Awaited<ReturnType<typeof readJevOutageState>> | null
  catalog_version: string
  worker: {
    seen: boolean
    process_name: string | null
    status: string | null
    started_at: string | null
    last_seen_at: string | null
    build_commit: string | null
    runtime_environment: string | null
    settings_updated_at: string | null
    queue_keys: string[] | null
    heartbeat_lanes: string[] | null
    prepared_work_lanes: string[] | null
    prepared_work_tenant_allowed: boolean | null
    heartbeat_interval_seconds: number | null
    heartbeat_enabled: boolean | null
    background_processing_cutoff_utc: string | null
  }
  entries: RunInventoryEntry[]
  counts: { total: number; by_verdict: Record<RunInventoryVerdict, number> }
  probes: RunInventoryProbe[]
}

type Obs = RunInventoryEntry['observed']

const EMPTY_OBS: Obs = {
  measured: false,
  source: null,
  scope: null,
  window_days: null,
  last_success_at: null,
  last_failure_at: null,
  last_activity_at: null,
  count_24h: null,
  count_7d: null,
  failed_24h: null,
  failed_7d: null,
  pending: null,
  never_started: null,
  stale_in_progress: null,
  oldest_pending_at: null,
}

const UNKNOWN_COST: RunInventoryEntry['cost'] = {
  amount_micros_24h: null,
  amount_micros_7d: null,
  currency: null,
  quality: 'unknown',
}

/** Statuses of a row that someone has started; old ones are leftovers rather than a backlog. */
const IN_PROGRESS_STATUSES = new Set([
  'running',
  'planning',
  'waiting_for_background',
  'waiting_for_user',
  'needs_input',
])

const WORKER_FRESH_MS = 2 * 60 * 1000
const TICK_FRESH_MS = 10 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

function toIso(value: unknown): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(String(value))
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function toInt(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) ? value.map((item) => String(item)) : null
}

function maxIso(...values: Array<string | null | undefined>): string | null {
  const present = values.filter((value): value is string => Boolean(value)).sort()
  return present.length > 0 ? present[present.length - 1] : null
}

function minIso(...values: Array<string | null | undefined>): string | null {
  const present = values.filter((value): value is string => Boolean(value)).sort()
  return present.length > 0 ? present[0] : null
}

function olderThan(iso: string | null, ms: number): boolean {
  return !iso || Date.now() - new Date(iso).getTime() > ms
}

// ---------------------------------------------------------------------------------------------
// Probe cache. Activity is aggregated, so a short cache keeps a page reload from re-reading it.
// The one expensive probe (`prepared_job`, no index on lane/status/time; measured 8-16 s on the
// Demo database) runs single-flight in the background: a request waits a few seconds for it and
// otherwise reports the prepared rows as "measurement running" instead of blocking the page.
// ---------------------------------------------------------------------------------------------

interface CacheSlot<T> {
  value: T | null
  measuredAt: number | null
  ms: number | null
  ok: boolean
  inflight: Promise<void> | null
}

/** Frozen, measured once on 2026-12-10: rows in ai_knowledge_record (101,142 current); newest row 2026-10-16. Not re-read. */
const LEARNER_FROZEN_RECORD_COUNT = 121_236
const LEARNER_LAST_RECORD_AT = '2026-10-16T00:00:00.000Z'

const probeCache = new Map<string, CacheSlot<unknown>>()

async function cachedProbe<T>(
  key: string,
  ttlMs: number,
  waitBudgetMs: number | null,
  read: () => Promise<T>
): Promise<{ value: T | null; probe: Omit<RunInventoryProbe, 'source'> }> {
  let slot = probeCache.get(key) as CacheSlot<T> | undefined
  if (!slot) {
    slot = { value: null, measuredAt: null, ms: null, ok: true, inflight: null }
    probeCache.set(key, slot as CacheSlot<unknown>)
  }
  const current = slot
  const fresh = current.measuredAt !== null && Date.now() - current.measuredAt < ttlMs
  if (!fresh && !current.inflight) {
    const startedAt = Date.now()
    current.inflight = read()
      .then((value) => {
        current.value = value
        current.ok = true
      })
      .catch(() => {
        current.ok = false
      })
      .finally(() => {
        current.measuredAt = Date.now()
        current.ms = Date.now() - startedAt
        current.inflight = null
      })
  }
  const hadValue = current.measuredAt !== null
  // Cheap probes always answer fresh; the slow one serves its last value while it re-measures.
  if (current.inflight && (waitBudgetMs === null || !hadValue || !current.ok)) {
    if (waitBudgetMs === null) {
      await current.inflight
    } else {
      await Promise.race([
        current.inflight,
        new Promise<void>((resolve) => setTimeout(resolve, waitBudgetMs)),
      ])
    }
  }
  return {
    value: current.ok ? current.value : null,
    probe: {
      ok: current.ok && current.measuredAt !== null,
      ms: current.ms,
      measured_at: current.measuredAt ? new Date(current.measuredAt).toISOString() : null,
      cached: fresh,
      pending: current.measuredAt === null,
    },
  }
}

// ---------------------------------------------------------------------------------------------
// Hand-maintained facts. Each is a statement about code or product that no registry carries; every
// key that is missing here is reported as "unknown", never as "none".
// ---------------------------------------------------------------------------------------------

/** Where the result of a run becomes visible to the owner. `null` = verified: no surface. */
const OUTPUT_ROUTES: Record<string, string | null> = {
  'heartbeat_lane:connector.fetch': '/settings/integrations',
  'heartbeat_lane:email.gate': '/operations/email-gate',
  'heartbeat_lane:feed.materialize': '/feed',
  'heartbeat_lane:artifact.render': '/chat',
  'heartbeat_lane:ai_employee.runtime_reentry': '/tasks',
  'heartbeat_lane:contacts.waiting_assessor': '/contacts',
  'scheduled_job:contacts.waiting_assessor': '/contacts',
  'scheduled_job:ai_employee.runtime_reentry': '/tasks',
  'scheduled_job:automation.schedule_dispatch': '/automations',
  'scheduled_job:work_capture.purge': null,
  'scheduled_job:contacts.purge': null,
  'scheduled_job:tool_broker.result_retention': null,
  'scheduled_job:integration.sync_run_reaper': null,
  'scheduled_job:ai_budget.reservation_expiry': null,
  'prepared_lane:prepared.object_wiki': '/contacts',
  'queue_worker:learner': '/companies',
  'queue_worker:ai_employee': '/tasks',
  'queue_worker:evidence_research': '/chat',
  'queue_worker:workflow': '/automations',
  'queue_worker:communication_rebuild': '/operations/communication',
  'agent_run:company.setup': '/companies',
  'agent_run:agent_session.chat': '/chat',
  'agent_run:agent_session.manual': '/tasks',
  'agent_run:agent_session.heartbeat': '/tasks',
  'tool_run:evidence_research': '/chat',
  'automation:automations.saved': '/automations',
  'ai_workload:work.capture_triage': '/work',
  'ai_workload:chat.primary': '/chat',
  'ai_workload:chat.title': '/chat',
}

const PLATFORM_RUNTIME_PAGE = '/admin/runtime'

/** Lanes that need a second flag of their own on the worker besides the lane gate. */
const EXTRA_ENV_GATES: Record<string, string> = {
  'contacts.waiting_assessor': 'HEARTBEAT_CONTACTS_WAITING_ASSESSOR_ENABLED',
  'contacts.purge': 'HEARTBEAT_CONTACT_RETENTION_ENABLED',
  'outbound.send_drain': 'HEARTBEAT_OUTBOUND_DRAIN_ENABLED',
  'asset.extract': 'HEARTBEAT_ASSET_EXTRACT_ENABLED',
  'activity.aggregate': 'HEARTBEAT_ACTIVITY_AGGREGATE_ENABLED',
  'object.enrich': 'HEARTBEAT_OBJECT_ENRICH_ENABLED',
  'memory.firewall': 'HEARTBEAT_MEMORY_FIREWALL_ENABLED',
}

/** Worker queue key -> the heartbeat lane it serves (workers/index.ts registration block). */
const QUEUE_KEY_LANE: Record<string, string> = {
  connector: 'connector.fetch',
  spam: 'email.spam_scan',
  gate: 'email.gate',
  enrich: 'email.enrich',
  feed: 'feed.materialize',
  asset_extract: 'asset.extract',
  activity_aggregate: 'activity.aggregate',
  object_enrich: 'object.enrich',
  prepared_advance: 'prepared.advance',
  memory_firewall: 'memory.firewall',
  artifact_render: 'artifact.render',
}

interface LedgerSpec {
  source: string
  table: string
  archive?: string
  done: string
  created: string
  success: string[]
  failure: string[]
  pending: string[]
  /** Bound the read to recently created rows; `null` reads the tenant's whole ledger. */
  windowDays: number | null
  group?: string
}

/**
 * Tenant ledgers whose rows finish. Columns checked against database/schema-v1/schema.sql. Tables
 * named asset_* are left out on purpose (their row-security reads are slow at the moment).
 */
const LEDGERS = {
  knowledge_job: {
    source: 'ai_knowledge_job',
    table: 'ai_knowledge_job',
    archive: 'ai_knowledge_job_archive',
    done: 'finished_at',
    created: 'created_at',
    // The ledger also carries the "Audio → Präsentation" jobs (`job_type = 'audio_presentation'`,
    // group `asset`), which end as `done` or `partial` and move through three working states.
    success: ['completed', 'done', 'partial'],
    failure: ['failed'],
    pending: ['pending', 'queued', 'running', 'transcribing', 'outlining', 'rendering'],
    windowDays: null,
    group: 'entity_type',
  },
  workplanner_run: {
    source: 'workplanner_run',
    table: 'workplanner_run',
    done: 'completed_at',
    created: 'created_at',
    success: ['completed', 'partial'],
    failure: ['failed', 'timed_out'],
    pending: ['queued', 'planning', 'running', 'waiting_for_background'],
    windowDays: 30,
  },
  evidence_research_run: {
    source: 'evidence_research_run',
    table: 'evidence_research_run',
    done: 'completed_at',
    created: 'created_at',
    success: ['completed', 'completed_with_warnings'],
    failure: ['failed'],
    pending: ['queued', 'running', 'waiting_for_user'],
    windowDays: null,
  },
  communication_rebuild_job: {
    source: 'communication_rebuild_job',
    table: 'communication_rebuild_job',
    done: 'finished_at',
    created: 'created_at',
    success: ['completed'],
    failure: ['failed'],
    pending: ['pending', 'queued', 'running'],
    windowDays: null,
  },
  automation_run: {
    source: 'automation_run',
    table: 'automation_run',
    done: 'finished_at',
    created: 'started_at',
    success: ['success', 'partial'],
    failure: ['failed', 'blocked'],
    pending: ['queued', 'running'],
    windowDays: null,
  },
  agent_runs: {
    source: 'agent_runs',
    table: 'agent_runs',
    done: 'updated_at',
    created: 'created_at',
    success: ['completed'],
    failure: ['failed'],
    pending: ['pending', 'running', 'needs_input'],
    windowDays: null,
    group: 'run_type',
  },
  memory_firewall_job: {
    source: 'memory_firewall_job',
    table: 'memory_firewall_job',
    done: 'completed_at',
    created: 'created_at',
    success: ['completed'],
    failure: ['failed', 'permanent_error'],
    pending: ['pending', 'retry_scheduled', 'running'],
    windowDays: null,
  },
  object_enrichment_job: {
    source: 'object_enrichment_job',
    table: 'object_enrichment_job',
    done: 'completed_at',
    created: 'created_at',
    success: ['completed'],
    failure: ['failed', 'permanent_error'],
    pending: ['pending', 'running'],
    windowDays: null,
  },
  hat_discovery_run: {
    source: 'hat_discovery_run',
    table: 'hat_discovery_run',
    done: 'finished_at',
    created: 'created_at',
    success: ['success', 'partial'],
    failure: ['failed'],
    pending: ['queued', 'running'],
    windowDays: null,
  },
  hat_mail_suggestion_run: {
    source: 'hat_mail_suggestion_run',
    table: 'hat_mail_suggestion_run',
    done: 'finished_at',
    created: 'created_at',
    success: ['success', 'partial'],
    failure: ['failed'],
    pending: ['queued', 'running'],
    windowDays: null,
  },
  tool_broker_run: {
    source: 'tool_broker_run',
    table: 'tool_broker_run',
    done: 'completed_at',
    created: 'created_at',
    success: ['completed', 'partial'],
    failure: ['failed', 'timed_out'],
    pending: ['queued', 'planning', 'running', 'waiting_for_background'],
    windowDays: 30,
    group: 'capability_id',
  },
} satisfies Record<string, LedgerSpec>

type LedgerKey = keyof typeof LEDGERS

interface LedgerRow {
  group_key: string | null
  status: string | null
  n: number
  n24: number
  n7: number
  last_done_at: string | null
  oldest_created_at: string | null
  newest_created_at: string | null
  skip_reason?: string | null
  source_status?: string | null
  /** Lifecycle-aware queries classify individual rows before grouping. */
  lifecycle_classified?: boolean
}

const PREPARED_SPEC = {
  success: ['completed'],
  failure: ['permanent_error'],
  pending: ['pending', 'retry_scheduled', 'running'],
}

interface PreparedRow extends LedgerRow {
  cutoff_eligible: number
  cutoff_fenced: number
  cutoff_unknown: number
  cutoff_oldest_eligible: string | null
  lane: string
  variant: string | null
  never_started: number
  /** Waiting rows parked by a budget refusal (finding F38), and the earliest time they resume. */
  waiting_budget: number
  waiting_budget_until: string | null
  /** Waiting for the mail's clean-body segments (F50) / for a provider key to work again (F49). */
  waiting_source: number
  waiting_provider_key: number
}

interface LaneTickRow {
  lane: string
  ran_7d: number
  ran_24h: number
  skipped_7d: number
  claimed_7d: number
  claimed_24h: number
  errors_24h: number
  errors_7d: number
  last_ran_at: string | null
  last_claimed_at: string | null
  last_error_at: string | null
  last_skip_reason: string | null
}

interface WorkloadRow {
  workload: string
  runtime_key: string | null
  n24: number
  n7: number
  n30: number
  ok24: number
  ok7: number
  failed24: number
  failed7: number
  last_ok_at: string | null
  last_fail_at: string | null
  micros24: number | null
  micros7: number | null
  uncosted7: number
}

function obsFromLedger(
  rows: LedgerRow[] | null,
  spec: Pick<LedgerSpec, 'success' | 'failure' | 'pending'> & {
    source: string
    windowDays: number | null
  }
): Obs {
  if (!rows) return { ...EMPTY_OBS, source: spec.source }
  const inSet = (set: string[]) => rows.filter((row) => set.includes(row.status ?? ''))
  const success = inSet(spec.success)
  const failure = inSet(spec.failure)
  const isStale = (row: LedgerRow) => !row.lifecycle_classified &&
    IN_PROGRESS_STATUSES.has(row.status ?? '') && olderThan(row.newest_created_at, 7 * DAY_MS)
  const pending = inSet(spec.pending).filter((row) => !isStale(row))
  const stale = [...inSet(spec.pending).filter(isStale),
    ...rows.filter((row) => row.status === 'skipped' && row.skip_reason && row.skip_reason !== 'test_origin')]
  const lastSuccess = maxIso(...success.map((row) => row.last_done_at))
  const lastFailure = maxIso(...failure.map((row) => row.last_done_at ?? row.newest_created_at))
  return {
    measured: true,
    source: spec.source,
    scope: 'tenant',
    window_days: spec.windowDays,
    last_success_at: lastSuccess,
    last_failure_at: lastFailure,
    last_activity_at: maxIso(...rows.filter((row) => row.skip_reason !== 'test_origin')
      .map((row) => row.last_done_at ?? row.newest_created_at)),
    count_24h: success.reduce((sum, row) => sum + row.n24, 0),
    count_7d: success.reduce((sum, row) => sum + row.n7, 0),
    failed_24h: failure.reduce((sum, row) => sum + row.n24, 0),
    failed_7d: failure.reduce((sum, row) => sum + row.n7, 0),
    pending: pending.reduce((sum, row) => sum + row.n, 0),
    never_started: null,
    stale_in_progress: stale.reduce((sum, row) => sum + row.n, 0),
    oldest_pending_at: minIso(...pending.map((row) => row.oldest_created_at)),
  }
}

function breakdownFromLedger(rows: LedgerRow[] | null, withGroup = false): RunInventoryBreakdownRow[] {
  return (rows ?? [])
    .map((row) => ({
      key: `${withGroup ? (row.group_key ?? '(none)') : (row.status ?? '(none)')}${
        row.skip_reason ? `:${row.source_status}:${row.skip_reason}`
          : row.source_status && row.source_status !== row.status ? `:${row.source_status}` : ''
      }`,
      status: row.status,
      count: row.n,
      count_24h: row.n24,
      count_7d: row.n7,
      last_at: row.last_done_at ?? row.newest_created_at,
      oldest_at: row.oldest_created_at,
      ...(row.source_status !== undefined ? { skip_reason: row.skip_reason ?? null, source_status: row.source_status ?? null } : {}),
    }))
    .sort((a, b) => `${a.key}:${a.status}`.localeCompare(`${b.key}:${b.status}`))
}

/**
 * The verdict in one place, so every kind is judged by the same rules:
 * off          not configured, or not on the worker and nothing is queued for it;
 * not_running  it should run and does not: not on the worker while work is queued, a backlog that
 *              nothing drains, only failures, or no finished run in the window;
 * waiting      on the worker and finishing work, with rows still queued;
 * active       a run finished in the window (or the lane reported in a fresh tick);
 * unknown      nothing measured.
 */
export function isRunInventoryOff(entry: RunInventoryEntry): boolean {
  return entry.configured.value === false || entry.reasons.some((reason) => [
    'work_lane_not_selected', 'lane_gate_off', 'queue_not_rendered',
    'tenant_not_allowlisted', 'parent_lane_off', 'reserved_disabled', 'declared_only',
  ].includes(reason.code)) || (entry.reasons.some((reason) => reason.code === 'blocked_by_cutoff') && entry.verdict === 'not_running' && (entry.observed.pending ?? 0) === 0)
}

function decide(entry: RunInventoryEntry): void {
  const { configured, rendered, observed, reasons } = entry
  const cutoff = observed.source_cutoff
  // Only proven source-time-fenced work is informational. Unknown source time cannot prove recovery.
  const pending = Math.max(0, (observed.pending ?? 0) - (cutoff?.fenced_pending ?? 0) - (cutoff?.unknown_pending ?? 0))
  const push = (code: RunInventoryReason['code'], detail: string | null = null) => {
    if (!reasons.some((reason) => reason.code === code)) reasons.push({ code, detail })
  }

  if ((observed.stale_in_progress ?? 0) > 0) {
    push('stale_running_rows', String(observed.stale_in_progress))
  }
  if (configured.value === false) {
    entry.verdict = 'off'
    return
  }
  if (rendered.value === false) {
    if (pending > 0) {
      entry.verdict = 'not_running'
      push(
        observed.never_started && observed.never_started > 0
          ? 'backlog_never_started'
          : 'backlog_not_draining',
        String(pending)
      )
    } else {
      entry.verdict = 'off'
    }
    return
  }
  if (!observed.measured) {
    entry.verdict = 'unknown'
    return
  }
  if (cutoff && pending === 0 && cutoff.unknown_pending > 0) {
    entry.verdict = 'unknown'
    return
  }
  if (cutoff && pending === 0 && cutoff.fenced_pending > 0) {
    entry.verdict = 'waiting'
    return
  }
  const successRecent = (observed.count_7d ?? 0) > 0 || !olderThan(observed.last_success_at, 7 * DAY_MS)
  if (pending > 0) {
    if (!olderThan(observed.last_success_at, DAY_MS)) {
      entry.verdict = 'waiting'
    } else {
      entry.verdict = 'not_running'
      push(
        observed.never_started && observed.never_started === pending
          ? 'backlog_never_started'
          : 'backlog_not_draining',
        String(pending)
      )
    }
    return
  }
  // Demand-driven consumers may be idle indefinitely. No queued work means there is no
  // missed completion to diagnose. Keep idle consumers waiting without claiming a recent run.
  if (
    !successRecent &&
    rendered.value === true &&
    ['event', 'request', 'manual', 'tool'].includes(entry.trigger.kind ?? '')
  ) {
    entry.verdict = 'waiting'
    push('no_work_found', '7d')
    return
  }
  if (successRecent) {
    entry.verdict = 'active'
    return
  }
  entry.verdict = 'not_running'
  if ((observed.failed_7d ?? 0) > 0) push('only_failures', String(observed.failed_7d))
  else if (observed.last_success_at || observed.last_activity_at) push('no_run_in_window', null)
  else push('never_ran', null)
}

export class RunInventoryService {
  private readonly db: Kysely<Database>

  constructor(db?: Kysely<Database>) {
    this.db = db ?? getDatabase()
  }

  // -- probes ---------------------------------------------------------------------------------

  private async readWorker(): Promise<Record<string, unknown> | null> {
    const result = await sql<Record<string, unknown>>`
      select process_name::text as process_name, status::text as status, started_at, last_seen_at,
             heartbeat_enabled, config
        from runtime_instance_heartbeat
       where runtime_role = 'core_worker'
         -- The dedicated Chat worker owns no background lanes (WorkerRuntimeOwnership).
         and process_name <> 'sara-core-worker-demo-chat'
         and (${getCapturedRuntimeEnvironmentIfPresent() ?? null}::text IS NULL OR config->>'runtime_environment'=${getCapturedRuntimeEnvironmentIfPresent() ?? null})
       order by last_seen_at desc
       limit 1
    `.execute(this.db)
    return result.rows[0] ?? null
  }

  /** Per-lane tick results of the last seven days. Worker-wide: ticks carry no tenant. */
  private async readLaneTicks(): Promise<LaneTickRow[]> {
    const result = await sql<Record<string, unknown>>`
      with bounds as (
        select now() - interval '7 days' as since_7d,
               date_trunc('hour', now() - interval '7 days', 'UTC') + interval '1 hour' as first_full_7d,
               now() - interval '24 hours' as since_24h,
               date_trunc('hour', now() - interval '24 hours', 'UTC') + interval '1 hour' as first_full_24h,
               date_trunc('hour', now(), 'UTC') as current_hour,
               now() - interval '15 minutes' as since_15m
      ), legacy_ticks as materialized (
        select l->>'lane' as lane, l->>'status' as status, l->>'claimed' as claimed,
               l->>'errors' as errors, l->>'skip_reason' as skip_reason, t.created_at
          from heartbeat_tick_health t
         cross join bounds b
         cross join lateral jsonb_array_elements(
           case when jsonb_typeof(t.lanes) = 'array' then t.lanes else '[]'::jsonb end
         ) l
         where t.created_at > b.since_7d and t.lanes_projected is null
      ), raw_ticks as (
        select lane, status, claimed, errors, created_at, true as in_7d, false as in_24h
          from heartbeat_tick_lane_v1 cross join bounds b
         where created_at > b.since_7d and created_at < b.first_full_7d
        union all
        -- This hour is already included in the seven-day rollup.
        select lane, status, claimed, errors, created_at, false, true
          from heartbeat_tick_lane_v1 cross join bounds b
         where created_at > b.since_24h and created_at < b.first_full_24h
        union all
        select lane, status, claimed, errors, created_at, true, true
          from heartbeat_tick_lane_v1 cross join bounds b
         where created_at >= b.current_hour
        union all
        select lane, status, claimed, errors, created_at, true, created_at > b.since_24h
          from legacy_ticks cross join bounds b
      ), metrics as (
        select nullif(lane_key, '') as lane,
               ran_count as ran_7d,
               case when hour >= b.first_full_24h then ran_count else 0 end as ran_24h,
               skipped_count as skipped_7d,
               claimed_sum as claimed_7d,
               case when hour >= b.first_full_24h then claimed_sum else 0 end as claimed_24h,
               case when hour >= b.first_full_24h then errors_sum else 0 end as errors_24h,
               errors_sum as errors_7d,
               last_ran_at, last_claimed_at, last_error_at
          from heartbeat_tick_lane_hourly_v1 cross join bounds b
         where hour >= b.first_full_7d and hour < b.current_hour
        union all
        select lane,
               count(*) filter (where in_7d and status = 'ran')::int,
               count(*) filter (where in_24h and status = 'ran')::int,
               count(*) filter (where in_7d and status = 'skipped')::int,
               coalesce(sum(claimed::int) filter (where in_7d), 0),
               coalesce(sum(claimed::int) filter (where in_24h), 0),
               coalesce(sum(errors::int) filter (where in_24h), 0),
               coalesce(sum(errors::int) filter (where in_7d), 0),
               max(created_at) filter (where in_7d and status = 'ran'),
               max(created_at) filter (where in_7d and claimed::int > 0),
               max(created_at) filter (where in_7d and errors::int > 0)
          from raw_ticks group by lane
      ), lane_counts as (
        select lane, sum(ran_7d)::int as ran_7d, sum(ran_24h)::int as ran_24h,
               sum(skipped_7d)::int as skipped_7d, sum(claimed_7d)::int as claimed_7d,
               sum(claimed_24h)::int as claimed_24h, sum(errors_24h)::int as errors_24h,
               sum(errors_7d)::int as errors_7d, max(last_ran_at) as last_ran_at,
               max(last_claimed_at) as last_claimed_at, max(last_error_at) as last_error_at
          from metrics group by lane
      ), recent_skip_reasons as (
        select distinct on (lane) lane, last_skip_reason
          from (
            select lane, skip_reason as last_skip_reason, created_at
              from heartbeat_tick_lane_v1 cross join bounds b
             where created_at > b.since_15m and skip_reason is not null
            union all
            select lane, skip_reason, created_at
              from legacy_ticks cross join bounds b
             where created_at > b.since_15m and skip_reason is not null
          ) recent
         order by lane, created_at desc
      )
      select counts.*, recent.last_skip_reason
        from lane_counts counts
        left join recent_skip_reasons recent on recent.lane is not distinct from counts.lane
    `.execute(this.db)
    return result.rows.map((row) => ({
      lane: String(row.lane),
      ran_7d: toInt(row.ran_7d),
      ran_24h: toInt(row.ran_24h),
      skipped_7d: toInt(row.skipped_7d),
      claimed_7d: toInt(row.claimed_7d),
      claimed_24h: toInt(row.claimed_24h),
      errors_24h: toInt(row.errors_24h),
      errors_7d: toInt(row.errors_7d),
      last_ran_at: toIso(row.last_ran_at),
      last_claimed_at: toIso(row.last_claimed_at),
      last_error_at: toIso(row.last_error_at),
      last_skip_reason: row.last_skip_reason ? String(row.last_skip_reason) : null,
    }))
  }

  private async readLatestTick(): Promise<{ at: string | null; status: string | null } | null> {
    const result = await sql<Record<string, unknown>>`
      select status::text as status, coalesce(finished_at, created_at) as at
        from heartbeat_tick_health
       order by created_at desc
       limit 1
    `.execute(this.db)
    const row = result.rows[0]
    return row ? { at: toIso(row.at), status: row.status ? String(row.status) : null } : null
  }

  /** Stored owner receipts, not proof of current mail/source admission. Provider history uses
   * the same explicit 30-day window as the workload row; no mail text or fallback model is read. */
  private async readEmailIndexRecovery(tenantId: string, userId: string): Promise<Record<string, unknown> | null> {
    const result = await sql<Record<string, unknown>>`
      with attempts as materialized (
        select a.started_at, o.http_status
          from public.ai_provider_attempt a
          join public.ai_provider_attempt_outcome o on o.tenant_id=a.tenant_id and o.attempt_id=a.id
         where a.tenant_id=${tenantId}::uuid and a.actor_user_id=${userId}::uuid
           and a.workload='email.index_classification' and a.started_at>now()-interval '30 days'
      ), last_refusal as (
        select max(started_at) as at from attempts where http_status=402
      ), prior_success as (
        select max(started_at) as at from attempts where http_status=200
          and started_at<(select at from last_refusal)
      ), outage as (
        select min(started_at) as outage_started_at, max(started_at) as outage_last_refusal_at,
               count(*)::int as outage_refusals,
               (select min(started_at) from attempts where http_status=200
                 and started_at>(select at from last_refusal)) as recovered_at
          from attempts where http_status=402
            and ((select at from prior_success) is null or started_at>(select at from prior_success))
      ), receipts as (
        select count(*) filter(where class is null)::int as unjudged,
               count(*) filter(where class is null and next_retry_at<=clock_timestamp())::int as due,
               count(*) filter(where class='noise')::int as noise,
               count(*) filter(where class='signal')::int as signal,
               min(created_at) filter(where class is null) as oldest_unjudged_at,
               max(updated_at) filter(where class is null) as latest_unjudged_at,
               min(created_at) filter(where class='noise') as oldest_noise_at,
               max(updated_at) filter(where class='noise') as latest_noise_at,
               min(created_at) filter(where class='signal') as oldest_signal_at,
               max(updated_at) filter(where class='signal') as latest_signal_at
          from public.email_index_classification
         where tenant_id=${tenantId}::uuid and user_id=${userId}::uuid
      ) select receipts.*,outage.* from receipts cross join outage
    `.execute(this.db)
    return result.rows[0] ?? null
  }

  /** Model calls per workload over 30 days, with what the accounting tables know about cost. */
  private async readWorkloads(tenantId: string): Promise<WorkloadRow[]> {
    const result = await sql<Record<string, unknown>>`
      with attempt as (
        select a.id, a.workload, a.runtime_key, a.started_at, o.terminal_status, o.ended_at
          from ai_provider_attempt a
          left join ai_provider_attempt_outcome o
            on o.attempt_id = a.id and o.tenant_id = a.tenant_id
         where a.tenant_id = ${tenantId}::uuid
           and a.started_at > now() - interval '30 days'
      ), cost as (
        select e.attempt_id,
               sum(e.amount_micros) filter (where e.event_type <> 'unknown') as micros,
               bool_or(e.event_type = 'unknown') as has_unknown
          from ai_usage_cost_event e
         where e.tenant_id = ${tenantId}::uuid
           and e.occurred_at > now() - interval '8 days'
           and e.attempt_id is not null
         group by 1
      )
      select attempt.workload::text as workload,
             min(attempt.runtime_key)::text as runtime_key,
             count(*) filter (where attempt.started_at > now() - interval '24 hours')::int as n24,
             count(*) filter (where attempt.started_at > now() - interval '7 days')::int as n7,
             count(*)::int as n30,
             count(*) filter (where attempt.terminal_status = 'succeeded'
                               and attempt.started_at > now() - interval '24 hours')::int as ok24,
             count(*) filter (where attempt.terminal_status = 'succeeded'
                               and attempt.started_at > now() - interval '7 days')::int as ok7,
             count(*) filter (where attempt.terminal_status in ('failed', 'timed_out')
                               and attempt.started_at > now() - interval '24 hours')::int as failed24,
             count(*) filter (where attempt.terminal_status in ('failed', 'timed_out')
                               and attempt.started_at > now() - interval '7 days')::int as failed7,
             max(attempt.ended_at) filter (where attempt.terminal_status = 'succeeded') as last_ok_at,
             max(coalesce(attempt.ended_at, attempt.started_at))
               filter (where attempt.terminal_status in ('failed', 'timed_out')) as last_fail_at,
             sum(cost.micros)
               filter (where attempt.started_at > now() - interval '24 hours')::bigint as micros24,
             sum(cost.micros)
               filter (where attempt.started_at > now() - interval '7 days')::bigint as micros7,
             count(*) filter (where attempt.started_at > now() - interval '7 days'
                               and (cost.attempt_id is null or cost.has_unknown
                                    or cost.micros is null))::int as uncosted7
        from attempt
        left join cost on cost.attempt_id = attempt.id
       group by 1
    `.execute(this.db)
    return result.rows.map((row) => ({
      workload: String(row.workload),
      runtime_key: row.runtime_key ? String(row.runtime_key) : null,
      n24: toInt(row.n24),
      n7: toInt(row.n7),
      n30: toInt(row.n30),
      ok24: toInt(row.ok24),
      ok7: toInt(row.ok7),
      failed24: toInt(row.failed24),
      failed7: toInt(row.failed7),
      last_ok_at: toIso(row.last_ok_at),
      last_fail_at: toIso(row.last_fail_at),
      micros24: row.micros24 == null ? null : toInt(row.micros24),
      micros7: row.micros7 == null ? null : toInt(row.micros7),
      uncosted7: toInt(row.uncosted7),
    }))
  }

  /**
   * Waiting enrichment jobs the Demo arrival fence keeps from running: the same predicate the
   * lane applies (`objectEnrichSourceArrivedAfter`), negated. Null where no cutoff is rendered
   * (App/Dev) -- nothing is fenced there.
   */
  private async readEnrichmentFencedCount(tenantId: string): Promise<number | null> {
    const config = (await this.readWorker())?.config as Record<string, unknown> | undefined
    const raw = typeof config?.background_processing_cutoff_utc === 'string' ? config.background_processing_cutoff_utc.trim() : undefined
    if (!raw) return null
    const cutoff = parseBackgroundProcessingCutoff(raw)
    const result = await sql<{ n: number }>`
      select count(*)::int as n
        from object_enrichment_job as job
        join object_ref as ref on ref.id = job.object_ref_id
       where job.tenant_id = ${tenantId}::uuid
         and job.status = 'pending'
         and not ${objectEnrichSourceArrivedAfter(cutoff)}
    `.execute(this.db)
    return toInt(result.rows[0]?.n)
  }

  private async readLedger(tenantId: string, spec: LedgerSpec): Promise<LedgerRow[]> {
    if (spec.table === 'evidence_research_run') return this.readResearchRuns(tenantId)
    // Identifiers come from the constant LEDGERS table above, never from a request.
    const done = sql.raw(spec.done)
    const created = sql.raw(spec.created)
    const columns = sql.join(
      [
        sql.raw('tenant_id'),
        sql.raw('status'),
        done,
        created,
        ...(spec.group ? [sql.raw(spec.group)] : []),
      ],
      sql`, `
    )
    const table = spec.archive
      ? sql`(select ${columns} from ${sql.raw(spec.table)}
             union all
             select ${columns} from ${sql.raw(spec.archive)}) x`
      : sql.raw(spec.table)
    const group = spec.group ? sql.raw(`${spec.group}::text`) : sql.raw('null::text')
    const window = spec.windowDays
      ? sql.raw(`and ${spec.created} > now() - interval '${Number(spec.windowDays)} days'`)
      : sql.raw('')
    const result = await sql<Record<string, unknown>>`
      select ${group} as group_key, status::text as status, count(*)::int as n,
             count(*) filter (where COALESCE(${done},${created}) > now() - interval '24 hours')::int as n24,
             count(*) filter (where COALESCE(${done},${created}) > now() - interval '7 days')::int as n7,
             max(${done}) as last_done_at,
             min(${created}) as oldest_created_at,
             max(${created}) as newest_created_at
        from ${table}
       where tenant_id = ${tenantId}::uuid ${window}
       group by 1, 2
    `.execute(this.db)
    return result.rows.map((row) => ({
      group_key: row.group_key == null ? null : String(row.group_key),
      status: row.status == null ? null : String(row.status),
      n: toInt(row.n),
      n24: toInt(row.n24),
      n7: toInt(row.n7),
      last_done_at: toIso(row.last_done_at),
      oldest_created_at: toIso(row.oldest_created_at),
      newest_created_at: toIso(row.newest_created_at),
    }))
  }

  /** A facade whose owning planner finished no longer represents owed work. Keep the receipt. */
  private async readResearchRuns(tenantId: string): Promise<LedgerRow[]> {
    const result = await sql<Record<string, unknown>>`
      with classified as (
        select research.status::text as source_status, research.created_at, research.completed_at,
               case when research.status in ('queued', 'running', 'waiting_for_user')
                      and research.execution_strategy = 'workplanner_v2'
                      and planner.status in ('partial', 'completed', 'failed', 'cancelled', 'timed_out')
                    then 'parent_terminal'
                    when research.status in ('queued', 'running')
                      and research.execution_strategy = 'legacy_inline'
                      and planner.id is null
                      and research.updated_at < now() - interval '7 days'
                    then 'stale_legacy_inline'
                    else null end::text as skip_reason
          from evidence_research_run as research
          left join workplanner_run as planner
            on planner.id = research.workplanner_run_id and planner.tenant_id = research.tenant_id
         where research.tenant_id = ${tenantId}::uuid
      )
      select null::text as group_key, source_status, skip_reason,
             case when skip_reason is not null then 'skipped' else source_status end as status,
             count(*)::int as n,
             count(*) filter (where coalesce(completed_at, created_at) > now() - interval '24 hours')::int as n24,
             count(*) filter (where coalesce(completed_at, created_at) > now() - interval '7 days')::int as n7,
             max(completed_at) as last_done_at,
             min(created_at) as oldest_created_at, max(created_at) as newest_created_at
        from classified group by source_status, skip_reason
    `.execute(this.db)
    return this.classifiedLedgerRows(result.rows)
  }

  private classifiedLedgerRows(rows: Record<string, unknown>[], lifecycleClassified = true): LedgerRow[] {
    return rows.map((row) => ({
      group_key: row.group_key == null ? null : String(row.group_key),
      status: row.status == null ? null : String(row.status),
      source_status: row.source_status == null ? null : String(row.source_status),
      skip_reason: row.skip_reason == null ? null : String(row.skip_reason),
      lifecycle_classified: lifecycleClassified,
      n: toInt(row.n), n24: toInt(row.n24), n7: toInt(row.n7),
      last_done_at: toIso(row.last_done_at),
      oldest_created_at: toIso(row.oldest_created_at), newest_created_at: toIso(row.newest_created_at),
    }))
  }

  /**
   * `prepared_job` per lane, variant (`job_version`) and status. Full historical metadata and
   * future wait reasons stay separate so the metadata read can use a covering index without JSON.
   * `prepared_job` has no finished_at: `updated_at` of a terminal row is when it finished.
   */
  private async readPreparedJobs(tenantId: string, renderedCutoff: string | null): Promise<PreparedRow[]> {
    const cutoff = renderedCutoff ? parseBackgroundProcessingCutoff(renderedCutoff) : null
    // Mirrors the positive asset recovery envelope in PreparedWorkLedgerService.recoverExpired.
    // It permits terminalizing unavailable private work; it never admits its old/hidden content.
    const assetRecoveryEligible = cutoff
      ? sql<boolean>`job.source_job_table = 'asset_processing_jobs' AND (
      EXISTS (SELECT 1 FROM public.asset_processing_jobs AS source_job
        JOIN public.asset_versions AS version ON version.id = source_job.asset_version_id
        WHERE source_job.tenant_id = job.tenant_id AND source_job.id = CASE WHEN job.source_job_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN job.source_job_id::uuid END
          AND source_job.created_at > ${cutoff})
      OR (job.created_at > ${cutoff} AND NOT EXISTS (
        SELECT 1 FROM public.asset_processing_jobs AS source_job
        JOIN public.assets AS asset ON asset.id = source_job.asset_id AND asset.tenant_id = source_job.tenant_id
        JOIN public.asset_versions AS version ON version.id = source_job.asset_version_id AND version.asset_id = asset.id
        WHERE source_job.tenant_id = job.tenant_id AND source_job.id = CASE WHEN job.source_job_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN job.source_job_id::uuid END
          AND (source_job.status IN ('pending', 'running')
            OR (source_job.status = 'failed' AND source_job.attempts < source_job.max_attempts))
          AND asset.deleted_at IS NULL AND asset.no_ai_usage IS NOT TRUE
          AND (asset.work_capture_id IS NULL OR asset.processing_authorized_at IS NOT NULL)
          AND version.deleted_at IS NULL
      ))
    )`
      : sql<boolean>`FALSE`
    const sourceException = cutoff ? sql<boolean>`(CASE
      WHEN job.source_job_table = 'asset_processing_jobs' THEN ${assetRecoveryEligible}
      WHEN job.object_ref_id IS NULL THEN CASE
        WHEN job.lane = 'prepared.refresh' AND job.job_version = 'semantic-source-policy.v1'
          THEN ${preparedPolicyCheckpointAfterCutoff(cutoff, 'job')}
        WHEN job.lane = 'prepared.refresh' AND job.job_version = 'contact-overview.v1'
          THEN ${preparedContactOverviewAfterCutoff(cutoff, 'job')}
        ELSE FALSE END
      ELSE (job.lane = 'prepared.object_wiki' AND job.created_at > ${cutoff}
        AND source_ref.id IS NOT NULL AND source_ref.deleted_at IS NULL) END) IS TRUE` : sql<boolean>`FALSE`
    const cohort = cutoff ? sql`CASE
      WHEN job.status NOT IN ('pending', 'retry_scheduled') THEN NULL
      WHEN ${sourceException} THEN 'eligible'
      WHEN source_ref.source_arrival > ${cutoff} THEN 'eligible'
      WHEN source_ref.source_arrival <= ${cutoff} THEN 'fenced'
      ELSE 'unknown' END` : sql`NULL::text`
    const cutoffCtes = cutoff
      ? runInventoryCutoffCtes(tenantId, cohort)
      : sql``
    const result = await sql<Record<string, unknown>>`
      ${cutoff ? sql`/* run_inventory_cutoff_v3 */` : sql``}
      WITH ${cutoffCtes} observed AS (
        SELECT lane::text AS lane, job_version::text AS variant, status::text AS status,
               count(*)::int AS n,
               count(*) FILTER (WHERE updated_at > now() - interval '24 hours')::int AS n24,
               count(*) FILTER (WHERE updated_at > now() - interval '7 days')::int AS n7,
               count(*) FILTER (WHERE status = 'pending' AND attempt = 0
                                 AND lease_owner IS NULL)::int AS never_started,
               max(updated_at) AS last_done_at,
               min(created_at) AS oldest_created_at,
               max(created_at) AS newest_created_at
        -- Complete history: hot + archive (card 8.27 P6). Archived rows are terminal and never
        -- waiting, so the cutoff/waiting aggregates below keep reading the hot table only.
        FROM (
          SELECT tenant_id, lane, job_version, status, updated_at, attempt, lease_owner, created_at FROM prepared_job
          UNION ALL
          SELECT tenant_id, lane, job_version, status, updated_at, attempt, lease_owner, created_at FROM prepared_job_archive
        ) AS prepared_all
        WHERE tenant_id = ${tenantId}::uuid
        GROUP BY 1, 2, 3
      ), waiting AS (
        SELECT lane::text AS lane, job_version::text AS variant, status::text AS status,
               count(*) FILTER (WHERE metrics_json->>'waiting_reason' = 'AI_BUDGET_EXHAUSTED')::int
                 AS waiting_budget,
               min(run_after) FILTER (WHERE metrics_json->>'waiting_reason' = 'AI_BUDGET_EXHAUSTED')
                 AS waiting_budget_until,
               count(*) FILTER (WHERE metrics_json->>'waiting_reason' = 'EMAIL_SOURCE_NOT_PREPARED')::int
                 AS waiting_source,
               count(*) FILTER (WHERE metrics_json->>'waiting_reason' = 'PROVIDER_KEY_ISSUE')::int
                 AS waiting_provider_key
        FROM prepared_job
        WHERE tenant_id = ${tenantId}::uuid
          AND status IN ('pending', 'retry_scheduled') AND run_after > now()
        GROUP BY 1, 2, 3
      )
      SELECT observed.*,
             ${cutoff ? sql`COALESCE(cutoff_observed.cutoff_eligible, 0)::int` : sql`0::int`} AS cutoff_eligible,
             ${cutoff ? sql`COALESCE(cutoff_observed.cutoff_fenced, 0)::int` : sql`0::int`} AS cutoff_fenced,
             ${cutoff ? sql`COALESCE(cutoff_observed.cutoff_unknown, 0)::int` : sql`0::int`} AS cutoff_unknown,
             ${cutoff ? sql`cutoff_observed.cutoff_oldest_eligible` : sql`NULL::timestamptz`} AS cutoff_oldest_eligible,
             COALESCE(waiting.waiting_budget, 0)::int AS waiting_budget,
             waiting.waiting_budget_until,
             COALESCE(waiting.waiting_source, 0)::int AS waiting_source,
             COALESCE(waiting.waiting_provider_key, 0)::int AS waiting_provider_key
      FROM observed
      ${cutoff ? sql`LEFT JOIN cutoff_observed
        ON cutoff_observed.lane IS NOT DISTINCT FROM observed.lane
        AND cutoff_observed.variant IS NOT DISTINCT FROM observed.variant
        AND cutoff_observed.status IS NOT DISTINCT FROM observed.status` : sql``}
      LEFT JOIN waiting
        ON waiting.lane IS NOT DISTINCT FROM observed.lane
        AND waiting.variant IS NOT DISTINCT FROM observed.variant
        AND waiting.status IS NOT DISTINCT FROM observed.status
    `.execute(this.db)
    return result.rows.map((row) => ({
      lane: String(row.lane),
      variant: row.variant == null ? null : String(row.variant),
      group_key: row.variant == null ? null : String(row.variant),
      status: row.status == null ? null : String(row.status),
      n: toInt(row.n),
      n24: toInt(row.n24),
      n7: toInt(row.n7),
      cutoff_eligible: toInt(row.cutoff_eligible),
      cutoff_fenced: toInt(row.cutoff_fenced),
      cutoff_unknown: toInt(row.cutoff_unknown),
      cutoff_oldest_eligible: toIso(row.cutoff_oldest_eligible),
      never_started: toInt(row.never_started),
      waiting_budget: toInt(row.waiting_budget),
      waiting_budget_until: toIso(row.waiting_budget_until),
      waiting_source: toInt(row.waiting_source),
      waiting_provider_key: toInt(row.waiting_provider_key),
      last_done_at: toIso(row.last_done_at),
      oldest_created_at: toIso(row.oldest_created_at),
      newest_created_at: toIso(row.newest_created_at),
    }))
  }

  private async readAgentSessionRuns(tenantId: string): Promise<LedgerRow[]> {
    // Cancellation is a terminal user decision, even when its receipt carries error_json.
    // Only an explicit, server-recorded origin excludes a test; unmarked historical errors stay.
    const result = await agentSessionRepository.readAgentSessionRunInventory(agentSessionRepository.agentSessionScope(tenantId, this.db))
    return this.classifiedLedgerRows(result.rows, false)
  }

  /** Resolve a draft against the same session lifecycle Company Setup itself reports. */
  private async readCompanySetupRuns(tenantId: string): Promise<LedgerRow[]> {
    const result = await sql<Record<string, unknown>>`
      with source as (
        select result.status::text as source_status, result.content_json->>'state' as content_state,
               result.created_at, result.updated_at, task.status::text as task_status,
               ${SETUP_SESSION_STATUS_SQL} as session_status
          from task_result as result
          left join task on task.id = result.task_id and task.tenant_id = result.tenant_id
         where result.tenant_id = ${tenantId}::uuid
           and result.deleted_at is null
           and result.metadata_json ->> 'schema' = 'company_setup_run.v1'
      ), classified as (
        select *, case
          when source_status = 'draft' and coalesce(content_state, '') not in ('completed', 'failed') then case
            when task_status in ('cancelled', 'failed', 'done') then 'task_terminal'
            when session_status in ('cancelled', 'failed', 'completed') then 'session_terminal'
            when session_status = 'stalled' then 'session_stalled'
            when session_status is null and updated_at < now() - interval '7 days' then 'stale_without_session'
          end end::text as skip_reason
        from source
      )
      select null::text as group_key, source_status, skip_reason,
             case when content_state = 'completed' then 'final'
                  when content_state = 'failed' then 'failed'
                  when skip_reason is not null then 'skipped'
                  else source_status end as status, count(*)::int as n,
             count(*) filter (where created_at > now() - interval '24 hours')::int as n24,
             count(*) filter (where created_at > now() - interval '7 days')::int as n7,
             max(updated_at) as last_done_at,
             min(created_at) as oldest_created_at,
             max(created_at) as newest_created_at
        from classified
       group by source_status, content_state, skip_reason
    `.execute(this.db)
    return this.classifiedLedgerRows(result.rows)
  }

  private async readSimple(
    tenantId: string
  ): Promise<{
    waiting_runs: { n: number; last_at: string | null }
    hat_research: { n: number; last_at: string | null }
    automations: { total: number; enabled: number }
  }> {
    const [waiting, hat, automations] = await Promise.all([
      sql<Record<string, unknown>>`
        select count(*)::int as n, max(assessed_at) as last_at
          from contact_waiting_assessment_run where tenant_id = ${tenantId}::uuid
      `.execute(this.db),
      sql<Record<string, unknown>>`
        select count(*)::int as n, max(created_at) as last_at
          from hat_research_stage where tenant_id = ${tenantId}::uuid
      `.execute(this.db),
      sql<Record<string, unknown>>`
        select count(*)::int as total, count(*) filter (where is_enabled)::int as enabled
          from automation where tenant_id = ${tenantId}::uuid
      `.execute(this.db),
    ])
    return {
      waiting_runs: { n: toInt(waiting.rows[0]?.n), last_at: toIso(waiting.rows[0]?.last_at) },
      hat_research: { n: toInt(hat.rows[0]?.n), last_at: toIso(hat.rows[0]?.last_at) },
      automations: {
        total: toInt(automations.rows[0]?.total),
        enabled: toInt(automations.rows[0]?.enabled),
      },
    }
  }

  // -- composition ----------------------------------------------------------------------------

  async getInventory(input: { tenantId: string; userId: string; observeOnly?: boolean }): Promise<RunInventoryResponse> {
    const { tenantId, userId } = input
    const probes: RunInventoryProbe[] = []
    const probe = async <T>(
      source: string,
      ttlMs: number,
      read: () => Promise<T>,
      waitBudgetMs: number | null = null,
      scope: 'tenant' | 'worker' = 'tenant'
    ): Promise<T | null> => {
      const sourceKey = source === 'ai_workload_projection' && input.observeOnly ? `${source}:monitor`
        : source === 'prepared_job' ? `${source}:cutoff:${renderedCutoff ?? 'none'}` : source
      const key = scope === 'tenant' ? `${tenantId}:${sourceKey}` : `worker:${sourceKey}`
      const result = await cachedProbe(key, ttlMs, waitBudgetMs, read)
      probes.push({ source, ...result.probe })
      return result.value
    }
    const ledger = (key: LedgerKey) =>
      probe(LEDGERS[key].source, 60_000, () => this.readLedger(tenantId, LEDGERS[key]))

    // The same rendered cutoff controls the source query, its cache identity and response metadata.
    const workerRow = await probe('runtime_instance_heartbeat', 15_000, () => this.readWorker(), null, 'worker')
    const renderedConfig = (workerRow?.config ?? {}) as Record<string, unknown>
    const renderedCutoff = typeof renderedConfig.background_processing_cutoff_utc === 'string'
      ? renderedConfig.background_processing_cutoff_utc.trim() || null : null
    const [
      latestTick,
      laneTicks,
      workloadRows,
      workloadModels,
      emailIndexRecovery,
      jevState,
      preparedRows,
      knowledgeJobs,
      agentSessionRuns,
      companySetupRuns,
      simple,
      workplannerRuns,
      researchRuns,
      rebuildJobs,
      automationRuns,
      agenticRuns,
      firewallJobs,
      enrichmentJobs,
      enrichmentFenced,
      hatDiscoveryRuns,
      hatMailRuns,
      toolRuns,
    ] = await Promise.all([
      probe('heartbeat_tick_health.latest', 15_000, () => this.readLatestTick(), null, 'worker'),
      probe('heartbeat_tick_health.lanes_7d', 5 * 60_000, () => this.readLaneTicks(), null, 'worker'),
      probe('ai_provider_attempt', 60_000, () => this.readWorkloads(tenantId)),
      probe('ai_workload_projection', 60_000, async () => {
        const projection = await buildAIWorkloadSettingsProjection({
          tenantId,
          userId,
          resolver: new RuntimeProfileResolver(this.db, { initializeDefaults: input.observeOnly !== true }),
        })
        return new Map(projection.workloads.map((row) => [String(row.workload), row.effective]))
      }),
      probe(`email_index_classification:${userId}`, 60_000, () => this.readEmailIndexRecovery(tenantId, userId)),
      probe(`jev_outage_state:${userId}`, 15_000, () => readJevOutageState(this.db, { tenantId, userId })),
      probe('prepared_job', 15 * 60_000, () => this.readPreparedJobs(tenantId, renderedCutoff), 4_000),
      ledger('knowledge_job'),
      probe('agent_session_run', 60_000, () => this.readAgentSessionRuns(tenantId)),
      probe('task_result.company_setup', 60_000, () => this.readCompanySetupRuns(tenantId)),
      probe('small_ledgers', 60_000, () => this.readSimple(tenantId)),
      ledger('workplanner_run'),
      ledger('evidence_research_run'),
      ledger('communication_rebuild_job'),
      ledger('automation_run'),
      ledger('agent_runs'),
      ledger('memory_firewall_job'),
      ledger('object_enrichment_job'),
      probe('object_enrichment_job.cutoff', 60_000, () => this.readEnrichmentFencedCount(tenantId)),
      ledger('hat_discovery_run'),
      ledger('hat_mail_suggestion_run'),
      ledger('tool_broker_run'),
    ])

    // -- the worker's own record of what it bound ---------------------------------------------
    const workerConfig = (workerRow?.config ?? {}) as Record<string, unknown>
    const workerLastSeen = toIso(workerRow?.last_seen_at)
    const workerSeen =
      Boolean(workerRow) &&
      String(workerRow?.status) === 'running' &&
      !olderThan(workerLastSeen, WORKER_FRESH_MS)
    const configuredQueues = stringList(workerConfig.worker_enabled_queues)
    const queueKeys = stringList(workerConfig.worker_registered_queue_keys) ?? (configuredQueues?.length ? configuredQueues : null)
    const boundLanes = workerRow?.heartbeat_enabled === false ? [] : stringList(workerConfig.heartbeat_enabled_lanes)
    const boundWorkLanes = stringList(workerConfig.heartbeat_prepared_advance_work_lanes)
    const allowlist = stringList(workerConfig.heartbeat_prepared_work_tenant_allowlist)
    const preparedTenantAllowed = !workerSeen
      ? null
      : workerConfig.heartbeat_prepared_work_allow_all_tenants === true
        ? true
        : allowlist
          ? allowlist.includes(tenantId)
          : null
    const tickFresh = Boolean(latestTick?.at) && !olderThan(latestTick?.at ?? null, TICK_FRESH_MS)
    const intervalSeconds =
      typeof workerConfig.heartbeat_interval_seconds === 'number'
        ? workerConfig.heartbeat_interval_seconds
        : null
    const laneTickByKey = new Map((laneTicks ?? []).map((row) => [row.lane, row]))

    const entries: RunInventoryEntry[] = []
    const base = (
      kind: RunInventoryKind,
      key: string,
      label: string,
      patch: Partial<RunInventoryEntry> = {}
    ): RunInventoryEntry => {
      const id = `${kind}:${key}`
      const hasRoute = Object.prototype.hasOwnProperty.call(OUTPUT_ROUTES, id)
      const route = hasRoute ? OUTPUT_ROUTES[id] : null
      const entry: RunInventoryEntry = {
        id,
        kind,
        key,
        label,
        description: null,
        parent_key: null,
        in_registry: true,
        defined_in: null,
        trigger: { kind: null, detail: null },
        executor: { queue: null, workload: null, provider: null, model: null, requires_ai: null },
        configured: { value: null, source: null, detail: null },
        rendered: { value: null, source: null, detail: null },
        observed: { ...EMPTY_OBS },
        cost: { ...UNKNOWN_COST },
        verdict: 'unknown',
        reasons: [],
        output: hasRoute
          ? { state: route ? 'route' : 'none', route }
          : { state: 'unknown', route: null },
        control: { scope: 'unknown', where: null },
        breakdown: [],
        ...patch,
      }
      entries.push(entry)
      return entry
    }
    const workerMissing = (entry: RunInventoryEntry) => {
      if (!workerSeen) {
        entry.reasons.push({ code: 'worker_not_seen', detail: workerLastSeen })
      }
    }

    // -- heartbeat lanes and tick steps -------------------------------------------------------
    const contracts = new Map(getHeartbeatLaneContracts().map((contract) => [contract.id, contract]))
    const laneKeys = Array.from(
      new Set<string>([...HEARTBEAT_EXPECTED_LANES, ...contracts.keys(), ...laneTickByKey.keys()])
    )
    const laneRendered = new Map<string, boolean | null>()
    const laneEntries = new Map<string, RunInventoryEntry>()
    for (const laneKey of laneKeys) {
      const contract = contracts.get(laneKey)
      const tick = laneTickByKey.get(laneKey)
      const inRegistry = (HEARTBEAT_EXPECTED_LANES as string[]).includes(laneKey)
      const queued = Boolean(contract?.queue)
      const entry = base(queued ? 'heartbeat_lane' : 'scheduled_job', laneKey, contract?.label ?? laneKey, {
        in_registry: inRegistry,
        defined_in: contract ? `apps/core/src/${contract.executorPath}` : 'apps/core/src/heartbeat/tickJob.ts',
        trigger: {
          kind: 'heartbeat',
          detail: intervalSeconds ? `every ${intervalSeconds}s` : null,
        },
        executor: {
          queue: contract?.queue ?? null,
          workload: null,
          provider: null,
          model: null,
          requires_ai: null,
        },
        control: { scope: 'platform', where: PLATFORM_RUNTIME_PAGE },
      })
      if (!inRegistry) entry.reasons.push({ code: 'not_in_registry', detail: null })
      entry.configured = {
        value: boundLanes ? boundLanes.includes(laneKey) : null,
        source: boundLanes ? 'worker.heartbeat_enabled_lanes' : null,
        detail: null,
      }
      const ranFresh = Boolean(tick?.last_ran_at) && !olderThan(tick?.last_ran_at ?? null, TICK_FRESH_MS)
      entry.rendered = {
        value: !tickFresh ? null : ranFresh,
        source: 'heartbeat_tick_health',
        detail: tick?.last_skip_reason ?? null,
      }
      laneRendered.set(laneKey, entry.rendered.value)
      laneEntries.set(laneKey, entry)
      const extraGate = EXTRA_ENV_GATES[laneKey]
      const extraFlag = laneKey === 'activity.aggregate' ? workerConfig.heartbeat_activity_aggregate_enabled
        : laneKey === 'asset.extract' ? workerConfig.heartbeat_asset_extract_enabled
          : laneKey === 'object.enrich' ? workerConfig.heartbeat_object_enrich_enabled
            : laneKey === 'memory.firewall' ? workerConfig.heartbeat_memory_firewall_enabled : undefined
      if (extraFlag === false) {
        entry.configured = { value: false, source: 'runtime_instance_heartbeat.config', detail: extraGate ?? null }
        entry.rendered.value = false
        laneRendered.set(laneKey, false)
        entry.reasons.push({ code: 'lane_gate_off', detail: extraGate ?? null })
      }
      if (!tickFresh) entry.reasons.push({ code: 'tick_stale', detail: latestTick?.at ?? null })
      workerMissing(entry)
      if (entry.rendered.value === false) {
        entry.reasons.push({
          code: tick?.last_skip_reason === 'disabled_by_heartbeat_lane_gate' ? 'lane_gate_off' : 'lane_skipped',
          detail: tick?.last_skip_reason ?? null,
        })
        if (extraGate) {
          entry.reasons.push({ code: 'extra_env_gate', detail: extraGate })
          entry.control = { scope: 'worker_env', where: extraGate }
        }
      } else if (tick?.last_skip_reason) {
        entry.reasons.push({ code: 'lane_skipped', detail: tick.last_skip_reason })
      }
      // A lane "ran" when its tick step executed. Work it actually took is `claimed`.
      entry.observed = {
        measured: Boolean(laneTicks),
        source: 'heartbeat_tick_health',
        scope: 'worker',
        window_days: 7,
        last_success_at: tick?.last_claimed_at ?? null,
        last_failure_at: tick?.last_error_at ?? null,
        last_activity_at: tick?.last_ran_at ?? null,
        count_24h: tick ? tick.claimed_24h : laneTicks ? 0 : null,
        count_7d: tick ? tick.claimed_7d : laneTicks ? 0 : null,
        failed_24h: tick ? tick.errors_24h : laneTicks ? 0 : null,
        failed_7d: tick ? tick.errors_7d : laneTicks ? 0 : null,
        pending: null,
        never_started: null,
        stale_in_progress: null,
        oldest_pending_at: null,
      }
      entry.breakdown = tick
        ? [
            { key: 'tick_ran', status: 'ran', count: tick.ran_7d, count_24h: tick.ran_24h, count_7d: tick.ran_7d, last_at: tick.last_ran_at, oldest_at: null },
            { key: 'tick_skipped', status: 'skipped', count: tick.skipped_7d, count_24h: null, count_7d: tick.skipped_7d, last_at: null, oldest_at: null },
          ]
        : []
      // Ledgers that belong to a lane add the backlog the tick does not report.
      const laneLedger =
        laneKey === 'memory.firewall'
          ? { rows: firewallJobs, spec: LEDGERS.memory_firewall_job }
          : laneKey === 'object.enrich'
            ? { rows: enrichmentJobs, spec: LEDGERS.object_enrichment_job }
            : null
      if (laneLedger?.rows) {
        const ledgerObs = obsFromLedger(laneLedger.rows, laneLedger.spec)
        entry.observed = {
          ...ledgerObs,
          source: `${laneLedger.spec.source} + heartbeat_tick_health`,
          last_activity_at: maxIso(ledgerObs.last_activity_at, tick?.last_ran_at),
        }
        entry.breakdown = [...entry.breakdown, ...breakdownFromLedger(laneLedger.rows)]
      }
      if (laneKey === 'object.enrich' && enrichmentFenced && enrichmentFenced > 0) {
        // Fenced jobs are not a backlog the lane fails to drain: they are not runnable on Demo by
        // rule. Say so with the count, and judge the lane by what it is allowed to run. The
        // breakdown rows above keep the full numbers.
        entry.reasons.push({ code: 'blocked_by_cutoff', detail: String(enrichmentFenced) })
        if (entry.observed.pending !== null) {
          entry.observed.pending = Math.max(0, entry.observed.pending - enrichmentFenced)
        }
      }
      if (laneKey === 'contacts.waiting_assessor' && simple) {
        entry.breakdown.push({
          key: 'contact_waiting_assessment_run',
          status: null,
          count: simple.waiting_runs.n,
          count_24h: null,
          count_7d: null,
          last_at: simple.waiting_runs.last_at,
          oldest_at: null,
        })
        entry.observed.last_success_at = simple.waiting_runs.last_at
        entry.observed.source = 'contact_waiting_assessment_run + heartbeat_tick_health'
      }

      if (entry.rendered.value === false) {
        entry.verdict = (entry.observed.pending ?? 0) > 0 ? 'not_running' : 'off'
        if (entry.verdict === 'not_running') {
          entry.reasons.push({ code: 'backlog_not_draining', detail: String(entry.observed.pending) })
        }
      } else if (entry.rendered.value === true) {
        const backlog = entry.observed.pending ?? 0
        if (backlog > 0 && olderThan(entry.observed.last_success_at, DAY_MS)) {
          entry.verdict = 'not_running'
          entry.reasons.push({ code: 'backlog_not_draining', detail: String(backlog) })
        } else if (backlog > 0) {
          entry.verdict = 'waiting'
        } else {
          entry.verdict = 'active'
          if ((tick?.claimed_7d ?? 0) === 0 && !laneLedger) {
            entry.reasons.push({ code: 'no_work_found', detail: '7d' })
          }
        }
      } else {
        entry.verdict = 'unknown'
      }
    }

    // -- prepared lanes and their variants ----------------------------------------------------
    const preparedMeasured = preparedRows !== null
    const preparedPending = probes.find((item) => item.source === 'prepared_job')?.pending ?? false
    const laneDefinitions = getPreparationLaneDefinitions()
    const aliasToLane = new Map<string, string>()
    for (const definition of laneDefinitions) {
      aliasToLane.set(definition.id, definition.id)
      for (const alias of definition.aliases ?? []) aliasToLane.set(String(alias), definition.id)
    }
    const preparedByLane = new Map<string, PreparedRow[]>()
    for (const row of preparedRows ?? []) {
      const laneId = aliasToLane.get(row.lane) ?? row.lane
      preparedByLane.set(laneId, [...(preparedByLane.get(laneId) ?? []), row])
    }
    const preparedObs = (rows: PreparedRow[]): Obs => {
      const obs = obsFromLedger(rows, { ...PREPARED_SPEC, source: 'prepared_job', windowDays: null })
      return {
        ...obs,
        never_started: rows.reduce((sum, row) => sum + row.never_started, 0),
        // Pending rows are touched by re-admission; only terminal rows count as activity.
        last_activity_at: maxIso(
          ...rows.filter((row) => !PREPARED_SPEC.pending.includes(row.status ?? '')).map((row) => row.last_done_at)
        ),
      }
    }
    const preparedLaneIds = Array.from(
      new Set<string>([...laneDefinitions.map((definition) => definition.id), ...preparedByLane.keys()])
    )
    for (const laneId of preparedLaneIds) {
      const definition = laneDefinitions.find((item) => item.id === laneId)
      const adapter = definition ? getPreparationRuntimeAdapter(definition.id) : null
      const rows = preparedByLane.get(laneId) ?? []
      const parentLane = adapter?.heartbeatLaneId ?? null
      const viaAdvance = parentLane === 'prepared.advance'
      const selectable = (PREPARED_ADVANCE_WORK_LANES as readonly string[]).includes(laneId)
      const build = (key: string, label: string, subset: PreparedRow[], variant: string | null) => {
        const entry = base('prepared_lane', key, label, {
          parent_key: variant ? laneId : parentLane,
          in_registry: Boolean(definition),
          defined_in: 'apps/core/src/services/prepared-work/PreparationLaneRegistry.ts',
          description: definition ? `${definition.executorOwner} · ${definition.costClass}` : null,
          trigger: { kind: 'heartbeat', detail: parentLane },
          executor: {
            queue: adapter?.queue ?? null,
            workload: null,
            provider: null,
            model: null,
            requires_ai: definition?.policy?.requiresAi ?? null,
          },
          control: { scope: 'platform', where: PLATFORM_RUNTIME_PAGE },
        })
        if (!definition) entry.reasons.push({ code: 'not_in_registry', detail: null })
        entry.configured = {
          value: definition ? definition.status === 'active' : null,
          source: 'PreparationLaneRegistry',
          detail: definition?.status ?? null,
        }
        if (definition && definition.status !== 'active') {
          entry.reasons.push({ code: 'declared_only', detail: definition.status })
        }
        // Rendered = the parent heartbeat lane runs, this lane is in the worker's work-lane set,
        // and this tenant is admitted to prepared work on the worker.
        let rendered: boolean | null = null
        if (definition?.status === 'active' && parentLane) {
          const parent = laneRendered.get(parentLane) ?? null
          if (parent === false) {
            rendered = false
            entry.reasons.push({ code: 'parent_lane_off', detail: parentLane })
          } else if (viaAdvance && selectable && boundWorkLanes) {
            // An empty recorded list means "all default work lanes".
            const selected = boundWorkLanes.length === 0 || boundWorkLanes.includes(laneId)
            if (!selected) {
              rendered = false
              entry.reasons.push({ code: 'work_lane_not_selected', detail: boundWorkLanes.join(', ') })
            } else if (preparedTenantAllowed === false) {
              rendered = false
              entry.reasons.push({ code: 'tenant_not_allowlisted', detail: null })
            } else {
              rendered = parent
            }
          } else if (viaAdvance && !selectable) {
            rendered = false
            entry.reasons.push({ code: 'work_lane_not_selected', detail: 'not a prepared.advance work lane' })
          } else {
            rendered = parent
          }
        }
        entry.rendered = {
          value: rendered,
          source: 'worker.heartbeat_prepared_advance_work_lanes + heartbeat_tick_health',
          detail: boundWorkLanes ? boundWorkLanes.join(', ') || 'all' : null,
        }
        workerMissing(entry)
        if (preparedMeasured) {
          entry.observed = preparedObs(subset)
          if (renderedCutoff) {
            entry.observed.source_cutoff = {
              cutoff_utc: renderedCutoff,
              eligible_pending: subset.reduce((sum, row) => sum + row.cutoff_eligible, 0),
              fenced_pending: subset.reduce((sum, row) => sum + row.cutoff_fenced, 0),
              unknown_pending: subset.reduce((sum, row) => sum + row.cutoff_unknown, 0),
              oldest_eligible_pending_at: minIso(...subset.map((row) => row.cutoff_oldest_eligible)),
            }
            if (entry.observed.source_cutoff.fenced_pending > 0) {
              entry.reasons.push({ code: 'blocked_by_cutoff', detail: String(entry.observed.source_cutoff.fenced_pending) })
            }
          }
          entry.breakdown = breakdownFromLedger(subset, !variant)
          // Parked by the AI budget, not stuck: say so, with the time the work resumes.
          const budgetWaiting = subset.reduce((sum, row) => sum + row.waiting_budget, 0)
          if (budgetWaiting > 0) {
            const until = subset
              .map((row) => row.waiting_budget_until)
              .filter((value): value is string => Boolean(value))
              .sort()[0]
            entry.reasons.push({
              code: 'waiting_for_budget',
              detail: `${budgetWaiting} · ${until ?? 'unknown'}`,
            })
          }
          const sourceWaiting = subset.reduce((sum, row) => sum + row.waiting_source, 0)
          if (sourceWaiting > 0) {
            entry.reasons.push({ code: 'waiting_for_source', detail: String(sourceWaiting) })
          }
          const keyWaiting = subset.reduce((sum, row) => sum + row.waiting_provider_key, 0)
          if (keyWaiting > 0) {
            entry.reasons.push({ code: 'waiting_for_provider_key', detail: String(keyWaiting) })
          }
        } else {
          entry.observed = { ...EMPTY_OBS, source: 'prepared_job' }
          entry.reasons.push({ code: preparedPending ? 'measurement_running' : 'probe_failed', detail: 'prepared_job' })
        }
        decide(entry)
      }
      const variants = Array.from(
        new Set<string>([...(adapter?.variants ?? []), ...rows.map((row) => row.variant ?? '(none)')])
      )
      build(laneId, laneId, rows, null)
      if (variants.length > 1) {
        for (const variant of variants) {
          build(
            `${laneId}#${variant}`,
            `${laneId} · ${variant}`,
            rows.filter((row) => (row.variant ?? '(none)') === variant),
            variant
          )
        }
      }
    }

    // -- worker queues ------------------------------------------------------------------------
    const queueLedgers: Record<string, { rows: LedgerRow[] | null; spec: LedgerSpec } | undefined> = {
      learner: { rows: knowledgeJobs, spec: LEDGERS.knowledge_job },
      workplanner: { rows: workplannerRuns, spec: LEDGERS.workplanner_run },
      evidence_research: { rows: researchRuns, spec: LEDGERS.evidence_research_run },
      communication_rebuild: { rows: rebuildJobs, spec: LEDGERS.communication_rebuild_job },
      workflow: { rows: automationRuns, spec: LEDGERS.automation_run },
      agentic: { rows: agenticRuns, spec: LEDGERS.agent_runs },
      ai_employee: {
        rows: agentSessionRuns,
        spec: { ...LEDGERS.agent_runs, source: 'agent_session_run', windowDays: 30, pending: ['running'] },
      },
    }
    for (const queueKey of [...DEMO_NON_HEARTBEAT_QUEUE_KEYS, ...HEARTBEAT_WORKER_QUEUE_KEYS] as string[]) {
      const servedLane = QUEUE_KEY_LANE[queueKey] ?? null
      const entry = base('queue_worker', queueKey, queueKey, {
        parent_key: servedLane,
        defined_in: 'apps/core/src/workers/queueSelection.ts',
        trigger: { kind: servedLane || queueKey === 'heartbeat_tick' ? 'heartbeat' : 'event', detail: servedLane },
        control: { scope: 'platform', where: PLATFORM_RUNTIME_PAGE },
        configured: { value: true, source: 'workers/queueSelection.ts', detail: 'registered in code' },
      })
      entry.rendered = {
        value: queueKeys ? queueKeys.includes(queueKey) : null,
        source: queueKeys ? 'worker.worker_enabled_queues' : null,
        detail: null,
      }
      workerMissing(entry)
      if (entry.rendered.value === false) entry.reasons.push({ code: 'queue_not_rendered', detail: null })
      const mapped = queueLedgers[queueKey]
      if (mapped) {
        entry.observed = obsFromLedger(mapped.rows, mapped.spec)
        entry.breakdown = breakdownFromLedger(mapped.rows, Boolean(mapped.spec.group))
      } else if (queueKey === 'heartbeat_tick') {
        entry.observed = {
          ...EMPTY_OBS,
          measured: Boolean(latestTick),
          source: 'heartbeat_tick_health',
          scope: 'worker',
          window_days: 7,
          last_success_at: tickFresh ? (latestTick?.at ?? null) : null,
          last_activity_at: latestTick?.at ?? null,
          count_7d: tickFresh ? 1 : 0,
        }
      } else if (servedLane) {
        // A heartbeat queue has no ledger of its own: it reports what its lane measured.
        const laneEntry = laneEntries.get(servedLane)
        entry.observed = laneEntry ? { ...laneEntry.observed } : { ...EMPTY_OBS }
      } else {
        entry.observed = { ...EMPTY_OBS }
        entry.reasons.push({ code: 'no_ledger', detail: null })
      }
      if (queueKey === 'learner') {
        // Out of service (decided 2026-12-10 18:01 Vienna): the output table is no longer read on every run.
        // The frozen count is a one-time measurement (2026-12-10); the archive is.
        entry.breakdown.push({
          key: 'ai_knowledge_record:out_of_service',
          status: 'out_of_service',
          count: LEARNER_FROZEN_RECORD_COUNT,
          count_24h: null,
          count_7d: null,
          last_at: LEARNER_LAST_RECORD_AT,
          oldest_at: null,
        })
      }
      // A bound heartbeat queue whose lane executed in a fresh tick is running even with no work.
      if (
        entry.rendered.value === true &&
        (servedLane ? laneRendered.get(servedLane) === true : queueKey === 'heartbeat_tick' && tickFresh)
      ) {
        entry.verdict = 'active'
        if ((entry.observed.count_7d ?? 0) === 0) entry.reasons.push({ code: 'no_work_found', detail: '7d' })
      } else {
        decide(entry)
      }
    }

    // -- model workloads ----------------------------------------------------------------------
    const workloadByKey = new Map((workloadRows ?? []).map((row) => [row.workload, row]))
    const workloadEntry = (
      key: string,
      description: string | null,
      runtimeKey: string | null,
      inRegistry: boolean,
      reserved: boolean
    ) => {
      const row = workloadByKey.get(key)
      const effective = workloadModels?.get(key)
      const entry = base('ai_workload', key, key, {
        description,
        in_registry: inRegistry,
        defined_in: 'apps/core/src/ai-runtime/workloads/catalog.ts',
        trigger: { kind: 'request', detail: runtimeKey },
        executor: {
          queue: null,
          workload: key,
          provider: effective?.provider ?? null,
          model: effective?.model ?? null,
          requires_ai: true,
        },
        configured: {
          value: reserved || effective?.status === 'disabled' ? false : inRegistry ? true : null,
          source: inRegistry ? `AI_WORKLOAD_CATALOG ${AI_WORKLOAD_CATALOG_VERSION}` : null,
          detail: reserved ? 'reserved_disabled' : effective?.status ? String(effective.status) : null,
        },
        // A workload is a name the caller resolves; nothing binds it on a worker.
        rendered: { value: null, source: null, detail: null },
        control: reserved ? { scope: 'code', where: null } : { scope: 'owner', where: '/settings/ai' },
      })
      if (reserved) entry.reasons.push({ code: 'reserved_disabled', detail: null })
      if (!inRegistry) entry.reasons.push({ code: 'not_in_registry', detail: runtimeKey })
      entry.observed = {
        measured: workloadRows !== null,
        source: 'ai_provider_attempt',
        scope: 'tenant',
        window_days: 30,
        last_success_at: row?.last_ok_at ?? null,
        last_failure_at: row?.last_fail_at ?? null,
        last_activity_at: maxIso(row?.last_ok_at, row?.last_fail_at),
        count_24h: workloadRows ? (row?.ok24 ?? 0) : null,
        count_7d: workloadRows ? (row?.ok7 ?? 0) : null,
        failed_24h: workloadRows ? (row?.failed24 ?? 0) : null,
        failed_7d: workloadRows ? (row?.failed7 ?? 0) : null,
        pending: null,
        never_started: null,
        stale_in_progress: null,
        oldest_pending_at: null,
      }
      if (row) {
        entry.cost = {
          amount_micros_24h: row.n24 === 0 ? 0 : row.micros24,
          amount_micros_7d: row.n7 === 0 ? 0 : row.micros7,
          currency: 'USD',
          quality: row.n7 > 0 && row.micros7 == null ? 'unknown' : row.uncosted7 > 0 ? 'partial' : 'estimated',
        }
        entry.breakdown = [
          { key: 'calls_30d', status: null, count: row.n30, count_24h: row.n24, count_7d: row.n7, last_at: maxIso(row.last_ok_at, row.last_fail_at), oldest_at: null },
        ]
      }
      if (key === 'email.index_classification' && emailIndexRecovery) {
        const recovery = emailIndexRecovery
        // Pending describes all retained unjudged receipts, including currently withheld sources.
        entry.observed.source = 'ai_provider_attempt + owner email_index_classification'
        entry.observed.pending = toInt(recovery.unjudged)
        entry.observed.oldest_pending_at = toIso(recovery.oldest_unjudged_at)
        entry.breakdown.push(
          { key: 'Gespeichert ohne Urteil (nicht gleich aktuell freigegeben)', status: 'unjudged', count: toInt(recovery.unjudged), count_24h: null, count_7d: null, oldest_at: toIso(recovery.oldest_unjudged_at), last_at: toIso(recovery.latest_unjudged_at) },
          { key: 'Wiederholung fällig (Quellenprüfung vor Jev)', status: 'retry_due', count: toInt(recovery.due), count_24h: null, count_7d: null, oldest_at: null, last_at: null },
          { key: 'Gespeichert: Rauschen', status: 'noise', count: toInt(recovery.noise), count_24h: null, count_7d: null, oldest_at: toIso(recovery.oldest_noise_at), last_at: toIso(recovery.latest_noise_at) },
          { key: 'Gespeichert: Signal', status: 'signal', count: toInt(recovery.signal), count_24h: null, count_7d: null, oldest_at: toIso(recovery.oldest_signal_at), last_at: toIso(recovery.latest_signal_at) },
        )
        if (recovery.outage_started_at) entry.breakdown.push({
          key: 'Jev-Ausfall (HTTP 402; beobachtet in 30 Tagen)',
          status: recovery.recovered_at ? 'recovered' : 'waiting_for_provider',
          count: toInt(recovery.outage_refusals), count_24h: null, count_7d: null,
          oldest_at: toIso(recovery.outage_started_at),
          last_at: toIso(recovery.recovered_at ?? recovery.outage_last_refusal_at),
        })
      }
      decide(entry)
      // Calls of this workload are booked under a shared runtime key and cannot be told apart.
      const shared = runtimeKey && runtimeKey !== key ? workloadByKey.get(runtimeKey) : undefined
      if (!reserved && inRegistry && !row && shared && shared.n30 > 0) {
        entry.verdict = 'unknown'
        entry.reasons = [{ code: 'accounted_under_runtime_key', detail: runtimeKey }]
      }
    }
    for (const definition of Object.values(AI_WORKLOAD_CATALOG)) {
      workloadEntry(definition.key, definition.description, definition.runtime_key, true, false)
    }
    for (const reservation of AI_WORKLOAD_RESERVATIONS) {
      workloadEntry(reservation.key, null, reservation.intended_runtime_key, true, true)
    }
    const knownWorkloads = new Set<string>([
      ...Object.keys(AI_WORKLOAD_CATALOG),
      ...AI_WORKLOAD_RESERVATIONS.map((reservation) => reservation.key),
    ])
    for (const row of workloadRows ?? []) {
      if (!knownWorkloads.has(row.workload)) {
        workloadEntry(row.workload, null, row.runtime_key, false, false)
      }
    }

    // -- agent runs, tool runs, automations ---------------------------------------------------
    const fromLedger = (
      kind: RunInventoryKind,
      key: string,
      label: string,
      rows: LedgerRow[] | null,
      spec: Pick<LedgerSpec, 'success' | 'failure' | 'pending'> & { source: string; windowDays: number | null },
      patch: Partial<RunInventoryEntry> = {}
    ): RunInventoryEntry => {
      const entry = base(kind, key, label, patch)
      entry.observed = obsFromLedger(rows, spec)
      entry.breakdown = breakdownFromLedger(rows)
      if (!rows) entry.reasons.push({ code: 'probe_failed', detail: spec.source })
      return entry
    }
    const queueBound = (queueKey: string): boolean | null => (queueKeys ? queueKeys.includes(queueKey) : null)
    const viaQueue = (entry: RunInventoryEntry, queueKey: string) => {
      entry.executor.queue = queueKey
      entry.rendered = {
        value: queueBound(queueKey),
        source: queueKeys ? 'worker.worker_enabled_queues' : null,
        detail: queueKey,
      }
      if (entry.rendered.value === false) entry.reasons.push({ code: 'queue_not_rendered', detail: queueKey })
      workerMissing(entry)
    }

    const sessionSpec = { success: ['completed'], failure: ['failed'], pending: ['running'], source: 'agent_session_run', windowDays: 30 }
    const runTypes = Array.from(
      new Set<string>(['chat', 'manual', 'heartbeat', ...(agentSessionRuns ?? []).map((row) => row.group_key ?? '(none)')])
    )
    for (const runType of runTypes) {
      const rows = agentSessionRuns ? agentSessionRuns.filter((row) => (row.group_key ?? '(none)') === runType) : null
      const entry = fromLedger('agent_run', `agent_session.${runType}`, `Agent run: ${runType}`, rows, sessionSpec, {
        defined_in: 'apps/core/src/ai-employees/canonical/runtime',
        trigger: {
          // A heartbeat run is dispatched for a due session; it is not a scheduled run
          // owed by every workspace on every heartbeat tick.
          kind: runType === 'heartbeat' ? 'event' : runType === 'chat' ? 'request' : 'manual',
          detail: runType,
        },
        configured: { value: true, source: 'code', detail: null },
        control: { scope: 'owner', where: '/ai-employees' },
      })
      entry.executor.requires_ai = true
      viaQueue(entry, 'ai_employee')
      decide(entry)
    }

    const setup = fromLedger(
      'agent_run',
      'company.setup',
      'Company Setup',
      companySetupRuns,
      { success: ['final'], failure: ['failed'], pending: ['draft'], source: 'task_result (company_setup_run.v1)', windowDays: null },
      {
        defined_in: 'apps/core/src/services/CompanySetupService.ts',
        trigger: { kind: 'manual', detail: 'company page' },
        configured: { value: true, source: 'code', detail: null },
        control: { scope: 'owner', where: '/automations?process=company.setup' },
      }
    )
    setup.executor.requires_ai = true
    // A setup run counts when it was started; a draft is a run in progress, not a queue.
    if (companySetupRuns) {
      const currentRuns = companySetupRuns.filter((row) => row.status !== 'skipped')
      setup.observed.count_24h = currentRuns.reduce((sum, row) => sum + row.n24, 0)
      setup.observed.count_7d = currentRuns.reduce((sum, row) => sum + row.n7, 0)
      setup.observed.last_activity_at = maxIso(...currentRuns.map((row) => row.newest_created_at))
    }
    viaQueue(setup, 'ai_employee')
    decide(setup)

    const research = fromLedger('tool_run', 'evidence_research', 'Evidence research', researchRuns, LEDGERS.evidence_research_run, {
      defined_in: 'apps/core/src/services/EvidenceResearchRunService.ts',
      trigger: { kind: 'tool', detail: 'chat' },
      configured: { value: true, source: 'code', detail: null },
      control: { scope: 'none', where: null },
    })
    research.executor.requires_ai = true
    viaQueue(research, 'evidence_research')
    decide(research)

    const planner = fromLedger('tool_run', 'workplanner', 'WorkPlanner run', workplannerRuns, LEDGERS.workplanner_run, {
      defined_in: 'apps/core/src/workplanner/WorkPlannerService.ts',
      trigger: { kind: 'tool', detail: 'tool broker' },
      configured: { value: true, source: 'code', detail: null },
      control: { scope: 'none', where: null },
    })
    viaQueue(planner, 'workplanner')
    decide(planner)

    // Tool Broker capabilities are listed from what ran in 30 days; see the open points.
    const capabilities = Array.from(new Set((toolRuns ?? []).map((row) => row.group_key ?? '(none)'))).sort()
    for (const capability of capabilities) {
      const rows = (toolRuns ?? []).filter((row) => (row.group_key ?? '(none)') === capability)
      const entry = fromLedger('tool_run', `tool_broker.${capability}`, capability, rows, LEDGERS.tool_broker_run, {
        in_registry: false,
        defined_in: 'apps/core/src/toolbroker',
        trigger: { kind: 'tool', detail: 'agent tool call' },
        configured: { value: null, source: null, detail: 'listed from observed runs' },
        control: { scope: 'unknown', where: null },
      })
      decide(entry)
    }

    const automationEntry = fromLedger('automation', 'automations.saved', 'Saved automations', automationRuns, LEDGERS.automation_run, {
      defined_in: 'apps/core/src/services/AutomationService.ts',
      trigger: { kind: 'schedule', detail: 'manual, event or schedule per record' },
      control: { scope: 'owner', where: '/automations#saved-automations' },
    })
    automationEntry.configured = {
      value: simple ? simple.automations.enabled > 0 : null,
      source: 'automation.is_enabled',
      detail: simple ? `${simple.automations.enabled}/${simple.automations.total}` : null,
    }
    if (simple && simple.automations.enabled === 0) {
      automationEntry.reasons.push({ code: 'no_enabled_record', detail: null })
    }
    viaQueue(automationEntry, 'workflow')
    if (laneRendered.get('automation.schedule_dispatch') === false) {
      automationEntry.reasons.push({ code: 'parent_lane_off', detail: 'automation.schedule_dispatch' })
    }
    decide(automationEntry)
    // Enabled automations that nothing can execute are "configured, not running", not "off".
    if (automationEntry.configured.value === true && automationEntry.rendered.value === false) {
      automationEntry.verdict = 'not_running'
    }

    const hatSpec = { success: [], failure: [], pending: [], source: 'hat_research_stage', windowDays: null }
    const hatResearch = base('automation', 'hat.research', 'Hat research', {
      defined_in: 'apps/core/src/routes/hats.ts',
      trigger: { kind: 'manual', detail: 'automation run per hat' },
      configured: { value: true, source: 'code', detail: null },
      control: { scope: 'unknown', where: null },
    })
    hatResearch.observed = {
      ...EMPTY_OBS,
      measured: simple !== null,
      source: hatSpec.source,
      scope: 'tenant',
      last_success_at: simple?.hat_research.last_at ?? null,
      last_activity_at: simple?.hat_research.last_at ?? null,
      count_24h: simple ? (olderThan(simple.hat_research.last_at, DAY_MS) ? 0 : null) : null,
      count_7d: simple ? (olderThan(simple.hat_research.last_at, 7 * DAY_MS) ? 0 : null) : null,
    }
    if (simple) {
      hatResearch.breakdown = [
        { key: 'hat_research_stage', status: 'written', count: simple.hat_research.n, count_24h: null, count_7d: null, last_at: simple.hat_research.last_at, oldest_at: null },
      ]
    }
    viaQueue(hatResearch, 'workflow')
    decide(hatResearch)
    if (hatResearch.rendered.value === false) hatResearch.verdict = 'not_running'

    for (const [key, label, rows, spec] of [
      ['hat.discovery', 'Hat discovery', hatDiscoveryRuns, LEDGERS.hat_discovery_run],
      ['hat.mail_suggestion', 'Hat mail suggestion', hatMailRuns, LEDGERS.hat_mail_suggestion_run],
    ] as const) {
      const entry = fromLedger('automation', key, label, rows, spec, {
        defined_in: 'apps/core/src/routes/hats.ts',
        trigger: { kind: 'manual', detail: null },
        configured: { value: true, source: 'code', detail: null },
        control: { scope: 'unknown', where: null },
      })
      entry.executor.workload = key
      entry.executor.requires_ai = true
      decide(entry)
    }

    const agentic = fromLedger('agent_run', 'agentic.run', 'Agentic run (older engine)', agenticRuns, LEDGERS.agent_runs, {
      defined_in: 'apps/core/src/queues/index.ts',
      trigger: { kind: 'manual', detail: null },
      configured: { value: true, source: 'code', detail: null },
      control: { scope: 'unknown', where: null },
    })
    viaQueue(agentic, 'agentic')
    decide(agentic)

    for (const entry of entries) {
      if (isRunInventoryOff(entry)) entry.verdict = 'off'
    }

    const order: Record<RunInventoryVerdict, number> = { not_running: 0, waiting: 1, unknown: 2, active: 3, off: 4 }
    entries.sort(
      (left, right) =>
        order[left.verdict] - order[right.verdict] ||
        left.kind.localeCompare(right.kind) ||
        left.key.localeCompare(right.key)
    )
    const byVerdict: Record<RunInventoryVerdict, number> = { active: 0, waiting: 0, not_running: 0, off: 0, unknown: 0 }
    for (const entry of entries) byVerdict[entry.verdict] += 1

    return {
      generated_at: new Date().toISOString(),
      monitoring: await getPipelineMonitoringView(this.db, tenantId, userId),
      jev: jevState ?? null,
      catalog_version: AI_WORKLOAD_CATALOG_VERSION,
      worker: {
        seen: workerSeen,
        process_name: workerRow?.process_name ? String(workerRow.process_name) : null,
        status: workerRow?.status ? String(workerRow.status) : null,
        started_at: toIso(workerRow?.started_at),
        last_seen_at: workerLastSeen,
        build_commit: typeof workerConfig.build_commit === 'string' ? workerConfig.build_commit.slice(0, 9) : null,
        runtime_environment:
          typeof workerConfig.runtime_environment === 'string' ? workerConfig.runtime_environment : null,
        settings_updated_at:
          typeof workerConfig.worker_runtime_settings_updated_at === 'string'
            ? workerConfig.worker_runtime_settings_updated_at
            : null,
        queue_keys: queueKeys,
        heartbeat_lanes: boundLanes,
        prepared_work_lanes: boundWorkLanes,
        prepared_work_tenant_allowed: preparedTenantAllowed,
        heartbeat_interval_seconds: intervalSeconds,
        heartbeat_enabled: typeof workerRow?.heartbeat_enabled === 'boolean' ? workerRow.heartbeat_enabled : null,
        background_processing_cutoff_utc: typeof workerConfig.background_processing_cutoff_utc === 'string' ? workerConfig.background_processing_cutoff_utc : null,
      },
      entries,
      counts: { total: entries.length, by_verdict: byVerdict },
      probes,
    }
  }
}

let singleton: RunInventoryService | null = null

export function getRunInventoryService(): RunInventoryService {
  singleton ??= new RunInventoryService()
  return singleton
}
