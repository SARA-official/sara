import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type Dialect,
  type LogEvent,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'
import { createRecordingKysely } from '../../tests/recording-kysely'
import * as runtimeIdentity from '../../config/runtimeEnvironment'
import { getDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { preparedAdvanceWorkLaneGateValues } from '../../config/env-loader'
import { PreparedLaneExecutionService } from '../../services/prepared-work/PreparedLaneExecutionService'
import { PreparedWorkLedgerService } from '../../services/prepared-work/PreparedWorkLedgerService'
import {
  createHeartbeatConfig,
  describePreparedAdvanceWorkLanes,
  parsePreparedAdvanceWorkLanes,
} from '../config'
import { PREPARED_ADVANCE_WORK_LANES } from '../types'
import {
  PreparedAdvanceLane,
  getPreparedAdvanceTenantScope,
  getPreparedAdvanceSourceCutoff,
  getSemanticSourceBackfillTenantScope,
  intersectTenantScope,
  resolvePreparedAdvanceWorkLanes,
} from './preparedAdvanceLane'
import type { PreparedAdvanceItem } from './types'

const EMPTY_DISCOVERY_RESULT = {
  examined: 0,
  admitted: 0,
  idempotent: 0,
  skipped: 0,
  failed: 0,
  hasMore: false,
}

const LANE_OPTIONS = {
  db: {} as never,
  queue: { isPaused: vi.fn().mockResolvedValue(false), getJobCounts: vi.fn().mockResolvedValue({}) } as never,
  worker_id: 'worker-1',
  batch_size: 5,
  lease_duration_seconds: 120,
}

/** Run `body` with the given env keys applied, restoring whatever was there before. */
async function withEnv(
  values: Record<string, string | undefined>,
  body: () => Promise<void>
): Promise<void> {
  const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]))
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    await body()
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

