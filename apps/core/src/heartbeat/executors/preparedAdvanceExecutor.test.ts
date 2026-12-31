import { DelayedError, type Job } from 'bullmq'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { LaneExecutorJobData } from '../lanes/types'
import { PreparedWorkLedgerService } from '../../services/prepared-work/PreparedWorkLedgerService'

const preparedRow = vi.hoisted(() => vi.fn())
const database = vi.hoisted(() => {
  const query = {
    select: vi.fn(),
    where: vi.fn(),
    innerJoin: vi.fn(),
    executeTakeFirst: preparedRow,
  }
  query.select.mockReturnValue(query)
  query.where.mockReturnValue(query)
  query.innerJoin.mockReturnValue(query)
  const currentMailSettingsQuery = {
    select: vi.fn(),
    where: vi.fn(),
    innerJoin: vi.fn(),
    executeTakeFirst: vi.fn(),
  }
  currentMailSettingsQuery.select.mockReturnValue(currentMailSettingsQuery)
  currentMailSettingsQuery.where.mockReturnValue(currentMailSettingsQuery)
  currentMailSettingsQuery.innerJoin.mockReturnValue(currentMailSettingsQuery)
  currentMailSettingsQuery.executeTakeFirst.mockResolvedValue({ allowed: true })
  return {
    selectFrom: vi.fn((table: string) =>
      table === 'prepared_job as current_mail_job' ? currentMailSettingsQuery : query
    ),
  }
})
const emailPipeline = vi.hoisted(() => ({ executeClaimed: vi.fn() }))
const createEmailPipeline = vi.hoisted(() => vi.fn(() => emailPipeline))
const executeClaimed = vi.hoisted(() => vi.fn())
const laneServiceConstructor = vi.hoisted(() => vi.fn())
const wikiRunnerConstructor = vi.hoisted(() => vi.fn())
const wikiRunnerExecuteClaimed = vi.hoisted(() => vi.fn())
const createWikiService = vi.hoisted(() => vi.fn(() => 'wiki-projection-service'))

vi.mock('../../config/database', () => ({
  getDatabase: () => database,
}))

vi.mock('../../services/prepared-work/PreparedAtomicUnitEmailProductionFactory', () => ({
  createPreparedAtomicUnitEmailProductionPipeline: createEmailPipeline,
}))

// The executor asks the Atomic Unit composition root for a runner instead of building one: the
// queue and the runner both need `prepared-work`, which a `semantic-memory` module may not import,
// so they live outside that fence and only this one module reaches across it.
vi.mock('../../services/atomic-units/ObjectWikiProjectionRuntime', () => ({
  createObjectWikiProjectionService: createWikiService,
  createObjectWikiRegenerationRunner: (db: unknown) => {
    wikiRunnerConstructor(db)
    return { executeClaimed: wikiRunnerExecuteClaimed }
  },
}))

vi.mock('../../services/prepared-work/PreparedLaneExecutionService', () => ({
  PreparedLaneExecutionService: class {
    constructor(db: unknown, options: unknown) {
      laneServiceConstructor(db, options)
    }

    executeClaimed = executeClaimed
  },
}))

import {
  executePreparedAdvance,
  getDemoPreparedAdvanceQueueDenial,
  processDemoPreparedAdvanceQueueJob,
} from './preparedAdvanceExecutor'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OWNER_TENANT_ID = '00000000-0000-4000-8000-000000000001'
const PREPARED_JOB_ID = '22222222-2222-4222-8222-222222222222'

function job(
  leaseGeneration: number | null = 4,
  tenantId = TENANT_ID,
  preparedLane?: string
): Job<LaneExecutorJobData> {
  return {
    data: {
      tenant_id: tenantId,
      item_id: PREPARED_JOB_ID,
      worker_id: 'prepared-advance-worker',
      prepared_work_lease_generation: leaseGeneration,
      prepared_lane: preparedLane,
    },
  } as Job<LaneExecutorJobData>
}

