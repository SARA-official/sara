import { sql, type Kysely } from 'kysely'
import { afterAll, expect, it, vi } from 'vitest'
import { createTestDb } from '../../tests/heartbeat/test-fixtures'
import { executeReadOnlyDatabaseTransaction } from '../../config/database-query-access'
import { createDatabase, databaseHasFreeCapacity } from '../../config/database-runtime'
import { readBesideSnapshot, readOncePerSnapshot, withRegisteredReadSnapshot } from './snapshotReadOnce'

const db = createTestDb() as unknown as Kysely<any>
afterAll(() => db.destroy())
const free = () => true
const seen = async (reader: Kysely<any>) => (await sql<{ snapshot: string; backend: number }>`
  SELECT pg_current_snapshot()::text AS snapshot, pg_backend_pid() AS backend`.execute(reader)).rows[0]!

it('gives the second connection exactly the rows of the first, also after a later commit', async () => {
  await executeReadOnlyDatabaseTransaction(db, trx => withRegisteredReadSnapshot(trx, async () => {
    const first = await seen(trx)
    await db.transaction().execute(other => sql`SELECT pg_current_xact_id()`.execute(other))
    expect((await seen(db)).snapshot).not.toBe(first.snapshot)
    const load = vi.fn(async (reader: Kysely<any>) => (await seen(reader)).backend)
    const beside = await readBesideSnapshot(db, trx, async sibling => {
      const second = await seen(sibling)
      expect(second.snapshot).toBe(first.snapshot)
      expect(second.backend).not.toBe(first.backend)
      await expect(sql`CREATE TEMP TABLE must_not_exist(id int)`.execute(sibling)).rejects.toThrow(/read-only/)
      return second
    }, free).then(read => read!.result)
    expect(beside!.value.snapshot).toBe(first.snapshot) // The refused write touched only the second transaction.
    const shared = await readBesideSnapshot(db, trx, sibling => readOncePerSnapshot(sibling, 'k', () => load(sibling)), free)
    expect(await readOncePerSnapshot(trx, 'k', () => load(trx))).toBe((await shared!.result)!.value)
    expect(load).toHaveBeenCalledOnce()
    expect((await seen(trx)).snapshot).toBe(first.snapshot)
  }), 'repeatable read')
})

it('refuses a transaction that nobody registered as a read snapshot', async () => {
  await executeReadOnlyDatabaseTransaction(db, trx =>
    expect(readBesideSnapshot(db, trx, async () => 1, free)).rejects.toThrow('READ_SNAPSHOT_REQUIRED'), 'repeatable read')
})

it('lets every start finish when starts hold the whole pool', async () => {
  const small = createDatabase({ poolMax: 4 }) as unknown as Kysely<any>
  try {
    let waiting = 4, open!: () => void
    const allHold = new Promise<void>(resolve => { open = resolve })
    const start = (free: () => boolean, rulesTakeLonger = false) => executeReadOnlyDatabaseTransaction(small, trx => withRegisteredReadSnapshot(trx, async () => {
      const own = await seen(trx)
      if (!--waiting) open()
      await allHold
      const beside = await readBesideSnapshot(small, trx, seen, free)
      // `take` gives up on a reader that has not begun. In a real start the rules are read meanwhile.
      if (rulesTakeLonger) await beside!.result
      const read = (await beside?.take())?.value ?? await seen(trx)
      expect(read.snapshot).toBe(own.snapshot)
      return read.backend === own.backend
    }), 'repeatable read')
    const began = Date.now()
    // Without a free connection nobody waits for one.
    expect(await Promise.all(Array.from({ length: 4 }, () => start(() => databaseHasFreeCapacity(small as never))))).toEqual([true, true, true, true])
    expect(Date.now() - began).toBeLessThan(5_000)
    // With room the second connection is used.
    waiting = 1
    expect(await start(() => databaseHasFreeCapacity(small as never), true)).toBe(false)
  } finally { await small.destroy() }
})

it('reports that nothing was read when the second connection cannot be had', async () => {
  const refused = { isTransaction: false, transaction: () => { throw new Error('timeout exceeded when trying to connect') } } as unknown as Kysely<any>
  await executeReadOnlyDatabaseTransaction(db, trx => withRegisteredReadSnapshot(trx, async () => {
    const beside = await readBesideSnapshot(refused, trx, seen, free)
    expect(await beside!.result).toBeUndefined()
  }), 'repeatable read')
})

it('gives up at once on a connection that has not arrived and leaves no transaction behind', async () => {
  const single = createDatabase({ poolMax: 1 }) as unknown as Kysely<any>
  try {
    const read = vi.fn(seen)
    let beside: Awaited<ReturnType<typeof readBesideSnapshot<any, Awaited<ReturnType<typeof seen>>>>>
    await executeReadOnlyDatabaseTransaction(single, trx => withRegisteredReadSnapshot(trx, async () => {
      beside = await readBesideSnapshot(single, trx, read, free)
      const asked = Date.now()
      expect(await beside!.take()).toBeUndefined()
      expect(Date.now() - asked).toBeLessThan(1_000)
      await seen(trx)
    }), 'repeatable read')
    // The connection arrives only now, after the snapshot's owner has ended. It must open nothing lasting.
    expect(await beside!.result).toBeUndefined()
    expect(read).not.toHaveBeenCalled()
    // Since 00764ad1da a context statement can precede the SELECT in one implicit transaction.
    // The next checkout of the same connection must still start a different transaction.
    const transaction = async () => (await sql<{ pid: number; xid: string }>
      `SELECT pg_backend_pid() AS pid, txid_current()::text AS xid`.execute(single)).rows[0]!
    const after = await transaction(), next = await transaction()
    expect(next.pid).toBe(after.pid)
    expect(next.xid).not.toBe(after.xid)
  } finally { await single.destroy() }
})

it('waits for a second reader that is already reading', async () => {
  await executeReadOnlyDatabaseTransaction(db, trx => withRegisteredReadSnapshot(trx, async () => {
    let begun!: () => void, finish!: () => void
    const reading = new Promise<void>(resolve => { begun = resolve }), hold = new Promise<void>(resolve => { finish = resolve })
    const beside = await readBesideSnapshot(db, trx, async sibling => { begun(); await hold; return seen(sibling) }, free)
    await reading
    const taken = beside!.take()
    finish()
    expect((await taken)!.value.snapshot).toBe((await seen(trx)).snapshot)
  }), 'repeatable read')
})