describe('prepared advance tenant rollout', () => {
  it('defaults to no tenant discovery for the retrieval pipeline', () => {
    expect(getPreparedAdvanceTenantScope({})).toEqual([])
  })

  it('uses an explicit tenant canary list', () => {
    expect(
      getPreparedAdvanceTenantScope(
        {
          HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: 'tenant-a, tenant-b,tenant-a',
        },
        'dev'
      )
    ).toEqual(['tenant-a', 'tenant-b'])
  })

  it('intersects Demo Prepared Work tenants with the required owner binding', async () => {
    const owner = '00000000-0000-4000-8000-000000000001'
    const foreign = '11111111-1111-4111-8111-111111111111'
    await withEnv(
      {
        SARA_ASSET_PROCESSING_TENANT_IDS: owner,
        SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED: 'true',
      },
      async () => {
        expect(
          getPreparedAdvanceTenantScope(
            { HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: `${owner},${foreign}` },
            'demo'
          )
        ).toEqual([owner])
        expect(
          getPreparedAdvanceTenantScope(
            { HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: foreign },
            'demo'
          )
        ).toEqual([])
      }
    )
  })

  it('allows broad discovery only when all tenants are explicitly enabled', () => {
    expect(
      getPreparedAdvanceTenantScope(
        {
          HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS: 'true',
        },
        'dev'
      )
    ).toBeNull()
  })

  it('denies historical backfill by default and reads its own isolated gate', () => {
    expect(getSemanticSourceBackfillTenantScope({})).toEqual([])
    // Enabling Prepared Work must not enable a historical sweep.
    const preparedWorkOnly: Record<string, string> = {
      HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS: 'true',
    }
    expect(getSemanticSourceBackfillTenantScope(preparedWorkOnly)).toEqual([])
    expect(
      getSemanticSourceBackfillTenantScope({
        HEARTBEAT_SEMANTIC_SOURCE_BACKFILL_TENANT_ALLOWLIST: 'tenant-a, tenant-a ,tenant-b',
      })
    ).toEqual(['tenant-a', 'tenant-b'])
    expect(
      getSemanticSourceBackfillTenantScope({
        HEARTBEAT_SEMANTIC_SOURCE_BACKFILL_ALLOW_ALL_TENANTS: 'true',
      })
    ).toBeNull()
  })

  it('narrows to the tighter of two tenant scopes', () => {
    expect(intersectTenantScope(null, null)).toBeNull()
    expect(intersectTenantScope(null, ['tenant-a'])).toEqual(['tenant-a'])
    expect(intersectTenantScope(['tenant-a'], null)).toEqual(['tenant-a'])
    expect(intersectTenantScope(['tenant-a', 'tenant-b'], ['tenant-b', 'tenant-c'])).toEqual([
      'tenant-b',
    ])
    expect(intersectTenantScope(['tenant-a'], [])).toEqual([])
  })

  it('recovers expired leases for each allowed tenant before discovery', async () => {
    const recoverExpired = vi
      .fn()
      .mockResolvedValueOnce([{ id: 'expired-1', status: 'retry_scheduled' }])
      .mockResolvedValueOnce([])
    const discoverRunnable = vi.fn().mockResolvedValue([])
    const recoverRegistered = vi.fn().mockResolvedValue(EMPTY_DISCOVERY_RESULT)
    const recoverFamily = vi.fn().mockResolvedValue(EMPTY_DISCOVERY_RESULT)
    const claimPending = vi.fn().mockResolvedValue([])
    const recoverOutstanding = vi.fn().mockResolvedValue([])
    const lane = new PreparedAdvanceLane({
      runtimeEnvironment: 'dev',
      ledger: { recoverExpired },
      execution: { discoverRunnable },
      sourceDiscovery: { recoverRegistered, recoverFamily },
      sourceBackfill: { claimPending },
      sourceRecovery: { claimStuck: vi.fn().mockResolvedValue([]) },
      sourcePolicySchedule: { recoverOutstanding },
    })

    await withEnv({ HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: 'tenant-a,tenant-b' }, async () => {
      await lane.discover({ ...LANE_OPTIONS, db: createRecordingKysely(() => []).db })
    })

    // Only the independently authorized mail claim runs when Chat history is denied.
    expect(claimPending.mock.calls).toEqual([[{
      tenantIds: ['tenant-a', 'tenant-b'], limit: 5, sourceFamilies: ['email_message', 'email_attachment'],
    }]])
    expect(recoverFamily).not.toHaveBeenCalled()
    expect(recoverExpired).toHaveBeenNthCalledWith(1, { tenantId: 'tenant-a', limit: 5 })
    expect(recoverExpired).toHaveBeenNthCalledWith(2, { tenantId: 'tenant-b', limit: 4 })
    expect(discoverRunnable).toHaveBeenCalledWith({
      tenantIds: ['tenant-a', 'tenant-b'],
      limit: 6,
      // The work-lane set travels into the claim query, not just into a post-fetch check.
      lanes: [...PREPARED_ADVANCE_WORK_LANES],
    })
    expect(recoverRegistered).toHaveBeenCalledWith({
      chatBackfillTenantIds: [],
      tenantIds: ['tenant-a', 'tenant-b'],
      limit: 5,
    })
    expect(recoverOutstanding).toHaveBeenCalledWith({
      tenantIds: ['tenant-a', 'tenant-b'],
      limit: 5,
    })
  })

  it('drains only the tenants both gates allow, family by family', async () => {
    const claimPending = vi.fn().mockResolvedValue([
      {
        tenantId: 'tenant-a',
        sourceFamily: 'chat',
        checkpointId: 'cp-a',
        scanFloorAt: new Date(0),
      },
    ])
    const recoverFamily = vi.fn().mockResolvedValue({ ...EMPTY_DISCOVERY_RESULT, hasMore: true })
    const lane = new PreparedAdvanceLane({
      runtimeEnvironment: 'dev',
      ledger: { recoverExpired: vi.fn().mockResolvedValue([]) },
      execution: { discoverRunnable: vi.fn().mockResolvedValue([]) },
      sourceDiscovery: {
        recoverRegistered: vi.fn().mockResolvedValue(EMPTY_DISCOVERY_RESULT),
        recoverFamily,
      },
      sourceBackfill: { claimPending },
      sourceRecovery: { claimStuck: vi.fn().mockResolvedValue([]) },
      sourcePolicySchedule: { recoverOutstanding: vi.fn().mockResolvedValue([]) },
    })

    let result: Awaited<ReturnType<typeof lane.discover>> | undefined
    await withEnv(
      {
        HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: 'tenant-a,tenant-b',
        HEARTBEAT_SEMANTIC_SOURCE_BACKFILL_TENANT_ALLOWLIST: 'tenant-a,tenant-c',
      },
      async () => {
        result = await lane.discover({ ...LANE_OPTIONS, db: createRecordingKysely(() => []).db })
      }
    )

    // tenant-b lacks the backfill gate and tenant-c lacks the Prepared Work gate, so only the
    // tenant both gates allow may be swept.
    expect(claimPending).toHaveBeenCalledTimes(2)
    expect(claimPending).toHaveBeenNthCalledWith(1, {
      tenantIds: ['tenant-a', 'tenant-b'], limit: 5, sourceFamilies: ['email_message', 'email_attachment'],
    })
    expect(recoverFamily).toHaveBeenCalledTimes(1)
    expect(claimPending).toHaveBeenNthCalledWith(2, {
      tenantIds: ['tenant-a'], limit: 5, sourceFamilies: ['chat', 'email_thread'],
    })
    expect(recoverFamily).toHaveBeenCalledWith('chat', { tenantIds: ['tenant-a'], chatBackfillTenantIds: ['tenant-a'], limit: 5 })
    // An undrained window has to keep the lane awake, or the widened floor never closes.
    expect(result?.has_more).toBe(true)
  })

  it('claims no backfill when the tenant scopes do not overlap', async () => {
    const claimPending = vi.fn().mockResolvedValue([])
    const lane = new PreparedAdvanceLane({
      runtimeEnvironment: 'dev',
      ledger: { recoverExpired: vi.fn().mockResolvedValue([]) },
      execution: { discoverRunnable: vi.fn().mockResolvedValue([]) },
      sourceDiscovery: {
        recoverRegistered: vi.fn().mockResolvedValue(EMPTY_DISCOVERY_RESULT),
        recoverFamily: vi.fn().mockResolvedValue(EMPTY_DISCOVERY_RESULT),
      },
      sourceBackfill: { claimPending },
      sourceRecovery: { claimStuck: vi.fn().mockResolvedValue([]) },
      sourcePolicySchedule: { recoverOutstanding: vi.fn().mockResolvedValue([]) },
    })

    await withEnv(
      {
        HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: 'tenant-a',
        HEARTBEAT_SEMANTIC_SOURCE_BACKFILL_TENANT_ALLOWLIST: 'tenant-z',
      },
      async () => {
        await lane.discover(LANE_OPTIONS)
      }
    )

    expect(claimPending).not.toHaveBeenCalled()
  })

  it('frees a stuck discovery cursor on the Prepared Work scope, not the backfill scope', async () => {
    const claimPending = vi.fn().mockResolvedValue([])
    const claimStuck = vi
      .fn()
      .mockResolvedValue([
        { tenantId: 'tenant-a', sourceFamily: 'email_message', checkpointId: 'cp-a' },
      ])
    const recoverFamily = vi.fn().mockResolvedValue({ ...EMPTY_DISCOVERY_RESULT, hasMore: true })
    const lane = new PreparedAdvanceLane({
      runtimeEnvironment: 'dev',
      ledger: { recoverExpired: vi.fn().mockResolvedValue([]) },
      execution: { discoverRunnable: vi.fn().mockResolvedValue([]) },
      sourceDiscovery: {
        recoverRegistered: vi.fn().mockResolvedValue(EMPTY_DISCOVERY_RESULT),
        recoverFamily,
      },
      sourceBackfill: { claimPending },
      sourceRecovery: { claimStuck },
      sourcePolicySchedule: { recoverOutstanding: vi.fn().mockResolvedValue([]) },
    })

    let result: Awaited<ReturnType<typeof lane.discover>> | undefined
    await withEnv(
      {
        HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: 'tenant-a',
        HEARTBEAT_SEMANTIC_SOURCE_BACKFILL_TENANT_ALLOWLIST: undefined,
        HEARTBEAT_SEMANTIC_SOURCE_BACKFILL_ALLOW_ALL_TENANTS: undefined,
      },
      async () => {
        result = await lane.discover(LANE_OPTIONS)
      }
    )

    // The historical-sweep gate is default-denied and stays that way. Recovery starts no sweep, so
    // tying the only exit from a poisoned cursor to that gate would leave it off by default —
    // which is the state the email families were in while discovery produced nothing for days.
    expect(claimPending).not.toHaveBeenCalled()
    expect(claimStuck).toHaveBeenCalledWith({ tenantIds: ['tenant-a'], limit: 5 })
    // A reopened window has to be drained explicitly: the tenant has no activity inside the
    // adapter's lookback, so the rolling scan would never list it.
    expect(recoverFamily).toHaveBeenCalledWith('email_message', {
      tenantIds: ['tenant-a'],
      limit: 5,
    })
    expect(result?.has_more).toBe(true)
  })

  it('dispatches every recovered lease under a distinct BullMQ job identity', async () => {
    const add = vi.fn().mockResolvedValue(undefined)
    const lane = new PreparedAdvanceLane()
    const baseItem = {
      tenant_id: 'tenant-a',
      id: 'prepared-job-a',
      lane: 'prepared.advance' as const,
      prepared_job_id: 'prepared-job-a',
      object_ref_id: 'object-a',
      prepared_lane: 'prepared.atomic_unit' as const,
      prepared_work_envelope: null,
    }
    const options = {
      db: {} as never,
      queue: { add } as never,
      worker_id: 'worker-1',
      batch_size: 5,
      lease_duration_seconds: 120,
    }

    const secondLease: PreparedAdvanceItem = {
      ...baseItem,
      prepared_work_lease_generation: 2,
      prepared_work_lease_until: new Date('2026-10-20T22:55:26.204Z'),
    }
    const thirdLease: PreparedAdvanceItem = {
      ...baseItem,
      prepared_work_lease_generation: 3,
      prepared_work_lease_until: new Date('2026-10-20T23:11:11.045Z'),
    }

    await lane.dispatch([secondLease], options)
    await lane.dispatch([thirdLease], options)

    expect(add.mock.calls[0]?.[2]).toMatchObject({
      jobId: 'prepared-advance-prepared-job-a-lease-2',
    })
    expect(add.mock.calls[0]?.[1]).toMatchObject({
      lease_until: '2026-10-20T22:55:26.204Z',
      prepared_work_lease_generation: 2,
    })
    expect(add.mock.calls[1]?.[2]).toMatchObject({
      jobId: 'prepared-advance-prepared-job-a-lease-3',
    })
    expect(add.mock.calls[1]?.[1]).toMatchObject({
      lease_until: '2026-10-20T23:11:11.045Z',
      prepared_work_lease_generation: 3,
    })
  })

  it.each([false, true])('releases a claim after enqueue failure (release fails: %s)', async (releaseFails) => {
    const release = vi.spyOn(PreparedWorkLedgerService.prototype, 'releaseUnstartedClaim')
    if (releaseFails) release.mockRejectedValue(new Error('database unavailable'))
    else release.mockResolvedValue(true)
    const item: PreparedAdvanceItem = {
      tenant_id: 'tenant-a', id: 'job-a', lane: 'prepared.advance',
      prepared_job_id: 'job-a', prepared_lane: 'prepared.atomic_unit',
      prepared_work_lease_generation: 7, prepared_work_lease_until: new Date('2026-11-20T00:00:00Z'),
    }
    const before = Date.now()
    try {
      const result = await new PreparedAdvanceLane().dispatch([item], {
        ...LANE_OPTIONS, queue: { add: vi.fn().mockRejectedValue(new Error('redis unavailable')) } as never,
      })
      const after = Date.now()
      expect(release).toHaveBeenCalledOnce()
      expect(release).toHaveBeenCalledWith({
        tenantId: 'tenant-a', preparedJobId: 'job-a', workerId: 'worker-1',
        leaseGeneration: 7, reason: 'dispatch_enqueue_failed', runAfter: expect.any(Date),
      })
      const runAfter = release.mock.calls[0]![0].runAfter!.getTime()
      expect(runAfter).toBeGreaterThanOrEqual(before + 30_000)
      expect(runAfter).toBeLessThanOrEqual(after + 30_000)
      expect(result.dispatched).toBe(0)
      expect(result.errors).toEqual([{ item_id: 'job-a', error: releaseFails
        ? 'redis unavailable; release_failed: database unavailable' : 'redis unavailable' }])
    } finally {
      release.mockRestore()
    }
  })

  it('routes only Wiki work to the isolated Wiki input while retaining one lease identity', async () => {
    const ordinaryAdd = vi.fn().mockResolvedValue(undefined)
    const wikiAdd = vi.fn().mockResolvedValue(undefined)
    const lane = new PreparedAdvanceLane()
    const item = (
      id: string,
      preparedLane: PreparedAdvanceItem['prepared_lane']
    ): PreparedAdvanceItem => ({
      tenant_id: 'tenant-a',
      id,
      lane: 'prepared.advance',
      prepared_job_id: id,
      object_ref_id: 'object-a',
      prepared_lane: preparedLane,
      prepared_work_envelope: null,
      prepared_work_lease_generation: 4,
      prepared_work_lease_until: new Date('2026-10-21T02:30:00.000Z'),
    })

    const result = await lane.dispatch(
      [item('wiki-job', 'prepared.object_wiki'), item('ordinary-job', 'prepared.atomic_unit')],
      {
        db: {} as never,
        queue: { add: ordinaryAdd } as never,
        prepared_advance_wiki_queue: { add: wikiAdd } as never,
        worker_id: 'worker-1',
        batch_size: 5,
        lease_duration_seconds: 120,
      }
    )

    expect(result).toMatchObject({ discovered: 2, claimed: 2, dispatched: 2, errors: [] })
    expect(wikiAdd).toHaveBeenCalledOnce()
    expect(wikiAdd.mock.calls[0]?.[0]).toBe('prepared.object_wiki:wiki-job')
    expect(wikiAdd.mock.calls[0]?.[2]).toMatchObject({
      jobId: 'prepared-advance-wiki-job-lease-4',
    })
    expect(ordinaryAdd).toHaveBeenCalledOnce()
    expect(ordinaryAdd.mock.calls[0]?.[0]).toBe('prepared.atomic_unit:ordinary-job')
    expect(ordinaryAdd.mock.calls[0]?.[2]).toMatchObject({
      jobId: 'prepared-advance-ordinary-job-lease-4',
    })
  })

  it('uses the declared Wiki lease while retaining the heartbeat lease for other work', async () => {
    const claim = vi.spyOn(PreparedWorkLedgerService.prototype, 'claim').mockImplementation(
      async (input) => ({
        claimed: true,
        reason: 'claimed',
        envelope: { leaseGeneration: input.preparedJobId === 'wiki-job' ? 7 : 8 } as never,
        leaseUntil: new Date(
          input.preparedJobId === 'wiki-job'
            ? '2026-10-20T23:08:26.204Z'
            : '2026-10-20T22:55:26.204Z'
        ),
      })
    )
    const lane = new PreparedAdvanceLane({ runtimeEnvironment: 'dev' })
    const item = (preparedJobId: string, preparedLane: PreparedAdvanceItem['prepared_lane']) =>
      ({
        tenant_id: 'tenant-a',
        id: preparedJobId,
        lane: 'prepared.advance',
        prepared_job_id: preparedJobId,
        object_ref_id: 'object-a',
        prepared_lane: preparedLane,
      }) satisfies PreparedAdvanceItem
    const wiki = item('wiki-job', 'prepared.object_wiki')
    const atomicUnit = item('atomic-job', 'prepared.atomic_unit')

    try {
      await withEnv({ HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY: '2' }, async () => {
        await lane.claim(wiki, LANE_OPTIONS)
        await lane.claim(atomicUnit, LANE_OPTIONS)
      })
      expect(claim).toHaveBeenNthCalledWith(1, expect.objectContaining({ leaseSeconds: 900 }))
      expect(claim).toHaveBeenNthCalledWith(2, expect.objectContaining({ leaseSeconds: 120 }))
    } finally {
      claim.mockRestore()
    }

    expect(wiki).toMatchObject({
      prepared_work_lease_generation: 7,
      prepared_work_lease_until: new Date('2026-10-20T23:08:26.204Z'),
    })
    expect(atomicUnit).toMatchObject({
      prepared_work_lease_generation: 8,
      prepared_work_lease_until: new Date('2026-10-20T22:55:26.204Z'),
    })
  })

  it('caps the whole claim batch at actual free execution slots without a waiting buffer', async () => {
    const claim = vi.spyOn(PreparedWorkLedgerService.prototype, 'claim').mockResolvedValue({
      claimed: true, reason: 'claimed', envelope: null,
    })
    const counts = vi.fn().mockResolvedValue({ active: 1, wait: 0, prioritized: 0 })
    const options = { ...LANE_OPTIONS, queue: { isPaused: vi.fn().mockResolvedValue(false), getJobCounts: counts } as never }
    const lane = new PreparedAdvanceLane({ runtimeEnvironment: 'dev' })
    const item = (id: string): PreparedAdvanceItem => ({ tenant_id: 'tenant-a', id,
      lane: 'prepared.advance', prepared_job_id: id, object_ref_id: 'object-a', prepared_lane: 'prepared.embedding' })
    try {
      await withEnv({ HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY: '3' }, async () => {
        const results = await Promise.all([lane.claim(item('a'), options), lane.claim(item('b'), options), lane.claim(item('c'), options)])
        expect(results.map((result) => result.claimed)).toEqual([true, true, false])
        expect(results[2]).toMatchObject({ reason: 'executor_capacity_exhausted' })
        expect(claim).toHaveBeenCalledTimes(2)
        expect(counts).toHaveBeenCalledOnce()
        expect(counts).toHaveBeenCalledWith('active', 'wait', 'prioritized')
      })
    } finally { claim.mockRestore() }
  })

  it.each([2, 4])('keeps the ordinary and Wiki budgets independent and counts prioritized work (total=%i)', async (total) => {
    const owner = '00000000-0000-4000-8000-000000000001'
    const claim = vi.spyOn(PreparedWorkLedgerService.prototype, 'claim').mockResolvedValue({
      claimed: true, reason: 'claimed', envelope: null,
    })
    const ordinaryCounts = vi.fn().mockResolvedValue({ active: 1, wait: 0, prioritized: 1 })
    const wikiCounts = vi.fn().mockResolvedValue({ active: 0, wait: 0, prioritized: 0 })
    const options = { ...LANE_OPTIONS,
      queue: { isPaused: vi.fn().mockResolvedValue(false), getJobCounts: ordinaryCounts } as never,
      prepared_advance_wiki_queue: { isPaused: vi.fn().mockResolvedValue(false), getJobCounts: wikiCounts } as never }
    const lane = new PreparedAdvanceLane({ runtimeEnvironment: 'demo' })
    const item = (id: string, preparedLane: PreparedAdvanceItem['prepared_lane']): PreparedAdvanceItem => ({
      tenant_id: owner, id, lane: 'prepared.advance', prepared_job_id: id,
      object_ref_id: 'object-a', prepared_lane: preparedLane })
    try {
      await withEnv({ HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY: String(total),
        SARA_BACKGROUND_PROCESSING_CUTOFF_UTC: '2026-09-29T08:20:00Z',
        SARA_ASSET_PROCESSING_TENANT_IDS: owner, SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED: 'true',
        HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: owner }, async () => {
        expect(await lane.claim(item('ordinary', 'prepared.embedding'), options)).toMatchObject({ claimed: total === 4 })
        expect(await lane.claim(item('wiki-a', 'prepared.object_wiki'), options)).toMatchObject({ claimed: true })
        expect(await lane.claim(item('wiki-b', 'prepared.object_wiki'), options)).toMatchObject({ claimed: false })
        expect(await lane.claim(item('wiki-c', 'prepared.object_wiki'), options)).toMatchObject({ claimed: false })
        expect(claim).toHaveBeenCalledTimes(total === 4 ? 2 : 1)
        expect(ordinaryCounts).toHaveBeenCalledOnce()
        expect(wikiCounts).toHaveBeenCalledOnce()
      })
    } finally { claim.mockRestore() }
  })

  it('never claims a waiting job behind an occupied executor slot', async () => {
    const claim = vi.spyOn(PreparedWorkLedgerService.prototype, 'claim')
    const lane = new PreparedAdvanceLane({ runtimeEnvironment: 'dev' })
    const item = { tenant_id: 'tenant-a', id: 'chunk', lane: 'prepared.advance' as const,
      prepared_job_id: 'chunk', object_ref_id: 'object-a', prepared_lane: 'prepared.chunk' as const }
    const options = { ...LANE_OPTIONS, queue: { isPaused: vi.fn().mockResolvedValue(false),
      getJobCounts: vi.fn().mockResolvedValue({ active: 1, wait: 0, prioritized: 0 }) } as never }
    try {
      await withEnv({ HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY: '1' }, async () => {
        expect(await lane.claim(item, options)).toMatchObject({ claimed: false, reason: 'executor_capacity_exhausted' })
        expect(claim).not.toHaveBeenCalled()
      })
    } finally { claim.mockRestore() }
  })

  it('returns a refused durable claim reservation to the same batch', async () => {
    const claim = vi.spyOn(PreparedWorkLedgerService.prototype, 'claim')
      .mockRejectedValueOnce(new Error('durable claim unavailable'))
      .mockResolvedValueOnce({ claimed: false, reason: 'capacity', admissionReason: 'tenant_queue_limit', envelope: null })
      .mockResolvedValue({ claimed: true, reason: 'claimed', envelope: null })
    const options = { ...LANE_OPTIONS, queue: { isPaused: vi.fn().mockResolvedValue(false),
      getJobCounts: vi.fn().mockResolvedValue({ active: 0, wait: 0, prioritized: 0 }) } as never }
    const lane = new PreparedAdvanceLane({ runtimeEnvironment: 'dev' })
    const item = { tenant_id: 'tenant-a', id: 'a', lane: 'prepared.advance' as const,
      prepared_job_id: 'a', object_ref_id: 'object-a', prepared_lane: 'prepared.embedding' as const }
    try {
      await withEnv({ HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY: '1' }, async () => {
        await expect(lane.claim(item, options)).rejects.toThrow('durable claim unavailable')
        expect(await lane.claim(item, options)).toMatchObject({ claimed: false, reason: 'tenant_queue_limit' })
        expect(await lane.claim({ ...item, id: 'b', prepared_job_id: 'b' }, options)).toMatchObject({ claimed: true })
        expect(await lane.claim({ ...item, id: 'c', prepared_job_id: 'c' }, options)).toMatchObject({ claimed: false, reason: 'executor_capacity_exhausted' })
        expect(claim).toHaveBeenCalledTimes(3)
      })
    } finally { claim.mockRestore() }
  })

  it('rotates contact refreshes and representations across fresh one-slot claim batches', async () => {
    const { ContactOverviewProjectionService } = await import('../../services/contacts/read/overview/ContactOverviewProjectionService')
    const schedule = vi.spyOn(ContactOverviewProjectionService.prototype, 'schedulePending').mockResolvedValue(0)
    const claim = vi.spyOn(PreparedWorkLedgerService.prototype, 'claim').mockResolvedValue({
      claimed: true, reason: 'claimed', envelope: null,
    })
    const rows = [
      { id: 'contact-a', lane: 'prepared.refresh' },
      { id: 'contact-b', lane: 'prepared.refresh' },
      { id: 'representation-a', lane: 'prepared.embedding' },
      { id: 'representation-b', lane: 'prepared.embedding' },
    ].map((row) => ({ ...row, tenantId: 'tenant-a', objectRefId: 'object-a' }))
    const lane = laneWith(vi.fn().mockResolvedValue(rows))
    const queue = { isPaused: vi.fn().mockResolvedValue(false),
      getJobCounts: vi.fn().mockResolvedValue({ active: 0, wait: 0, prioritized: 0 }) }
    try {
      await withEnv({ HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY: '1', HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: 'tenant-a' }, async () => {
        const served: string[] = []
        for (let cycle = 0; cycle < 3; cycle += 1) {
          const options = { ...LANE_OPTIONS, queue: queue as never,
            prepared_advance_work_lanes: ['prepared.refresh', 'prepared.embedding'] as const }
          const discovered = await discoverPreparedItems(lane, options)
          expect(discovered.filter((row) => row.prepared_lane === 'prepared.refresh').map((row) => row.id))
            .toEqual(['contact-a', 'contact-b'])
          expect(discovered.filter((row) => row.prepared_lane === 'prepared.embedding').map((row) => row.id))
            .toEqual(['representation-a', 'representation-b'])
          for (const item of discovered) {
            if ((await lane.claim(item, options)).claimed) served.push(item.prepared_lane)
          }
        }
        expect(served).toEqual(['prepared.refresh', 'prepared.embedding', 'prepared.refresh'])
        expect(claim).toHaveBeenCalledTimes(3)
      })
    } finally { schedule.mockRestore(); claim.mockRestore() }
  })

  it('tries another discovered work lane immediately after refusal before cutting the batch window', async () => {
    const rows = [
      { id: 'blocked-a1', lane: 'prepared.atomic_unit' },
      { id: 'blocked-a2', lane: 'prepared.atomic_unit' },
      { id: 'blocked-a3', lane: 'prepared.atomic_unit' },
      { id: 'ready-chunk', lane: 'prepared.chunk' },
    ].map(row => ({ ...row, tenantId: 'tenant-a', objectRefId: 'object-a' }))
    const lane = laneWith(vi.fn().mockResolvedValue(rows))
    const claim = vi.spyOn(PreparedWorkLedgerService.prototype, 'claim').mockImplementation(async input =>
      input.preparedJobId.startsWith('blocked-')
        ? { claimed: false, reason: 'capacity', admissionReason: 'tenant_concurrency_limit', envelope: null }
        : { claimed: true, reason: 'claimed', envelope: null })
    try {
      await withEnv({ HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY: '3',
        HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: 'tenant-a' }, async () => {
        const options = { ...LANE_OPTIONS, batch_size: 3,
          queue: { isPaused: vi.fn().mockResolvedValue(false),
            getJobCounts: vi.fn().mockResolvedValue({ active: 1, wait: 0, prioritized: 0 }) } as never,
          prepared_advance_work_lanes: ['prepared.atomic_unit', 'prepared.chunk'] as const }
        const discovered = await lane.discover(options)
        const results = []
        for (const item of discovered.items) results.push(await lane.claim(item as PreparedAdvanceItem, options))
        expect(claim.mock.calls.map(([input]) => input.preparedJobId))
          .toEqual(['blocked-a1', 'ready-chunk', 'blocked-a2'])
        expect(results.map(result => result.claimed)).toEqual([false, true, false])
        expect(results[0]).toMatchObject({ reason: 'tenant_concurrency_limit' })
        expect(discovered.has_more).toBe(true)
      })
    } finally { claim.mockRestore() }
  })

  it('does not lease any work when its physical executor queue is paused or unreadable', async () => {
    const claim = vi.spyOn(PreparedWorkLedgerService.prototype, 'claim')
    const lane = new PreparedAdvanceLane({ runtimeEnvironment: 'dev' })
    const item = { tenant_id: 'tenant-a', id: 'a', lane: 'prepared.advance' as const,
      prepared_job_id: 'a', object_ref_id: 'object-a', prepared_lane: 'prepared.embedding' as const }
    const counts = vi.fn().mockResolvedValue({})
    try {
      expect(await lane.claim(item, { ...LANE_OPTIONS, queue: { isPaused: vi.fn().mockResolvedValue(true), getJobCounts: counts } as never }))
        .toMatchObject({ claimed: false, reason: 'executor_capacity_exhausted' })
      expect(counts).not.toHaveBeenCalled()
      await expect(lane.claim(item, { ...LANE_OPTIONS, queue: { isPaused: vi.fn().mockResolvedValue(false),
        getJobCounts: vi.fn().mockRejectedValue(new Error('queue unavailable')) } as never })).rejects.toThrow('queue unavailable')
      expect(claim).not.toHaveBeenCalled()
    } finally { claim.mockRestore() }
  })

  it('automatically invokes the one-time cohort recovery only in the scoped Demo worker', async () => {
    const owner = '00000000-0000-4000-8000-000000000001'
    const identity = vi.spyOn(runtimeIdentity, 'getCapturedRootManagedRuntimeIdentity')
      .mockReturnValue({ runtimeEnvironment: 'demo', processName: 'sara-core-worker-demo' })
    const recovery = vi.fn().mockImplementation(async () => {
      expect(getDatabaseTenantContext()).toMatchObject({ tenantId: owner, userId: null,
        tenantRole: 'platform_worker', isPlatformAdmin: true })
      return { recovered: ['recovered-job'], denied: [] }
    })
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    const lane = new PreparedAdvanceLane({ runtimeEnvironment: 'demo',
      sourcePolicyReprocess: { recoverPolicyInvalidatedJobs: vi.fn().mockResolvedValue({ recovered: 0, hasMore: false }) },
      sourceDiscovery: { recoverRegistered: vi.fn().mockResolvedValue(EMPTY_DISCOVERY_RESULT),
        recoverFamily: vi.fn().mockResolvedValue(EMPTY_DISCOVERY_RESULT) },
      sourceRecovery: { claimStuck: vi.fn().mockResolvedValue([]) },
      sourceBackfill: { claimPending: vi.fn().mockResolvedValue([]) },
      sourcePolicySchedule: { recoverOutstanding: vi.fn().mockResolvedValue([]) },
      ledger: { recoverExpired: vi.fn().mockResolvedValue([]), recoverLeaseStarvedCohort: recovery },
      execution: { discoverRunnable: vi.fn().mockResolvedValue([]) },
    })
    const options = { ...LANE_OPTIONS, prepared_advance_work_lanes: ['prepared.embedding'] as const }
    try {
      await withEnv({ SARA_ASSET_PROCESSING_TENANT_IDS: owner,
        SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED: 'true',
        HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: owner,
        HEARTBEAT_SEMANTIC_SOURCE_BACKFILL_TENANT_ALLOWLIST: owner,
        SARA_BACKGROUND_PROCESSING_CUTOFF_UTC: '2026-09-29T08:20:00Z' }, async () => {
        await lane.discover(options)
        expect(recovery).toHaveBeenCalledOnce()
        expect(recovery).toHaveBeenCalledWith({ tenantId: owner, queue: options.queue })
        expect(log).toHaveBeenCalledWith('[prepared.advance] lease_starvation_recovery',
          { recovered: ['recovered-job'], denied: [] })
        identity.mockReturnValue({ runtimeEnvironment: 'demo', processName: 'sara-core-demo' })
        await lane.discover({ ...options })
        expect(recovery).toHaveBeenCalledOnce()
      })
    } finally { identity.mockRestore(); log.mockRestore() }
  })

  it('fails closed without a root runtime identity and requires a valid Demo cutoff', () => {
    expect(getPreparedAdvanceTenantScope({}, 'dev')).toEqual([])
    expect(getPreparedAdvanceSourceCutoff({ runtimeEnvironment: 'dev' })).toBeUndefined()
    expect(() => getPreparedAdvanceSourceCutoff({ runtimeEnvironment: 'demo' })).toThrow(
      'Demo worker requires a root-managed background processing cutoff.'
    )
    expect(
      getPreparedAdvanceSourceCutoff({
        runtimeEnvironment: 'demo',
        cutoff: '2026-09-29T08:20:00Z',
      })
    ).toEqual(new Date('2026-09-29T08:20:00Z'))
  })

  it('intersects Demo Chat history with the explicit Prepared Work scope and carries the source cutoff', async () => {
    const owner = '00000000-0000-4000-8000-000000000001'
    const foreign = '11111111-1111-4111-8111-111111111111'
    const preparedOnly = '22222222-2222-4222-8222-222222222222'
    const cutoff = new Date('2026-09-29T08:20:00Z')
    const recoverExpired = vi.fn().mockResolvedValue([])
    const discoverRunnable = vi.fn().mockResolvedValue([])
    const recoverRegistered = vi.fn().mockResolvedValue(EMPTY_DISCOVERY_RESULT)
    const recoverFamily = vi.fn().mockResolvedValue(EMPTY_DISCOVERY_RESULT)
    const claimPending = vi.fn().mockResolvedValue([
      { tenantId: owner, sourceFamily: 'chat' },
      { tenantId: foreign, sourceFamily: 'chat' },
    ])
    const claimStuck = vi.fn().mockResolvedValue([
      { tenantId: owner, sourceFamily: 'email_message' },
      { tenantId: foreign, sourceFamily: 'email_message' },
    ])
    const recoverOutstanding = vi.fn().mockResolvedValue([])
    const recoverPolicyInvalidatedJobs = vi.fn().mockResolvedValue({ recovered: 2, hasMore: false })
    const lane = new PreparedAdvanceLane({
      runtimeEnvironment: 'demo',
      ledger: { recoverExpired },
      execution: { discoverRunnable },
      sourceDiscovery: { recoverRegistered, recoverFamily },
      sourceBackfill: { claimPending },
      sourcePolicyReprocess: { recoverPolicyInvalidatedJobs },
      sourceRecovery: { claimStuck },
      sourcePolicySchedule: { recoverOutstanding },
    })

    await withEnv(
      {
        SARA_ASSET_PROCESSING_TENANT_IDS: owner,
        SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED: 'true',
        SARA_BACKGROUND_PROCESSING_CUTOFF_UTC: cutoff.toISOString(),
        HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: `${owner},${preparedOnly}`,
        HEARTBEAT_SEMANTIC_SOURCE_BACKFILL_TENANT_ALLOWLIST: `${owner},${foreign}`,
      },
      async () => {
        await lane.discover({ ...LANE_OPTIONS, db: createRecordingKysely(() => []).db })
      }
    )

    expect(recoverExpired.mock.calls.map(([args]) => args.tenantId)).toEqual([owner, preparedOnly])
    expect(discoverRunnable.mock.calls.map(([args]) => args.tenantIds)).toEqual([[owner], [preparedOnly]])
    expect(recoverExpired).toHaveBeenCalledWith({
      tenantId: owner,
      limit: 5,
      sourceCutoffAt: cutoff,
    })
    expect(discoverRunnable).toHaveBeenCalledWith({
      tenantIds: [owner],
      limit: 6,
      sourceCutoffAt: cutoff,
      lanes: [...PREPARED_ADVANCE_WORK_LANES],
    })
    expect(recoverRegistered).toHaveBeenCalledWith({
      chatBackfillTenantIds: [owner],
      tenantIds: [owner, preparedOnly],
      limit: 5,
      sourceCutoffAt: cutoff,
    })
    expect(claimPending.mock.calls).toEqual(Array(2).fill([{
      tenantIds: [owner, preparedOnly], limit: 5, sourceFamilies: ['email_message', 'email_attachment'],
    }]))
    expect(recoverPolicyInvalidatedJobs).toHaveBeenCalledWith({
      tenantIds: [owner],
      limit: 100,
      sourceCutoffAt: cutoff,
    })
    expect(claimStuck).toHaveBeenCalledWith({
      tenantIds: [owner, preparedOnly],
      limit: 5,
      sourceCutoffAt: cutoff,
    })
    expect(recoverOutstanding).toHaveBeenCalledWith({
      tenantIds: [owner, preparedOnly],
      limit: 5,
      sourceCutoffAt: cutoff,
    })
    expect(recoverFamily.mock.calls).toEqual([
      ['email_message', { tenantIds: [owner], limit: 5, sourceCutoffAt: cutoff }],
    ])
  })

  it.each([false, true])('repairs a just-reactivated checkpoint before source dispatch (more=%s)', async hasMore => {
    const owner = '00000000-0000-4000-8000-000000000001'
    const recoverPolicyInvalidatedJobs = vi.fn()
      .mockResolvedValueOnce({ recovered: 0, hasMore: false }) // failed checkpoint is initially ineligible
      .mockResolvedValueOnce({ recovered: hasMore ? 100 : 36, hasMore })
    const claimStuck = vi.fn().mockResolvedValue([{ tenantId: owner, sourceFamily: 'email_message' }])
    const recoverFamily = vi.fn().mockResolvedValue(EMPTY_DISCOVERY_RESULT)
    const recoverRegistered = vi.fn().mockResolvedValue(EMPTY_DISCOVERY_RESULT)
    const lane = new PreparedAdvanceLane({ runtimeEnvironment: 'demo',
      sourcePolicyReprocess: { recoverPolicyInvalidatedJobs },
      sourceDiscovery: { recoverRegistered, recoverFamily }, sourceRecovery: { claimStuck },
      sourceBackfill: { claimPending: vi.fn() },
      sourcePolicySchedule: { recoverOutstanding: vi.fn().mockResolvedValue([]) },
      ledger: { recoverExpired: vi.fn().mockResolvedValue([]) },
      execution: { discoverRunnable: vi.fn().mockResolvedValue([]) },
    })
    await withEnv({ SARA_ASSET_PROCESSING_TENANT_IDS: owner,
      SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED: 'true',
      SARA_BACKGROUND_PROCESSING_CUTOFF_UTC: '2026-09-29T08:20:00Z',
      HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: owner,
      HEARTBEAT_SEMANTIC_SOURCE_BACKFILL_TENANT_ALLOWLIST: owner,
    }, async () => { await lane.discover(LANE_OPTIONS) })
    expect(recoverPolicyInvalidatedJobs).toHaveBeenCalledTimes(2)
    for (const [argument] of recoverPolicyInvalidatedJobs.mock.calls) expect(argument).toEqual({
      tenantIds: [owner], limit: 100, sourceCutoffAt: new Date('2026-09-29T08:20:00Z'),
    })
    expect(claimStuck.mock.invocationCallOrder[0]).toBeLessThan(recoverPolicyInvalidatedJobs.mock.invocationCallOrder[1]!)
    if (hasMore) {
      expect(recoverFamily).not.toHaveBeenCalled()
      expect(recoverRegistered).not.toHaveBeenCalled()
    } else {
      expect(recoverPolicyInvalidatedJobs.mock.invocationCallOrder[1]).toBeLessThan(recoverFamily.mock.invocationCallOrder[0]!)
      expect(recoverFamily).toHaveBeenCalledTimes(1)
    }
  })

  it('keeps the pending checkpoint reachable over multiple Demo reprocess batches before any source scan', async () => {
    const owner = '00000000-0000-4000-8000-000000000001'
    const recoverPolicyInvalidatedJobs = vi
      .fn()
      .mockResolvedValueOnce({ recovered: 100, hasMore: true })
      .mockResolvedValueOnce({ recovered: 2, hasMore: false })
    const recoverRegistered = vi.fn().mockResolvedValue(EMPTY_DISCOVERY_RESULT)
    const claimStuck = vi.fn().mockResolvedValue([])
    const claimPending = vi.fn().mockResolvedValue([])
    const lane = new PreparedAdvanceLane({
      runtimeEnvironment: 'demo',
      sourcePolicyReprocess: { recoverPolicyInvalidatedJobs },
      sourceDiscovery: { recoverRegistered, recoverFamily: vi.fn() },
      sourceRecovery: { claimStuck },
      sourceBackfill: { claimPending },
      sourcePolicySchedule: { recoverOutstanding: vi.fn().mockResolvedValue([]) },
      ledger: { recoverExpired: vi.fn().mockResolvedValue([]) },
      execution: { discoverRunnable: vi.fn().mockResolvedValue([]) },
    })
    await withEnv(
      {
        SARA_ASSET_PROCESSING_TENANT_IDS: owner,
        SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED: 'true',
        SARA_BACKGROUND_PROCESSING_CUTOFF_UTC: '2026-09-29T08:20:00Z',
        HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: owner,
        HEARTBEAT_SEMANTIC_SOURCE_BACKFILL_TENANT_ALLOWLIST: owner,
      },
      async () => {
        expect((await lane.discover(LANE_OPTIONS)).has_more).toBe(true)
        expect(recoverRegistered).not.toHaveBeenCalled()
        expect(claimStuck).not.toHaveBeenCalled()
        await lane.discover(LANE_OPTIONS)
      }
    )
    expect(recoverPolicyInvalidatedJobs).toHaveBeenCalledTimes(2)
    expect(recoverRegistered).toHaveBeenCalledTimes(1)
    expect(claimStuck).toHaveBeenCalledTimes(1)
    expect(claimPending).not.toHaveBeenCalled()
    expect(recoverPolicyInvalidatedJobs.mock.invocationCallOrder[1]).toBeLessThan(
      claimStuck.mock.invocationCallOrder[0]!
    )
    expect(claimStuck.mock.invocationCallOrder[0]).toBeLessThan(
      recoverRegistered.mock.invocationCallOrder[0]!
    )
  })
})

