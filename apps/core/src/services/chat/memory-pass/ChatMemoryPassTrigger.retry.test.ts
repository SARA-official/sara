import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ claim: vi.fn(), execute: vi.fn(), scopes: [] as string[] }))
vi.mock('../../prepared-work/PreparedWorkLedgerService', () => ({ PreparedWorkLedgerService: class { claim = m.claim } }))
vi.mock('./ChatMemoryPassExecutor', () => ({ ChatMemoryPassExecutor: class { executeClaimed = m.execute } }))
vi.mock('../../../observability/logolytics', () => ({ noteLogolyticsMemoryPassDispatch: vi.fn() }))
vi.mock('../../TenantSettingsService', () => ({ TenantSettingsService: class {} }))
vi.mock('../ChatMessageSender', () => ({ chatMessageSender: vi.fn() }))
vi.mock('../../../db/repositories/agentSession', () => ({ agentSessionScope: vi.fn(), listMemoryCommitStepsPage: vi.fn() }))
vi.mock('./ChatMemoryPassBackground', () => ({ readMemoryPassBackgroundCheckpoint: vi.fn(), validMemoryPassCheckpointMode: () => true }))
vi.mock('../../../config/database-connection-scope', async importOriginal => {
  const original = await importOriginal<typeof import('../../../config/database-connection-scope')>()
  return { ...original, DatabaseConnectionScope: class extends original.DatabaseConnectionScope {
    override run<T>(work: () => T): T { m.scopes.push('open'); return super.run(work) }
    override close() { m.scopes.push('close'); return super.close() }
  } }
})

import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../../DatabaseTenantContext'
import { dispatchChatMemoryPassAfterCommit, listRunningChatMemoryPasses } from './ChatMemoryPassTrigger'

const id = (n: number) => `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`
const source = { tenantId: id(1), turnId: id(2), sessionId: id(3), sourceRunId: id(4), threadId: id(5),
  requestedByUserId: id(6), userMessageId: id(7), replyMessageId: id(8) }
const start = new Date('2026-12-24T17:00:00Z')
const after = (ms: number) => new Date(start.getTime() + ms)

/** The durable row as the real ledger leaves it; `reads` counts every look at it. */
function ledgerRow(row: { status: string; run_after: Date }) {
  const state = { row, reads: 0 }
  const query: any = { select: () => query, where: () => query, executeTakeFirst: async () => { state.reads++; return state.row } }
  return { state, db: { selectFrom: () => query } as any }
}
const claimed = (leaseGeneration: number) => ({ claimed: true, envelope: { leaseGeneration } })
const dispatch = (db: any) => dispatchChatMemoryPassAfterCommit(db, source, id(9))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.setSystemTime(start)
  m.claim.mockReset(); m.execute.mockReset(); m.scopes.length = 0
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

it('runs a conflicted attempt again in the same process, only when it is due, then stops', async () => {
  const { state, db } = ledgerRow({ status: 'running', run_after: start })
  const actors: unknown[] = [], running: number[] = []
  m.claim.mockResolvedValueOnce(claimed(1)).mockResolvedValueOnce(claimed(2))
  m.execute.mockImplementation(async () => {
    actors.push(getDatabaseTenantContext()); running.push(listRunningChatMemoryPasses().length)
    state.row = m.execute.mock.calls.length === 1
      ? { status: 'retry_scheduled', run_after: after(5_000) } : { status: 'completed', run_after: start }
  })
  await runWithDatabaseTenantContext({ tenantId: source.tenantId, userId: source.requestedByUserId, tenantRole: 'user', isPlatformAdmin: false },
    () => dispatch(db))
  await vi.waitFor(() => expect(state.reads).toBe(1))
  await vi.advanceTimersByTimeAsync(4_900)
  expect(m.claim).toHaveBeenCalledTimes(1)
  // Asleep: no scope holds a client, and neither the drain nor the shutdown sees a running pass.
  expect(m.scopes).toEqual(['open', 'close'])
  expect(listRunningChatMemoryPasses()).toEqual([])
  await vi.advanceTimersByTimeAsync(200)
  await vi.waitFor(() => expect(state.reads).toBe(2))
  expect(m.execute).toHaveBeenCalledTimes(2)
  expect(m.execute.mock.calls.map(([lease]) => lease.leaseGeneration)).toEqual([1, 2])
  expect(running).toEqual([1, 1])
  expect(actors[1]).toEqual(actors[0])
  expect(actors[1]).toMatchObject({ tenantId: source.tenantId, userId: source.requestedByUserId, isPlatformAdmin: false })
  await vi.advanceTimersByTimeAsync(3_600_000)
  expect(m.claim).toHaveBeenCalledTimes(2)
  expect(m.scopes).toEqual(['open', 'close', 'open', 'close'])
  expect(listRunningChatMemoryPasses()).toEqual([])
})

