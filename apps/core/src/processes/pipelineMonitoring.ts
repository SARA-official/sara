import { emailCoverageEligibleSql } from '../db/repositories/emailMessage'
import * as agentSessionRepository from '../db/repositories/agentSession'
import { readHeartbeatTenantRolloutGate } from '../heartbeat/rollout'
import { sql, type Kysely } from 'kysely'
import {
  observeDiscoveryProgress,
  DISCOVERY_STALL_SECONDS,
  type DiscoveryObservations,
} from './discoveryMonitoring'
import { getDatabase, type Database } from '../config/database'
import { createDbStatementCounterScope } from '../config/db-statement-counter'
import { getCapturedRuntimeEnvironmentIfPresent } from '../config/runtimeEnvironment'
import { HeartbeatHealthStore, type StuckLeaseCounts } from '../heartbeat/healthStore'
import { RuntimeProfileResolver } from '../ai-runtime/profiles/RuntimeProfileResolver'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { NotificationService, type PipelineFinding } from '../services/NotificationService'
import { TenantAccessCache } from '../services/TenantAccessCache'
import {
  BELL_CONFIRM_IMMEDIATE, bellConfirmWaitMinutes, readPendingErrors, reconcilePendingErrors,
  type PendingErrorView,
} from '../services/NotificationConfirmation'
import { readEarlyWarningFindings } from './earlyWarningFindings'
import { observeMailSyncSilence, integrationSyncSilenceMinutes, MAIL_SYNC_OVERDUE_SECONDS } from './mailSyncMonitoring'
import { HeartbeatEmailCanarySettingsService } from '../settings/HeartbeatEmailCanarySettingsService'
import { HEARTBEAT_EMAIL_CANARY_SETTINGS_UNAVAILABLE_SNAPSHOT } from '../heartbeat/rollout'
import {
  EARLY_SIGNAL_THRESHOLDS, evaluateEarlySignals, readDailyEarlySignalMetrics, isAfterViennaNoon,
  type DailyMetricKey, type DailyMetricObservation,
  readCpuEarlySignalObservations, readPipelineEarlySignalObservations,
  type EarlySignalsCursor, type EarlySignalPipelineObservation,
} from './earlySignals'
import {
  RunInventoryService,
  isRunInventoryOff,
  type RunInventoryEntry,
} from '../services/RunInventoryService'

/** Product thresholds, returned verbatim to the processes page. No editable prompt rules. */
export const PIPELINE_THRESHOLDS = Object.freeze({
  heartbeat_seconds: 120,
  cadence_seconds: 300,
  initial_delay_seconds: 120,
  coverage_percent: 95,
  coverage_window_days: 7,
  lease_stale_seconds: 60,
  consecutive_lease_checks: 2,
  failure_count_24h: 5,
  get mail_sync_silence_seconds() { return integrationSyncSilenceMinutes() * 60 },
  mail_sync_overdue_seconds: MAIL_SYNC_OVERDUE_SECONDS,
  discovery_stall_seconds: DISCOVERY_STALL_SECONDS,
  oldest_wait_minutes: EARLY_SIGNAL_THRESHOLDS.oldestWaitMinutes,
  cpu_pressure_percent: EARLY_SIGNAL_THRESHOLDS.cpuPressurePercent,
  daily_deviation_ratio: EARLY_SIGNAL_THRESHOLDS.dailyDeviationRatio,
  daily_minimum_runs: EARLY_SIGNAL_THRESHOLDS.minimumDailyRuns,
})

export interface PipelineHealth {
  status: 'ok' | 'stalled' | 'unknown'
  checked_at: string | null
  worker: 'running' | 'stalled' | 'off' | 'unknown'
  stalled_count: number
  measurement_complete: boolean
  thresholds: typeof PIPELINE_THRESHOLDS
  owner_text: {
    /** The optional trace cannot prove coverage of every provider attempt. */
    state: 'unmeasured' | 'partial'
    attempts_24h: number
    verified_traces_24h: number
    missing_traces_24h: number
    diagnostic_gaps_24h?: number
    observed_at?: string | null
  }
}
export interface PipelineMonitoringView extends PipelineHealth {
  findings: Array<{ code: string; title: string; href: '/automations' }>
  /**
   * Confirm-before-bell: errors reach the bell only after the wait below. Unconfirmed
   * errors are listed here, never dropped. Waits are platform runtime settings (Admin > Runtime).
   */
  confirmation: {
    waits_minutes: { provider_outage: number; integration_sync: number; pipeline_finding: number }
    immediate: readonly string[]
    pending: PendingErrorView[]
  }
}
interface StoredSnapshot extends PipelineHealth {
  environment: string
  /** Start of this successful measurement, distinguishing current findings from retained history. */
  measurement_started_at?: string
  lease_counts: StuckLeaseCounts
  discovery_cursors?: Record<string, DiscoveryObservations>
  early_signals?: EarlySignalsCursor
  daily_metrics?: { attempted_at: string; observations: Record<DailyMetricKey, DailyMetricObservation> }
}
interface WorkerState {
  last_seen_at: Date | string
  status: string
  heartbeat_enabled: boolean | null
  config: Record<string, unknown>
  queues: string[]
}
const environment = () => getCapturedRuntimeEnvironmentIfPresent() ?? 'unknown'
const EARLY_WARNING_OWNER_TENANT = '00000000-0000-4000-8000-000000000001'
const EARLY_WARNING_OWNER_USER = '84485db2-0c69-411a-bb35-39eeb31349f1'
const DAILY_METRIC_KEYS: readonly DailyMetricKey[] = [
  'time_to_understand', 'first_main_input_tokens', 'cached_token_share', 'tool_error_rate',
]
const DAILY_METRICS_MAX_AGE_MS = 60 * 60 * 1000
const emptyDailyMetrics = (): Record<DailyMetricKey, DailyMetricObservation> =>
  Object.fromEntries(DAILY_METRIC_KEYS.map(key => [
    key, { measured: false, current: null, baselineMedian: null, runCount: 0 },
  ])) as Record<DailyMetricKey, DailyMetricObservation>