/**
 * A faithful enough model of the tracked `discoverRunnable` query for the property under test:
 * restrict by lane, sort by `priority_class, created_at`, then cut at the fetch limit. The starved
 * production shape is exactly this — the cut, not the predicate, is what decided the outcome.
 */
function fakeDiscoverRunnable(
  rows: Array<{ id: string; lane: string; priorityClass: number; createdAt: number }>,
  options: { honourLanes: boolean }
) {
  return async (input: {
    tenantIds?: string[] | null
    limit: number
    lanes?: readonly string[] | null
  }) => {
    const allowed = options.honourLanes && input.lanes?.length ? new Set(input.lanes) : null
    return rows
      .filter((row) => (allowed ? allowed.has(row.lane) : true))
      .sort((left, right) =>
        left.priorityClass === right.priorityClass
          ? left.createdAt - right.createdAt
          : left.priorityClass - right.priorityClass
      )
      .slice(0, Math.max(1, Math.min(input.limit * 3, 300)))
      .map((row) => ({
        id: row.id,
        tenantId: 'tenant-a',
        objectRefId: `object-${row.id}`,
        lane: row.lane,
      }))
  }
}

/** One `prepared.atomic_unit` row parked behind a wall of rows this lane never executes. */
function starvedBacklog(): Array<{
  id: string
  lane: string
  priorityClass: number
  createdAt: number
}> {
  const rows = Array.from({ length: 40 }, (_, index) => ({
    id: `enrich-${index}`,
    lane: 'prepared.object_enrich',
    priorityClass: 2,
    createdAt: index,
  }))
  rows.push({
    id: 'atomic-unit-1',
    lane: 'prepared.atomic_unit',
    priorityClass: 2,
    createdAt: 1_000,
  })
  return rows
}

