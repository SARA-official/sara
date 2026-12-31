import { beforeEach, describe, expect, it, vi } from 'vitest'

// The tick resolves queue names from the root-managed runtime identity, captured at import time.
vi.hoisted(() => {
  process.env.SARA_RUNTIME_ENVIRONMENT ??= 'dev'
})

const mocks = vi.hoisted(() => {
  const makeLane = (lane: string) => ({
    lane,
    discover: vi.fn(async (_options?: Record<string, unknown>) => ({ items: [], has_more: false })),
    claim: vi.fn(),
    dispatch: vi.fn(),
    recover: vi.fn(async () => undefined),
    discoverLaneERetries: vi.fn(async () => ({ items: [], has_more: false })),
  })
  return {
    db: { kind: 'tick-db' },
    heartbeatEnabled: true,
    getSnapshot: vi.fn(),
    recordDispatchResult: vi.fn(),
    finishTick: vi.fn(),
    queued: [] as any[],
    add: vi.fn(async (_name: string, data: any, options: any) => {
      mocks.queued.push(data)
      return { id: options.jobId }
    }),
    persistTick: vi.fn(
      async (_input?: { config: { emailCanary: Record<string, unknown> } }) => undefined
    ),
    enabledLanes: new Set([
      'connector.fetch',
      'email.spam_scan',
      'email.gate',
      'email.enrich',
      'feed.materialize',
      'asset.extract',
    ]),
    lanes: {
      connector: makeLane('connector.fetch'),
      spam: makeLane('email.spam_scan'),
      gate: makeLane('email.gate'),
      enrich: makeLane('email.enrich'),
      feed: makeLane('feed.materialize'),
      asset: makeLane('asset.extract'),
      activity: makeLane('activity.aggregate'),
      object: makeLane('object.enrich'),
      prepared: makeLane('prepared.advance'),
      firewall: makeLane('memory.firewall'),
    },
  }
})

vi.mock('../../config/database', () => ({
  getDatabase: () => mocks.db,
}))

vi.mock('../../settings/HeartbeatEmailCanarySettingsService', () => ({
  heartbeatEmailCanarySettingsService: {
    getSnapshot: mocks.getSnapshot,
  },
}))

vi.mock('../../heartbeat/config', () => ({
  createHeartbeatConfig: () => ({
    enabled: mocks.heartbeatEnabled,
    intervalSeconds: 60,
    leaseSeconds: 120,
    maxAttempts: 5,
    enabledLanes: [...mocks.enabledLanes],
    assetExtractEnabled: false,
    activityAggregateEnabled: false,
    objectEnrichEnabled: false,
    memoryFirewallEnabled: false,
    batchSizes: {
      connector: 20,
      spam: 20,
      gate: 20,
      enrich: 20,
      feed: 20,
      assetExtract: 20,
      activityAggregate: 20,
      objectEnrich: 20,
      preparedAdvance: 20,
      memoryFirewall: 20,
    },
    preparedAdvanceWorkLanes: ['prepared.atomic_unit'],
  }),
  isHeartbeatLaneEnabled: (_config: unknown, lane: string) => mocks.enabledLanes.has(lane),
  describePreparedAdvanceWorkLanes: (lanes: readonly string[]) => lanes.join(', '),
}))

vi.mock('../../heartbeat/healthStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../heartbeat/healthStore')>()),
  createHeartbeatHealthStore: () => ({
    persistTick: mocks.persistTick,
    recordDispatchResult: mocks.recordDispatchResult,
    finishTick: mocks.finishTick,
  }),
}))

vi.mock('../../queues', async () => {
  const queue = {}
  const names = await vi.importActual<typeof import('../../queues/runtimeQueueNames')>(
    '../../queues/runtimeQueueNames'
  )
  return {
    getRuntimeHeartbeatQueueName: names.getRuntimeHeartbeatQueueName,
    getHeartbeatDispatchQueue: () => ({ add: mocks.add }),
    getHeartbeatConnectorQueue: () => queue,
    getHeartbeatSpamQueue: () => queue,
    getHeartbeatGateQueue: () => queue,
    getHeartbeatEnrichQueue: () => queue,
    getHeartbeatFeedQueue: () => queue,
    getHeartbeatAssetExtractQueue: () => queue,
    getHeartbeatActivityAggregateQueue: () => queue,
    getHeartbeatObjectEnrichQueue: () => queue,
    getHeartbeatPreparedAdvanceQueue: () => queue,
    getHeartbeatMemoryFirewallQueue: () => queue,
  }
})

vi.mock('../../heartbeat/lanes', () => ({
  getConnectorFetchLane: () => mocks.lanes.connector,
  getEmailSpamLane: () => mocks.lanes.spam,
  getEmailGateLane: () => mocks.lanes.gate,
  getEmailEnrichLane: () => mocks.lanes.enrich,
  getFeedMaterializeLane: () => mocks.lanes.feed,
  getAssetExtractLane: () => mocks.lanes.asset,
  getActivityAggregateLane: () => mocks.lanes.activity,
  getObjectEnrichLane: () => mocks.lanes.object,
  getPreparedAdvanceLane: () => mocks.lanes.prepared,
  getMemoryFirewallLane: () => mocks.lanes.firewall,
}))

