import { heartbeatEmailScope, readEmailLaneRate } from '../db/repositories/emailMessage'
import * as agentSessionRepository from '../db/repositories/agentSession'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { getHeartbeatLaneContracts } from '../heartbeat/laneContracts'
import type { HeartbeatEmailCanarySnapshot } from '../heartbeat/rollout'
import {
  readHeartbeatTenantRolloutGate, resolveHeartbeatTenantGateForRuntime,
  resolveHeartbeatEmailCanaryLaneDiscoveryScope, isHeartbeatEmailCanaryDiscoveryEmpty,
} from '../heartbeat/rollout'
import { getCapturedRuntimeEnvironmentIfPresent } from '../config/runtimeEnvironment'
import type { LaneModuleOptions } from '../heartbeat/lanes/types'
import { readFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve, sep } from 'node:path'
import type { RunInventoryEntry } from '../services/RunInventoryService'
import { originalMailArrivedAfter } from '../services/prepared-work/PreparedWorkAdmissionService'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import type { PipelineFinding } from '../services/NotificationService'

export const EARLY_SIGNAL_THRESHOLDS = Object.freeze({
  oldestWaitMinutes: 60,
  cpuPressurePercent: 5,
  dailyDeviationRatio: 0.5,
  minimumDailyRuns: 10,
  /** The monitoring cadence is 5 minutes; use the existing monitor’s two-cadence freshness bound. */
  previousSampleMaxAgeMs: 10 * 60_000,
})

export type DailyMetricKey =
  | 'time_to_understand'
  | 'first_main_input_tokens'
  | 'cached_token_share'
  | 'tool_error_rate'

export interface EarlySignalPipelineObservation {
  id: string
  label: string
  /** Whether the lane is enabled according to the already measured inventory. */
  enabled: boolean
  /** False means inventory/source completeness cannot prove this lane's current state. */
  measured: boolean
  /** S2 applies only to canonical heartbeat lanes; inventory-only lanes resolve backlog from S1. */
  rateApplicable?: boolean
  /** When present, S1's age is measured at this source sample time. */
  sampledAt?: string | null
  /** Null is a measured empty queue only when `measured` is true. */
  oldestEligiblePendingAt: string | null
  arrivals60m: number | null
  completed60m: number | null
  pendingCount: number | null
}

export interface EarlySignalCpuObservation {
  id: string
  label: string
  measured: boolean
  /** A cgroup cpu.pressure some avg60 value, expressed as percent. */
  someAvg60Percent: number | null
}

export interface DailyMetricObservation {
  measured: boolean
  current: number | null
  baselineMedian: number | null
  /** Number of eligible, real runs contributing to the current day's sample. */
  runCount: number
}



export interface EarlySignalsCursor {
  pipeline?: Record<string, {
    sampledAt: string
    underDrain: boolean
    pendingCount: number
  }>
  cpu?: Record<string, {
    sampledAt: string
    high: boolean
  }>
}

export interface EarlySignalsInput {
  now: string | Date
  workerState: 'running' | 'off' | 'stalled' | 'unknown'
  /** False if any enabled-lane inventory source could not be read completely. */
  inventoryComplete: boolean
  pipelines: readonly EarlySignalPipelineObservation[]
  /** The two contract sources: the PM2 process group and sara-demo-db-1. */
  cpuGroups: readonly EarlySignalCpuObservation[]
  cpuComplete: boolean
  daily: Record<DailyMetricKey, DailyMetricObservation>
  previous?: EarlySignalsCursor
}

export interface EarlySignalsResult {
  findings: PipelineFinding[]
  measuredKeys: string[]
  complete: boolean
  cursor: EarlySignalsCursor
}

