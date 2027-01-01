import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { afterAll, describe, expect, it } from 'vitest'
import type { Database } from '../../config/database'
import { createTestDb } from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { KyselyAtomicUnitPersistenceAdapter } from './AtomicUnitStore'

describe('the limits of a nested atomic unit write', () => {
  const db = createTestDb()
  afterAll(() => db.destroy())

  const limits = async (trx: Kysely<Database>) => (await sql<{ lock: string; statement: string }>`
    SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement
  `.execute(trx)).rows[0]
  const own = { lock: '7s', statement: '9s' }
  const unit = { lock: '250ms', statement: '1500ms' }

  it('hold inside the write and leave the caller its own values', async () => {
    const tenantId = randomUUID()
    await runWithDatabaseTenantContext({ tenantId }, () => db.transaction().execute(async trx => {
      await sql`SET LOCAL lock_timeout = '7s'`.execute(trx)
      await sql`SET LOCAL statement_timeout = '9s'`.execute(trx)
      const store = new KyselyAtomicUnitPersistenceAdapter(trx, {
        readSourcePolicy: async () => undefined, readOriginFence: async () => undefined,
      })

      await store.transaction(async () => { expect(await limits(trx)).toEqual(unit) })
      expect(await limits(trx)).toEqual(own)

      await expect(store.transaction(async () => { throw new Error('refused') })).rejects.toThrow('refused')
      expect(await limits(trx)).toEqual(own)

      // A database error: the original reaches the caller, and the rollback to its savepoint restores.
      await sql`SAVEPOINT caller`.execute(trx)
      await expect(store.transaction(async () => { await sql`SELECT 1/0`.execute(trx) }))
        .rejects.toMatchObject({ code: '22012' })
      await sql`ROLLBACK TO SAVEPOINT caller`.execute(trx)
      expect(await limits(trx)).toEqual(own)
    }))
  })
})
