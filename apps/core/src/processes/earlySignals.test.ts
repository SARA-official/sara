import { describe, expect, it, vi } from 'vitest'
import * as runtimeEnvironment from '../config/runtimeEnvironment'
import { resolveHeartbeatEmailCanarySnapshot } from '../heartbeat/rollout'
import { createRecordingKysely } from '../tests/recording-kysely'
import type { RunInventoryEntry } from '../services/RunInventoryService'
import {
  evaluateEarlySignals, readPipelineEarlySignalObservations, readDailyEarlySignalMetrics,
  type DailyMetricKey,
  type EarlySignalsInput,
} from './earlySignals'

const dailyKeys: DailyMetricKey[] = [
  'time_to_understand', 'first_main_input_tokens', 'cached_token_share', 'tool_error_rate',
]

function sample(overrides: Partial<EarlySignalsInput> = {}): EarlySignalsInput {
  const daily = Object.fromEntries(dailyKeys.map((key) => [key, {
    measured: true, current: key === 'cached_token_share' || key === 'tool_error_rate' ? 0.1 : 100,
    baselineMedian: key === 'cached_token_share' || key === 'tool_error_rate' ? 0.1 : 100, runCount: 12,
  }])) as EarlySignalsInput['daily']
  return {
    now: '2026-10-26T12:00:00Z', // 14:00 in Vienna: daily metrics are expected.
    workerState: 'running',
    inventoryComplete: true,
    pipelines: [{
      id: 'prepared.advance', label: 'Aufgabenplanung', enabled: true, measured: true,
      oldestEligiblePendingAt: null, arrivals60m: 10, completed60m: 10, pendingCount: 0,
    }],
    cpuGroups: [
      { id: 'core', label: 'Core', measured: true, someAvg60Percent: 0 },
      { id: 'database', label: 'Datenbank', measured: true, someAvg60Percent: 0 },
    ],
    cpuComplete: true,
    daily,
    ...overrides,
  }
}