const DAILY_METRICS: ReadonlyArray<{ key: DailyMetricKey; label: string; lowerIsWorse: boolean }> = [
  { key: 'time_to_understand', label: 'Zeit bis „Ich verstehe“', lowerIsWorse: false },
  { key: 'first_main_input_tokens', label: 'Eingabe-Tokens des ersten Hauptaufrufs', lowerIsWorse: false },
  { key: 'cached_token_share', label: 'Anteil zwischengespeicherter Tokens', lowerIsWorse: true },
  { key: 'tool_error_rate', label: 'Werkzeugfehlerquote', lowerIsWorse: false },
]

function validNumber(value: number | null): value is number {
  return value !== null && Number.isFinite(value) && value >= 0
}

function numberText(value: number, maximumFractionDigits = 1): string {
  return new Intl.NumberFormat('de-AT', { maximumFractionDigits }).format(value)
}

function dailyMetricText(key: DailyMetricKey, value: number): string {
  if (key === 'cached_token_share' || key === 'tool_error_rate')
    return new Intl.NumberFormat('de-AT', { style: 'percent', maximumSignificantDigits: 3 }).format(value)
  const formatted = new Intl.NumberFormat('de-AT', { maximumSignificantDigits: 4 })
  return key === 'time_to_understand' ? `${formatted.format(value * 1000)} ms` : `${formatted.format(value)} Tokens`
}

function validTimestamp(value: string): number | null {
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? timestamp : null
}

function priorIsFresh(sampledAt: string | undefined, nowMs: number): boolean {
  if (!sampledAt) return false
  const timestamp = validTimestamp(sampledAt)
  return timestamp !== null && timestamp <= nowMs &&
    nowMs - timestamp <= EARLY_SIGNAL_THRESHOLDS.previousSampleMaxAgeMs
}

export function isAfterViennaNoon(now: Date): boolean {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Vienna',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now).reduce<Record<string, string>>((result, part) => {
    if (part.type !== 'literal') result[part.type] = part.value
    return result
  }, {})
  return Number(parts.hour) > 12 || (Number(parts.hour) === 12 && Number(parts.minute) >= 0)
}

function finding(code: string, key: string, title: string, body: string): PipelineFinding {
  return { code, key, title, body }
}

