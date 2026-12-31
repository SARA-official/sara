import {
  DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery, type DatabaseConnection, type Driver, type QueryResult,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'

import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { readOncePerSnapshot, readSnapshotPart, snapshotReadKey, withRegisteredReadSnapshot } from './snapshotReadOnce'

const actor = { tenantId: '00000000-0000-4000-8000-000000000001', userId: '00000000-0000-4000-8000-000000000002' }
const key = (inputs: Record<string, unknown>) => snapshotReadKey('readSubject', inputs)

/** A connection that records statements and fails those the test names, like an aborted transaction. */
function recordingDatabase(failing: (sql: string, aborted: boolean) => boolean) {
  const statements: string[] = []
  let aborted = false
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      statements.push(query.sql)
      if (/^rollback to savepoint/i.test(query.sql)) { aborted = false; return { rows: [] } }
      if (aborted || failing(query.sql, aborted)) {
        const code = aborted ? '25P02' : 'XX000'
        aborted = true
        throw Object.assign(new Error('statement failed'), { code })
      }
      return { rows: [] }
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() { throw new Error('not used') },
  }
  const driver: Driver = Object.assign(new DummyDriver(), { acquireConnection: async () => connection })
  const db = new Kysely<any>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: database => new PostgresIntrospector(database), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  return { db, statements }
}

describe('readOncePerSnapshot', () => {
  it('reads one key once in a registered snapshot and gives every caller the same value', async () => {
    const trx = {}
    const read = vi.fn(async () => ({ id: 'subject' }))
    const [first, second] = await runWithDatabaseTenantContext(actor, () => withRegisteredReadSnapshot(trx, () => Promise.all([
      readOncePerSnapshot(trx, key({ tenantId: actor.tenantId, userId: actor.userId, objectRefId: 's1' }), read),
      readOncePerSnapshot(trx, key({ objectRefId: 's1', userId: actor.userId, tenantId: actor.tenantId }), read),
    ])))
    expect(read).toHaveBeenCalledTimes(1)
    expect(second).toBe(first)
  })

  it('reads separately for another tenant, user, subject, label set or database authority', async () => {
    const trx = {}
    const read = vi.fn(async () => 'value')
    const base = { tenantId: actor.tenantId, userId: actor.userId, objectRefId: 's1', labelKeys: ['chat.stable_constraint'] }
    await withRegisteredReadSnapshot(trx, async () => {
      await runWithDatabaseTenantContext(actor, async () => {
        for (const inputs of [base, { ...base, tenantId: 't2' }, { ...base, userId: 'u2' }, { ...base, objectRefId: 's2' },
          { ...base, labelKeys: ['chat.source_fact'] }]) await readOncePerSnapshot(trx, key(inputs), read)
      })
      await runWithDatabaseTenantContext({ ...actor, userId: 'u2' }, () => readOncePerSnapshot(trx, key(base), read))
    })
    expect(read).toHaveBeenCalledTimes(6)
  })

  it('hands a thrown rejection to every waiting caller and lets a later caller read itself', async () => {
    const trx = {}
    const denied = new Error('PREFERENCE_WORKSPACE_ACCESS_DENIED')
    const read = vi.fn(async () => { throw denied })
    await withRegisteredReadSnapshot(trx, async () => {
      const results = await Promise.allSettled([readOncePerSnapshot(trx, 'authorize', read), readOncePerSnapshot(trx, 'authorize', read)])
      expect(results).toEqual([{ status: 'rejected', reason: denied }, { status: 'rejected', reason: denied }])
      expect(read).toHaveBeenCalledTimes(1)
      await expect(readOncePerSnapshot(trx, 'authorize', read)).rejects.toBe(denied)
    })
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('reads fresh on an unregistered connection and after the snapshot ended', async () => {
    const trx = {}
    const read = vi.fn(async () => 'value')
    await readOncePerSnapshot(trx, 'route', read)
    await readOncePerSnapshot(trx, 'route', read)
    await withRegisteredReadSnapshot(trx, () => readOncePerSnapshot(trx, 'route', read))
    await readOncePerSnapshot(trx, 'route', read)
    await readOncePerSnapshot(undefined, 'route', read)
    expect(read).toHaveBeenCalledTimes(5)
  })
})

describe('readSnapshotPart', () => {
  it('rolls an SQL error back to that part savepoint only; the other parts still answer', async () => {
    const { db, statements } = recordingDatabase(sql => sql.includes('working_note'))
    const results = await withRegisteredReadSnapshot(db, () => Promise.allSettled([
      readSnapshotPart(db, trx => trx.selectFrom('preference').selectAll().execute()),
      readSnapshotPart(db, trx => trx.selectFrom('working_note').selectAll().execute()),
      readSnapshotPart(db, trx => trx.selectFrom('rule').selectAll().execute()),
    ]))
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected', 'fulfilled'])
    expect(statements).toEqual([
      'savepoint chat_memory_part', 'select * from "preference"', 'release savepoint chat_memory_part',
      'savepoint chat_memory_part', 'select * from "working_note"',
      'rollback to savepoint chat_memory_part; release savepoint chat_memory_part',
      'savepoint chat_memory_part', 'select * from "rule"', 'release savepoint chat_memory_part',
    ])
  })

  it('also restores the snapshot when a part swallowed its own SQL error', async () => {
    const { db, statements } = recordingDatabase(sql => sql.includes('working_note'))
    const [notes, rules] = await withRegisteredReadSnapshot(db, () => Promise.all([
      readSnapshotPart(db, trx => trx.selectFrom('working_note').selectAll().execute()
        .catch(() => ({ status: 'rejected', reason: 'WORKING_NOTE_CONTEXT_UNAVAILABLE' }))),
      readSnapshotPart(db, trx => trx.selectFrom('rule').selectAll().execute()),
    ]))
    expect(notes).toEqual({ status: 'rejected', reason: 'WORKING_NOTE_CONTEXT_UNAVAILABLE' })
    expect(rules).toEqual([])
    expect(statements.slice(2)).toEqual(['release savepoint chat_memory_part',
      'rollback to savepoint chat_memory_part; release savepoint chat_memory_part',
      'savepoint chat_memory_part', 'select * from "rule"', 'release savepoint chat_memory_part'])
  })

  it('runs directly without a savepoint on an unregistered connection', async () => {
    const { db, statements } = recordingDatabase(() => false)
    await readSnapshotPart(db, trx => trx.selectFrom('rule').selectAll().execute())
    expect(statements).toEqual(['select * from "rule"'])
  })
})
