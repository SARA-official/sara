import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import {
  ensurePreparedRetrievalArrival,
  wakePendingMemoryRepresentations,
  PreparedRetrievalPipelineService,
} from './PreparedRetrievalPipelineService'

const mocks = vi.hoisted(() => ({
  latestTick: vi.fn(), enqueue: vi.fn(), runtime: vi.fn(),
}))
vi.mock('../../config/database', async (original) => ({
  ...await original<typeof import('../../config/database')>(), getDatabase: () => ({}),
}))
vi.mock('../../config/runtimeEnvironment', async (original) => ({
  ...await original<typeof import('../../config/runtimeEnvironment')>(),
  getCapturedRuntimeEnvironmentIfPresent: mocks.runtime,
}))
vi.mock('../../heartbeat/healthStore', () => ({
  createHeartbeatHealthStore: () => ({ getLatestTick: mocks.latestTick }),
}))
vi.mock('../../heartbeat/tickJob', () => ({ enqueueHeartbeatDispatchTask: mocks.enqueue }))

const input = {
  tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  userId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  objectType: 'chat_message' as const,
  objectId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
}
const queued = { outcome: 'queued' as const, preparedJobId: 'prepared-job' }
const tick = {
  worker_id: 'persisted-background-worker', tick_number: 1792793400,
  started_at: new Date('2026-10-23T22:10:00.000Z'),
  config: { enabled: true, enabled_lanes: ['prepared.advance'] },
}
let arrival: ReturnType<typeof vi.spyOn<PreparedRetrievalPipelineService, 'ensureArrival'>>

beforeEach(() => {
  vi.clearAllMocks()
  mocks.runtime.mockReturnValue('demo')
  mocks.latestTick.mockResolvedValue(tick)
  mocks.enqueue.mockResolvedValue({ accepted: true })
  vi.stubEnv('SARA_BACKGROUND_PROCESSING_CUTOFF_UTC', '2026-09-29T08:20:00Z')
  // The real API/chat producer must stay scheduler-free, even while handing off to the worker.
  vi.stubEnv('HEARTBEAT_ENABLED', 'false')
  arrival = vi.spyOn(PreparedRetrievalPipelineService.prototype, 'ensureArrival')
    .mockResolvedValue(queued)
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

const run = () => runWithDatabaseTenantContext(input, () => ensurePreparedRetrievalArrival(input))

describe('committed prepared retrieval arrival wakeup', () => {
  it('waits for durable queuing, then reuses one real background tick and the shared dispatcher', async () => {
    let commit!: (value: typeof queued) => void
    arrival.mockReturnValueOnce(new Promise((resolve) => { commit = resolve }))
    const result = run()
    await vi.waitFor(() => expect(arrival).toHaveBeenCalledOnce())
    expect(mocks.latestTick).not.toHaveBeenCalled()
    expect(mocks.enqueue).not.toHaveBeenCalled()
    commit(queued)
    await expect(result).resolves.toEqual(queued)
    expect(mocks.enqueue).toHaveBeenCalledTimes(1)
    expect(mocks.enqueue).toHaveBeenCalledWith({
      worker_id: tick.worker_id, tick_number: tick.tick_number,
      tick_started_at: tick.started_at.toISOString(),
      task: 'prepared.advance', trigger: 'executor_capacity_refill',
    }, expect.stringMatching(/^dispatch-prepared-arrival-[0-9a-f-]{36}$/))
  })

  it.each(['tenant', 'actor'])('rejects conflicting %s context before touching durable work or dispatcher', async (part) => {
    const context = { ...input, ...(part === 'tenant' ? { tenantId: 'other' } : { userId: 'other' }) }
    await expect(runWithDatabaseTenantContext(context, () => ensurePreparedRetrievalArrival(input)))
      .resolves.toEqual({ outcome: 'blocked', preparedJobId: null })
    expect(arrival).not.toHaveBeenCalled()
    expect(mocks.latestTick).not.toHaveBeenCalled()
    expect(mocks.enqueue).not.toHaveBeenCalled()
  })

  it.each(['blocked', 'unchanged', 'not_ready', 'source_changed'] as const)(
    'does not wake for %s work', async (outcome) => {
      arrival.mockResolvedValueOnce({ outcome, preparedJobId: null })
      await expect(run()).resolves.toEqual({ outcome, preparedJobId: null })
      expect(mocks.latestTick).not.toHaveBeenCalled()
      expect(mocks.enqueue).not.toHaveBeenCalled()
    }
  )

  it('does not invent a job or tick when either is absent', async () => {
    arrival.mockResolvedValueOnce({ outcome: 'queued', preparedJobId: null })
    await run()
    expect(mocks.latestTick).not.toHaveBeenCalled()
    mocks.latestTick.mockResolvedValueOnce(null)
    await expect(run()).resolves.toEqual(queued)
    expect(mocks.enqueue).not.toHaveBeenCalled()
  })

  it.each([
    { enabled: false, enabled_lanes: ['prepared.advance'] },
    { enabled: true, enabled_lanes: ['email.gate'] },
  ])('respects the persisted worker lane gate %j', async (config) => {
    mocks.latestTick.mockResolvedValueOnce({ ...tick, config })
    await expect(run()).resolves.toEqual(queued)
    expect(mocks.enqueue).not.toHaveBeenCalled()
  })

  it.each(['2026-10-24T00:00:00Z', undefined, 'invalid'])('keeps the Demo cutoff fence: %s', async (cutoff) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.stubEnv('SARA_BACKGROUND_PROCESSING_CUTOFF_UTC', cutoff)
    await expect(run()).resolves.toEqual(queued)
    expect(mocks.enqueue).not.toHaveBeenCalled()
  })

  it('does not activate a dispatcher in App/Dev', async () => {
    mocks.runtime.mockReturnValueOnce('dev')
    await expect(run()).resolves.toEqual(queued)
    expect(mocks.latestTick).not.toHaveBeenCalled()
    expect(mocks.enqueue).not.toHaveBeenCalled()
  })

  it('coalesces an active dispatcher without creating a second attempt', async () => {
    mocks.enqueue.mockResolvedValueOnce({ accepted: false })
    await expect(run()).resolves.toEqual(queued)
    expect(mocks.enqueue).toHaveBeenCalledOnce()
  })

  it('marks every committed arrival uniquely so only suppressed arrival events wake a follow-up', async () => {
    await run()
    await run()
    const ids = mocks.enqueue.mock.calls.map((call) => call[1])
    expect(ids).toHaveLength(2)
    expect(new Set(ids).size).toBe(2)
    for (const id of ids) expect(id).toMatch(/^dispatch-prepared-arrival-[0-9a-f-]{36}$/)
  })

  it.each(['health', 'queue'])('preserves durable arrival when the %s handoff is unavailable', async (failure) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    if (failure === 'health') mocks.latestTick.mockRejectedValueOnce(new Error('unavailable'))
    else mocks.enqueue.mockRejectedValueOnce(new Error('unavailable'))
    await expect(run()).resolves.toEqual(queued)
    expect(warn).toHaveBeenCalledWith('[prepared-work] Arrival wakeup unavailable; the minute tick will recover')
    expect(arrival).toHaveBeenCalledOnce()
  })
})