/** Pure evaluation only. Callers own tenant/source scope and the measurement queries. */
export function evaluateEarlySignals(input: EarlySignalsInput): EarlySignalsResult {
  const now = input.now instanceof Date ? input.now : new Date(input.now)
  const nowMs = now.getTime()
  if (!Number.isFinite(nowMs)) {
    return {
      findings: [], measuredKeys: [], complete: false,
      cursor: input.previous ?? {},
    }
  }
  const findings: PipelineFinding[] = []
  const measuredKeys: string[] = []
  const cursor: EarlySignalsCursor = {
    pipeline: { ...(input.previous?.pipeline ?? {}) },
    cpu: { ...(input.previous?.cpu ?? {}) },
  }
  let complete = Number.isFinite(nowMs) && input.inventoryComplete && input.cpuComplete
  const workerAvailable = input.workerState === 'running' || input.workerState === 'off'

  if (!workerAvailable) {
    complete = false
    cursor.pipeline = {}
  } else {
    for (const lane of input.pipelines) {
      const oldestKey = `oldest_wait:${lane.id}`
      const backlogKey = `backlog_growth:${lane.id}`
      const keys = [oldestKey, backlogKey]

      // Configured-off lanes are explicit measurements. A worker switched fully off is also
      // authoritative, provided the scoped inventory contains the lane's current state.
      if (!lane.enabled || input.workerState === 'off') {
        if (lane.measured || (input.workerState === 'off' && lane.rateApplicable !== false))
          measuredKeys.push(...keys)
        else complete = false
        delete cursor.pipeline?.[lane.id]
        continue
      }
      if (!lane.measured) {
        complete = false
        delete cursor.pipeline?.[lane.id]
        continue
      }

      const sampledAt = lane.sampledAt === undefined ? nowMs
        : lane.sampledAt === null ? null : validTimestamp(lane.sampledAt)
      if (sampledAt === null || sampledAt > nowMs ||
          nowMs - sampledAt > EARLY_SIGNAL_THRESHOLDS.previousSampleMaxAgeMs) {
        complete = false
        delete cursor.pipeline?.[lane.id]
        continue
      }

      const oldestAt = lane.oldestEligiblePendingAt === null
        ? null
        : validTimestamp(lane.oldestEligiblePendingAt)
      let oldestMeasured = true
      if (lane.oldestEligiblePendingAt !== null &&
          (oldestAt === null || oldestAt > sampledAt)) {
        complete = false
        oldestMeasured = false
      } else {
        measuredKeys.push(oldestKey)
        const waitedMs = oldestAt === null ? 0 : sampledAt - oldestAt
        if (oldestAt !== null && waitedMs > EARLY_SIGNAL_THRESHOLDS.oldestWaitMinutes * 60_000) {
          const totalMinutes = Math.floor(waitedMs / 60_000)
          const hours = Math.floor(totalMinutes / 60)
          const minutes = totalMinutes % 60
          findings.push(finding(
            'oldest_wait', oldestKey,
            `${lane.label}: wartet seit über einer Stunde`,
            `Der älteste wartende Auftrag liegt seit ${hours} Std. ${minutes} Min. Details in der Prozessübersicht.`
          ))
        }
      }

      if (lane.rateApplicable === false) {
        if (oldestMeasured && validNumber(lane.pendingCount)) measuredKeys.push(backlogKey)
        else complete = false
        delete cursor.pipeline?.[lane.id]
        continue
      }

      if (!validNumber(lane.arrivals60m) || !validNumber(lane.completed60m) ||
          !validNumber(lane.pendingCount)) {
        complete = false
        delete cursor.pipeline?.[lane.id]
        continue
      }

      const underDrain = lane.completed60m < lane.arrivals60m
      const previous = cursor.pipeline?.[lane.id]
      const hasPrior = priorIsFresh(previous?.sampledAt, nowMs)
      const pendingGrowing = hasPrior && lane.pendingCount > previous!.pendingCount
      if (underDrain && !hasPrior) {
        // A positive sample is only the first half of the two-check condition. Keep the
        // existing finding open until a consecutive sample confirms it or disproves it.
        complete = false
      } else {
        measuredKeys.push(backlogKey)
        if (underDrain && previous?.underDrain && pendingGrowing) {
          findings.push(finding(
            'backlog_growth', backlogKey,
            `${lane.label}: Rückstand wächst`,
            `In der letzten Stunde wurden ${numberText(lane.arrivals60m, 0)} Aufträge neu angelegt und ${numberText(lane.completed60m, 0)} abgeschlossen. Gezählt wird ab der Übernahme zur Verarbeitung; Wiederöffnungen ohne neuen Auftrag zählen nicht als neu.`
          ))
        }
      }
      if (cursor.pipeline) cursor.pipeline[lane.id] = {
        sampledAt: now.toISOString(), underDrain, pendingCount: lane.pendingCount,
      }
    }
  }

  if (input.cpuGroups.length !== 2) complete = false
  for (const group of input.cpuGroups) {
    const key = `cpu_pressure:${group.id}`
    if (!group.measured || !validNumber(group.someAvg60Percent)) {
      complete = false
      delete cursor.cpu?.[group.id]
      continue
    }
    const high = group.someAvg60Percent > EARLY_SIGNAL_THRESHOLDS.cpuPressurePercent
    const previous = cursor.cpu?.[group.id]
    const hasPrior = priorIsFresh(previous?.sampledAt, nowMs)
    if (high && !hasPrior) {
      complete = false
    } else {
      measuredKeys.push(key)
      if (high && previous?.high) {
        findings.push(finding(
          'cpu_pressure', key,
          `Rechenzeit knapp: ${group.label}`,
          `SARA wartete in den letzten Minuten ${numberText(group.someAvg60Percent)} % der Zeit auf Rechenzeit.`
        ))
      }
    }
    if (cursor.cpu) cursor.cpu[group.id] = { sampledAt: now.toISOString(), high }
  }

  if (!isAfterViennaNoon(now)) {
    // The daily condition explicitly applies from noon. The observed clock proves that
    // yesterday's daily condition is out of scope; this is not a fabricated healthy sample.
    measuredKeys.push(...DAILY_METRICS.map(metric => `daily_metric:${metric.key}`))
  } else {
    for (const metric of DAILY_METRICS) {
      const observation = input.daily[metric.key]
      const key = `daily_metric:${metric.key}`
      if (!observation?.measured || !validNumber(observation.current) ||
          !validNumber(observation.baselineMedian) ||
          !Number.isInteger(observation.runCount) || observation.runCount < EARLY_SIGNAL_THRESHOLDS.minimumDailyRuns) {
        complete = false
        continue
      }
      measuredKeys.push(key)
      const ratio = EARLY_SIGNAL_THRESHOLDS.dailyDeviationRatio
      const unusual = metric.lowerIsWorse
        ? observation.current < observation.baselineMedian * (1 - ratio)
        : observation.current > observation.baselineMedian * (1 + ratio)
      if (unusual) {
        findings.push(finding(
          'daily_metric', key,
          `Tageswert auffällig: ${metric.label}`,
          `Heute ${dailyMetricText(metric.key, observation.current)}, sonst ${dailyMetricText(metric.key, observation.baselineMedian)} (Median der letzten 7 Tage).`
        ))
      }
    }
  }

  return { findings, measuredKeys: [...new Set(measuredKeys)], complete, cursor }
}