/**
 * `LaneModule.discover` is typed against the shared `LaneItem`, so a caller that wants this lane's
 * own fields has to narrow — the lane already guarantees the narrowing it asserts here.
 */
async function discoverPreparedItems(
  lane: PreparedAdvanceLane,
  options: Parameters<PreparedAdvanceLane['discover']>[0]
): Promise<PreparedAdvanceItem[]> {
  const result = await lane.discover(options)
  return result.items as PreparedAdvanceItem[]
}

function laneWith(discoverRunnable: (input: never) => Promise<unknown>): PreparedAdvanceLane {
  return new PreparedAdvanceLane({
    runtimeEnvironment: 'dev',
    ledger: { recoverExpired: vi.fn().mockResolvedValue([]) },
    execution: { discoverRunnable } as never,
    sourceDiscovery: {
      recoverRegistered: vi.fn().mockResolvedValue(EMPTY_DISCOVERY_RESULT),
      recoverFamily: vi.fn().mockResolvedValue(EMPTY_DISCOVERY_RESULT),
    },
    sourceBackfill: { claimPending: vi.fn().mockResolvedValue([]) },
    sourceRecovery: { claimStuck: vi.fn().mockResolvedValue([]) },
    sourcePolicySchedule: { recoverOutstanding: vi.fn().mockResolvedValue([]) },
  })
}