describe('memory pass representation arrival', () => {
  const ids = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb']
  it('wakes once for the exact due set without changing priorities or claiming already registered jobs', async () => {
    const { db, queries } = createRecordingKysely(() => [{ id: ids[1] }])
    await wakePendingMemoryRepresentations(db, { tenantId: input.tenantId, preparedJobIds: [...ids, ids[0]!] })
    expect(queries).toHaveLength(1)
    expect(queries[0]!.sql).toContain('select "id" from "prepared_job" where "tenant_id" = $1 and "id" in ($2, $3)')
    expect(queries[0]!.sql).toContain('"lane" = $4 and "job_version" = $5 and "requirement_id" is null')
    expect(queries[0]!.sql).toContain('"status" = $6 and "run_after" <= $7')
    expect(queries[0]!.parameters.slice(0, 7)).toEqual([
      input.tenantId, ...ids, 'prepared.embedding', 'prepared.atomic-representation.v1', 'pending', expect.any(Date),
    ])
    expect(mocks.enqueue).toHaveBeenCalledOnce()
    expect(mocks.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      worker_id: tick.worker_id, tick_number: tick.tick_number,
      task: 'prepared.advance', trigger: 'executor_capacity_refill',
    }), expect.stringMatching(/^dispatch-prepared-arrival-/))
    await db.destroy()
  })

  it('does not wake after the pending jobs have already been claimed, or without any jobs', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    await wakePendingMemoryRepresentations(db, { tenantId: input.tenantId, preparedJobIds: [] })
    expect(queries).toHaveLength(0)
    await wakePendingMemoryRepresentations(db, { tenantId: input.tenantId, preparedJobIds: ids })
    expect(queries).toHaveLength(1)
    expect(mocks.latestTick).not.toHaveBeenCalled()
    expect(mocks.enqueue).not.toHaveBeenCalled()
    await db.destroy()
  })

  it('leaves other runtimes on their existing scheduler', async () => {
    mocks.runtime.mockReturnValueOnce('dev')
    const { db, queries } = createRecordingKysely(() => [{ id: ids[1] }])
    await wakePendingMemoryRepresentations(db, { tenantId: input.tenantId, preparedJobIds: ids })
    expect(queries).toHaveLength(0)
    expect(mocks.latestTick).not.toHaveBeenCalled()
    expect(mocks.enqueue).not.toHaveBeenCalled()
    await db.destroy()
  })

  it('leaves durable work available to normal discovery if the hint lookup fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { db } = createRecordingKysely(() => { throw new Error('lookup unavailable') })
    await expect(wakePendingMemoryRepresentations(db, { tenantId: input.tenantId, preparedJobIds: ids }))
      .resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledOnce()
    expect(mocks.enqueue).not.toHaveBeenCalled()
    await db.destroy()
  })
})
