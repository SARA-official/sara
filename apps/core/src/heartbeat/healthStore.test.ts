import { describe, expect, it, vi } from 'vitest'

import { HeartbeatHealthStore, mergeHeartbeatDispatchResult } from './healthStore'
import { logMaintenanceJob } from '../jobs/logMaintenanceJob'

function cursorDb(row?: { cursor_value: unknown }) {
  const executeTakeFirst = vi.fn(async () => row)
  const query: any = {}
  query.select = vi.fn(() => query)
  query.where = vi.fn(() => query)
  query.orderBy = vi.fn(() => query)
  query.limit = vi.fn(() => query)
  query.modifyEnd = vi.fn(() => query)
  query.executeTakeFirst = executeTakeFirst
  const db = { selectFrom: vi.fn(() => query) }
  return { db, query }
}

describe('HeartbeatHealthStore lane cursor', () => {
  it('reads the newest projected cursor with a deterministic tick tie-break', async () => {
    const { db, query } = cursorDb({ cursor_value: 'tenant-0024' })
    const store = new HeartbeatHealthStore(db as any)

    await expect(store.getLatestLaneCursor('tool_broker.result_retention')).resolves.toBe(
      'tenant-0024'
    )
    expect(query.select).toHaveBeenCalledWith('cursor_value')
    expect(query.where).toHaveBeenNthCalledWith(1, 'lane', '=', 'tool_broker.result_retention')
    expect(query.where).toHaveBeenNthCalledWith(2, 'cursor_value', 'is not', null)
    expect(query.orderBy).toHaveBeenNthCalledWith(1, 'tick_created_at', 'desc')
    expect(query.orderBy).toHaveBeenNthCalledWith(2, 'tick_id', 'desc')
    expect(query.limit).toHaveBeenCalledWith(1)
  })

  it('bootstraps when no retained tick has a cursor', async () => {
    await expect(
      new HeartbeatHealthStore(cursorDb().db as any).getLatestLaneCursor(
        'tool_broker.result_retention'
      )
    ).resolves.toBeNull()
  })

  it('resets on a projected JSON null', async () => {
    await expect(
      new HeartbeatHealthStore(cursorDb({ cursor_value: null }).db as any).getLatestLaneCursor(
        'tool_broker.result_retention'
      )
    ).resolves.toBeNull()
  })

  it.each([false, 0, { tenant: 'hidden' }, '', 'a'.repeat(257), 'invalid\u007f'])(
    'refuses a malformed projected cursor (%s)',
    async (cursor_value) => {
      await expect(
        new HeartbeatHealthStore(cursorDb({ cursor_value }).db as any).getLatestLaneCursor(
          'tool_broker.result_retention'
        )
      ).rejects.toThrow('Heartbeat lane cursor is malformed')
    }
  )
})