function isDailyMetricsFresh(
  snapshot: StoredSnapshot['daily_metrics'], nowMs: number
): snapshot is NonNullable<StoredSnapshot['daily_metrics']> {
  if (!snapshot || typeof snapshot.attempted_at !== 'string' || !snapshot.observations) return false
  const attemptedAt = Date.parse(snapshot.attempted_at)
  if (!Number.isFinite(attemptedAt) || attemptedAt > nowMs || nowMs - attemptedAt >= DAILY_METRICS_MAX_AGE_MS)
    return false
  return DAILY_METRIC_KEYS.every(key => {
    const observation = snapshot.observations[key]
    return observation && typeof observation.measured === 'boolean' &&
      (observation.current === null || typeof observation.current === 'number') &&
      (observation.baselineMedian === null || typeof observation.baselineMedian === 'number') &&
      typeof observation.runCount === 'number'
  })
}
const platformContext = <T>(fn: () => Promise<T>) =>
  runWithDatabaseTenantContext(
    {
      tenantId: null,
      userId: null,
      tenantRole: 'platform_worker',
      isPlatformAdmin: true,
    },
    fn
  )
const emptyOwnerText = (): PipelineHealth['owner_text'] => ({
  state: 'unmeasured',
  attempts_24h: 0,
  verified_traces_24h: 0,
  missing_traces_24h: 0,
  diagnostic_gaps_24h: 0,
  observed_at: null,
})
const unknownHealth = (): PipelineHealth => ({
  status: 'unknown',
  checked_at: null,
  worker: 'unknown',
  stalled_count: 0,
  measurement_complete: false,
  thresholds: PIPELINE_THRESHOLDS,
  owner_text: emptyOwnerText(),
})

async function readSnapshot(
  db: Kysely<Database>,
  includeStopped = false
): Promise<StoredSnapshot | null> {
  const result = await sql<{ snapshot: StoredSnapshot }>`
    SELECT config->'pipeline_monitoring' AS snapshot FROM runtime_instance_heartbeat
    WHERE runtime_role='core_api' AND (${includeStopped} OR (status='running'
      AND last_seen_at > now() - interval '2 minutes'))
      AND config->'pipeline_monitoring'->>'environment' = ${environment()}
    ORDER BY config->'pipeline_monitoring'->>'checked_at' DESC NULLS LAST LIMIT 1
  `.execute(db)
  return result.rows[0]?.snapshot ?? null
}

/** Only aggregates leave the unauthenticated health boundary; no tenant ids, mail, or run refs. */
export async function getPipelineHealth(): Promise<PipelineHealth> {
  return platformContext(async () => {
    const snapshot = await readSnapshot(getDatabase())
    if (!snapshot) return unknownHealth()
    const { status, checked_at, worker, stalled_count, measurement_complete, owner_text } = snapshot
    if (
      !snapshot.measurement_started_at || !checked_at ||
      Date.now() - Date.parse(checked_at) > PIPELINE_THRESHOLDS.cadence_seconds * 2000
    ) {
      return { ...unknownHealth(), checked_at }
    }
    return {
      status,
      checked_at,
      worker,
      stalled_count,
      measurement_complete,
      thresholds: PIPELINE_THRESHOLDS,
      owner_text: owner_text ?? emptyOwnerText(),
    }
  })
}

/** A workspace never sees another workspace's findings or its counts. */
export async function getPipelineMonitoringView(
  db: Kysely<Database>,
  tenantId: string,
  userId: string
): Promise<PipelineMonitoringView> {
  const snapshot = await readSnapshot(db)
  const [notifications, ownText, pending] = await Promise.all([
    db
      .selectFrom('user_notification')
      .select(['metadata', 'title'])
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('type', '=', 'pipeline.stalled')
      .where(sql<boolean>`metadata->>'environment'=${environment()}`)
      .where('resolved_at', 'is', null)
      // Unchanged open mail episodes are deduplicated without updating their timestamp.
      // Keep them visible until the observer measures recovery, including outside working hours.
      .where(eb => eb.or([
        eb('updated_at', '>=', sql<Date>`${snapshot?.measurement_started_at ?? null}::timestamptz`),
        sql<boolean>`metadata->>'code'='mail_sync_silence'`,
      ]))
      .execute(),
    readOwnerText(db, tenantId, userId).catch(() => null),
    readPendingErrors(db, tenantId, userId),
  ])
  const findings = notifications.map((row) => ({
    code: String(row.metadata?.code ?? 'pipeline'),
    title: row.title,
    href: '/automations' as const,
  }))
  const fresh =
    snapshot?.measurement_started_at && snapshot.checked_at &&
    Date.now() - Date.parse(snapshot.checked_at) <= PIPELINE_THRESHOLDS.cadence_seconds * 2000
  const health = fresh ? snapshot : unknownHealth()
  return {
    status: fresh
      ? findings.length
        ? 'stalled'
        : health.measurement_complete !== true
          ? 'unknown'
          : 'ok'
      : 'unknown',
    checked_at: health.checked_at,
    worker: health.worker,
    stalled_count: findings.length,
    measurement_complete: health.measurement_complete === true,
    thresholds: PIPELINE_THRESHOLDS,
    owner_text: ownText
      ? {
          state: ownText.verified > 0 ? 'partial' : 'unmeasured',
          attempts_24h: Number(ownText.attempts),
          verified_traces_24h: Number(ownText.verified),
          missing_traces_24h: Number(ownText.missing),
          diagnostic_gaps_24h: ownText.diagnostic_gaps.length,
          observed_at: ownText.observed_at,
        }
      : emptyOwnerText(),
    findings,
    confirmation: {
      waits_minutes: {
        provider_outage: bellConfirmWaitMinutes('provider_outage'),
        integration_sync: bellConfirmWaitMinutes('integration_sync'),
        pipeline_finding: bellConfirmWaitMinutes('pipeline_finding'),
      },
      immediate: BELL_CONFIRM_IMMEDIATE,
      pending,
    },
  }
}