describe('prepared advance work-lane allowlist', () => {
  it('keeps the full default set when the variable is unset or empty', () => {
    // Pinned on purpose: a silent shrink of what this lane can execute must fail a test, not a
    // production tick (CHAT-018).
    expect(parsePreparedAdvanceWorkLanes(undefined)).toEqual([
      'prepared.chunk',
      'prepared.embedding',
      'prepared.signal',
      'prepared.retrieval_index',
      'prepared.atomic_unit',
      'prepared.refresh',
      'prepared.object_wiki',
    ])
    expect(parsePreparedAdvanceWorkLanes('')).toEqual([...PREPARED_ADVANCE_WORK_LANES])
    expect(parsePreparedAdvanceWorkLanes('   ')).toEqual([...PREPARED_ADVANCE_WORK_LANES])
    expect(parsePreparedAdvanceWorkLanes(' , , ')).toEqual([...PREPARED_ADVANCE_WORK_LANES])
    expect(resolvePreparedAdvanceWorkLanes({}, {})).toEqual([...PREPARED_ADVANCE_WORK_LANES])
  })

  it('narrows to an explicit restriction', () => {
    expect(parsePreparedAdvanceWorkLanes('prepared.atomic_unit')).toEqual(['prepared.atomic_unit'])
    expect(parsePreparedAdvanceWorkLanes(' prepared.refresh , prepared.atomic_unit ')).toEqual([
      // Normalised to the canonical order, not the order the operator typed.
      'prepared.atomic_unit',
      'prepared.refresh',
    ])
    expect(
      resolvePreparedAdvanceWorkLanes(
        {},
        { HEARTBEAT_PREPARED_ADVANCE_WORK_LANES: 'prepared.atomic_unit' }
      )
    ).toEqual(['prepared.atomic_unit'])
  })

  it('fails hard on an unknown lane name and names the allowed values', () => {
    expect(() => parsePreparedAdvanceWorkLanes('prepared.bogus')).toThrow(
      /Invalid HEARTBEAT_PREPARED_ADVANCE_WORK_LANES value\(s\): prepared\.bogus/
    )
    expect(() => parsePreparedAdvanceWorkLanes('prepared.bogus')).toThrow(/prepared\.atomic_unit/)
    expect(() =>
      createHeartbeatConfig({ HEARTBEAT_PREPARED_ADVANCE_WORK_LANES: 'prepared.bogus' })
    ).toThrow(/Invalid HEARTBEAT_PREPARED_ADVANCE_WORK_LANES/)
    expect(
      createHeartbeatConfig({ HEARTBEAT_PREPARED_ADVANCE_WORK_LANES: 'prepared.atomic_unit' })
        .preparedAdvanceWorkLanes
    ).toEqual(['prepared.atomic_unit'])
    expect(createHeartbeatConfig({}).preparedAdvanceWorkLanes).toEqual([
      ...PREPARED_ADVANCE_WORK_LANES,
    ])
  })

  it('describes the effective set from the set itself, never from the environment', () => {
    // The persisted worker runtime profile writes every governed key back into process.env at boot,
    // so "the variable is present" is not evidence that anyone restricted anything.
    expect(describePreparedAdvanceWorkLanes([...PREPARED_ADVANCE_WORK_LANES])).toBe(
      `${PREPARED_ADVANCE_WORK_LANES.join(', ')} (default set)`
    )
    expect(describePreparedAdvanceWorkLanes(['prepared.atomic_unit'])).toBe(
      'prepared.atomic_unit (explicit restriction of 7 default work lanes)'
    )
  })

  it('keeps the environment schema and the lane contract on the same list', () => {
    expect([...preparedAdvanceWorkLaneGateValues]).toEqual([...PREPARED_ADVANCE_WORK_LANES])
  })

  it('carries the object wiki regeneration lane on all three lists that gate it', () => {
    // The registry decides what the lane CAN execute; these two decide what it WILL pick up. A lane
    // registered in only one of the three is invisible work: the queue accepts jobs nobody drains.
    expect(PREPARED_ADVANCE_WORK_LANES).toContain('prepared.object_wiki')
    expect(preparedAdvanceWorkLaneGateValues).toContain('prepared.object_wiki')
    expect(parsePreparedAdvanceWorkLanes('prepared.object_wiki')).toEqual(['prepared.object_wiki'])
    expect(createHeartbeatConfig({}).preparedAdvanceWorkLanes).toContain('prepared.object_wiki')
  })
})