describe('asynchronous dispatch results', () => {
  it('only lets the final scheduler receipt replace its own queued result', () => {
    const task = 'email.gate'
    const queued = {
      lane: task,
      dispatch_job_id: 'accepted',
      status: 'queued',
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 0,
    } as const
    const initial = [{ ...queued, dispatches: { [task]: queued } }]
    const skipped = { ...queued, dispatch_job_id: 'existing', status: 'skipped' as const }
    const completed = {
      ...queued,
      status: 'ran' as const,
      discovered: 4,
      claimed: 3,
      enqueued: 3,
      cursor: 'next',
    }

    const schedulerFirst = mergeHeartbeatDispatchResult(initial, task, skipped, false, 'accepted')
    expect(schedulerFirst[0].dispatches?.[task]).toMatchObject({
      status: 'skipped',
      dispatch_job_id: 'existing',
    })
    expect(mergeHeartbeatDispatchResult(schedulerFirst, task, completed)[0]).toMatchObject({
      status: 'ran',
      claimed: 3,
      cursor: 'next',
    })

    const dispatcherFirst = mergeHeartbeatDispatchResult(initial, task, completed)
    const failed = { ...queued, status: 'failed' as const, errors: 1, error: 'enqueue failed' }
    expect(mergeHeartbeatDispatchResult(dispatcherFirst, task, failed, false, 'accepted')).toEqual(
      dispatcherFirst
    )
  })

  it('adds same-tick refill batches once and retains the original dispatcher totals', () => {
    const initial = { lane: 'prepared.advance' as const, status: 'ran' as const,
      discovered: 50, claimed: 1, enqueued: 1, errors: 0, dispatch_job_id: 'minute' }
    const refill = { ...initial, dispatch_job_id: 'refill-1', discovered: 49 }
    let merged = mergeHeartbeatDispatchResult([{ ...initial, dispatches: { 'prepared.advance': initial } }],
      'prepared.advance', refill, true)
    expect(merged[0]).toMatchObject({ discovered: 99, claimed: 2, enqueued: 2, errors: 0 })
    merged = mergeHeartbeatDispatchResult(merged, 'prepared.advance', refill, true)
    expect(merged[0]).toMatchObject({ discovered: 99, claimed: 2, enqueued: 2 })
    merged = mergeHeartbeatDispatchResult(merged, 'prepared.advance',
      { ...refill, dispatch_job_id: 'refill-2', discovered: 48, status: 'failed', errors: 1 }, true)
    expect(merged[0]).toMatchObject({ discovered: 147, claimed: 3, enqueued: 3, errors: 1, status: 'failed' })
  })

  it('persists refusal reasons for partial claims and sums refill batches without replay duplicates', () => {
    const initial = { lane: 'prepared.advance' as const, status: 'ran' as const,
      discovered: 6, claimed: 1, enqueued: 1, errors: 0, dispatch_job_id: 'minute',
      claims_refused: { 'prepared.chunk': { tenant_queue_limit: 3 },
        'prepared.refresh': { tenant_concurrency_limit: 2 } } }
    const refill = { ...initial, dispatch_job_id: 'refill', discovered: 3,
      claims_refused: { 'prepared.chunk': { tenant_queue_limit: 1 },
        'prepared.embedding': { global_queue_limit: 1 } } }
    let merged = mergeHeartbeatDispatchResult([{ ...initial, dispatches: { 'prepared.advance': initial } }],
      'prepared.advance', refill, true)
    const expected = { 'prepared.chunk': { tenant_queue_limit: 4 },
      'prepared.refresh': { tenant_concurrency_limit: 2 }, 'prepared.embedding': { global_queue_limit: 1 } }
    expect(merged[0].claims_refused).toEqual(expected)
    expect(merged[0].dispatches?.['prepared.advance']?.claims_refused).toEqual(expected)
    merged = mergeHeartbeatDispatchResult(merged, 'prepared.advance', refill, true)
    expect(merged[0].claims_refused).toEqual(expected)
    // A later failure callback has no refusal fields; it must not erase the same dispatch's counts.
    merged = mergeHeartbeatDispatchResult(merged, 'prepared.advance',
      { ...refill, status: 'failed', errors: 1, claims_refused: undefined }, true)
    expect(merged[0].claims_refused).toEqual(expected)
    expect(merged[0].claimed).toBe(2)
  })

  it('does not double count a failed callback arriving after a later refill', () => {
    const initial = { lane: 'prepared.advance' as const, status: 'ran' as const,
      discovered: 50, claimed: 1, enqueued: 1, errors: 0, dispatch_job_id: 'minute' }
    const failure = { ...initial, status: 'failed' as const, dispatch_job_id: 'failed-refill',
      discovered: 0, claimed: 0, enqueued: 0, errors: 1 }
    const later = { ...initial, dispatch_job_id: 'later-refill' }
    let merged = mergeHeartbeatDispatchResult([{ ...initial, dispatches: { 'prepared.advance': initial } }],
      'prepared.advance', failure, true)
    merged = mergeHeartbeatDispatchResult(merged, 'prepared.advance', later, true)
    merged = mergeHeartbeatDispatchResult(merged, 'prepared.advance', failure, true)
    expect(merged[0]).toMatchObject({ claimed: 2, enqueued: 2, errors: 1, status: 'failed' })
  })

  it('keeps outstanding work visible and aggregates out-of-order gate retries without double counting', () => {
    const queued = {
      lane: 'email.gate' as const,
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 0,
      status: 'queued' as const,
    }
    const retry = { ...queued, status: 'ran' as const, discovered: 3, claimed: 2, enqueued: 2 }
    let lanes = [{ ...queued, dispatches: { 'email.gate': queued, 'email.gate.recovery': queued } }]
    let merged = mergeHeartbeatDispatchResult(lanes, 'email.gate.recovery', retry)
    expect(merged[0]).toMatchObject({ status: 'queued', discovered: 3, enqueued: 2 })
    const normal = {
      ...queued,
      status: 'ran' as const,
      discovered: 7,
      claimed: 7,
      enqueued: 7,
      cursor: 'next',
    }
    merged = mergeHeartbeatDispatchResult(merged, 'email.gate', normal)
    expect(merged[0]).toMatchObject({
      status: 'ran',
      discovered: 10,
      claimed: 9,
      enqueued: 9,
      cursor: 'next',
    })
    merged = mergeHeartbeatDispatchResult(merged, 'email.gate.recovery', retry)
    expect(merged[0]).toMatchObject({ discovered: 10, enqueued: 9, cursor: 'next' })
  })
})


describe('heartbeat partition maintenance', () => {
  it('runs before the insert and a maintenance failure does not prevent it', async () => {
    const ensure = vi.spyOn(logMaintenanceJob, 'ensureCurrentLedgerPartitions').mockRejectedValueOnce(new Error('unavailable'))
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const execute = vi.fn(async () => undefined)
    const values = vi.fn(() => ({ execute }))
    const insertInto = vi.fn(() => ({ values }))
    const store = new HeartbeatHealthStore({ insertInto } as any)
    try {
      await store.persistTick({
        tick: { started_at: new Date().toISOString(), finished_at: new Date().toISOString(), worker_id: 'test', tick_number: 1, status: 'success', lanes: [] },
        config: { enabled: true, intervalSeconds: 60, leaseSeconds: 60, maxAttempts: 1, emailCanary: {} as any, batchSizes: {} as any },
      })
      expect(ensure).toHaveBeenCalledWith(['heartbeat_tick_health'], expect.any(Date))
      expect(ensure.mock.invocationCallOrder[0]).toBeLessThan(insertInto.mock.invocationCallOrder[0])
      expect(execute).toHaveBeenCalledOnce()
      expect(warning).toHaveBeenCalledOnce()
    } finally {
      ensure.mockRestore()
      warning.mockRestore()
    }
  })
})