import { processTickJob, processHeartbeatDispatchJob } from '../../heartbeat/tickJob'
import {
  resolveHeartbeatEmailCanaryDiscoveryScope,
  type HeartbeatEmailCanarySnapshot,
} from '../../heartbeat/rollout'

const TARGET_TENANT_ID = '11111111-1111-4111-8111-111111111111'
const MESSAGE_ID = '22222222-2222-4222-8222-222222222222'

function activeSnapshot(messageIds: readonly string[]): HeartbeatEmailCanarySnapshot {
  const frozenMessageIds = Object.freeze([...messageIds])
  return Object.freeze({
    version: 1,
    revision: 3,
    status: 'active',
    rolloutId: '33333333-3333-4333-8333-333333333333',
    targetTenantId: TARGET_TENANT_ID,
    selectionPolicy: 'newest_spam_pending_v1',
    stageCeiling: 'feed',
    cohortHash: `sha256:${'a'.repeat(64)}`,
    cohortSize: frozenMessageIds.length,
    messageIds: frozenMessageIds,
    preparedAt: '2026-08-23T20:00:00.000Z',
    activatedAt: '2026-08-23T20:01:00.000Z',
    expiresAt: '2026-08-23T22:00:00.000Z',
    killedAt: null,
    updatedAt: '2026-08-23T20:02:00.000Z',
    invalidReason: null,
  })
}