describe('prepared advance work-lane filter reaches the claim query', () => {
  function captureExecutionSql(): {
    execution: PreparedLaneExecutionService
    queries: Array<Extract<LogEvent, { level: 'query' }>>
  } {
    const queries: Array<Extract<LogEvent, { level: 'query' }>> = []
    const dialect: Dialect = {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    }
    const db = new Kysely<Database>({
      dialect,
      log(event) {
        if (event.level === 'query') queries.push(event)
      },
    })
    return { execution: new PreparedLaneExecutionService(db), queries }
  }

  it('restricts prepared_job.lane in SQL, before the sort and the fetch limit', async () => {
    const { execution, queries } = captureExecutionSql()
    await execution.discoverRunnable({ limit: 5, lanes: ['prepared.atomic_unit'] })

    expect(queries).toHaveLength(2)
    for (const query of queries) {
      const sql = query.query.sql
      // The whole point of the fix: the database, not TypeScript, drops the other lanes. A filter
      // applied after `limit` cannot see past the window it was handed.
      expect(sql).toMatch(/"lane" in \(\$\d+\)/)
      expect(sql.indexOf('"lane" in')).toBeLessThan(sql.indexOf('order by'))
      expect(sql.indexOf('order by')).toBeLessThan(sql.indexOf('limit'))
      expect(query.query.parameters).toContain('prepared.atomic_unit')
      expect(query.query.parameters).not.toContain('prepared.object_enrich')
    }
  })

  it('discovers canonical policy refreshes in a separate query without changing the source fence', async () => {
    const { execution, queries } = captureExecutionSql()
    const cutoff = new Date('2026-09-29T08:20:00Z')
    const tenantId = '00000000-0000-4000-8000-000000000001'
    await execution.discoverRunnable({
      limit: 5,
      tenantIds: [tenantId],
      lanes: ['prepared.refresh'],
      sourceCutoffAt: cutoff,
    })
    expect(queries).toHaveLength(3)
    const policy = queries.find((event) =>
      event.query.sql.includes('semantic_source_admission_checkpoint')
    )!
    expect(policy.query.sql).toContain('"prepared_job"."object_ref_id" IS NULL')
    expect(policy.query.sql).toContain('checkpoint.tenant_id = "prepared_job"."tenant_id"')
    expect(policy.query.sql).toContain(
      'checkpoint.admission_policy_hash = "prepared_job"."admission_policy_hash"'
    )
    expect(policy.query.sql).toMatch(/checkpoint.scan_floor_at >= \$\d+/)
    expect(policy.query.parameters).toContain(cutoff)
    expect(policy.query.parameters).toContain(tenantId)
    expect(policy.query.parameters).toContain('prepared.refresh')
    expect(policy.query.sql).toMatch(/"prepared_job"\."lane" = \$\d+/)
    expect(policy.query.sql.indexOf('checkpoint.scan_floor_at')).toBeLessThan(
      policy.query.sql.indexOf('order by')
    )
    expect(policy.query.sql).not.toContain('join "object_ref"')
    const source = queries.find(
      (event) =>
        event.query.sql.includes('"prepared_job"."requirement_id" is null') &&
        event.query.sql.includes('join "object_ref"')
    )!
    expect(source.query.sql).toContain(`WHEN "source_object_ref"."object_type" = 'email_message'`)
    expect(source.query.sql).not.toContain('semantic_source_admission_checkpoint')
    expect(source.query.sql).not.toContain(' OR ')
  })

  it('binds every default work lane when no restriction is configured', async () => {
    const { execution, queries } = captureExecutionSql()
    await execution.discoverRunnable({ limit: 5, lanes: [...PREPARED_ADVANCE_WORK_LANES] })

    for (const query of queries) {
      for (const lane of PREPARED_ADVANCE_WORK_LANES) {
        expect(query.query.parameters).toContain(lane)
      }
    }
  })

  it('leaves the query unchanged when no lane filter is supplied', async () => {
    const { execution, queries } = captureExecutionSql()
    await execution.discoverRunnable({ limit: 5 })

    for (const query of queries) {
      expect(query.query.sql).not.toContain('"lane" in')
    }
  })

  it('claims nothing rather than everything for an empty lane set', async () => {
    const { execution, queries } = captureExecutionSql()
    await expect(execution.discoverRunnable({ limit: 5, lanes: [] })).resolves.toEqual([])
    expect(queries).toHaveLength(0)
  })
})