describe('prepared advance executor', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    preparedRow.mockReset()
    executeClaimed.mockResolvedValue({
      completed: true,
      preparedJobId: PREPARED_JOB_ID,
      lane: 'prepared.atomic_unit',
      nextPreparedJobId: null,
    })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  function demoWorker() {
    vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', 'demo')
    vi.stubEnv('SARA_PROCESS_NAME', 'sara-core-worker-demo')
    vi.stubEnv('SARA_WORKER_PROCESS_ENABLED', 'true')
    vi.stubEnv('SARA_WORKER_RELEASE_CHANNEL', 'demo')
    vi.stubEnv('SARA_WORKTREE_KEY', 'demo')
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_IDS', OWNER_TENANT_ID)
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED', 'true')
    vi.stubEnv('HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST', OWNER_TENANT_ID)
    vi.stubEnv('HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS', 'false')
    vi.stubEnv('SARA_BACKGROUND_PROCESSING_CUTOFF_UTC', '2026-09-29T00:00:00Z')
  }

  it('admits the owner Wiki job when queued and persisted lanes agree', async () => {
    demoWorker()
    preparedRow.mockResolvedValueOnce({
      lane: 'prepared.object_wiki',
      object_ref_id: 'object-1',
    })
    preparedRow.mockResolvedValueOnce({ source_after_cutoff: true })
    executeClaimed.mockResolvedValueOnce({
      completed: true,
      preparedJobId: PREPARED_JOB_ID,
      lane: 'prepared.object_wiki',
      nextPreparedJobId: null,
    })
    await expect(
      executePreparedAdvance(job(4, OWNER_TENANT_ID, 'prepared.object_wiki'))
    ).resolves.toMatchObject({
      success: true,
      lane: 'prepared.object_wiki',
    })
    expect(database.selectFrom).toHaveBeenCalledWith('prepared_job')
    expect(executeClaimed).toHaveBeenCalledOnce()
  })

  it.each(['prepared.chunk', 'prepared.embedding', 'prepared.retrieval_index'])(
    'executes historical %s when the persisted source-index predicate authorizes it',
    async lane => {
      demoWorker()
      executeClaimed.mockReset()
      vi.stubEnv('HEARTBEAT_PREPARED_ADVANCE_WORK_LANES', `prepared.object_wiki,${lane}`)
      preparedRow.mockResolvedValueOnce({ lane, object_ref_id: 'chat-source' })
      preparedRow.mockResolvedValueOnce({ eligible: true })
      executeClaimed.mockResolvedValueOnce({ completed: true, lane })
      const result = await executePreparedAdvance(job(4, OWNER_TENANT_ID, lane))
      expect(result.error).toBeUndefined()
      expect(result).toMatchObject({ success: true, lane })
      expect(executeClaimed).toHaveBeenCalledOnce()
      expect(database.selectFrom).toHaveBeenCalledWith('object_ref as configured_ref')
      expect(database.selectFrom).not.toHaveBeenCalledWith('object_ref as ref')
    }
  )

  it.each([
    ['foreign tenant', TENANT_ID, 'prepared.object_wiki', 'prepared.object_wiki'],
    ['lane not admitted on Demo', OWNER_TENANT_ID, 'prepared.signal', 'prepared.signal'],
    ['spoofed queued lane', OWNER_TENANT_ID, 'prepared.object_wiki', 'prepared.atomic_unit'],
    ['spoofed stored lane', OWNER_TENANT_ID, 'prepared.atomic_unit', 'prepared.object_wiki'],
    ['stored lane not admitted', OWNER_TENANT_ID, 'prepared.atomic_unit', 'prepared.signal'],
  ])('denies %s before dispatch', async (_name, tenantId, queuedLane, storedLane) => {
    demoWorker()
    preparedRow.mockResolvedValueOnce({ lane: storedLane })
    await expect(executePreparedAdvance(job(4, tenantId, queuedLane))).resolves.toMatchObject({
      success: false,
      error: expect.stringMatching(/^DEMO_PREPARED_ADVANCE_/),
    })
    expect(executeClaimed).not.toHaveBeenCalled()
  })

  it('preflights foreign and non-admitted queue metadata without reading the database', () => {
    demoWorker()
    expect(getDemoPreparedAdvanceQueueDenial(job(4, TENANT_ID, 'prepared.object_wiki'))).toEqual({
      reason: 'DEMO_PREPARED_ADVANCE_SCOPE_DENIED',
      releaseClaim: false,
    })
    expect(getDemoPreparedAdvanceQueueDenial(job(4, OWNER_TENANT_ID, 'prepared.signal'))).toEqual({
      reason: 'DEMO_PREPARED_ADVANCE_SCOPE_DENIED',
      releaseClaim: true,
    })
    expect(database.selectFrom).not.toHaveBeenCalled()
  })

  it('denies Wiki from the ordinary input and ordinary work from the Wiki input', async () => {
    demoWorker()
    vi.stubEnv(
      'HEARTBEAT_PREPARED_ADVANCE_WORK_LANES',
      'prepared.object_wiki,prepared.atomic_unit'
    )
    const wiki = job(4, OWNER_TENANT_ID, 'prepared.object_wiki')
    const ordinary = job(4, OWNER_TENANT_ID, 'prepared.atomic_unit')
    expect(getDemoPreparedAdvanceQueueDenial(wiki, 'ordinary')).toEqual({
      reason: 'DEMO_PREPARED_ADVANCE_INPUT_KIND_DENIED',
      releaseClaim: true,
    })
    expect(getDemoPreparedAdvanceQueueDenial(ordinary, 'wiki')).toEqual({
      reason: 'DEMO_PREPARED_ADVANCE_INPUT_KIND_DENIED',
      releaseClaim: true,
    })
    expect(getDemoPreparedAdvanceQueueDenial(wiki, 'wiki')).toBeNull()
    expect(getDemoPreparedAdvanceQueueDenial(ordinary, 'ordinary')).toBeNull()
    await expect(executePreparedAdvance(wiki, 'ordinary')).resolves.toMatchObject({
      success: false,
      error: 'DEMO_PREPARED_ADVANCE_INPUT_KIND_DENIED',
    })
    expect(database.selectFrom).not.toHaveBeenCalled()
    expect(executeClaimed).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    'retires a misrouted transport after canonical fenced release result=%s',
    async (released) => {
      demoWorker()
      vi.stubEnv(
        'HEARTBEAT_PREPARED_ADVANCE_WORK_LANES',
        'prepared.object_wiki,prepared.atomic_unit'
      )
      const release = vi
        .spyOn(PreparedWorkLedgerService.prototype, 'releaseUnstartedClaim')
        .mockResolvedValueOnce(released)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const moveToDelayed = vi.fn()
      const queued = job(4, OWNER_TENANT_ID, 'prepared.object_wiki')
      queued.id = 'old-ordinary-wiki-envelope'
      queued.token = 'token'
      queued.timestamp = Date.parse('2026-10-21T02:00:00Z')
      queued.moveToDelayed = moveToDelayed

      await expect(
        processDemoPreparedAdvanceQueueJob(queued, {
          cutoff: '2026-09-29T00:00:00Z',
          intervalSeconds: 60,
          leaseSeconds: 120,
          inputKind: 'ordinary',
        })
      ).resolves.toEqual({ item_id: PREPARED_JOB_ID })

      expect(release).toHaveBeenCalledWith({
        tenantId: OWNER_TENANT_ID,
        preparedJobId: PREPARED_JOB_ID,
        workerId: 'prepared-advance-worker',
        leaseGeneration: 4,
        reason: 'DEMO_PREPARED_ADVANCE_INPUT_KIND_DENIED',
      })
      expect(moveToDelayed).not.toHaveBeenCalled()
      expect(database.selectFrom).not.toHaveBeenCalled()
      expect(executeClaimed).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledTimes(released ? 0 : 1)
      warn.mockRestore()
      release.mockRestore()
    }
  )

  it('uses the persisted Wiki lane to retire a tampered ordinary-input envelope', async () => {
    demoWorker()
    vi.stubEnv(
      'HEARTBEAT_PREPARED_ADVANCE_WORK_LANES',
      'prepared.object_wiki,prepared.atomic_unit'
    )
    preparedRow.mockResolvedValueOnce({
      lane: 'prepared.object_wiki',
      object_ref_id: 'object-1',
      created_at: new Date('2026-10-21T02:00:00Z'),
    })
    const release = vi
      .spyOn(PreparedWorkLedgerService.prototype, 'releaseUnstartedClaim')
      .mockResolvedValueOnce(true)
    const moveToDelayed = vi.fn()
    const queued = job(4, OWNER_TENANT_ID, 'prepared.atomic_unit')
    queued.id = 'tampered-ordinary-envelope'
    queued.token = 'token'
    queued.timestamp = Date.parse('2026-10-21T02:00:00Z')
    queued.moveToDelayed = moveToDelayed

    await expect(
      processDemoPreparedAdvanceQueueJob(queued, {
        cutoff: '2026-09-29T00:00:00Z',
        intervalSeconds: 60,
        leaseSeconds: 120,
        inputKind: 'ordinary',
      })
    ).resolves.toEqual({ item_id: PREPARED_JOB_ID })

    expect(database.selectFrom).toHaveBeenCalledWith('prepared_job')
    expect(release).toHaveBeenCalledWith(
      expect.objectContaining({
        preparedJobId: PREPARED_JOB_ID,
        leaseGeneration: 4,
        reason: 'DEMO_PREPARED_ADVANCE_INPUT_KIND_DENIED',
      })
    )
    expect(moveToDelayed).not.toHaveBeenCalled()
    expect(executeClaimed).not.toHaveBeenCalled()
    release.mockRestore()
  })

  it('retains a wrong-input transport when its canonical release fails', async () => {
    demoWorker()
    vi.stubEnv(
      'HEARTBEAT_PREPARED_ADVANCE_WORK_LANES',
      'prepared.object_wiki,prepared.atomic_unit'
    )
    const release = vi
      .spyOn(PreparedWorkLedgerService.prototype, 'releaseUnstartedClaim')
      .mockRejectedValueOnce(new Error('release unavailable'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const moveToDelayed = vi.fn().mockResolvedValue(undefined)
    const queued = job(4, OWNER_TENANT_ID, 'prepared.object_wiki')
    queued.id = 'old-ordinary-wiki-envelope'
    queued.token = 'token'
    queued.timestamp = Date.parse('2026-10-21T02:00:00Z')
    queued.moveToDelayed = moveToDelayed

    await expect(
      processDemoPreparedAdvanceQueueJob(queued, {
        cutoff: '2026-09-29T00:00:00Z',
        intervalSeconds: 60,
        leaseSeconds: 120,
        inputKind: 'ordinary',
      })
    ).rejects.toBeInstanceOf(DelayedError)
    expect(moveToDelayed).toHaveBeenCalledOnce()
    expect(executeClaimed).not.toHaveBeenCalled()
    expect(error).toHaveBeenCalledOnce()
    error.mockRestore()
    release.mockRestore()
  })

  it.each([
    ['SOURCE_CUTOFF_DENIED', 'already pending', false],
    ['SOURCE_CUTOFF_DENIED', 'already terminal', false],
    ['SOURCE_CUTOFF_DENIED', 'current claim', true],
    ['PERSISTED_LANE_DENIED', 'superseded claim', false],
    ['PERSISTED_LANE_DENIED', 'current claim', true],
  ] as const)(
    'retires only the %s transport after fenced release of an %s returns %s',
    async (denial, _claimState, released) => {
      demoWorker()
      vi.stubEnv('HEARTBEAT_PREPARED_ADVANCE_WORK_LANES', 'prepared.object_wiki,prepared.refresh,prepared.atomic_unit')
      preparedRow.mockResolvedValueOnce({
        lane: denial === 'PERSISTED_LANE_DENIED' ? 'prepared.atomic_unit' : 'prepared.refresh',
        object_ref_id: 'object-1',
      })
      if (denial === 'SOURCE_CUTOFF_DENIED') {
        preparedRow.mockResolvedValueOnce({ source_after_cutoff: false, deleted_at: null })
      }
      // The canonical ledger owns the status/owner/generation CAS. A false result covers a
      // released pending row, terminal row or newer generation without changing any of them.
      const release = vi.spyOn(PreparedWorkLedgerService.prototype, 'releaseUnstartedClaim')
        .mockResolvedValueOnce(released)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const queued = job(4, OWNER_TENANT_ID, 'prepared.refresh')
      queued.id = 'old-refresh-envelope'
      queued.token = 'token'
      queued.timestamp = Date.parse('2026-10-21T02:00:00Z')
      queued.moveToDelayed = vi.fn()

      await expect(processDemoPreparedAdvanceQueueJob(queued, {
        cutoff: '2026-09-29T00:00:00Z', intervalSeconds: 60, leaseSeconds: 120,
        inputKind: 'ordinary',
      })).resolves.toEqual({ item_id: PREPARED_JOB_ID })
      expect(release).toHaveBeenCalledWith({
        tenantId: OWNER_TENANT_ID, preparedJobId: PREPARED_JOB_ID,
        workerId: 'prepared-advance-worker', leaseGeneration: 4,
        reason: `DEMO_PREPARED_ADVANCE_${denial}`,
      })
      expect(queued.moveToDelayed).not.toHaveBeenCalled()
      expect(executeClaimed).not.toHaveBeenCalled()
      expect(laneServiceConstructor).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledTimes(released ? 0 : 1)
      warn.mockRestore()
      release.mockRestore()
    }
  )

  it.each(['SOURCE_CUTOFF_DENIED', 'PERSISTED_LANE_DENIED'] as const)(
    'keeps the %s transport delayed when fenced release fails', async (denial) => {
      demoWorker()
      vi.stubEnv('HEARTBEAT_PREPARED_ADVANCE_WORK_LANES', 'prepared.object_wiki,prepared.refresh,prepared.atomic_unit')
      preparedRow.mockResolvedValueOnce({
        lane: denial === 'PERSISTED_LANE_DENIED' ? 'prepared.atomic_unit' : 'prepared.refresh',
        object_ref_id: 'object-1',
      })
      if (denial === 'SOURCE_CUTOFF_DENIED') {
        preparedRow.mockResolvedValueOnce({ source_after_cutoff: false, deleted_at: null })
      }
      const release = vi.spyOn(PreparedWorkLedgerService.prototype, 'releaseUnstartedClaim')
        .mockRejectedValueOnce(new Error('release unavailable'))
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const queued = job(4, OWNER_TENANT_ID, 'prepared.refresh')
      queued.id = 'old-refresh-envelope'
      queued.token = 'token'
      queued.timestamp = Date.parse('2026-10-21T02:00:00Z')
      queued.moveToDelayed = vi.fn().mockResolvedValue(undefined)

      await expect(processDemoPreparedAdvanceQueueJob(queued, {
        cutoff: '2026-09-29T00:00:00Z', intervalSeconds: 60, leaseSeconds: 120,
        inputKind: 'ordinary',
      })).rejects.toBeInstanceOf(DelayedError)
      expect(release).toHaveBeenCalledOnce()
      expect(queued.moveToDelayed).toHaveBeenCalledOnce()
      expect(executeClaimed).not.toHaveBeenCalled()
      expect(error).toHaveBeenCalledOnce()
      error.mockRestore()
      release.mockRestore()
    }
  )

  it('admits the Atomic Unit lane only while the rendered work lanes name it', () => {
    demoWorker()
    // The worker env as rendered before owner decision.
    vi.stubEnv('HEARTBEAT_PREPARED_ADVANCE_WORK_LANES', 'prepared.object_wiki')
    expect(
      getDemoPreparedAdvanceQueueDenial(job(4, OWNER_TENANT_ID, 'prepared.atomic_unit'))
    ).toEqual({
      reason: 'DEMO_PREPARED_ADVANCE_SCOPE_DENIED',
      releaseClaim: true,
    })
    vi.stubEnv('HEARTBEAT_PREPARED_ADVANCE_WORK_LANES', 'prepared.object_wiki,prepared.atomic_unit')
    expect(
      getDemoPreparedAdvanceQueueDenial(job(4, OWNER_TENANT_ID, 'prepared.atomic_unit'))
    ).toBeNull()
    // The owner-tenant gate is unchanged for the new lane.
    expect(getDemoPreparedAdvanceQueueDenial(job(4, TENANT_ID, 'prepared.atomic_unit'))).toEqual({
      reason: 'DEMO_PREPARED_ADVANCE_SCOPE_DENIED',
      releaseClaim: false,
    })
    expect(database.selectFrom).not.toHaveBeenCalled()
  })

  it.each(['prepared.refresh', 'prepared.chunk', 'prepared.retrieval_index', 'prepared.embedding'])(
    'admits %s only with owner scope, rendered permission and post-cutoff source',
    async (lane) => {
      demoWorker()
      vi.stubEnv(
        'HEARTBEAT_PREPARED_ADVANCE_WORK_LANES',
        'prepared.object_wiki,prepared.atomic_unit'
      )
      expect(getDemoPreparedAdvanceQueueDenial(job(4, OWNER_TENANT_ID, lane))).toMatchObject({
        reason: 'DEMO_PREPARED_ADVANCE_SCOPE_DENIED',
      })
      vi.stubEnv('HEARTBEAT_PREPARED_ADVANCE_WORK_LANES', `prepared.object_wiki,${lane}`)
      expect(getDemoPreparedAdvanceQueueDenial(job(4, OWNER_TENANT_ID, lane))).toBeNull()
      expect(getDemoPreparedAdvanceQueueDenial(job(4, TENANT_ID, lane))).toMatchObject({
        reason: 'DEMO_PREPARED_ADVANCE_SCOPE_DENIED',
        releaseClaim: false,
      })
      preparedRow.mockResolvedValueOnce({ lane, object_ref_id: 'object-1' })
      preparedRow.mockResolvedValueOnce({ source_after_cutoff: true, deleted_at: null })
      executeClaimed.mockResolvedValueOnce({ completed: true, lane })
      await expect(executePreparedAdvance(job(4, OWNER_TENANT_ID, lane))).resolves.toMatchObject({
        success: true,
        lane,
      })
      expect(executeClaimed).toHaveBeenCalledOnce()
      executeClaimed.mockClear()
      // A newly queued job cannot make an old source eligible in these lanes.
      preparedRow.mockResolvedValueOnce({
        lane,
        object_ref_id: 'object-1',
        created_at: new Date('2026-10-17T00:00:00Z'),
      })
      preparedRow.mockResolvedValueOnce({ source_after_cutoff: false, deleted_at: null })
      await expect(executePreparedAdvance(job(4, OWNER_TENANT_ID, lane))).resolves.toMatchObject({
        success: false,
        error: 'DEMO_PREPARED_ADVANCE_SOURCE_CUTOFF_DENIED',
      })
      expect(executeClaimed).not.toHaveBeenCalled()
    }
  )

  it.each([
    [false, true, true],
    [false, false, false],
    [true, false, false],
  ])('gates an exact correction by persisted proof: sourceAfter=%s proof=%s', async (sourceAfter, eligible, allowed) => {
    demoWorker()
    vi.stubEnv('HEARTBEAT_PREPARED_ADVANCE_WORK_LANES', 'prepared.object_wiki,prepared.embedding')
    preparedRow.mockResolvedValueOnce({ lane: 'prepared.embedding',
      job_version: 'prepared.atomic-correction-representation.v1', object_ref_id: 'object-1' })
    preparedRow.mockResolvedValueOnce({ source_after_cutoff: sourceAfter, deleted_at: null })
    preparedRow.mockResolvedValueOnce({ eligible })
    const result = await executePreparedAdvance(job(4, OWNER_TENANT_ID, 'prepared.embedding'))
    if (allowed) {
      expect(result).toMatchObject({ success: true })
      expect(executeClaimed).toHaveBeenCalledOnce()
    } else {
      expect(result).toMatchObject({ success: false, error: 'DEMO_PREPARED_ADVANCE_SOURCE_CUTOFF_DENIED' })
      expect(executeClaimed).not.toHaveBeenCalled()
    }
  })

  it('executes a canonical policy refresh whose checkpoint proves the cutoff', async () => {
    demoWorker()
    vi.stubEnv('HEARTBEAT_PREPARED_ADVANCE_WORK_LANES', 'prepared.object_wiki,prepared.refresh')
    preparedRow.mockResolvedValueOnce({ lane: 'prepared.refresh', object_ref_id: null })
    preparedRow.mockResolvedValueOnce({ eligible: true })
    executeClaimed.mockResolvedValueOnce({ completed: true, lane: 'prepared.refresh' })
    await expect(
      executePreparedAdvance(job(4, OWNER_TENANT_ID, 'prepared.refresh'))
    ).resolves.toMatchObject({ success: true, lane: 'prepared.refresh' })
    expect(executeClaimed).toHaveBeenCalledOnce()
    expect(database.selectFrom).not.toHaveBeenCalledWith('object_ref as ref')
  })

  it.each([
    ['prepared.refresh', 'stale job version'],
    ['prepared.refresh', 'mismatched checkpoint policy'],
    ['prepared.refresh', 'checkpoint scan floor before cutoff'],
    ['prepared.refresh', 'other objectless refresh'],
    ['prepared.chunk', 'other objectless lane'],
  ])('denies objectless %s when the checkpoint predicate rejects %s', async (lane) => {
    demoWorker()
    vi.stubEnv('HEARTBEAT_PREPARED_ADVANCE_WORK_LANES', `prepared.object_wiki,${lane}`)
    preparedRow.mockResolvedValueOnce({ lane, object_ref_id: null })
    preparedRow.mockResolvedValueOnce({ eligible: false })
    await expect(executePreparedAdvance(job(4, OWNER_TENANT_ID, lane))).resolves.toMatchObject({
      success: false,
      error: 'DEMO_PREPARED_ADVANCE_SOURCE_CUTOFF_DENIED',
    })
    expect(executeClaimed).not.toHaveBeenCalled()
  })

  it('runs an Atomic Unit job whose source arrived after the cutoff', async () => {
    demoWorker()
    vi.stubEnv('HEARTBEAT_PREPARED_ADVANCE_WORK_LANES', 'prepared.object_wiki,prepared.atomic_unit')
    preparedRow.mockResolvedValueOnce({
      lane: 'prepared.atomic_unit',
      object_ref_id: 'object-1',
      created_at: new Date('2026-10-08T20:30:00Z'),
    })
    preparedRow.mockResolvedValueOnce({
      source_after_cutoff: true,
      deleted_at: null,
    })
    await expect(
      executePreparedAdvance(job(4, OWNER_TENANT_ID, 'prepared.atomic_unit'))
    ).resolves.toMatchObject({ success: true, lane: 'prepared.atomic_unit' })
    expect(executeClaimed).toHaveBeenCalledOnce()
  })

  it.each([
    ['eligible', true, true],
    ['ineligible', false, false],
    ['missing eligibility result', undefined, false],
  ] as const)(
    'gates the exact objectless chat memory-pass variant by its source cutoff: %s',
    async (_name, eligible, allowed) => {
      demoWorker()
      vi.stubEnv('HEARTBEAT_PREPARED_ADVANCE_WORK_LANES', 'prepared.object_wiki,prepared.atomic_unit')
      preparedRow.mockResolvedValueOnce({
        lane: 'prepared.atomic_unit',
        job_version: 'chat_memory_pass',
        object_ref_id: null,
      })
      // Neither generic policy-checkpoint query can admit this variant on its own.
      preparedRow.mockResolvedValueOnce({ eligible: false })
      preparedRow.mockResolvedValueOnce({ eligible: false })
      preparedRow.mockResolvedValueOnce(eligible === undefined ? undefined : { eligible })

      const result = await executePreparedAdvance(job(4, OWNER_TENANT_ID, 'prepared.atomic_unit'))
      if (allowed) {
        expect(result).toMatchObject({ success: true, lane: 'prepared.atomic_unit' })
        expect(executeClaimed).toHaveBeenCalledOnce()
      } else {
        expect(result).toMatchObject({
          success: false,
          defer: true,
          error: 'DEMO_PREPARED_ADVANCE_SOURCE_CUTOFF_DENIED',
        })
        expect(executeClaimed).not.toHaveBeenCalled()
      }
      expect(preparedRow).toHaveBeenCalledTimes(4)
    }
  )

  it('keeps the memory-pass cutoff exception behind the existing tenant and variant guards', async () => {
    demoWorker()
    vi.stubEnv('HEARTBEAT_PREPARED_ADVANCE_WORK_LANES', 'prepared.object_wiki,prepared.atomic_unit')

    await expect(
      executePreparedAdvance(job(4, TENANT_ID, 'prepared.atomic_unit'))
    ).resolves.toMatchObject({
      success: false,
      error: 'DEMO_PREPARED_ADVANCE_SCOPE_DENIED',
    })
    expect(database.selectFrom).not.toHaveBeenCalled()

    preparedRow.mockResolvedValueOnce({
      lane: 'prepared.atomic_unit',
      job_version: 'ordinary-atomic-unit.v1',
      object_ref_id: null,
    })
    preparedRow.mockResolvedValueOnce({ eligible: false })
    preparedRow.mockResolvedValueOnce({ eligible: false })
    await expect(
      executePreparedAdvance(job(4, OWNER_TENANT_ID, 'prepared.atomic_unit'))
    ).resolves.toMatchObject({
      success: false,
      defer: true,
      error: 'DEMO_PREPARED_ADVANCE_SOURCE_CUTOFF_DENIED',
    })
    // The memory-pass-specific eligibility query is not run for another job version.
    expect(preparedRow).toHaveBeenCalledTimes(3)
    expect(executeClaimed).not.toHaveBeenCalled()
  })

  it('keeps mail older than the cutoff fenced: a new Atomic Unit job row is not an arrival', async () => {
    demoWorker()
    vi.stubEnv('HEARTBEAT_PREPARED_ADVANCE_WORK_LANES', 'prepared.object_wiki,prepared.atomic_unit')
    preparedRow.mockResolvedValueOnce({
      lane: 'prepared.atomic_unit',
      object_ref_id: 'object-1',
      // Created after the cutoff -- the rule that admits a Wiki request, and must not admit this.
      created_at: new Date('2026-10-08T20:30:00Z'),
    })
    preparedRow.mockResolvedValueOnce({
      created_at: new Date('2026-05-09T16:32:25Z'),
      deleted_at: null,
    })
    await expect(
      executePreparedAdvance(job(4, OWNER_TENANT_ID, 'prepared.atomic_unit'))
    ).resolves.toMatchObject({
      success: false,
      defer: true,
      error: 'DEMO_PREPARED_ADVANCE_SOURCE_CUTOFF_DENIED',
    })
    expect(executeClaimed).not.toHaveBeenCalled()
  })

  it('defers malformed owner Wiki lease metadata before any database read', () => {
    demoWorker()
    const malformedId = job(4, OWNER_TENANT_ID, 'prepared.object_wiki')
    malformedId.data.item_id = 'not-a-prepared-job-uuid'
    const malformedGeneration = job(1.5, OWNER_TENANT_ID, 'prepared.object_wiki')
    for (const queued of [malformedId, malformedGeneration]) {
      expect(getDemoPreparedAdvanceQueueDenial(queued)).toEqual({
        reason: 'DEMO_PREPARED_ADVANCE_LEASE_DENIED',
        releaseClaim: false,
      })
    }
    expect(database.selectFrom).not.toHaveBeenCalled()
  })

  it('runs a Wiki job requested after the cutoff about a subject older than the cutoff', async () => {
    demoWorker()
    preparedRow.mockResolvedValueOnce({
      lane: 'prepared.object_wiki',
      object_ref_id: 'object-1',
      created_at: new Date('2026-10-08T18:52:00Z'),
    })
    preparedRow.mockResolvedValueOnce({
      created_at: new Date('2026-05-09T16:32:25Z'),
      deleted_at: null,
    })
    executeClaimed.mockResolvedValueOnce({
      completed: true,
      preparedJobId: PREPARED_JOB_ID,
      lane: 'prepared.object_wiki',
      nextPreparedJobId: null,
    })
    await expect(
      executePreparedAdvance(job(4, OWNER_TENANT_ID, 'prepared.object_wiki'))
    ).resolves.toMatchObject({ success: true, lane: 'prepared.object_wiki' })
    expect(executeClaimed).toHaveBeenCalledOnce()
  })

  it.each([
    ['its subject was deleted', new Date('2026-10-08T18:52:00Z'), new Date('2026-10-08T19:00:00Z')],
    ['the request itself predates the cutoff', new Date('2026-09-28T12:00:00Z'), null],
  ])('defers a Wiki job about an old subject when %s', async (_name, requestedAt, deletedAt) => {
    demoWorker()
    preparedRow.mockResolvedValueOnce({
      lane: 'prepared.object_wiki',
      object_ref_id: 'object-1',
      created_at: requestedAt,
    })
    preparedRow.mockResolvedValueOnce({
      created_at: new Date('2026-05-09T16:32:25Z'),
      deleted_at: deletedAt,
    })
    await expect(
      executePreparedAdvance(job(4, OWNER_TENANT_ID, 'prepared.object_wiki'))
    ).resolves.toMatchObject({
      success: false,
      defer: true,
      error: 'DEMO_PREPARED_ADVANCE_SOURCE_CUTOFF_DENIED',
    })
    expect(executeClaimed).not.toHaveBeenCalled()
  })

  it('defers an owner Wiki row whose source predates the cutoff', async () => {
    demoWorker()
    preparedRow.mockResolvedValueOnce({ lane: 'prepared.object_wiki', object_ref_id: 'object-1' })
    preparedRow.mockResolvedValueOnce({ created_at: new Date('2026-09-28T00:00:00Z') })
    await expect(
      executePreparedAdvance(job(4, OWNER_TENANT_ID, 'prepared.object_wiki'))
    ).resolves.toMatchObject({
      success: false,
      defer: true,
      error: 'DEMO_PREPARED_ADVANCE_SOURCE_CUTOFF_DENIED',
    })
    expect(executeClaimed).not.toHaveBeenCalled()
  })

  it('denies Demo execution without the exact worker context or prepared-work tenant gate', async () => {
    demoWorker()
    vi.stubEnv('SARA_PROCESS_NAME', 'sara-core-demo')
    await expect(
      executePreparedAdvance(job(4, OWNER_TENANT_ID, 'prepared.object_wiki'))
    ).resolves.toMatchObject({
      success: false,
      error: 'DEMO_PREPARED_ADVANCE_WORKER_CONTEXT_DENIED',
    })
    vi.stubEnv('SARA_PROCESS_NAME', 'sara-core-worker-demo')
    vi.stubEnv('HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST', '')
    await expect(
      executePreparedAdvance(job(4, OWNER_TENANT_ID, 'prepared.object_wiki'))
    ).resolves.toMatchObject({
      success: false,
      error: 'DEMO_PREPARED_ADVANCE_SCOPE_DENIED',
    })
    vi.stubEnv('HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST', OWNER_TENANT_ID)
    vi.stubEnv('HEARTBEAT_PREPARED_ADVANCE_WORK_LANES', 'prepared.atomic_unit')
    await expect(
      executePreparedAdvance(job(4, OWNER_TENANT_ID, 'prepared.object_wiki'))
    ).resolves.toMatchObject({
      success: false,
      defer: true,
      error: 'DEMO_PREPARED_ADVANCE_WORK_LANE_DENIED',
    })
    expect(executeClaimed).not.toHaveBeenCalled()
  })

  it('always injects the production email composition into claimed lane execution', async () => {
    await expect(executePreparedAdvance(job())).resolves.toEqual({
      success: true,
      item_id: PREPARED_JOB_ID,
      lane: 'prepared.atomic_unit',
      next_prepared_job_id: null,
    })

    expect(createEmailPipeline).toHaveBeenCalledOnce()
    expect(createEmailPipeline).toHaveBeenCalledWith(database)
    expect(laneServiceConstructor).toHaveBeenCalledWith(database, {
      emailAtomicUnitMaterialization: emailPipeline,
      objectWikiRegeneration: { executeClaimed: expect.any(Function) },
    })
    // The wiki composition reaches for the payload cipher key, so it must stay unbuilt for a job
    // that is not a wiki job -- otherwise a missing wiki credential fails every prepared lane.
    expect(createWikiService).not.toHaveBeenCalled()
    expect(wikiRunnerConstructor).not.toHaveBeenCalled()
    expect(executeClaimed).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      preparedJobId: PREPARED_JOB_ID,
      workerId: 'prepared-advance-worker',
      leaseGeneration: 4,
    })
  })

  it('fails explicitly without a prepared-work lease and does not compose the runtime', async () => {
    await expect(executePreparedAdvance(job(null))).resolves.toEqual({
      success: false,
      item_id: PREPARED_JOB_ID,
      error: 'Prepared work lease generation is missing.',
    })

    expect(createEmailPipeline).not.toHaveBeenCalled()
    expect(executeClaimed).not.toHaveBeenCalled()
  })

  it('composes the object wiki runner only when the lane actually dispatches to it', async () => {
    const claim = {
      tenantId: TENANT_ID,
      preparedJobId: PREPARED_JOB_ID,
      workerId: 'prepared-advance-worker',
      leaseGeneration: 4,
    }
    let port: { executeClaimed: (input: typeof claim) => unknown } | undefined
    // `Once`: `vi.clearAllMocks()` clears calls, not implementations, so a persistent one would
    // leak into the next test.
    laneServiceConstructor.mockImplementationOnce((_db, options) => {
      port = (options as { objectWikiRegeneration: typeof port }).objectWikiRegeneration
    })
    wikiRunnerExecuteClaimed.mockResolvedValue({
      completed: true,
      preparedJobId: PREPARED_JOB_ID,
      lane: 'prepared.object_wiki',
      nextPreparedJobId: null,
      metrics: {},
    })

    await executePreparedAdvance(job())
    expect(wikiRunnerConstructor).not.toHaveBeenCalled()

    await port!.executeClaimed(claim)

    expect(wikiRunnerConstructor).toHaveBeenCalledWith(database)
    expect(wikiRunnerExecuteClaimed).toHaveBeenCalledWith(claim)
  })

  it('returns an execution error instead of rejecting the queue handler', async () => {
    executeClaimed.mockRejectedValueOnce(new Error('EMAIL_EXECUTION_FAILED'))

    await expect(executePreparedAdvance(job())).resolves.toEqual({
      success: false,
      item_id: PREPARED_JOB_ID,
      error: 'EMAIL_EXECUTION_FAILED',
    })
  })
})
