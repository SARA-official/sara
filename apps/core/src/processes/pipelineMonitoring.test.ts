import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'
import { NotificationService } from '../services/NotificationService'
import type { RunInventoryEntry } from '../services/RunInventoryService'
import { checkPipelines, getPipelineMonitoringView, PIPELINE_THRESHOLDS, syncOwnerEarlyWarnings } from './pipelineMonitoring'

const mocks = vi.hoisted(() => ({
  inventory: vi.fn(),
  discovery: vi.fn(),
  leases: vi.fn(),
  earlyWarnings: vi.fn(),
  earlyPipelines: vi.fn(), cpu: vi.fn(), daily: vi.fn(),
}))
vi.mock('../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('../config/runtimeEnvironment', async () => ({
  ...await vi.importActual<typeof import('../config/runtimeEnvironment')>('../config/runtimeEnvironment'),
  getCapturedRuntimeEnvironmentIfPresent: () => 'dev',
}))
vi.mock('../ai-runtime/profiles/RuntimeProfileResolver', () => ({ RuntimeProfileResolver: vi.fn() }))
vi.mock('../services/RunInventoryService', () => ({
  RunInventoryService: class { getInventory = mocks.inventory },
  preparedInventorySourceCohort: vi.fn(),
  RUN_INVENTORY_LEDGER_DEFINITIONS: {},
  isRunInventoryOff: (entry: RunInventoryEntry) => entry.configured.value === false,
}))
vi.mock('../heartbeat/healthStore', () => ({
  HeartbeatHealthStore: class { getStuckLeaseCounts = mocks.leases },
}))
vi.mock('./discoveryMonitoring', () => ({
  DISCOVERY_STALL_SECONDS: 3600,
  observeDiscoveryProgress: mocks.discovery,
}))
vi.mock('./earlyWarningFindings', () => ({ readEarlyWarningFindings: mocks.earlyWarnings }))
vi.mock('./earlySignals', async () => ({
  ...await vi.importActual<typeof import('./earlySignals')>('./earlySignals'),
  readPipelineEarlySignalObservations: mocks.earlyPipelines,
  readCpuEarlySignalObservations: mocks.cpu,
  readDailyEarlySignalMetrics: mocks.daily,
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const emptyLeases = () => ({
  connector_fetch: 0, email_spam_scan: 0, email_gate: 0, email_enrich: 0,
  feed_materialize: 0, activity_aggregate: 0,
})
function entry(key = 'agent_session.heartbeat', patch: Partial<RunInventoryEntry> = {}): RunInventoryEntry {
  return {
    id: `agent_run:${key}`, key, kind: 'agent_run', label: `Agent run: ${key}`,
    configured: { value: true }, rendered: { value: true },
    control: { scope: 'owner' }, trigger: { kind: 'event' }, verdict: 'active',
    observed: { measured: true, failed_24h: 5, pending: 0 }, ...patch,
  } as RunInventoryEntry
}
function fixture(workspaceId = tenantId, ownerObservation = { attempts: 0, verified: 0, missing: 0, diagnostic_gaps: [] as Array<{ family: string; workload: string }>, latest: [] as Array<{ family: string; workload: string; expected: boolean; present: boolean }> }) {
  const worker = {
    last_seen_at: new Date(), status: 'running', heartbeat_enabled: true, queues: ['ai_employee'],
    config: { heartbeat_enabled_lanes: ['connector.fetch'], heartbeat_allow_all_tenants: true,
      heartbeat_prepared_work_allow_all_tenants: true },
  }
  let workerPresent = true
  let mailAccounts: Array<{ id: string; account_label: string; last_run_at: Date }> = []
  const recording = createRecordingKysely((index) => {
    const statement = recording.queries[index].sql
    if (statement.includes('FROM integration_account a')) return mailAccounts
    if (statement.includes("runtime_role='core_worker'")) return workerPresent ? [worker] : []
    if (statement.includes('FROM user_profiles p')) return [{ id: 'profile', tenant_id: workspaceId, user_id: userId }]
    if (statement.includes('count(DISTINCT')) return [{ count: 6 }]
    if (statement.includes('WITH observed AS')) return [ownerObservation]
    return []
  })
  const sync = vi.spyOn(NotificationService.prototype, 'syncPipelineFindings')
  const check = async (
    previous: Awaited<ReturnType<typeof checkPipelines>> | null = null,
    options?: Parameters<typeof checkPipelines>[2]
  ) => {
    sync.mockClear()
    recording.queries.length = 0
    return checkPipelines(recording.db, previous, options)
  }
  const measured = (scope: 'platform' | 'workspace') => sync.mock.calls.find(([input]) => input.scope === scope)![0]
  return { ...recording, worker, check, measured, hideWorker: () => { workerPresent = false },
    setMailAccounts: (rows: typeof mailAccounts) => { mailAccounts = rows } }
}

beforeEach(() => {
  vi.restoreAllMocks()
  mocks.inventory.mockReset().mockResolvedValue({ entries: [entry()], probes: [{ ok: true }] })
  mocks.leases.mockReset().mockResolvedValue(emptyLeases())
  mocks.earlyWarnings.mockReset().mockResolvedValue({ findings: [], measuredKeys: [], complete: true })
  mocks.earlyPipelines.mockReset().mockResolvedValue({ observations: [], complete: true })
  mocks.cpu.mockReset().mockResolvedValue({ observations: [
    { id: 'pm2', label: 'Hintergrundverarbeitung', measured: true, someAvg60Percent: 0 },
    { id: 'demo_database', label: 'Demo-Datenbank', measured: true, someAvg60Percent: 0 },
  ], complete: true })
  mocks.daily.mockReset().mockResolvedValue(Object.fromEntries([
    'time_to_understand', 'first_main_input_tokens', 'cached_token_share', 'tool_error_rate',
  ].map(key => [key, { measured: true, current: 1, baselineMedian: 1, runCount: 20 }])))
  mocks.discovery.mockReset().mockResolvedValue({ findings: [], measuredCodes: ['discovery'], measuredKeys: [], observations: {}, complete: true })
  vi.spyOn(NotificationService.prototype, 'resolveRecoveredProviderIssues').mockResolvedValue(undefined)
})
afterEach(() => vi.useRealTimers())

describe('pipeline warning recovery', () => {
  it('delivers per-account sync silence through the existing workspace warning and resolves it on a new run', async () => {
    const f = fixture()
    f.setMailAccounts([{ id: 'mailbox', account_label: 'Postfach', last_run_at: new Date(Date.now() - 901_000) }])
    const first = await f.check()
    expect(f.measured('workspace').findings).toContainEqual(expect.objectContaining({
      code: 'mail_sync_silence', key: 'mail_sync_silence:mailbox',
    }))
    expect(f.measured('workspace').tenantId).toBe(tenantId)
    f.setMailAccounts([{ id: 'mailbox', account_label: 'Postfach', last_run_at: new Date() }])
    await f.check(first)
    expect(f.measured('workspace').findings.some(f => f.code === 'mail_sync_silence')).toBe(false)
    expect(f.measured('workspace').measuredCodes).toContain('mail_sync_silence')
  })
  it('retains the same incident and toast receipt through restart and measured recovery', async () => {
    const f = fixture()
    const initial = await f.check()
    const original = f.measured('workspace').findings[0]
    expect(original.key).toBe('failures:agent_run:agent_session.heartbeat')
    f.worker.status = 'stopped'
    const stopped = await f.check(initial)
    for (const scope of ['workspace', 'platform'] as const) {
      expect(f.measured(scope).measuredCodes).not.toContain('failures')
      expect(f.measured(scope).measuredKeys).not.toContain(original.key)
    }
    expect(f.queries.filter((q) => q.sql.startsWith('update "user_notification"')).some((q) => q.parameters.includes('failures'))).toBe(false)
    f.worker.status = 'running'
    const running = await f.check(stopped)
    expect(f.measured('workspace').findings).toContainEqual(original)
    const upsert = f.queries.find((q) => q.sql.startsWith('insert into "user_notification"'))!
    // The canonical upsert preserves acknowledgement/toast for an unresolved row;
    // reopening clears dismissal, but only a severity increase can clear the toast receipt.
    expect(upsert.sql).toContain('THEN NULL ELSE user_notification.toast_shown_at END')
    expect(upsert.sql).toContain("array_position(ARRAY['info','success','warning','error']")
    expect(upsert.sql).toContain("'toast_event_at'")
    expect(upsert.sql).toContain('CASE WHEN user_notification.resolved_at IS NOT NULL THEN NULL ELSE user_notification.dismissed_at END')
    mocks.inventory.mockResolvedValueOnce({ entries: [entry('agent_session.heartbeat', { observed: { measured: true, failed_24h: 0 } as RunInventoryEntry['observed'] })], probes: [{ ok: true }] })
    const recovered = await f.check(running)
    expect(f.measured('workspace').findings).toEqual([])
    expect(f.measured('workspace').measuredKeys).toContain(original.key)
    expect(f.queries.find((q) => q.sql.startsWith('update "user_notification"') && q.parameters.includes(original.key))?.sql).toContain('"resolved_at" =')
    await f.check(recovered)
    expect(f.measured('workspace').findings).toContainEqual(original)
  })

  it('retains unavailable observations and resolves explicit configured-off work', async () => {
    const f = fixture()
    mocks.inventory.mockRejectedValueOnce(new Error('measurement unavailable'))
    await f.check()
    expect(f.measured('workspace').measuredKeys).toEqual([])
    f.worker.status = 'stopped'
    mocks.discovery.mockClear()
    await f.check()
    expect(mocks.discovery).not.toHaveBeenCalled()
    f.worker.heartbeat_enabled = false
    f.worker.queues = []
    await f.check()
    expect(f.measured('workspace').measuredCodes).toEqual(expect.arrayContaining(['pipeline', 'queue', 'failures', 'embedding']))
    expect(f.measured('platform').measuredCodes).toEqual(expect.arrayContaining(['pipeline', 'queue', 'leases', 'failures']))
    expect(mocks.discovery).toHaveBeenCalledWith(f.db, expect.objectContaining({ enabled: false }))
  })

  it('keeps worker-dependent warnings when the worker is unknown; only independent measured channels resolve', async () => {
    const f = fixture()
    f.hideWorker()
    const result = await f.check()
    expect(result.worker).toBe('unknown')
    expect(mocks.inventory).not.toHaveBeenCalled()
    expect(mocks.discovery).not.toHaveBeenCalled()
    expect(f.measured('workspace').measuredCodes).toEqual(['owner_text', 'mail_sync_silence', 'mail_sync_overdue'])
    expect(f.measured('platform').measuredCodes).toEqual([])
    expect(f.measured('platform').measuredKeys).toEqual([])
    const resolutions = f.queries.filter(q => q.sql.startsWith('update "user_notification"'))
    expect(resolutions).toHaveLength(1)
    expect(resolutions[0].parameters).toEqual(expect.arrayContaining(['owner_text', 'mail_sync_silence', 'mail_sync_overdue']))
    for (const code of ['worker', 'leases', 'pipeline', 'queue', 'failures', 'embedding'])
      expect(resolutions[0].parameters).not.toContain(code)
  })

  it('retains a lease warning on the first positive check after stale history; zero resolves it', async () => {
    const f = fixture()
    const old = await f.check()
    old.checked_at = new Date(Date.now() - 3600000).toISOString()
    old.lease_counts.connector_fetch = 3
    mocks.leases.mockResolvedValue({ ...emptyLeases(), connector_fetch: 3 })
    const first = await f.check(old)
    expect(f.measured('platform').findings).toEqual([])
    expect(f.measured('platform').measuredCodes).not.toContain('leases')
    expect(f.measured('platform').measuredKeys).not.toContain('leases:connector_fetch')
    const second = await f.check(first)
    expect(f.measured('platform').findings).toContainEqual(expect.objectContaining({ key: 'leases:connector_fetch' }))
    mocks.leases.mockResolvedValue(emptyLeases())
    await f.check(second)
    expect(f.measured('platform').measuredKeys).toContain('leases:connector_fetch')
  })

  it('health counts the current measurement and cannot be held stalled by retained history', async () => {
    const f = fixture()
    mocks.inventory.mockResolvedValue({ entries: [
      entry('agent_session.heartbeat', { observed: { measured: true, failed_24h: 0, pending: 0 } as RunInventoryEntry['observed'] }),
      entry('prepared.embedding', { kind: 'prepared_lane', configured: { value: false } }),
    ], probes: [{ ok: true }] })
    const healthy = await f.check()
    expect(healthy).toMatchObject({ status: 'ok', stalled_count: 0, measurement_complete: true })
    expect(healthy.measurement_started_at).toBeTruthy()
    expect(f.measured('workspace').measuredKeys).toContain('failures:agent_run:agent_session.heartbeat')
    mocks.inventory.mockRejectedValueOnce(new Error('measurement failed'))
    const unknown = await f.check(healthy)
    expect(unknown).toMatchObject({ status: 'unknown', measurement_complete: false })
    expect(f.measured('workspace').measuredKeys).not.toContain('failures:agent_run:agent_session.heartbeat')
    mocks.inventory.mockResolvedValueOnce({ entries: [entry()], probes: [{ ok: true }] })
    expect(await f.check(unknown)).toMatchObject({ status: 'stalled', stalled_count: 1 })
  })

  it('the workspace view only names findings from the current measurement in its tenant/user scope', async () => {
    const checkedAt = new Date().toISOString()
    const startedAt = new Date(Date.now() - 1000).toISOString()
    const f = createRecordingKysely(index => {
      const statement = f.queries[index].sql
      if (statement.includes("AS snapshot")) return [{ snapshot: {
        checked_at: checkedAt, measurement_started_at: startedAt,
        measurement_complete: true, status: 'ok', stalled_count: 0, worker: 'running',
      } }]
      if (statement.includes('WITH observed AS')) return [{ attempts: 2, verified: 1, missing: 0, diagnostic_gaps: [{ family: 'canonical_agent.chat', workload: 'chat.primary' }], latest: [] }]
      return []
    })
    const view = await getPipelineMonitoringView(f.db, tenantId, userId)
    expect(view).toMatchObject({ status: 'ok', stalled_count: 0, findings: [], owner_text: { attempts_24h: 2, verified_traces_24h: 1, missing_traces_24h: 0, diagnostic_gaps_24h: 1 } })
    const scoped = f.queries.find(query => query.sql.includes('from "user_notification"'))!
    expect(scoped.parameters).toEqual(expect.arrayContaining([tenantId, userId, startedAt]))
    expect(scoped.sql).toContain('"updated_at" >=')
  })

  it('uses plain German display names without changing the five-error threshold or finding keys', async () => {
    const f = fixture()
    mocks.inventory.mockResolvedValue({ entries: [entry('agent_session.manual'), entry(), entry('company.setup'), entry('evidence_research'), entry('raw_internal_key')], probes: [{ ok: true }] })
    await f.check()
    const findings = f.measured('workspace').findings
    expect(findings.map((item) => item.body)).toEqual([
      expect.stringContaining('Manuell gestartete Aufgaben: 5 Fehler'),
      expect.stringContaining('Automatische Wissensfortsetzung: 5 Fehler'),
      expect.stringContaining('Unternehmenseinrichtung: 5 Fehler'),
      expect.stringContaining('Recherche: 5 Fehler'),
      expect.stringContaining('SARA-Aufgaben: 5 Fehler'),
    ])
    expect(JSON.stringify(findings.map(({ title, body }) => ({ title, body })))).not.toMatch(/Agent run|manual|heartbeat|evidence_research|Company Setup|raw_internal_key|Warnschwelle/)
    expect(findings[0]?.translations?.en.body).toContain('Manually started tasks: 5 errors in the last 24 hours')
    expect(PIPELINE_THRESHOLDS.failure_count_24h).toBe(5)
  })
})

describe('Owner host early warnings', () => {
  it.each([undefined, '/tmp/TEST-early-warning/status.json'])(
    'passes the optional source through the real monitor check (%s)', async (filePath) => {
      const f = fixture('00000000-0000-4000-8000-000000000001')
      await f.check(null, { earlyWarningFilePath: filePath })
      expect(mocks.earlyWarnings).toHaveBeenCalledTimes(1)
      expect(mocks.earlyWarnings).toHaveBeenCalledWith(filePath ? { filePath } : {})
    }
  )

  it('uses the same delivery path for a TEST copy, with only the fixed Owner recipient and individually measured keys', async () => {
    const findings = [{ code: 'early_warning', key: 'early-warning:swap', title: 'Auslagerungsspeicher', body: 'Die Grenze ist überschritten.' }]
    mocks.earlyWarnings.mockResolvedValue({ findings, measuredKeys: ['early-warning:swap'], complete: true })
    const sync = vi.spyOn(NotificationService.prototype, 'syncPipelineFindings').mockResolvedValue(undefined)
    const f = createRecordingKysely(() => [])
    await syncOwnerEarlyWarnings(f.db, { filePath: '/tmp/TEST-early-warning/status.json' })
    expect(mocks.earlyWarnings).toHaveBeenCalledWith({ filePath: '/tmp/TEST-early-warning/status.json' })
    expect(sync).toHaveBeenCalledTimes(1)
    expect(sync).toHaveBeenCalledWith({
      scope: 'workspace', environment: 'dev',
      tenantId: '00000000-0000-4000-8000-000000000001',
      recipientUserId: '84485db2-0c69-411a-bb35-39eeb31349f1',
      findings, measuredCodes: [], measuredKeys: ['early-warning:swap'],
    })
  })

  it('keeps unmeasured keys out of resolution when the TEST-copy reader is unavailable', async () => {
    const unavailable = { findings: [{ code: 'early_warning', key: 'early-warning:source', title: 'Frühwarnungen nicht verfügbar', body: 'Die Messwerte fehlen.' }], measuredKeys: [], complete: false }
    mocks.earlyWarnings.mockResolvedValue(unavailable)
    const sync = vi.spyOn(NotificationService.prototype, 'syncPipelineFindings').mockResolvedValue(undefined)
    const f = createRecordingKysely(() => [])
    expect(await syncOwnerEarlyWarnings(f.db, { filePath: '/tmp/TEST-early-warning/missing.json' })).toEqual(unavailable)
    expect(sync.mock.calls[0][0].measuredCodes).toEqual([])
    expect(sync.mock.calls[0][0].measuredKeys).toEqual([])
  })
})


describe('S-3 signals use the normal monitoring tick', () => {
  const waiting = () => ({ id: 'prepared_lane:prepared.embedding', label: 'Wissen für die Suche aufbereiten',
    enabled: true, measured: true, oldestEligiblePendingAt: new Date(Date.now() - 61 * 60_000).toISOString(),
    arrivals60m: 12, completed60m: 3, pendingCount: 8 })

  it('persists confirmation state and uses the canonical platform writer for a growing backlog', async () => {
    const f = fixture()
    const observation = waiting()
    mocks.earlyPipelines.mockResolvedValue({ observations: [observation], complete: true })
    let releaseCpu!: () => void
    mocks.cpu.mockReturnValueOnce(new Promise(resolve => {
      releaseCpu = () => resolve({ observations: [
        { id: 'pm2', label: 'Hintergrundverarbeitung', measured: true, someAvg60Percent: 0 },
        { id: 'demo_database', label: 'Demo-Datenbank', measured: true, someAvg60Percent: 0 },
      ], complete: true })
    }))
    const checking = f.check()
    await vi.waitFor(() => expect(mocks.inventory).toHaveBeenCalled())
    expect(mocks.cpu.mock.invocationCallOrder[0]).toBeLessThan(mocks.inventory.mock.invocationCallOrder[0])
    releaseCpu()
    const first = await checking
    expect(first.early_signals?.pipeline?.[observation.id]).toBeDefined()
    expect(f.measured('platform').findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'oldest_wait', key: `oldest_wait:${observation.id}` }),
    ]))
    expect(f.measured('platform').measuredKeys).not.toContain(`backlog_growth:${observation.id}`)
    mocks.earlyPipelines.mockResolvedValue({ observations: [{ ...observation, pendingCount: 9 }], complete: true })
    await f.check(first)
    expect(f.measured('platform').findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'backlog_growth', key: `backlog_growth:${observation.id}` }),
    ]))
  })

  it('keeps an unreadable CPU group unmeasured without inventing a current incident', async () => {
    const f = fixture()
    mocks.cpu.mockResolvedValue({ observations: [
      { id: 'pm2', label: 'Hintergrundverarbeitung', measured: false, someAvg60Percent: null },
      { id: 'demo_database', label: 'Demo-Datenbank', measured: true, someAvg60Percent: 0 },
    ], complete: false })
    const snapshot = await f.check()
    expect(snapshot.measurement_complete).toBe(false)
    expect(f.measured('platform').measuredKeys).not.toContain('cpu_pressure:pm2')
    expect(f.measured('platform').findings.some(item => item.code === 'cpu_pressure')).toBe(false)
  })

  it('withholds wait and backlog recovery when the worker stops', async () => {
    const f = fixture(), observation = waiting()
    mocks.earlyPipelines.mockResolvedValue({ observations: [observation], complete: true })
    const first = await f.check()
    f.worker.status = 'stopped'
    await f.check(first)
    expect(f.measured('platform').measuredKeys).not.toContain(`oldest_wait:${observation.id}`)
    expect(f.measured('platform').measuredKeys).not.toContain(`backlog_growth:${observation.id}`)
    expect(f.measured('platform').findings.some(x => x.code === 'oldest_wait' || x.code === 'backlog_growth')).toBe(false)
  })

  it('does not read daily metrics before noon Vienna and starts at the noon boundary', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-27T10:59:00.000Z')) // 11:59 Vienna
    const f = fixture()
    const beforeNoon = await f.check()
    expect(mocks.daily).not.toHaveBeenCalled()
    expect(beforeNoon.daily_metrics).toBeUndefined()

    vi.setSystemTime(new Date('2026-10-27T11:00:00.000Z')) // 12:00 Vienna
    const atNoon = await f.check(beforeNoon)
    expect(mocks.daily).toHaveBeenCalledTimes(1)
    expect(atNoon.daily_metrics?.attempted_at).toBe('2026-10-27T11:00:00.000Z')
  })

  it('reuses saved daily metrics for less than an hour and refreshes at the one-hour boundary', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-27T11:00:00.000Z'))
    const f = fixture()
    const first = await f.check()
    expect(mocks.daily).toHaveBeenCalledTimes(1)

    vi.setSystemTime(new Date('2026-10-27T11:59:59.999Z'))
    const reused = await f.check(first)
    expect(mocks.daily).toHaveBeenCalledTimes(1)
    expect(reused.daily_metrics).toEqual(first.daily_metrics)

    vi.setSystemTime(new Date('2026-10-27T12:00:00.000Z'))
    const refreshed = await f.check(reused)
    expect(mocks.daily).toHaveBeenCalledTimes(2)
    expect(refreshed.daily_metrics?.attempted_at).toBe('2026-10-27T12:00:00.000Z')
  })

  it('persists a failed daily read as unavailable and reuses it after monitor restart', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-27T11:00:00.000Z'))
    mocks.daily.mockRejectedValueOnce(new Error('daily source unavailable'))
    const firstProcess = fixture()
    const failed = await firstProcess.check()
    expect(failed.daily_metrics?.observations.time_to_understand).toEqual({
      measured: false, current: null, baselineMedian: null, runCount: 0,
    })
    expect(failed.measurement_complete).toBe(false)
    expect(failed.daily_metrics?.attempted_at).toBe('2026-10-27T11:00:00.000Z')
    expect(mocks.daily).toHaveBeenCalledTimes(1)
    expect(failed.daily_metrics?.observations).toEqual(Object.fromEntries([
      'time_to_understand', 'first_main_input_tokens', 'cached_token_share', 'tool_error_rate',
    ].map(key => [key, { measured: false, current: null, baselineMedian: null, runCount: 0 }])))
    for (const key of ['time_to_understand', 'first_main_input_tokens', 'cached_token_share', 'tool_error_rate'])
      expect(firstProcess.measured('platform').measuredKeys).not.toContain(`daily_metric:${key}`)

    vi.setSystemTime(new Date('2026-10-27T11:30:00.000Z'))
    const restartedProcess = fixture()
    const savedSnapshot = JSON.parse(JSON.stringify(failed)) as typeof failed
    const reused = await restartedProcess.check(savedSnapshot)
    expect(mocks.daily).toHaveBeenCalledTimes(1)
    expect(reused.daily_metrics).toEqual(failed.daily_metrics)
    for (const key of ['time_to_understand', 'first_main_input_tokens', 'cached_token_share', 'tool_error_rate'])
      expect(restartedProcess.measured('platform').measuredKeys).not.toContain(`daily_metric:${key}`)
  })
})