/**
 * Read the four daily signals over Vienna calendar days. The caller owns invocation cadence and
 * tenant/source scope. This query performs no writes and contains no provider or runtime calls.
 */
export async function readDailyEarlySignalMetrics(
  db: Kysely<Database>,
  now: Date,
): Promise<Record<DailyMetricKey, DailyMetricObservation>> {
  const unmeasured = (): DailyMetricObservation => ({
    measured: false, current: null, baselineMedian: null, runCount: 0,
  })
  const result: Record<DailyMetricKey, DailyMetricObservation> = {
    time_to_understand: unmeasured(),
    first_main_input_tokens: unmeasured(),
    cached_token_share: unmeasured(),
    tool_error_rate: unmeasured(),
  }
  if (!Number.isFinite(now.getTime()) || !isAfterViennaNoon(now)) return result

  const samples: agentSessionRepository.AgentSessionDailyMetricSample[] = []
  let tenantAfter: string | null = null
  do {
    const tenants = await agentSessionRepository.listAgentSessionRecoveryTenantsPage({ after: tenantAfter })
    for (const tenant of tenants.rows) {
      let after: string | null = null
      do {
        const sample = await runWithDatabaseTenantContext({ ...getDatabaseTenantContext(), tenantId: tenant.id, isPlatformAdmin: false },
          () => agentSessionRepository.listAgentSessionDailyMetricSamplesPage(agentSessionRepository.agentSessionScope(tenant.id, db), now, { after }))
        samples.push(...sample.rows)
        after = sample.next
      } while (after)
    }
    tenantAfter = tenants.next
  } while (tenantAfter)

  const todayParts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Vienna', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now)
  const datePart = (type: 'year' | 'month' | 'day') => todayParts.find(part => part.type === type)!.value
  const today = `${datePart('year')}-${datePart('month')}-${datePart('day')}`
  const median = (values: number[]) => {
    const ordered = [...values].sort((left, right) => left - right)
    const middle = Math.floor(ordered.length / 2)
    return ordered.length % 2 ? ordered[middle]! : (ordered[middle - 1]! + ordered[middle]!) / 2
  }
  const runCounts = new Map<string, number>()
  const metrics = new Map<DailyMetricKey, Map<string, number[]>>()
  const tools = new Map<string, { errors: number; steps: number; runs: number }>()
  for (const sample of samples) {
    if (sample.metric === 'run_count') {
      runCounts.set(sample.local_day, (runCounts.get(sample.local_day) ?? 0) + Number(sample.eligible_runs))
    } else if (sample.metric === 'tool_error_rate') {
      const day = tools.get(sample.local_day) ?? { errors: 0, steps: 0, runs: 0 }
      day.errors += Number(sample.error_count)
      day.steps += Number(sample.step_count)
      day.runs += Number(sample.eligible_runs)
      tools.set(sample.local_day, day)
    } else if (sample.value !== null) {
      const days = metrics.get(sample.metric) ?? new Map<string, number[]>()
      const values = days.get(sample.local_day) ?? []
      values.push(Number(sample.value))
      days.set(sample.local_day, values)
      metrics.set(sample.metric, days)
    }
  }
  for (const metric of ['time_to_understand', 'first_main_input_tokens', 'cached_token_share', 'tool_error_rate'] as const) {
    const days = metric === 'tool_error_rate'
      ? [...tools].filter(([, day]) => day.steps > 0).map(([date, day]) => ({ date, value: day.errors / day.steps, samples: day.runs, runs: day.runs, complete: true }))
      : [...(metrics.get(metric) ?? [])].map(([date, values]) => ({ date, value: median(values), samples: values.length,
          runs: runCounts.get(date) ?? 0, complete: values.length === runCounts.get(date) }))
    const currentDay = days.find(day => day.date === today)
    const baseline = days.filter(day => day.date < today)
    const current = currentDay?.value ?? null
    const baselineMedian = baseline.length ? median(baseline.map(day => day.value)) : null
    const runCount = currentDay?.runs ?? 0
    result[metric] = {
      measured: current !== null && Number.isFinite(current) && baselineMedian !== null && Number.isFinite(baselineMedian)
        && runCount >= EARLY_SIGNAL_THRESHOLDS.minimumDailyRuns && currentDay?.complete === true
        && currentDay.samples > 0 && baseline.filter(day => day.complete).length === 7,
      current, baselineMedian, runCount,
    }
  }
  return result
}