describe('Heartbeat Tick COM-007 snapshot injection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getSnapshot.mockReset()
    mocks.heartbeatEnabled = true
    mocks.queued.length = 0
  })

  it('only queues in the tick, then injects a fresh immutable snapshot at each controlled job boundary', async () => {
    const appliedSnapshot = activeSnapshot([MESSAGE_ID])
    mocks.getSnapshot.mockResolvedValue(appliedSnapshot)
    const startedAt = new Date('2026-08-23T20:30:00.000Z')
    const job = {
      data: {
        worker_id: 'tick-worker',
        tick_number: 7,
        tick_started_at: startedAt.toISOString(),
      },
      log: vi.fn(),
      updateProgress: vi.fn(),
    }

    await processTickJob(job, {
      workerId: 'tick-worker',
      tickNumber: 7,
      startedAt,
    })

    // A queued dispatcher owns the settings read; the scheduler waits on no lane work.
    expect(mocks.getSnapshot).not.toHaveBeenCalled()
    for (const lane of Object.values(mocks.lanes)) expect(lane.discover).not.toHaveBeenCalled()
    const dispatches = mocks.queued.filter((data) => data.task !== 'automation.schedule_dispatch')
    for (const data of dispatches) await processHeartbeatDispatchJob({ ...job, data })
    expect(mocks.getSnapshot).toHaveBeenCalledTimes(dispatches.length)

    for (const lane of [mocks.lanes.spam, mocks.lanes.gate, mocks.lanes.enrich, mocks.lanes.feed]) {
      expect(lane.discover).toHaveBeenCalledTimes(1)
      const [laneOptions] = lane.discover.mock.calls[0]!
      expect(laneOptions?.email_canary_snapshot).toBe(appliedSnapshot)
    }

    const [connectorOptions] = mocks.lanes.connector.discover.mock.calls[0]!
    expect(connectorOptions).not.toHaveProperty('email_canary_snapshot')
    const [assetOptions] = mocks.lanes.asset.discover.mock.calls[0]!
    expect(assetOptions).not.toHaveProperty('email_canary_snapshot')

    expect(mocks.persistTick).toHaveBeenCalledTimes(1)
    const persistedConfig = {
      emailCanary: mocks.recordDispatchResult.mock.calls.at(-1)![0].emailCanary,
    }
    expect(persistedConfig.emailCanary).toMatchObject({
      status: 'active',
      target_tenant_id: TARGET_TENANT_ID,
      cohort_size: 1,
    })
    expect(persistedConfig.emailCanary).not.toHaveProperty('message_ids')
    expect(JSON.stringify(persistedConfig.emailCanary)).not.toContain(MESSAGE_ID)
  })

  it('does not queue work while globally disabled and refuses stale work after disablement', async () => {
    mocks.heartbeatEnabled = false
    const job = {
      data: {
        worker_id: 'tick-worker',
        tick_number: 11,
        tick_started_at: new Date().toISOString(),
      },
      log: vi.fn(),
      updateProgress: vi.fn(),
    }
    await processTickJob(job)
    expect(mocks.add).not.toHaveBeenCalled()
    await processHeartbeatDispatchJob({ ...job, data: { ...job.data, task: 'email.gate' } })
    expect(mocks.getSnapshot).not.toHaveBeenCalled()
    expect(mocks.lanes.gate.discover).not.toHaveBeenCalled()
    expect(mocks.recordDispatchResult).toHaveBeenCalledWith(
      expect.objectContaining({
        results: [
          expect.objectContaining({ status: 'skipped', skip_reason: 'heartbeat_disabled' }),
        ],
      })
    )
  })

  it('reports an already-active dispatcher and enqueue failure explicitly without executing work', async () => {
    mocks.add
      .mockImplementationOnce(async () => ({ id: 'existing-active-job' }))
      .mockRejectedValueOnce(new Error('queue unavailable'))
    const job = {
      data: { worker_id: 'tick-worker', tick_number: 9, tick_started_at: new Date().toISOString() },
      log: vi.fn(),
      updateProgress: vi.fn(),
    }
    const result = await processTickJob(job)
    expect(result.status).toBe('partial_failure')
    expect(mocks.recordDispatchResult).not.toHaveBeenCalled()
    expect(mocks.finishTick).toHaveBeenCalledOnce()
    expect(mocks.finishTick).toHaveBeenCalledWith(result, [
      expect.objectContaining({
        task: 'connector.fetch',
        queuedJobId: expect.any(String),
        results: [
          expect.objectContaining({
            status: 'skipped',
            skip_reason: 'dispatch_already_pending_or_active',
            dispatch_job_id: 'existing-active-job',
          }),
        ],
      }),
      expect.objectContaining({
        task: 'email.spam_scan',
        queuedJobId: expect.any(String),
        results: [expect.objectContaining({ status: 'failed', errors: 1 })],
      }),
    ])
    expect(mocks.getSnapshot).not.toHaveBeenCalled()
    expect(mocks.add).toHaveBeenCalledWith(
      'email.gate',
      expect.any(Object),
      expect.objectContaining({
        deduplication: { id: 'email.gate' },
        attempts: 1,
      })
    )
  })

  it('continues unrelated lanes while one failed read injects one content-free block-all snapshot', async () => {
    const sensitiveFailure = 'database password from an unsafe exception'
    mocks.getSnapshot.mockRejectedValue(new Error(sensitiveFailure))
    const startedAt = new Date('2026-08-23T20:40:00.000Z')
    const job = {
      data: {
        worker_id: 'tick-worker',
        tick_number: 8,
        tick_started_at: startedAt.toISOString(),
      },
      log: vi.fn(),
      updateProgress: vi.fn(),
    }

    await processTickJob(job, {
      workerId: 'tick-worker',
      tickNumber: 8,
      startedAt,
    })

    // A queued dispatcher owns the settings read; the scheduler waits on no lane work.
    expect(mocks.getSnapshot).not.toHaveBeenCalled()
    for (const lane of Object.values(mocks.lanes)) expect(lane.discover).not.toHaveBeenCalled()
    const dispatches = mocks.queued.filter((data) => data.task !== 'automation.schedule_dispatch')
    for (const data of dispatches) await processHeartbeatDispatchJob({ ...job, data })
    expect(mocks.getSnapshot).toHaveBeenCalledTimes(dispatches.length)

    const controlledOptions = [
      mocks.lanes.spam,
      mocks.lanes.gate,
      mocks.lanes.enrich,
      mocks.lanes.feed,
    ].map((lane) => lane.discover.mock.calls[0]![0]!)
    const unavailableSnapshot = controlledOptions[0]
      .email_canary_snapshot as HeartbeatEmailCanarySnapshot
    expect(Object.isFrozen(unavailableSnapshot)).toBe(true)
    expect(unavailableSnapshot).toMatchObject({
      status: 'invalid',
      targetTenantId: null,
      cohortSize: 0,
      invalidReason: 'settings_unavailable',
    })
    expect(unavailableSnapshot.messageIds).toEqual([])
    for (const laneOptions of controlledOptions) {
      expect(laneOptions.email_canary_snapshot).toBe(unavailableSnapshot)
    }
    for (const stage of ['spam', 'gate', 'enrich', 'feed'] as const) {
      expect(resolveHeartbeatEmailCanaryDiscoveryScope(unavailableSnapshot, stage)).toEqual({
        mode: 'block_all',
        targetTenantId: null,
        messageIds: [],
      })
    }

    expect(mocks.lanes.connector.discover).toHaveBeenCalledTimes(1)
    expect(mocks.lanes.asset.discover).toHaveBeenCalledTimes(1)
    expect(mocks.lanes.connector.discover.mock.calls[0]![0]).not.toHaveProperty(
      'email_canary_snapshot'
    )
    expect(mocks.lanes.asset.discover.mock.calls[0]![0]).not.toHaveProperty('email_canary_snapshot')

    const stableDiagnostic =
      '[Heartbeat Tick 8] Email canary settings unavailable; controlled lanes fail closed'
    expect(job.log).toHaveBeenCalledWith(stableDiagnostic)
    expect(JSON.stringify(job.log.mock.calls)).not.toContain(sensitiveFailure)

    const persistedConfig = {
      emailCanary: mocks.recordDispatchResult.mock.calls.at(-1)![0].emailCanary,
    }
    expect(persistedConfig.emailCanary).toMatchObject({
      status: 'invalid',
      target_tenant_id: null,
      cohort_size: 0,
      invalid_reason: 'settings_unavailable',
    })
    expect(JSON.stringify(persistedConfig.emailCanary)).not.toContain(sensitiveFailure)
  })
})