function workerState(worker: WorkerState | null): PipelineHealth['worker'] {
  if (!worker) return 'unknown'
  const queues = worker.queues
  // A configured-off worker has no obligation to process anything, even when history is queued.
  if (worker.heartbeat_enabled === false && Array.isArray(queues) && queues.length === 0)
    return 'off'
  if (
    worker.status !== 'running' ||
    Date.now() - new Date(worker.last_seen_at).getTime() >
      PIPELINE_THRESHOLDS.heartbeat_seconds * 1000
  )
    return 'stalled'
  return 'running'
}

const LEASE_LANES: Record<keyof StuckLeaseCounts, string> = {
  connector_fetch: 'connector.fetch',
  email_spam_scan: 'email.spam_scan',
  email_gate: 'email.gate',
  email_enrich: 'email.enrich',
  feed_materialize: 'feed.materialize',
  activity_aggregate: 'activity.aggregate',
}
const emptyLeases = (): StuckLeaseCounts => ({
  connector_fetch: 0,
  email_spam_scan: 0,
  email_gate: 0,
  email_enrich: 0,
  feed_materialize: 0,
  activity_aggregate: 0,
})
/** German is the stored default; `en` is what a reader with an English profile gets in the bell. */
function finding(code: string, key: string, title: string, body: string, en: { title: string; body: string }): PipelineFinding {
  return { code, key, title, body, translations: { en } }
}
function eligibleEntry(entry: RunInventoryEntry): boolean {
  return (
    !isRunInventoryOff(entry) && entry.rendered.value === true && entry.configured.value !== false
  )
}

/** Display names only; inventory keys remain the stable identity of each finding. */
function notificationLabel(entry: RunInventoryEntry): string {
  const labels: Record<string, string> = {
    'agent_session.chat': 'Gespräche mit SARA',
    'agent_session.manual': 'Manuell gestartete Aufgaben',
    'agent_session.heartbeat': 'Automatische Wissensfortsetzung',
    'company.setup': 'Unternehmenseinrichtung',
    evidence_research: 'Recherche',
    workplanner: 'Aufgabenplanung',
    'prepared.ocr': 'Texterkennung',
    'prepared.asset_extract': 'Dateien auslesen',
    'prepared.embedding': 'Wissen für die Suche aufbereiten',
    ai_employee: 'SARA-Aufgaben',
    'connector.fetch': 'Konten abgleichen',
    'email.spam_scan': 'Unerwünschte Mails prüfen',
    'email.gate': 'Mails freigeben',
    'email.enrich': 'Mails aufbereiten',
    'feed.materialize': 'Feed-Aufbereitung (alt)',
    'activity.aggregate': 'Aktivitäten aufbereiten',
  }
  return labels[entry.key] ?? {
    heartbeat_lane: 'Automatische Hintergrundaufgaben',
    prepared_lane: 'Inhalte aufbereiten',
    queue_worker: 'Hintergrundverarbeitung',
    agent_run: 'SARA-Aufgaben',
    tool_run: 'Werkzeugausführung',
    automation: 'Automatisierung',
    ai_workload: 'KI-Aufgaben',
    scheduled_job: 'Geplante Aufgaben',
  }[entry.kind] ?? 'Hintergrundaufgabe'
}

function englishNotificationLabel(entry: RunInventoryEntry): string {
  const labels: Record<string, string> = {
    'agent_session.chat': 'Conversations with SARA',
    'agent_session.manual': 'Manually started tasks',
    'agent_session.heartbeat': 'Automatic knowledge follow-up',
    'company.setup': 'Company setup',
    evidence_research: 'Research',
    workplanner: 'Task planning',
    'prepared.ocr': 'Text recognition',
    'prepared.asset_extract': 'Reading files',
    'prepared.embedding': 'Preparing knowledge for search',
    ai_employee: 'SARA tasks',
    'connector.fetch': 'Account sync',
    'email.spam_scan': 'Checking unwanted mail',
    'email.gate': 'Releasing mail',
    'email.enrich': 'Preparing mail',
    'feed.materialize': 'Feed preparation (old)',
    'activity.aggregate': 'Preparing activities',
  }
  return labels[entry.key] ?? {
    heartbeat_lane: 'Automatic background tasks',
    prepared_lane: 'Preparing content',
    queue_worker: 'Background processing',
    agent_run: 'SARA tasks',
    tool_run: 'Tool runs',
    automation: 'Automation',
    ai_workload: 'AI tasks',
    scheduled_job: 'Scheduled tasks',
  }[entry.kind] ?? 'Background task'
}