const executeFile = promisify(execFile)

/** Resolve the kernel's actual v2 cgroup; container recreation must not pin an old docker id. */
async function cpuPressurePath(pid: string): Promise<string> {
  if (!/^[1-9][0-9]*$/.test(pid)) throw new Error('CPU_CGROUP_PID_UNAVAILABLE')
  const cgroups = await readFile(`/proc/${pid}/cgroup`, 'utf8')
  const group = cgroups.split('\n').find(line => line.startsWith('0::'))?.slice(3)
  if (!group || !group.startsWith('/')) throw new Error('CPU_CGROUP_V2_UNAVAILABLE')
  const path = resolve('/sys/fs/cgroup', `.${group}`, 'cpu.pressure')
  if (!path.startsWith(`/sys/fs/cgroup${sep}`)) throw new Error('CPU_CGROUP_PATH_UNAVAILABLE')
  return path
}

export async function readCpuEarlySignalObservations(): Promise<{
  observations: EarlySignalCpuObservation[]; complete: boolean
}> {
  const observations: EarlySignalCpuObservation[] = []
  for (const group of [
    { id: 'pm2', label: 'Hintergrundverarbeitung' },
    { id: 'demo_database', label: 'Demo-Datenbank' },
  ]) {
    try {
      // Fixed read-only local inspection: no shell, arbitrary container selector or runtime change.
      const pid = group.id === 'pm2' ? String(process.pid) :
        (await executeFile('docker', ['inspect', '--format', '{{.State.Pid}}', 'sara-demo-db-1'],
          { timeout: 2000, maxBuffer: 4096, encoding: 'utf8' })).stdout.trim()
      const text = await readFile(await cpuPressurePath(pid), 'utf8')
      const value = text.match(/^some\s+.*?\bavg60=([0-9]+(?:\.[0-9]+)?)(?:\s|$)/m)?.[1]
      if (value === undefined || !Number.isFinite(Number(value))) throw new Error('CPU_PRESSURE_UNAVAILABLE')
      observations.push({ ...group, measured: true, someAvg60Percent: Number(value) })
    } catch {
      observations.push({ ...group, measured: false, someAvg60Percent: null })
    }
  }
  return { observations, complete: observations.every(group => group.measured) }
}

