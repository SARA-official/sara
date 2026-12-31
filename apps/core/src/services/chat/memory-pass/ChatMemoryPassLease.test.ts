import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { createRecordingKysely } from '../../../tests/recording-kysely'
import { PreparedWorkLedgerService } from '../../prepared-work/PreparedWorkLedgerService'
import { chatMemoryPassTransaction } from './ChatMemoryPassLease'

const tenantId = '00000000-0000-4000-8000-000000000001'
const lease = { tenantId, preparedJobId: '00000000-0000-4000-8000-000000000002', workerId: 'worker', leaseGeneration: 3 }
const startedAt = new Date('2026-12-24T12:00:00Z')

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(startedAt) })
afterEach(() => { vi.useRealTimers() })

function database(jobVersion = 'chat_memory_pass', leaseUntil = new Date(startedAt.getTime() + 30_000)) {
  return createRecordingKysely(() => [{ id: lease.preparedJobId, lane: 'prepared.atomic_unit',
    job_version: jobVersion, lease_until: leaseUntil }])
}
const renewals = (queries: { sql: string }[]) =>
  queries.filter(query => query.sql.startsWith('update "prepared_job" set "lease_until"'))
const admit = (trx: Kysely<Database>, lock = true) =>
  new PreparedWorkLedgerService(trx).hasActiveLease({ ...lease, executor: trx, lockForPersistence: lock })

describe('chat memory pass lease renewal under the writer row lock', () => {
  it('renews one ordinary period before commit when the write outlasted the lease', async () => {
    const { db, queries } = database()
    await chatMemoryPassTransaction(db, async trx => {
      expect(await admit(trx)).toBe(true)
      vi.advanceTimersByTime(147_000)
      expect(renewals(queries)).toHaveLength(0)
    })
    const [renewal, ...more] = renewals(queries) as { sql: string; parameters: readonly unknown[] }[]
    expect(more).toHaveLength(0)
    expect(renewal!.sql).toContain('clock_timestamp()')
    // Same period as a keeper renewal, fenced by tenant, job, variant, state, owner and generation.
    expect(renewal!.parameters).toEqual([30, tenantId, lease.preparedJobId, 'chat_memory_pass', 'running', 'worker', '3'])
  })

  it('does not renew a claim that had already expired when the lock was obtained', async () => {
    const { db, queries } = database('chat_memory_pass', new Date(startedAt.getTime() - 1))
    await chatMemoryPassTransaction(db, trx => admit(trx))
    expect(renewals(queries)).toHaveLength(0)
  })

  it('leaves unlocked reads and other job families alone', async () => {
    const unlocked = database()
    await chatMemoryPassTransaction(unlocked.db, trx => admit(trx, false))
    expect(renewals(unlocked.queries)).toHaveLength(0)
    const other = database('memory-write-rejudgment.v1')
    await chatMemoryPassTransaction(other.db, trx => admit(trx))
    expect(renewals(other.queries)).toHaveLength(0)
  })

  it('does not renew when the write fails and rolls back', async () => {
    const { db, queries } = database()
    await expect(chatMemoryPassTransaction(db, async trx => {
      await admit(trx)
      throw new Error('statement timeout')
    })).rejects.toThrow('statement timeout')
    expect(renewals(queries)).toHaveLength(0)
  })
})

describe('terminal memory pass failure ends its system run', () => {
  const ledgerDatabase = (attempt: number, jobVersion = 'chat_memory_pass') => createRecordingKysely(() => [{
    id: lease.preparedJobId, attempt, max_attempts: 6, lane: 'prepared.atomic_unit', job_version: jobVersion,
    requirement_id: null, metrics_json: {},
  }])
  const fail = (db: Kysely<Database>, retryAt: Date | null) =>
    new PreparedWorkLedgerService(db).fail({ ...lease, retryAt, error: { code: 'MEMORY_PASS_EXECUTION_FAILED' } })
  const runUpdates = (queries: { sql: string }[]) =>
    queries.filter(query => query.sql.includes('UPDATE public.agent_session_run'))

  it('closes it with the job, fenced by session, generation, open state and committed step', async () => {
    const { db, queries } = ledgerDatabase(6)
    expect(await fail(db, null)).toBe('permanent_error')
    const [close, ...more] = runUpdates(queries)
    expect(more).toHaveLength(0)
    for (const fence of ["job.status = 'permanent_error'", "->> 'session_id'", "->> 'source_run_id'",
      'memory_run.lease_generation <= job.lease_generation', 'memory_run.finished_at IS NULL',
      "committed.tool_key = 'memory_commit' AND committed.status = 'completed'"])
      expect(close!.sql).toContain(fence)
  })

  it('leaves the run open for an allowed retry and for other job families', async () => {
    const retry = ledgerDatabase(2)
    expect(await fail(retry.db, new Date(startedAt.getTime() + 1000))).toBe('retry_scheduled')
    expect(runUpdates(retry.queries)).toHaveLength(0)
    const other = ledgerDatabase(6, 'chat-atomic-unit-materialization.v1')
    expect(await fail(other.db, null)).toBe('permanent_error')
    expect(runUpdates(other.queries)).toHaveLength(0)
  })

  it('closes runs in the same statement that recovers an expired lease, only for permanent_error', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    await new PreparedWorkLedgerService(db).recoverExpired({ tenantId, limit: 1, now: startedAt })
    expect(queries).toHaveLength(1)
    expect(queries[0]!.sql).toContain('recovered AS (')
    expect(queries[0]!.sql).toContain('failed_memory_runs AS (')
    expect(queries[0]!.sql).toContain('FROM recovered AS job')
    expect(queries[0]!.sql).toContain("WHERE job.status = 'permanent_error'")
  })
})