/** Sender rules override domain rules, including an explicit allow over a domain deny. */
async function readCoverage(
  db: Kysely<Database>,
  tenantId: string,
  cutoff: string | null
): Promise<{ eligible: number; covered: number }> {
  const eligible = emailCoverageEligibleSql(tenantId, cutoff)
  // Background preparation resolves each canonical source owner's binding, not the observing
  // workspace admin's user binding (PreparedEmbeddingService.resolveRuntimeForObject).
  const owners = await sql<{ owner_user_id: string }>`WITH eligible AS (${eligible})
    SELECT DISTINCT owner_user_id FROM eligible WHERE owner_user_id IS NOT NULL`.execute(db)
  const runtimes: Array<{ owner: string; provider: string; model: string }> = []
  const resolver = new RuntimeProfileResolver(db, { initializeDefaults: false })
  for (const row of owners.rows) {
    const resolved = await resolver.resolveEmbedding({
      tenantId,
      userId: row.owner_user_id,
      runtimeKey: 'prepared.embedding.chunk',
      sourceType: 'prepared-retrieval',
    })
    runtimes.push({
      owner: row.owner_user_id,
      provider: resolved.profile.provider,
      model: resolved.profile.model,
    })
  }
  const expected = runtimes.length
    ? sql`VALUES ${sql.join(
        runtimes.map(
          (runtime) =>
            sql`(${runtime.owner}::uuid,${runtime.provider}::text,${runtime.model}::text)`
        )
      )}`
    : sql`SELECT NULL::uuid,NULL::text,NULL::text WHERE FALSE`
  const result = await sql<{ eligible: number; covered: number }>`
    WITH eligible AS (${eligible}), expected(owner_user_id,provider,model) AS (${expected})
    SELECT count(*)::int AS eligible, count(*) FILTER (WHERE object_ref_id IS NOT NULL
      AND EXISTS(SELECT 1 FROM expected runtime WHERE runtime.owner_user_id=eligible.owner_user_id)
      AND EXISTS(SELECT 1 FROM rag_chunk c WHERE c.tenant_id=${tenantId}::uuid
        AND c.object_ref_id=eligible.object_ref_id AND c.source_hash=eligible.source_hash AND c.owner_kind='source' AND c.is_current)
      AND NOT EXISTS(SELECT 1 FROM rag_chunk c WHERE c.tenant_id=${tenantId}::uuid
        AND c.object_ref_id=eligible.object_ref_id AND c.source_hash=eligible.source_hash AND c.owner_kind='source' AND c.is_current
        AND (c.metadata_json->>'native_source_identity' IS DISTINCT FROM eligible.source_identity OR NOT EXISTS(
          SELECT 1 FROM prepared_chunk_embedding e JOIN expected runtime ON runtime.owner_user_id=eligible.owner_user_id
          WHERE e.tenant_id=c.tenant_id AND e.rag_chunk_id=c.id
            AND e.source_hash=c.source_hash AND e.status='ready' AND e.is_current AND e.invalidated_at IS NULL
            AND e.embedding_provider=runtime.provider AND e.embedding_model=runtime.model AND e.embedding_version=1
        )))
    )::int AS covered FROM eligible
  `.execute(db)
  return result.rows[0] ?? { eligible: 0, covered: 0 }
}

interface OwnerTextObservation {
  attempts: number
  verified: number
  missing: number
  diagnostic_gaps: Array<{ family: string; workload: string }>
  latest: Array<{ family: string; workload: string; expected: boolean; present: boolean }>
  observed_at: string
}
const ownerTextCache = new TenantAccessCache<OwnerTextObservation>({ ttlMs: 60_000, maxEntries: 1_000 })
async function readOwnerText(
  db: Kysely<Database>,
  tenantId: string,
  userId: string
): Promise<OwnerTextObservation> {
  return ownerTextCache.resolve(`${tenantId}:${userId}`, async () => {
    const result = await agentSessionRepository.readOwnerTextObservation(agentSessionRepository.agentSessionScope(tenantId, db))
    return { ...(result.rows[0] ?? { attempts: 0, verified: 0, missing: 0, diagnostic_gaps: [], latest: [] }), observed_at: new Date().toISOString() }
  })
}

/** The normal monitor and TEST-copy acceptance use this same Owner-only delivery path. */
export async function syncOwnerEarlyWarnings(
  db: Kysely<Database>,
  options: { filePath?: string } = {}
) {
  const demo = environment() === 'demo'
  const result = await readEarlyWarningFindings(
    demo ? { ...options, includeCoordination: true } : options,
  )
  const write = (target: Kysely<Database>) => new NotificationService(target).syncPipelineFindings({
    scope: 'workspace',
    environment: environment(),
    tenantId: EARLY_WARNING_OWNER_TENANT,
    recipientUserId: EARLY_WARNING_OWNER_USER,
    findings: result.findings,
    measuredCodes: [],
    measuredKeys: result.measuredKeys,
  })
  // Publish replacements and retire the previous keys together so a reader sees one bell snapshot.
  await runWithDatabaseTenantContext({
    tenantId: EARLY_WARNING_OWNER_TENANT,
    userId: EARLY_WARNING_OWNER_USER,
    tenantRole: 'admin',
    isPlatformAdmin: false,
  }, () => demo && !db.isTransaction ? db.transaction().execute(write) : write(db))
  return result
}