function sourceTimestamp(value: Date | string | null | undefined): string | null {
  return value ? (value instanceof Date ? value : new Date(value)).toISOString() : null
}

interface RateObservation {
  arrivals: string | number; completed: string | number
}

export async function readPipelineEarlySignalObservations(db: Kysely<Database>, input: {
  tenantId: string; entries: readonly RunInventoryEntry[]; now: Date;
  sourceCutoffAt?: Date; label: (entry: RunInventoryEntry) => string;
  workerConfig?: Record<string, unknown>; emailCanarySnapshot?: HeartbeatEmailCanarySnapshot;
  preparedMeasuredAt?: string | null;
}): Promise<{ observations: EarlySignalPipelineObservation[]; complete: boolean }> {
  const observations: EarlySignalPipelineObservation[] = []
  let complete = true
  const after = new Date(input.now.getTime() - 60 * 60_000)
  const preparedParents = new Set(input.entries.filter(entry => entry.kind === 'prepared_lane' && !entry.key.includes('#'))
    .map(entry => entry.parent_key).filter(Boolean))
  const queuedLanes = new Set(getHeartbeatLaneContracts().filter(contract => contract.executionMode === 'queued').map(contract => contract.id))
  for (const entry of input.entries) {
    // Model bindings and run-type facets are not additional job queues. Queue aliases for a
    // heartbeat lane reuse that lane's identity instead of generating a duplicate warning.
    if (!['heartbeat_lane', 'prepared_lane', 'queue_worker'].includes(entry.kind) ||
        entry.key.includes('#') || (entry.kind === 'queue_worker' && (entry.parent_key || entry.key === 'heartbeat_tick')) ||
        (entry.kind === 'heartbeat_lane' && (!queuedLanes.has(entry.key) || preparedParents.has(entry.key)))) continue
    const activityOff = entry.key === 'activity.aggregate' &&
      input.workerConfig?.heartbeat_activity_aggregate_enabled === false
    const enabled = !activityOff && entry.configured.value !== false && entry.rendered.value !== false
    const cutoff = entry.observed.source_cutoff
    const pending = cutoff?.eligible_pending ?? entry.observed.pending
    const observation: EarlySignalPipelineObservation = {
      id: entry.id, label: input.label(entry), enabled,
      rateApplicable: entry.kind === 'heartbeat_lane' && queuedLanes.has(entry.key),
      measured: !enabled || (entry.rendered.value === true && entry.observed.measured &&
        pending !== null && pending !== undefined && !(cutoff?.unknown_pending)),
      oldestEligiblePendingAt: cutoff ? cutoff.oldest_eligible_pending_at : entry.observed.oldest_pending_at,
      pendingCount: pending ?? null, arrivals60m: null, completed60m: null,
    }
    if (entry.kind === 'prepared_lane') {
      observation.sampledAt = input.preparedMeasuredAt
      const preparedMeasuredAtMs = input.preparedMeasuredAt ? Date.parse(input.preparedMeasuredAt) : NaN
      const ageMs = input.now.getTime() - preparedMeasuredAtMs
      if (!Number.isFinite(input.now.getTime()) || !Number.isFinite(preparedMeasuredAtMs) ||
          preparedMeasuredAtMs > input.now.getTime() ||
          ageMs > EARLY_SIGNAL_THRESHOLDS.previousSampleMaxAgeMs) {
        observation.measured = false
        complete = false
      }
    }
    observations.push(observation)
    if (!enabled) { observation.arrivals60m = 0; observation.completed60m = 0; continue }
    if (observation.rateApplicable === false) {
      if (!observation.measured) complete = false
      continue
    }
    try {
      let row: RateObservation | undefined
      if (['email.spam_scan', 'email.gate', 'email.enrich', 'feed.materialize'].includes(entry.key)) {
        observation.measured = false
        if (!input.workerConfig || !input.emailCanarySnapshot || input.emailCanarySnapshot.status === 'invalid' ||
            typeof input.workerConfig.heartbeat_allow_all_tenants !== 'boolean' ||
            !Array.isArray(input.workerConfig.heartbeat_tenant_allowlist))
          throw new Error('MAIL_DISCOVERY_SCOPE_UNMEASURED')
        const runtimeEnvironment = getCapturedRuntimeEnvironmentIfPresent()
        if (!runtimeEnvironment) throw new Error('MAIL_DISCOVERY_RUNTIME_UNMEASURED')
        const tenantGate = resolveHeartbeatTenantGateForRuntime(runtimeEnvironment, readHeartbeatTenantRolloutGate({
          HEARTBEAT_ALLOW_ALL_TENANTS: String(input.workerConfig.heartbeat_allow_all_tenants),
          HEARTBEAT_TENANT_ALLOWLIST: input.workerConfig.heartbeat_tenant_allowlist.join(','),
        }))
        const stages = { 'email.spam_scan': 'spam', 'email.gate': 'gate',
          'email.enrich': 'enrich', 'feed.materialize': 'feed' } as const
        const stage = stages[entry.key as keyof typeof stages]
        const emailCanaryScope = resolveHeartbeatEmailCanaryLaneDiscoveryScope(input.emailCanarySnapshot, stage)
        const context = { now: input.now, runtimeEnvironment, tenantGate, emailCanaryScope,
          demoOwnerTenantId: runtimeEnvironment === 'demo' ? (tenantGate.tenantAllowlist.values().next().value ?? null) : null,
          sourceCutoff: input.sourceCutoffAt,
          denied: (runtimeEnvironment === 'demo' && tenantGate.defaultDenied) ||
            isHeartbeatEmailCanaryDiscoveryEmpty(tenantGate, emailCanaryScope),
        }
        const options = { db, email_repository_tenant_id: input.tenantId, batch_size: 1, worker_id: 'pipeline-monitor', lease_duration_seconds: 0,
          email_canary_snapshot: input.emailCanarySnapshot } as LaneModuleOptions & { email_repository_tenant_id: string }
        let query: ReturnType<typeof import('../heartbeat/lanes/emailSpamLane').buildEmailSpamDiscoveryQuery>
        if (entry.key === 'email.spam_scan')
          query = (await import('../heartbeat/lanes/emailSpamLane')).buildEmailSpamDiscoveryQuery(options, context)
        else if (entry.key === 'email.gate')
          query = (await import('../heartbeat/lanes/emailGateLane')).buildEmailGateDiscoveryQuery(options, false, context)
        else if (entry.key === 'email.enrich')
          query = (await import('../heartbeat/lanes/emailEnrichLane')).buildEmailEnrichDiscoveryQuery(options, context)
        else query = (await import('../heartbeat/lanes/feedMaterializeLane')).buildFeedMaterializeDiscoveryQuery(options, context)
        const pendingRow = query ? await query.where('tenant_id', '=', input.tenantId)
          .clearSelect().clearOrderBy().select(eb => [
            eb.fn.countAll<string>().as('pending'), eb.fn.min('ingested_at').as('oldest'),
          ]).executeTakeFirst() : { pending: 0, oldest: null }
        if (!pendingRow) throw new Error('PENDING_AGGREGATE_UNAVAILABLE')
        observation.pendingCount = Number(pendingRow.pending)
        observation.oldestEligiblePendingAt = sourceTimestamp(pendingRow.oldest)
        observation.measured = true
        const sourceScope = input.sourceCutoffAt
          ? originalMailArrivedAfter(input.sourceCutoffAt, 'email_message') : sql`TRUE`
        // Separate aggregates use the ledger's actual arrival/completion timestamps. A
        // reopened logical job is not a new arrival; neither count substitutes last_started_at.
        row = await readEmailLaneRate(heartbeatEmailScope(input.tenantId, db), entry.key, after, sourceScope)
      } else {
        if (entry.key === 'connector.fetch') {
        observation.measured = false
        if (!input.workerConfig || typeof input.workerConfig.heartbeat_allow_all_tenants !== 'boolean' ||
            !Array.isArray(input.workerConfig.heartbeat_tenant_allowlist))
          throw new Error('CONNECTOR_DISCOVERY_SCOPE_UNMEASURED')
        const tenantGate = readHeartbeatTenantRolloutGate({
          HEARTBEAT_ALLOW_ALL_TENANTS: String(input.workerConfig.heartbeat_allow_all_tenants),
          HEARTBEAT_TENANT_ALLOWLIST: input.workerConfig.heartbeat_tenant_allowlist.join(','),
        })
        const { buildConnectorFetchDiscoveryQuery } = await import('../heartbeat/lanes/connectorFetchLane')
        const query = buildConnectorFetchDiscoveryQuery({ db } as LaneModuleOptions, tenantGate)
        const pendingRow = query ? await query.where('tenant_id', '=', input.tenantId).clearSelect().select(eb => [
          eb.fn.countAll<string>().as('pending'), sql<Date | null>`min(coalesce(next_retry_at,next_sync_at))`.as('oldest'),
        ]).executeTakeFirst() : { pending: 0, oldest: null }
        if (!pendingRow) throw new Error('PENDING_AGGREGATE_UNAVAILABLE')
        observation.pendingCount = Number(pendingRow.pending)
        observation.oldestEligiblePendingAt = sourceTimestamp(pendingRow.oldest)
        observation.measured = true
        } else if (entry.key === 'activity.aggregate') {
        observation.measured = false
        const interval = input.workerConfig?.heartbeat_activity_aggregate_interval_seconds
        if (typeof interval !== 'number' || !Number.isFinite(interval) || interval < 60 || interval > 3600)
          throw new Error('ACTIVITY_DISCOVERY_INTERVAL_UNMEASURED')
        const { buildActivityPendingWorkQuery } = await import('../services/ActivityAggregationService')
        const source = buildActivityPendingWorkQuery({ intervalSeconds: interval, oldestOnly: true })
        const pendingRow = (await sql<{ pending: string; oldest: string | null }>`
          SELECT count(*) AS pending,min(oldest_event_created_at)::timestamptz AS oldest
          FROM (${source}) work WHERE tenant_id=${input.tenantId}::uuid`.execute(db)).rows[0]
        if (!pendingRow) throw new Error('PENDING_AGGREGATE_UNAVAILABLE')
        observation.pendingCount = Number(pendingRow.pending)
        observation.oldestEligiblePendingAt = sourceTimestamp(pendingRow.oldest)
        observation.measured = true
        }
        row = (await sql<RateObservation>`SELECT
          (SELECT count(*) FROM pipeline_run
            WHERE tenant_id=${input.tenantId}::uuid AND lane=${entry.key}
              AND created_at >= ${after}) AS arrivals,
          (SELECT count(*) FROM pipeline_run
            WHERE tenant_id=${input.tenantId}::uuid AND lane=${entry.key}
              AND status='success' AND last_finished_at >= ${after}) AS completed`.execute(db)).rows[0]
      }
      if (!row) { complete = false; continue }
      observation.arrivals60m = Number(row.arrivals)
      observation.completed60m = Number(row.completed)
      if (!observation.measured) complete = false
    } catch { complete = false }
  }
  return { observations, complete }
}