describe('owner-text proof is internal monitoring only', () => {
  it.each([false, true])('keeps gap/missing observations internal, whether prose is actually missing=%s', async (missing) => {
    const f = fixture(tenantId, { attempts: 10, verified: 9, missing: missing ? 1 : 0,
      diagnostic_gaps: missing ? [] : [{ family: 'canonical_agent.chat', workload: 'canonical_agent.chat' }],
      latest: [{ family: 'canonical_agent.chat', workload: 'canonical_agent.chat', expected: true, present: !missing }] })
    const result = await f.check()
    expect(result.owner_text).toMatchObject({ attempts_24h: 10, verified_traces_24h: 9, missing_traces_24h: missing ? 1 : 0, diagnostic_gaps_24h: missing ? 0 : 1 })
    expect(result.measurement_complete).toBe(false)
    expect(f.measured('workspace').findings.some(item => item.code === 'owner_text')).toBe(false)
    expect(f.measured('workspace').measuredCodes).toContain('owner_text')
    const query = f.queries.find(q => q.sql.includes('WITH observed AS'))!
    expect(query.sql).toContain('r.tenant_id=t.tenant_id AND r.id=t.trace_id')
    expect(query.sql).toContain("r.tool_scope_snapshot_json->'proactive'->>'schema'='sara.proactive.run.v1'")
    expect(query.sql).toContain("NOT (r.tool_scope_snapshot_json->'proactive' ? 'persona_prefix')")
    const writes = f.queries.filter(q => q.sql.startsWith('insert into "user_notification"'))
    expect(writes.every(q => !q.parameters.includes('owner_text'))).toBe(true)
  })
})