describe('prepared advance starvation regression', () => {
  it('discovers an atomic-unit job parked behind a full window of other work lanes', async () => {
    // Production shape measured 2026-08-28: the whole tracked window was prepared.object_enrich and
    // the single prepared.atomic_unit row sorted far behind it, so the lane discovered nothing.
    const rows = starvedBacklog()
    expect(rows.filter((row) => row.lane === 'prepared.object_enrich').length).toBeGreaterThan(
      LANE_OPTIONS.batch_size * 3
    )

    const withFilter = laneWith(fakeDiscoverRunnable(rows, { honourLanes: true }) as never)
    let discovered: PreparedAdvanceItem[] | undefined
    await withEnv({ HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: 'tenant-a' }, async () => {
      discovered = await discoverPreparedItems(withFilter, {
        ...LANE_OPTIONS,
        prepared_advance_work_lanes: ['prepared.atomic_unit'],
      })
    })
    expect(discovered?.map((item) => item.prepared_job_id)).toEqual(['atomic-unit-1'])

    // A/B: the previous behaviour — no lane filter in the query, the lane check applied to whatever
    // the window happened to contain — finds nothing at all on the same rows.
    const withoutFilter = laneWith(fakeDiscoverRunnable(rows, { honourLanes: false }) as never)
    await withEnv({ HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: 'tenant-a' }, async () => {
      discovered = await discoverPreparedItems(withoutFilter, {
        ...LANE_OPTIONS,
        prepared_advance_work_lanes: ['prepared.atomic_unit'],
      })
    })
    expect(discovered).toEqual([])
  })

  it('does not claim a due signal job while the allowlist names only atomic units', async () => {
    const rows = [
      { id: 'signal-1', lane: 'prepared.signal', priorityClass: 1, createdAt: 0 },
      { id: 'atomic-unit-1', lane: 'prepared.atomic_unit', priorityClass: 4, createdAt: 10 },
    ]
    const lane = laneWith(fakeDiscoverRunnable(rows, { honourLanes: true }) as never)

    let discovered: PreparedAdvanceItem[] | undefined
    await withEnv({ HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: 'tenant-a' }, async () => {
      discovered = await discoverPreparedItems(lane, {
        ...LANE_OPTIONS,
        prepared_advance_work_lanes: ['prepared.atomic_unit'],
      })
    })
    expect(discovered?.map((item) => item.prepared_lane)).toEqual(['prepared.atomic_unit'])

    // Same rows, default set: the signal job is claimable again, so the restriction is the only
    // thing that excluded it.
    await withEnv({ HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: 'tenant-a' }, async () => {
      discovered = await discoverPreparedItems(lane, {
        ...LANE_OPTIONS,
        prepared_advance_work_lanes: [...PREPARED_ADVANCE_WORK_LANES],
      })
    })
    expect(discovered?.map((item) => item.prepared_lane)).toEqual([
      'prepared.signal',
      'prepared.atomic_unit',
    ])
  })
})