export async function checkPipelines(
  db: Kysely<Database>,
  previous: StoredSnapshot | null,
  options: { earlyWarningFilePath?: string } = {}
): Promise<StoredSnapshot> {
  const measurementStartedAt = new Date().toISOString()
  const workerResult =
    await sql<WorkerState>`SELECT last_seen_at,status,heartbeat_enabled,config,queues
    FROM runtime_instance_heartbeat WHERE runtime_role='core_worker' AND config->>'runtime_environment'=${environment()}
    AND process_name <> 'sara-core-worker-demo-chat'
    ORDER BY last_seen_at DESC LIMIT 1`.execute(db)
  const worker = workerResult.rows[0] ?? null
  const state = workerState(worker)
  // Filesystem/container observation is independent of the tenant-scoped DB sequence.
  const cpuObservation = state === 'unknown'
    ? Promise.resolve({ observations: [], complete: false }) : readCpuEarlySignalObservations()
  const platformFindings: PipelineFinding[] = []
  const notifications = new NotificationService(db)
  if (state === 'stalled')
    platformFindings.push(
      finding(
        'worker',
        'worker',
        'Hintergrundverarbeitung steht',
        'Die eingeschaltete Hintergrundverarbeitung hat sich seit mehr als 2 Minuten nicht mehr gemeldet.',
        { title: 'Background processing has stopped',
          body: 'Background processing is switched on but has not reported for more than 2 minutes.' }
      )
    )
  const tenants = await sql<{ tenant_id: string; user_id: string }>`
    SELECT DISTINCT ON (p.tenant_id) p.tenant_id,p.user_id FROM user_profiles p
    WHERE p.user_id IS NOT NULL AND p.tenant_id IS NOT NULL AND (
      EXISTS(SELECT 1 FROM user_roles r WHERE r.tenant_id=p.tenant_id AND r.user_id=p.user_id AND r.role='admin')
      OR (NOT EXISTS(SELECT 1 FROM user_roles r WHERE r.tenant_id=p.tenant_id AND r.user_id=p.user_id) AND p.role IN('admin','owner')))
    ORDER BY p.tenant_id,p.id
  `.execute(db)
  let count = platformFindings.length
  let incomplete = state === 'unknown'
  if (tenants.rows.some((tenant) => tenant.tenant_id === EARLY_WARNING_OWNER_TENANT)) {
    const earlyWarnings = await syncOwnerEarlyWarnings(
      db,
      options.earlyWarningFilePath ? { filePath: options.earlyWarningFilePath } : undefined
    )
    count += earlyWarnings.findings.length
    if (!earlyWarnings.complete) incomplete = true
  }
  // A platform key can be resolved only when every workspace that can contribute to it
  // has measured it. An unrelated missing probe must not retain a proven recovery.
  let platformMeasuredKeys: Set<string> | null = null
  const ownerText = emptyOwnerText()
  const discoveryCursors = { ...previous?.discovery_cursors }
  const earlyPipelines: EarlySignalPipelineObservation[] = []
  let earlyInventoryComplete = true
  const emailCanarySnapshot = await new HeartbeatEmailCanarySettingsService(db)
    .getSnapshot(new Date(measurementStartedAt))
    .catch(() => HEARTBEAT_EMAIL_CANARY_SETTINGS_UNAVAILABLE_SNAPSHOT)
  const enabledLanes = new Set(
    Array.isArray(worker?.config.heartbeat_enabled_lanes)
      ? (worker.config.heartbeat_enabled_lanes as string[])
      : []
  )
  let leases = emptyLeases()
  const measuredLeaseKeys: string[] = []
  if (state === 'running' && worker?.heartbeat_enabled === true) {
    const cutoff =
      typeof worker.config.background_processing_cutoff_utc === 'string'
        ? new Date(worker.config.background_processing_cutoff_utc)
        : null
    const tenantIds =
      worker.config.heartbeat_allow_all_tenants === true
        ? undefined
        : Array.isArray(worker.config.heartbeat_tenant_allowlist)
          ? (worker.config.heartbeat_tenant_allowlist as string[])
          : []
    leases = await new HeartbeatHealthStore(db).getStuckLeaseCounts(
      PIPELINE_THRESHOLDS.lease_stale_seconds,
      { sourceCutoff: cutoff, tenantIds }
    )
    for (const key of Object.keys(leases) as Array<keyof StuckLeaseCounts>) {
      if (
        !enabledLanes.has(LEASE_LANES[key]) ||
        (key === 'activity_aggregate' &&
          worker.config.heartbeat_activity_aggregate_enabled !== true)
      ) {
        leases[key] = 0
        measuredLeaseKeys.push(`leases:${key}`)
        continue
      }
      // A first positive sample is not recovery of an existing warning. Wait for the
      // second sample before opening a new warning, but only zero proves recovery.
      if (leases[key] === 0) measuredLeaseKeys.push(`leases:${key}`)
      if (
        leases[key] > 0 &&
        previous?.checked_at &&
        Date.now() - Date.parse(previous.checked_at) <=
          PIPELINE_THRESHOLDS.cadence_seconds * 2000 &&
        (previous.lease_counts?.[key] ?? 0) > 0
      ) {
        platformFindings.push(
          finding(
            'leases',
            `leases:${key}`,
            `${notificationLabel({ key: LEASE_LANES[key], kind: 'heartbeat_lane' } as RunInventoryEntry)}: ${leases[key]} Sperren hängen`,
            `${leases[key]} abgelaufene Sperren: in zwei aufeinanderfolgenden Prüfungen, jeweils seit mehr als 60 Sekunden.`,
            { title: `${englishNotificationLabel({ key: LEASE_LANES[key], kind: 'heartbeat_lane' } as RunInventoryEntry)}: ${leases[key]} stuck leases`,
              body: `${leases[key]} expired leases: in two checks in a row, each for more than 60 seconds.` }
          )
        )
      } else if (leases[key] > 0) incomplete = true
    }
  }
  for (const tenant of tenants.rows) {
    await runWithDatabaseTenantContext(
      {
        tenantId: tenant.tenant_id,
        userId: tenant.user_id,
        tenantRole: 'admin',
        isPlatformAdmin: false,
      },
      async () => {
        const findings: PipelineFinding[] = []
        const measuredCodes: string[] = []
        const measuredKeys: string[] = []
        const tenantPlatformMeasuredKeys = new Set<string>()
        try {
          await notifications.resolveFinishedConditions(tenant.tenant_id)
          await notifications.resolveRecoveredProviderIssues(tenant.tenant_id)
          await reconcilePendingErrors(db, tenant.tenant_id)
        } catch {
          incomplete = true
        }
        try {
          const text = await readOwnerText(db, tenant.tenant_id, tenant.user_id)
          if (!ownerText.observed_at || text.observed_at < ownerText.observed_at) ownerText.observed_at = text.observed_at
          ownerText.attempts_24h += Number(text.attempts)
          ownerText.verified_traces_24h += Number(text.verified)
          ownerText.missing_traces_24h += Number(text.missing)
          // Proof failures remain internal diagnostics, never a user notification.
          ownerText.diagnostic_gaps_24h = (ownerText.diagnostic_gaps_24h ?? 0) + text.diagnostic_gaps.length
          if (text.diagnostic_gaps.length || Number(text.missing) > 0) incomplete = true
        } catch {
          incomplete = true
          measuredCodes.length = 0
        }
        // The owner-text user-alert channel is retired, regardless of diagnostic availability.
        // This resolves its former rows without claiming that a missing proof recovered.
        measuredCodes.push('owner_text')
        if (state === 'running') {
          try {
            const inventory = await new RunInventoryService(db).getInventory({
              tenantId: tenant.tenant_id,
              userId: tenant.user_id,
              observeOnly: true,
            })
            const inventorySampledAt = new Date()
            try {
              const early = await readPipelineEarlySignalObservations(db, {
                tenantId: tenant.tenant_id,
                entries: inventory.entries,
                sourceCutoffAt: typeof worker?.config.background_processing_cutoff_utc === 'string'
                  ? new Date(worker.config.background_processing_cutoff_utc) : undefined,
                now: inventorySampledAt,
                label: notificationLabel,
                workerConfig: worker?.config, emailCanarySnapshot,
                preparedMeasuredAt: inventory.probes.find(probe => probe.source === 'prepared_job')?.measured_at,
              })
              earlyPipelines.push(...early.observations)
              if (!early.complete) earlyInventoryComplete = false
            } catch {
              earlyInventoryComplete = false
              incomplete = true
            }
            const measurable = inventory.probes.every((probe) => probe.ok)
            if (
              !measurable ||
              inventory.entries.some(
                (entry) => eligibleEntry(entry) && entry.observed.source_cutoff?.unknown_pending
              )
            )
              incomplete = true
            const seen = new Set<string>()
            for (const entry of inventory.entries) {
              if (entry.key.includes('#')) continue
              const platform =
                entry.kind === 'queue_worker' ||
                entry.observed.scope === 'worker' ||
                entry.control.scope === 'platform'
              const queued = entry.kind === 'queue_worker'
              const keys = [`${queued ? 'queue' : 'pipeline'}:${entry.id}`, `failures:${entry.id}`]
              // Off is authoritative even if its ledger is unavailable. Otherwise require this
              // entry's observations and binding; unknown measurements retain their own warning.
              if (isRunInventoryOff(entry) || (eligibleEntry(entry) && entry.observed.measured)) {
                // Source-time unknowns cannot prove a no-output finding recovered. Actual failure
                // counts still come from the complete ledger and are independently measurable.
                const measured =
                  entry.verdict === 'unknown' && entry.observed.source_cutoff?.unknown_pending
                    ? keys.slice(1)
                    : keys
                if (platform) measured.forEach((key) => tenantPlatformMeasuredKeys.add(key))
                else measuredKeys.push(...measured)
              }
              if (!eligibleEntry(entry)) continue
              const physicalKey = entry.parent_key ?? entry.id
              if (seen.has(physicalKey)) continue
              if (
                entry.verdict === 'not_running' &&
                (!['event', 'request', 'manual', 'tool'].includes(entry.trigger.kind ?? '') ||
                  (entry.observed.pending ?? 0) > 0)
              ) {
                const item = finding(
                  queued ? 'queue' : 'pipeline',
                  `${queued ? 'queue' : 'pipeline'}:${entry.id}`,
                  `${notificationLabel(entry)}: ${queued ? 'Warteschlange wird nicht verarbeitet' : 'macht nichts fertig'}`,
                  `${notificationLabel(entry)}: Der eingeschaltete Ablauf hat kein aktuelles Ergebnis. Details stehen in der Prozessübersicht.`,
                  { title: `${englishNotificationLabel(entry)}: ${queued ? 'the queue is not being processed' : 'nothing gets finished'}`,
                    body: `${englishNotificationLabel(entry)}: The switched-on process has no current result. Details are in the process overview.` }
                )
                if (platform) platformFindings.push(item)
                else findings.push(item)
                seen.add(physicalKey)
              }
              const failures = entry.observed.failed_24h ?? 0
              if (failures >= PIPELINE_THRESHOLDS.failure_count_24h) {
                const item = finding(
                  'failures',
                  `failures:${entry.id}`,
                  `${notificationLabel(entry)}: ${failures} Fehler in 24 Stunden`,
                  `${notificationLabel(entry)}: ${failures} Fehler in den letzten 24 Stunden. Details stehen in der Prozessübersicht.`,
                  { title: `${englishNotificationLabel(entry)}: ${failures} errors in 24 hours`,
                    body: `${englishNotificationLabel(entry)}: ${failures} errors in the last 24 hours. Details are in the process overview.` }
                )
                if (platform) platformFindings.push(item)
                else findings.push(item)
              }
            }
            const embedding = inventory.entries.find(
              (entry) => entry.kind === 'prepared_lane' && entry.key === 'prepared.embedding'
            )
            const cutoff =
              typeof worker?.config.background_processing_cutoff_utc === 'string'
                ? worker.config.background_processing_cutoff_utc
                : null
            if (embedding && isRunInventoryOff(embedding)) measuredCodes.push('embedding')
            else if (
              embedding &&
              eligibleEntry(embedding) &&
              (environment() !== 'demo' || cutoff)
            ) {
              const coverage = await readCoverage(db, tenant.tenant_id, cutoff)
              measuredCodes.push('embedding')
              if (
                coverage.eligible > 0 &&
                coverage.covered * 100 < PIPELINE_THRESHOLDS.coverage_percent * coverage.eligible
              ) {
                findings.push(
                  finding(
                    'embedding',
                    'embedding',
                    'Einbettung macht nichts fertig',
                    `${coverage.covered} von ${coverage.eligible} neuen eingehenden Mails der letzten 7 Tage haben aktuelle Einbettungen. Erforderlich: mindestens 95 %. Ausgeblendete Mails, verworfener Spam und Mails ohne KI-Freigabe sind ausgenommen.`,
                    { title: 'Embedding gets nothing finished',
                      body: `${coverage.covered} of ${coverage.eligible} new incoming emails of the last 7 days have current embeddings. Required: at least 95 %. Hidden emails, discarded spam and emails without AI permission are excluded.` }
                  )
                )
              }
            } else incomplete = true
          } catch {
            incomplete = true
            earlyInventoryComplete = false
          }
        } else if (state === 'off') {
          // Only explicitly configured-off work has no processing obligation. A restart
          // or unavailable worker measurement cannot prove dependent warnings recovered.
          measuredCodes.push('pipeline', 'queue', 'leases', 'failures', 'embedding')
        }
        try {
          const config = worker?.config
          const allowAll = config?.heartbeat_prepared_work_allow_all_tenants === true
          const allowlist = config?.heartbeat_prepared_work_tenant_allowlist
          const cutoffValue = config?.background_processing_cutoff_utc
          const cutoff = typeof cutoffValue === 'string' ? new Date(cutoffValue) : undefined
          if (
            state === 'unknown' ||
            state === 'stalled' ||
            (state === 'running' &&
              (worker?.heartbeat_enabled == null ||
                !Array.isArray(config?.heartbeat_enabled_lanes) ||
                (!allowAll && !Array.isArray(allowlist)) ||
                (cutoff && !Number.isFinite(cutoff.getTime())) ||
                (environment() === 'demo' && (!cutoff || !Number.isFinite(cutoff.getTime())))))
          )
            throw new Error('DISCOVERY_MONITOR_SCOPE_UNKNOWN')
          const discovery = await observeDiscoveryProgress(db, {
            tenantId: tenant.tenant_id,
            enabled:
              state === 'running' &&
              worker?.heartbeat_enabled === true &&
              enabledLanes.has('prepared.advance') &&
              (allowAll || (Array.isArray(allowlist) && allowlist.includes(tenant.tenant_id))),
            sourceCutoffAt: cutoff,
            previous: previous?.discovery_cursors?.[tenant.tenant_id] ?? {},
            now: new Date(),
          })
          discoveryCursors[tenant.tenant_id] = discovery.observations
          findings.push(...discovery.findings)
          measuredCodes.push(...discovery.measuredCodes)
          measuredKeys.push(...discovery.measuredKeys)
          if (!discovery.complete) incomplete = true
        } catch {
          incomplete = true
        }
        try {
          // The API monitor's env is not the worker's effective background admission.
          const allowlist = worker?.config.heartbeat_tenant_allowlist
          const allowAll = worker?.config.heartbeat_allow_all_tenants
          if (!Array.isArray(allowlist) || !allowlist.every(id => typeof id === 'string') || typeof allowAll !== 'boolean') {
            throw new Error('MAIL_SYNC_ADMISSION_UNKNOWN')
          }
          const mailSync = await observeMailSyncSilence(db, tenant.tenant_id, new Date(), readHeartbeatTenantRolloutGate({
            HEARTBEAT_TENANT_ALLOWLIST: allowlist.join(','), HEARTBEAT_ALLOW_ALL_TENANTS: String(allowAll),
          }))
          findings.push(...mailSync.findings)
          measuredCodes.push(...mailSync.measuredCodes)
        } catch {
          incomplete = true
        }
        platformMeasuredKeys =
          platformMeasuredKeys === null
            ? tenantPlatformMeasuredKeys
            : new Set<string>(
                [...platformMeasuredKeys].filter((key) => tenantPlatformMeasuredKeys.has(key))
              )
        count += findings.length
        await notifications.syncPipelineFindings({
          scope: 'workspace',
          environment: environment(),
          tenantId: tenant.tenant_id,
          findings,
          measuredCodes,
          measuredKeys,
        })
      }
    )
  }
  // The same five-minute measurement owns all S-3 signals and their confirmation state.
  // A failed source never contributes measured keys, so it cannot close a retained warning.
  const cpu = await cpuObservation
  const measurementTime = new Date()
  let dailySnapshot = previous?.daily_metrics
  let daily = emptyDailyMetrics()
  if (isAfterViennaNoon(measurementTime)) {
    if (isDailyMetricsFresh(dailySnapshot, measurementTime.getTime())) {
      daily = dailySnapshot.observations
    } else {
      try {
        daily = await readDailyEarlySignalMetrics(db, measurementTime)
      } catch {
        daily = emptyDailyMetrics()
      }
      dailySnapshot = { attempted_at: measurementTime.toISOString(), observations: daily }
    }
  }
  // Inventory contains the same physical platform lanes in several workspaces. Aggregate each
  // stable entry id; a missing contributing measurement makes that whole entry unknown.
  const pipelineGroups = new Map<string, EarlySignalPipelineObservation>()
  for (const observation of earlyPipelines) {
    const prior = pipelineGroups.get(observation.id)
    if (!prior) { pipelineGroups.set(observation.id, { ...observation }); continue }
    prior.enabled ||= observation.enabled
    prior.measured &&= observation.measured
    prior.rateApplicable = prior.rateApplicable !== false && observation.rateApplicable !== false
    if (observation.sampledAt && (!prior.sampledAt || observation.sampledAt < prior.sampledAt))
      prior.sampledAt = observation.sampledAt
    for (const field of ['arrivals60m', 'completed60m', 'pendingCount'] as const)
      prior[field] = prior[field] === null || observation[field] === null
        ? null : prior[field]! + observation[field]!
    if (observation.oldestEligiblePendingAt && (!prior.oldestEligiblePendingAt ||
      observation.oldestEligiblePendingAt < prior.oldestEligiblePendingAt))
      prior.oldestEligiblePendingAt = observation.oldestEligiblePendingAt
  }
  const early = evaluateEarlySignals({
    now: new Date(), workerState: state,
    inventoryComplete: earlyInventoryComplete && state !== 'unknown' && state !== 'stalled',
    pipelines: [...pipelineGroups.values()], cpuGroups: cpu.observations,
    cpuComplete: cpu.complete, daily, previous: previous?.early_signals,
  })
  if (state !== 'unknown') platformFindings.push(...early.findings)
  if (!early.complete) incomplete = true
  const uniquePlatform = Array.from(
    new Map(platformFindings.map((item) => [item.key, item])).values()
  )
  count += uniquePlatform.length - (state === 'stalled' ? 1 : 0)
  await notifications.syncPipelineFindings({
    scope: 'platform',
    environment: environment(),
    findings: uniquePlatform,
    measuredKeys: [...(platformMeasuredKeys ?? []), ...measuredLeaseKeys, ...(state === 'unknown' ? [] : early.measuredKeys)],
    measuredCodes:
      state === 'unknown'
        ? []
        : [
            'worker',
            ...(state === 'off' ? ['leases', 'pipeline', 'queue', 'failures', 'oldest_wait', 'backlog_growth'] : []),
            ...(state === 'running' && worker?.heartbeat_enabled === false ? ['leases'] : []),
          ],
  })
  ownerText.state = ownerText.verified_traces_24h > 0 ? 'partial' : 'unmeasured'
  return {
    status: count > 0 ? 'stalled' : incomplete ? 'unknown' : 'ok',
    checked_at: new Date().toISOString(),
    worker: state,
    stalled_count: count,
    measurement_complete: !incomplete,
    thresholds: PIPELINE_THRESHOLDS,
    owner_text: ownerText,
    environment: environment(),
    measurement_started_at: measurementStartedAt,
    lease_counts: leases,
    discovery_cursors: discoveryCursors,
    early_signals: early.cursor,
    daily_metrics: dailySnapshot,
  }
}