it('leaves the job alone when another worker took it while this process slept', async () => {
  const { state, db } = ledgerRow({ status: 'retry_scheduled', run_after: after(5_000) })
  m.claim.mockResolvedValueOnce(claimed(1)).mockResolvedValue({ claimed: false, reason: 'leased', envelope: null })
  await dispatch(db)
  await vi.waitFor(() => expect(state.reads).toBe(1))
  await vi.advanceTimersByTimeAsync(3_600_000)
  expect(m.claim).toHaveBeenCalledTimes(2)
  expect(m.execute).toHaveBeenCalledTimes(1)
  expect(state.reads).toBe(1)
})

it('never retries when the first claim was refused', async () => {
  const { state, db } = ledgerRow({ status: 'retry_scheduled', run_after: start })
  m.claim.mockResolvedValue({ claimed: false, reason: 'capacity', envelope: null })
  await dispatch(db)
  await vi.advanceTimersByTimeAsync(3_600_000)
  expect(m.claim).toHaveBeenCalledTimes(1)
  expect(state.reads).toBe(0)
})

// A deferred neighbour check and an external judgment go back to `pending`, not to `retry_scheduled`.
it.each(['pending', 'running', 'completed', 'permanent_error', 'skipped', 'cancelled'])('does not wait for a %s job', async status => {
  const { state, db } = ledgerRow({ status, run_after: after(1_000) })
  m.claim.mockResolvedValue(claimed(1))
  await dispatch(db)
  await vi.waitFor(() => expect(state.reads).toBe(1))
  await vi.advanceTimersByTimeAsync(3_600_000)
  expect(m.execute).toHaveBeenCalledTimes(1)
})

it('asks once and stops when the due time is beyond the longest timer', async () => {
  // A budget hold can defer a job by a month; Node fires a timer above 2^31-1 ms at once.
  const { state, db } = ledgerRow({ status: 'retry_scheduled', run_after: after(31 * 86_400_000) })
  m.claim.mockResolvedValueOnce(claimed(1)).mockResolvedValue({ claimed: false, reason: 'not_due', envelope: null })
  await dispatch(db)
  await vi.waitFor(() => expect(state.reads).toBe(1))
  await vi.advanceTimersByTimeAsync(32 * 86_400_000)
  expect(m.claim).toHaveBeenCalledTimes(2)
  expect(m.execute).toHaveBeenCalledTimes(1)
})

it('ends the loop and frees the pass when a retry throws', async () => {
  const { state, db } = ledgerRow({ status: 'retry_scheduled', run_after: after(1_000) })
  m.claim.mockResolvedValue(claimed(1))
  m.execute.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('private SQL text'))
  await dispatch(db)
  await vi.waitFor(() => expect(state.reads).toBe(1))
  await vi.advanceTimersByTimeAsync(3_600_000)
  expect(m.execute).toHaveBeenCalledTimes(2)
  expect(listRunningChatMemoryPasses()).toEqual([])
  expect(m.scopes.at(-1)).toBe('close')
  expect(console.warn).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('private SQL text')
})