describe('prepared advance ready refill within a real heartbeat tick', () => {
  const owner = '00000000-0000-4000-8000-000000000001'
  const cutoff = '2026-09-29T08:20:00.000Z'
  const demoEnv = {
    HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: owner,
    SARA_ASSET_PROCESSING_TENANT_IDS: owner,
    SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED: 'true',
    SARA_BACKGROUND_PROCESSING_CUTOFF_UTC: cutoff,
  }

  function fixture() {
    const recoverExpired = vi.fn().mockResolvedValue([])
    const recoverRegistered = vi.fn().mockResolvedValue(EMPTY_DISCOVERY_RESULT)
    const recoverOutstanding = vi.fn().mockResolvedValue([])
    const discoverRunnable = vi.fn().mockResolvedValue([{ id: 'ready-chunk', tenantId: owner,
      objectRefId: 'object-a', lane: 'prepared.chunk' }])
    const lane = new PreparedAdvanceLane({
      runtimeEnvironment: 'demo',
      ledger: { recoverExpired },
      execution: { discoverRunnable },
      sourceDiscovery: { recoverRegistered, recoverFamily: vi.fn() },
      sourcePolicyReprocess: { recoverPolicyInvalidatedJobs: vi.fn().mockResolvedValue({ recovered: 0, hasMore: false }) },
      sourceRecovery: { claimStuck: vi.fn().mockResolvedValue([]) },
      sourcePolicySchedule: { recoverOutstanding },
    })
    const options = { ...LANE_OPTIONS, prepared_advance_work_lanes: ['prepared.chunk'] as const }
    const refill = (tick_number: number) => ({ ...options,
      prepared_advance_dispatch: { tick_number, trigger: 'executor_capacity_refill' as const } })
    return { lane, options, refill, recoverExpired, recoverRegistered, recoverOutstanding, discoverRunnable }
  }

  it('refills ready work without repeating completed maintenance and carries a deduplicated new tick', async () => {
    const f = fixture()
    f.recoverRegistered.mockResolvedValue({ ...EMPTY_DISCOVERY_RESULT, hasMore: true })
    await withEnv(demoEnv, async () => {
      const first = await f.lane.discover({ ...f.options,
        prepared_advance_dispatch: { tick_number: 100 } })
      const ready = await f.lane.discover(f.refill(100))
      // A coalesced regular dispatch of the same tick must not repeat the full pass either.
      await f.lane.discover({ ...f.options, prepared_advance_dispatch: { tick_number: 100 } })
      expect(f.recoverRegistered).toHaveBeenCalledTimes(1)
      expect(f.recoverExpired).toHaveBeenCalledTimes(1)
      expect(first.has_more).toBe(true)
      expect(ready.has_more).toBe(true)
      expect(ready.items).toEqual([expect.objectContaining({ id: 'ready-chunk', tenant_id: owner })])

      // No ordinary dispatch for tick160: its refill still owes a full maintenance pass.
      await f.lane.discover(f.refill(160))
      await f.lane.discover(f.refill(100))
      expect(f.recoverRegistered).toHaveBeenCalledTimes(2)
      expect(f.recoverExpired).toHaveBeenCalledTimes(2)
      expect(f.discoverRunnable).toHaveBeenCalledTimes(5)
      for (const [input] of f.discoverRunnable.mock.calls) expect(input).toEqual({
        tenantIds: [owner], limit: 6, sourceCutoffAt: new Date(cutoff), lanes: ['prepared.chunk'],
      })
    })
  })

  it('retries the full pass when its final canonical discovery failed', async () => {
    const f = fixture()
    f.discoverRunnable.mockRejectedValueOnce(new Error('discovery unavailable'))
    await withEnv(demoEnv, async () => {
      await expect(f.lane.discover(f.refill(100))).rejects.toThrow('discovery unavailable')
      await f.lane.discover(f.refill(100))
      await f.lane.discover(f.refill(100))
      expect(f.recoverRegistered).toHaveBeenCalledTimes(2)
      expect(f.recoverExpired).toHaveBeenCalledTimes(2)
    })
  })

  it.each([undefined, 0, Number.NaN])('keeps full maintenance without valid real tick attribution (%s)', async (tick_number) => {
    const f = fixture()
    await withEnv(demoEnv, async () => {
      const options = tick_number === undefined ? f.options : f.refill(tick_number)
      await f.lane.discover(options)
      await f.lane.discover(options)
      expect(f.recoverRegistered).toHaveBeenCalledTimes(2)
      expect(f.recoverExpired).toHaveBeenCalledTimes(2)
    })
  })

  it('rechecks Demo tenant and cutoff authority before a ready-only refill', async () => {
    const f = fixture()
    await withEnv(demoEnv, async () => {
      await f.lane.discover(f.refill(100))
      await withEnv({ HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: '11111111-1111-4111-8111-111111111111' }, async () => {
        expect(await f.lane.discover(f.refill(100))).toEqual({ items: [], has_more: false })
      })
      await withEnv({ SARA_BACKGROUND_PROCESSING_CUTOFF_UTC: undefined }, async () => {
        await expect(f.lane.discover(f.refill(100))).rejects.toThrow()
      })
      expect(f.discoverRunnable).toHaveBeenCalledTimes(1)
      expect(f.recoverRegistered).toHaveBeenCalledTimes(1)
    })
  })
})