describe('early S-3 signal evaluators', () => {
  it('reports only eligible waits strictly over 60 minutes', () => {
    const input = sample({ pipelines: [{
      id: 'prepared.advance', label: 'Aufgabenplanung', enabled: true, measured: true,
      oldestEligiblePendingAt: '2026-10-26T10:59:00Z', arrivals60m: 10,
      completed60m: 9, pendingCount: 4,
    }] })
    const result = evaluateEarlySignals(input)
    expect(result.findings.find((item) => item.key === 'oldest_wait:prepared.advance')).toMatchObject({
      code: 'oldest_wait', title: 'Aufgabenplanung: wartet seit über einer Stunde',
    })
    expect(result.measuredKeys).toContain('oldest_wait:prepared.advance')

    const exactlyOneHour = evaluateEarlySignals(sample({ pipelines: [{
      ...input.pipelines[0], oldestEligiblePendingAt: '2026-10-26T11:00:00Z',
    }] }))
    expect(exactlyOneHour.findings.some((item) => item.key === 'oldest_wait:prepared.advance')).toBe(false)
  })

  it('does not resolve an unmeasured lane, and explicitly measures a configured-off lane', () => {
    const unknown = evaluateEarlySignals(sample({ pipelines: [{
      id: 'prepared.advance', label: 'Aufgabenplanung', enabled: true, measured: false,
      oldestEligiblePendingAt: null, arrivals60m: null, completed60m: null, pendingCount: null,
    }] }))
    expect(unknown.complete).toBe(false)
    expect(unknown.measuredKeys).not.toContain('oldest_wait:prepared.advance')
    expect(unknown.measuredKeys).not.toContain('backlog_growth:prepared.advance')

    const off = evaluateEarlySignals(sample({ workerState: 'off', pipelines: [{
      id: 'prepared.advance', label: 'Aufgabenplanung', enabled: false, measured: true,
      oldestEligiblePendingAt: null, arrivals60m: null, completed60m: null, pendingCount: null,
    }] }))
    expect(off.measuredKeys).toContain('oldest_wait:prepared.advance')
    expect(off.measuredKeys).toContain('backlog_growth:prepared.advance')
    expect(off.findings).toEqual([])
  })

  it('waits for a consecutive positive sample before measuring growing backlog', () => {
    const first = evaluateEarlySignals(sample({ pipelines: [{
      id: 'prepared.advance', label: 'Aufgabenplanung', enabled: true, measured: true,
      oldestEligiblePendingAt: null, arrivals60m: 10, completed60m: 9, pendingCount: 5,
    }] }))
    expect(first.complete).toBe(false)
    expect(first.measuredKeys).not.toContain('backlog_growth:prepared.advance')

    const second = evaluateEarlySignals(sample({
      now: '2026-10-26T12:05:00Z', previous: first.cursor,
      pipelines: [{
        id: 'prepared.advance', label: 'Aufgabenplanung', enabled: true, measured: true,
        oldestEligiblePendingAt: null, arrivals60m: 12, completed60m: 10, pendingCount: 8,
      }],
    }))
    expect(second.complete).toBe(true)
    expect(second.measuredKeys).toContain('backlog_growth:prepared.advance')
    expect(second.findings.find((item) => item.key === 'backlog_growth:prepared.advance')).toMatchObject({
      code: 'backlog_growth', title: 'Aufgabenplanung: Rückstand wächst',
      body: 'In der letzten Stunde wurden 12 Aufträge neu angelegt und 10 abgeschlossen. Gezählt wird ab der Übernahme zur Verarbeitung; Wiederöffnungen ohne neuen Auftrag zählen nicht als neu.',
    })
  })

  it('requires two consecutive CPU pressure samples, then measures recovery', () => {
    const atThreshold = evaluateEarlySignals(sample({ cpuGroups: [
      { id: 'core', label: 'Core', measured: true, someAvg60Percent: 5 },
      { id: 'database', label: 'Datenbank', measured: true, someAvg60Percent: 0 },
    ] }))
    expect(atThreshold.measuredKeys).toContain('cpu_pressure:core')
    expect(atThreshold.findings.some((item) => item.key === 'cpu_pressure:core')).toBe(false)

    const groups = [
      { id: 'core', label: 'Core', measured: true, someAvg60Percent: 6 },
      { id: 'database', label: 'Datenbank', measured: true, someAvg60Percent: 0 },
    ] as const
    const first = evaluateEarlySignals(sample({ cpuGroups: groups }))
    expect(first.complete).toBe(false)
    expect(first.measuredKeys).not.toContain('cpu_pressure:core')

    const second = evaluateEarlySignals(sample({
      now: '2026-10-26T12:05:00Z', previous: first.cursor, cpuGroups: groups,
    }))
    expect(second.findings.find((item) => item.key === 'cpu_pressure:core')).toMatchObject({
      code: 'cpu_pressure', title: 'Rechenzeit knapp: Core',
    })

    const recovered = evaluateEarlySignals(sample({
      now: '2026-10-26T12:10:00Z', previous: second.cursor,
    }))
    expect(recovered.measuredKeys).toContain('cpu_pressure:core')
    expect(recovered.findings.some((item) => item.key === 'cpu_pressure:core')).toBe(false)
  })

  it('detects all four daily metrics after noon Vienna only with a 10-run sample', () => {
    const daily = {
      time_to_understand: { measured: true, current: 151, baselineMedian: 100, runCount: 10 },
      first_main_input_tokens: { measured: true, current: 151, baselineMedian: 100, runCount: 10 },
      cached_token_share: { measured: true, current: 0.49, baselineMedian: 1, runCount: 10 },
      tool_error_rate: { measured: true, current: 0.008, baselineMedian: 0.004, runCount: 10 },
    }
    const result = evaluateEarlySignals(sample({ daily }))
    expect(dailyKeys.map((key) => result.findings.find((item) => item.key === `daily_metric:${key}`)?.code))
      .toEqual(['daily_metric', 'daily_metric', 'daily_metric', 'daily_metric'])
    const errorCopy = result.findings.find(item => item.key === 'daily_metric:tool_error_rate')!.body
    expect(errorCopy).toContain('0,8')
    expect(errorCopy).toContain('0,4')

    const tooFew = evaluateEarlySignals(sample({
      daily: { ...daily, time_to_understand: { ...daily.time_to_understand, runCount: 9 } },
    }))
    expect(tooFew.complete).toBe(false)
    expect(tooFew.measuredKeys).not.toContain('daily_metric:time_to_understand')
    expect(tooFew.findings.some((item) => item.key === 'daily_metric:time_to_understand')).toBe(false)
  })

  it('does not evaluate daily metrics before noon Vienna or at exactly 50 percent deviation', async () => {
    const thresholdDaily = {
      time_to_understand: { measured: true, current: 150, baselineMedian: 100, runCount: 10 },
      first_main_input_tokens: { measured: true, current: 150, baselineMedian: 100, runCount: 10 },
      cached_token_share: { measured: true, current: 0.5, baselineMedian: 1, runCount: 10 },
      tool_error_rate: { measured: true, current: 0, baselineMedian: 0, runCount: 10 },
    }
    const beforeNoon = evaluateEarlySignals(sample({ now: '2026-10-26T10:59:00Z', daily: thresholdDaily }))
    expect(beforeNoon.findings.some((item) => item.code === 'daily_metric')).toBe(false)
    expect(dailyKeys.every(key => beforeNoon.measuredKeys.includes(`daily_metric:${key}`))).toBe(true)
    const notDue = createRecordingKysely(() => [])
    await readDailyEarlySignalMetrics(notDue.db, new Date('2026-10-26T10:59:00Z'))
    expect(notDue.queries).toHaveLength(0)

    const threshold = evaluateEarlySignals(sample({ daily: thresholdDaily }))
    expect(threshold.findings.some((item) => item.code === 'daily_metric')).toBe(false)
    expect(dailyKeys.every((key) => threshold.measuredKeys.includes(`daily_metric:${key}`))).toBe(true)
  })

  it('withholds keys and resets confirmation after an incomplete measurement', () => {
    const previous = evaluateEarlySignals(sample({
      pipelines: [{
        id: 'prepared.advance', label: 'Aufgabenplanung', enabled: true, measured: true,
        oldestEligiblePendingAt: null, arrivals60m: 10, completed60m: 9, pendingCount: 5,
      }],
      cpuGroups: [
        { id: 'core', label: 'Core', measured: true, someAvg60Percent: 6 },
        { id: 'database', label: 'Datenbank', measured: true, someAvg60Percent: 6 },
      ],
    }))
    const missing = evaluateEarlySignals(sample({
      now: '2026-10-26T12:05:00Z', previous: previous.cursor, cpuComplete: false,
      cpuGroups: [
        { id: 'core', label: 'Core', measured: false, someAvg60Percent: null },
        { id: 'database', label: 'Datenbank', measured: true, someAvg60Percent: null },
      ],
    }))
    expect(missing.complete).toBe(false)
    expect(missing.measuredKeys).not.toContain('cpu_pressure:core')
    expect(missing.cursor.cpu?.core).toBeUndefined()

    const afterGap = evaluateEarlySignals(sample({
      now: '2026-10-26T12:10:00Z', previous: missing.cursor,
      cpuGroups: [
        { id: 'core', label: 'Core', measured: true, someAvg60Percent: 6 },
        { id: 'database', label: 'Datenbank', measured: true, someAvg60Percent: 0 },
      ],
    }))
    expect(afterGap.complete).toBe(false)
    expect(afterGap.measuredKeys).not.toContain('cpu_pressure:core')
  })
})