/**
 * API processes share an advisory lock for each check. The latest stored snapshot keeps
 * staggered timers from running the same check within one cadence.
 */
export function startPipelineMonitoring(options: {
  runtimeInstanceId: string
  heartbeatConfig: Record<string, unknown>
  /** Optional server-owned source for the 23.8 TEST-copy acceptance; other probes are unchanged. */
  earlyWarningFilePath?: string
}): { stop(): Promise<void> } {
  let stopped = false
  let wake: (() => void) | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      wake = resolve
      timer = setTimeout(() => {
        timer = null
        wake = null
        resolve()
      }, ms)
      timer.unref()
    })
  const completion = (async () => {
    await pause(PIPELINE_THRESHOLDS.initial_delay_seconds * 1000)
    while (!stopped) {
      try {
        await createDbStatementCounterScope('job:pipeline-monitor').run(() =>
          platformContext(() =>
            getDatabase()
              .connection()
              .execute(async (connection) => {
                const lockKey = `sara:pipeline-monitor:${environment()}`
                const lock = await sql<{
                  locked: boolean
                }>`SELECT pg_try_advisory_lock(hashtextextended(${lockKey},0)) AS locked`.execute(connection)
                if (!lock.rows[0]?.locked) return
                try {
                  const previous = await readSnapshot(connection, true)
                  const due = !previous ||
                    Date.now() - Date.parse(previous.checked_at ?? '') >= PIPELINE_THRESHOLDS.cadence_seconds * 1000
                  if (stopped || !due) return
                  const snapshot = await checkPipelines(connection, previous, {
                    earlyWarningFilePath: options.earlyWarningFilePath,
                  })
                  if (stopped) return
                  options.heartbeatConfig.pipeline_monitoring = snapshot
                  await sql`UPDATE runtime_instance_heartbeat SET config=jsonb_set(COALESCE(config,'{}'::jsonb),'{pipeline_monitoring}',${JSON.stringify(snapshot)}::jsonb)
                    WHERE instance_id=${options.runtimeInstanceId} AND runtime_role='core_api'`.execute(connection)
                } finally {
                  await sql`SELECT pg_advisory_unlock(hashtextextended(${lockKey},0))`.execute(connection)
                }
              })
          )
        )
      } catch {
        // Never log query text, tenant identifiers, provider details, or mail from a failed probe.
        console.error('[pipeline-monitor] check failed; next attempt in 5 minutes')
      }
      if (!stopped) await pause(PIPELINE_THRESHOLDS.cadence_seconds * 1000)
    }
  })()
  return {
    async stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      wake?.()
      await completion
    },
  }
}