describe('S-3 queue reader source scope', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const now = new Date('2026-10-26T12:00:00Z')
  const roster = (key: string, patch: Partial<RunInventoryEntry> = {}): RunInventoryEntry => ({
    id: `heartbeat_lane:${key}`, key, kind: 'heartbeat_lane', parent_key: null,
    configured: { value: true }, rendered: { value: true },
    observed: { measured: true, pending: null, oldest_pending_at: null, source: 'heartbeat_tick_health' },
    ...patch,
  } as RunInventoryEntry)

  it('uses canonical mail discovery for S1 and only logical pipeline runs for S2', async () => {
    const runtime = vi.spyOn(runtimeEnvironment, 'getCapturedRuntimeEnvironmentIfPresent').mockReturnValue('dev')
    const f = createRecordingKysely(index => index === 0
      ? [{ pending: 2, oldest: '2026-10-26T10:00:00Z' }]
      : [{ arrivals: 3, completed: 1 }])
    try {
      const result = await readPipelineEarlySignalObservations(f.db, {
        tenantId, now, entries: [roster('email.enrich', { observed: {
          measured: true, pending: 999, oldest_pending_at: null, source: 'heartbeat_tick_health',
        } })], label: () => 'Mails aufbereiten',
        workerConfig: { heartbeat_allow_all_tenants: false, heartbeat_tenant_allowlist: [tenantId] },
        emailCanarySnapshot: resolveHeartbeatEmailCanarySnapshot(null, now),
      })
      expect(result.observations[0]).toMatchObject({ measured: true, pendingCount: 2, arrivals60m: 3, completed60m: 1 })
      expect(f.queries).toHaveLength(2)
      expect(f.queries[0].sql.toLowerCase()).toContain('email_qualification')
      expect(f.queries[1].sql.toLowerCase()).toContain('from pipeline_run p')
      expect(f.queries[1].sql.toLowerCase()).toContain('join email_message')
      expect(f.queries[1].sql.toLowerCase()).toContain("p.status='success' and p.last_finished_at >=")
      expect(f.queries[1].sql.toLowerCase()).not.toContain(' or p.last_finished_at')
      expect(f.queries[1].sql.match(/join email_message/g)).toHaveLength(2)
      expect(f.queries[1].sql.toLowerCase()).not.toContain('email_qualification')
      expect(f.queries[1].sql.toLowerCase()).not.toContain('last_started_at')
      expect(f.queries[1].sql.toLowerCase()).not.toContain('ingested_at')
      for (const query of f.queries) expect(query.parameters).toContain(tenantId)
    } finally { runtime.mockRestore() }
  })

  it('reuses prepared inventory without any secondary S2 ledger queries', async () => {
    const f = createRecordingKysely(() => [])
    const result = await readPipelineEarlySignalObservations(f.db, {
      tenantId, now,
      entries: [
        roster('prepared.embedding', { id: 'prepared_lane:prepared.embedding', kind: 'prepared_lane', observed: {
          measured: true, pending: 4, oldest_pending_at: '2026-10-26T11:00:00Z', source: 'prepared_job',
        } }),
        roster('knowledge_job', { id: 'queue_worker:knowledge_job', kind: 'queue_worker', observed: {
          measured: true, pending: 2, oldest_pending_at: '2026-10-26T11:30:00Z', source: 'knowledge_job',
        } }),
      ],
      label: entry => entry.key,
      preparedMeasuredAt: now.toISOString(),
    })
    expect(result.complete).toBe(true)
    expect(result.observations.map(item => item.rateApplicable)).toEqual([false, false])
    expect(result.observations.map(item => item.measured)).toEqual([true, true])
    expect(f.queries).toHaveLength(0)
    const evaluated = evaluateEarlySignals(sample({ pipelines: result.observations }))
    expect(evaluated.measuredKeys).toContain('oldest_wait:prepared_lane:prepared.embedding')
    expect(evaluated.measuredKeys).toContain('backlog_growth:prepared_lane:prepared.embedding')
    expect(evaluated.measuredKeys).toContain('backlog_growth:queue_worker:knowledge_job')
    expect(evaluated.cursor.pipeline).toEqual({})
  })

  it('withholds stale prepared S1 and measures its age at the inventory sample time', async () => {
    const staleDb = createRecordingKysely(() => [])
    const stale = await readPipelineEarlySignalObservations(staleDb.db, {
      tenantId, now: new Date('2026-10-26T12:11:00Z'),
      entries: [roster('prepared.embedding', { id: 'prepared_lane:prepared.embedding', kind: 'prepared_lane', observed: {
        measured: true, pending: 4, oldest_pending_at: '2026-10-26T11:00:00Z', source: 'prepared_job',
      } })],
      label: entry => entry.key, preparedMeasuredAt: '2026-10-26T12:00:00Z',
    })
    expect(stale.complete).toBe(false)
    expect(stale.observations[0].measured).toBe(false)
    const staleEvaluation = evaluateEarlySignals(sample({ now: '2026-10-26T12:11:00Z', pipelines: stale.observations }))
    expect(staleEvaluation.measuredKeys).not.toContain('oldest_wait:prepared_lane:prepared.embedding')
    expect(staleEvaluation.measuredKeys).not.toContain('backlog_growth:prepared_lane:prepared.embedding')
    expect(staleDb.queries).toHaveLength(0)

    const fresh = evaluateEarlySignals(sample({ now: '2026-10-26T12:09:00Z', pipelines: [{
      id: 'prepared_lane:prepared.embedding', label: 'Wissen für die Suche', enabled: true,
      measured: true, sampledAt: '2026-10-26T12:00:00Z', rateApplicable: false,
      oldestEligiblePendingAt: '2026-10-26T11:00:00Z', pendingCount: 4,
      arrivals60m: null, completed60m: null,
    }] }))
    expect(fresh.findings.some(item => item.key === 'oldest_wait:prepared_lane:prepared.embedding')).toBe(false)
    expect(fresh.measuredKeys).toContain('oldest_wait:prepared_lane:prepared.embedding')
    expect(fresh.measuredKeys).toContain('backlog_growth:prepared_lane:prepared.embedding')
  })


})
