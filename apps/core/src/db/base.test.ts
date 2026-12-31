import { afterEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector,
  PostgresQueryCompiler, type CompiledQuery, type Transaction } from 'kysely'

import type { Database } from '../config/database'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { defineColumns, tenantDelete, tenantSelect, tenantUpdate, withTenantTransaction } from './base'
import { resolvePlatformConnection, resolveTenantConnection } from './connection'
import { jsonColumn } from './json'
import { keysetPage } from './paging'

const pools = vi.hoisted(() => ({ tenant: vi.fn(), platform: vi.fn() }))
vi.mock('../config/database-runtime', () => ({ getDatabase: pools.tenant }))
vi.mock('../config/platform-admin-pool', () => ({ getPlatformAdminDatabase: pools.platform }))

function recordingDatabase(execute: (query: CompiledQuery) => unknown[] = () => []) {
  const statements: CompiledQuery[] = []
  const transactionEvents: string[] = []
  const driver = new DummyDriver()
  driver.beginTransaction = async () => { transactionEvents.push('begin') }
  driver.commitTransaction = async () => { transactionEvents.push('commit') }
  driver.rollbackTransaction = async () => { transactionEvents.push('rollback') }
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      statements.push(query)
      return { rows: execute(query) }
    },
    streamQuery: async function* () { throw new Error('Not used') },
  }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  pools.tenant.mockReturnValue(db)
  return { db, statements, transactionEvents }
}

afterEach(() => vi.clearAllMocks())

describe('repository foundation (22.4 S1)', () => {
  it('puts tenant scope first for reads, updates and deletes and reuses the transaction', () => {
    const { db } = recordingDatabase()
    const scope = { tenantId: 'tenant-a' }
    const queries = [
      tenantSelect(scope, 'agent_session').select('id').where('id', '=', 'session-a'),
      tenantUpdate(scope, 'agent_session').set({ status: 'TEST' }).where('id', '=', 'session-a'),
      tenantDelete(scope, 'agent_session').where('id', '=', 'session-a'),
    ].map(query => query.compile())
    for (const query of queries) {
      // SET parameters precede WHERE parameters in UPDATE; the tenant is the
      // first predicate, not necessarily parameter $1 after a SET clause.
      expect(query.sql).toMatch(/where "agent_session"\."tenant_id" = \$\d+ and "id" = \$\d+/u)
      expect(query.parameters.slice(-2)).toEqual(['tenant-a', 'session-a'])
    }
    pools.tenant.mockClear()
    const trx = db as Transaction<Database>
    tenantSelect({ tenantId: 'tenant-a', trx }, 'agent_session').select('id').compile()
    expect(pools.tenant).not.toHaveBeenCalled()
    expect(() => tenantSelect({ tenantId: '' }, 'agent_session')).toThrow('tenant ID')
  })

  it('sets transaction context for the callback and restores the caller on success and failure', async () => {
    const { db, transactionEvents } = recordingDatabase()
    await runWithDatabaseTenantContext({ tenantId: 'tenant-a', userId: 'user-a', isPlatformAdmin: true }, async () => {
      await withTenantTransaction('tenant-a', async scope => {
        expect(scope.trx?.isTransaction).toBe(true)
        expect(getDatabaseTenantContext()).toMatchObject({ tenantId: 'tenant-a', userId: 'user-a', isPlatformAdmin: false })
        await tenantSelect(scope, 'agent_session').select('id').execute()
      })
      const failure = new Error('Callback failure')
      await expect(withTenantTransaction('tenant-a', async () => { throw failure })).rejects.toBe(failure)
      expect(getDatabaseTenantContext()?.isPlatformAdmin).toBe(true)
    })
    expect(transactionEvents).toEqual(['begin', 'commit', 'begin', 'rollback'])
    pools.platform.mockReturnValue({ db, mode: 'role' })
    expect(resolvePlatformConnection()).toBe(db)
    expect(() => resolveTenantConnection('   ')).toThrow('tenant ID')
  })

  it('returns three complete pages without gaps or duplicates, with an explicit end', async () => {
    const fixtures = Array.from({ length: 7 }, (_, index) => ({ id: String(index + 1).padStart(4, '0'), tenant_id: 'tenant-a' }))
    fixtures.push({ id: '0002', tenant_id: 'tenant-b' })
    const { statements } = recordingDatabase(query => {
      const [tenant, ...rest] = query.parameters
      const boundary = rest.length === 2 ? rest[0] as string : null
      const limit = rest.at(-1) as number
      return fixtures.filter(row => row.tenant_id === tenant && (boundary === null || row.id > boundary))
        .sort((a, b) => a.id.localeCompare(b.id)).slice(0, limit)
        .map(row => ({ id: row.id, __sara_keyset_cursor: JSON.stringify([row.id]) }))
    })
    const query = tenantSelect({ tenantId: 'tenant-a' }, 'agent_session').select('id')
    const first = await keysetPage({ query, key: 'id', size: 3 })
    const second = await keysetPage({ query, key: 'id', after: first.next, size: 3 })
    const third = await keysetPage({ query, key: 'id', after: second.next, size: 3 })
    expect([first.rows.length, second.rows.length, third.rows.length]).toEqual([3, 3, 1])
    expect(first.next).toEqual(expect.any(String))
    expect(second.next).toEqual(expect.any(String))
    expect(third.next).toBeNull()
    const ids = [...first.rows, ...second.rows, ...third.rows].map(row => row.id)
    expect(ids).toEqual(['0001', '0002', '0003', '0004', '0005', '0006', '0007'])
    expect(new Set(ids).size).toBe(7)
    expect(statements).toHaveLength(3)
    expect(statements[1]?.parameters).toEqual(['tenant-a', '0003', 4])
    expect(statements.every(statement => !statement.sql.includes('offset'))).toBe(true)
  })

  it('keeps exact key text, compiles composite nullable keys, and rejects malformed continuations', async () => {
    const exact = '9007199254740993'
    recordingDatabase(() => [
      { id: exact, __sara_keyset_cursor: JSON.stringify([exact]) },
      { id: '9007199254740994', __sara_keyset_cursor: '["9007199254740994"]' },
    ])
    const query = tenantSelect({ tenantId: 'tenant-a' }, 'agent_session').select(['id', 'created_at'])
    const page = await keysetPage({ query, key: 'id', size: 1 })
    expect(JSON.parse(Buffer.from(page.next!, 'base64url').toString()).values).toEqual([exact])
    await expect(keysetPage({ query, key: 'created_at', after: page.next })).rejects.toThrow('continuation')
    await expect(keysetPage({ query, key: 'id', after: 'invalid!' })).rejects.toThrow('continuation')
    await expect(keysetPage({ query, key: 'id', size: 501 })).rejects.toThrow('Page size')
    const { statements } = recordingDatabase()
    const cursor = Buffer.from(JSON.stringify({ v: 1, key: [['created_at', 'desc'], ['id', 'asc']],
      values: [null, exact] })).toString('base64url')
    await keysetPage({ query: tenantSelect({ tenantId: 'tenant-a' }, 'agent_session').select(['id', 'created_at']),
      key: [{ column: 'created_at', direction: 'desc' }, 'id'], after: cursor })
    expect(statements[0]?.sql).toContain('"created_at" is not distinct from')
    expect(statements[0]?.sql).toContain('"created_at" desc nulls last, "id" asc nulls last')
  })

  it('drops only the IS NULL continuation branch for a notNull key and pages the same rows', async () => {
    const fixtures = Array.from({ length: 7 }, (_, index) => String(index + 1).padStart(4, '0'))
    const walk = async (key: 'id' | { column: 'id'; notNull: true }) => {
      const { statements } = recordingDatabase(query => {
        const boundary = query.parameters.length === 3 ? query.parameters[1] as string : null
        return fixtures.filter(id => boundary === null || id > boundary)
          .slice(0, query.parameters.at(-1) as number)
          .map(id => ({ id, __sara_keyset_cursor: JSON.stringify([id]) }))
      })
      const query = tenantSelect({ tenantId: 'tenant-a' }, 'agent_session').select('id')
      const ids: string[] = []
      const cursors: string[] = []
      let after: string | null = null
      do {
        const page: { rows: { id: string }[]; next: string | null } = await keysetPage({ query, key, after, size: 3 })
        ids.push(...page.rows.map(row => row.id))
        after = page.next
        if (after) cursors.push(after)
      } while (after)
      return { ids, cursors, sql: statements.map(statement => statement.sql) }
    }
    const plain = await walk('id')
    const notNull = await walk({ column: 'id', notNull: true })
    expect(plain.sql[1]).toContain('("id" > $2 or "id" is null)')
    expect(notNull.sql[1]).toContain('"id" > $2')
    expect(notNull.sql.join()).not.toContain('is null')
    expect(notNull.sql[1]).toContain('order by "id" asc nulls last')
    expect(notNull.ids).toEqual(fixtures)
    expect(notNull.ids).toEqual(plain.ids)
    expect(notNull.cursors).toEqual(plain.cursors)
  })

  it('rejects measured wide list columns immediately while allowing them in details', () => {
    expect(() => defineColumns('email_message', { list: ['id', 'body_html'], detail: ['id'] })).toThrow('Wide list column rejected')
    const columns = defineColumns('email_message', { list: ['id', 'tenant_id'], detail: ['id', 'body_html'] })
    expect(columns.detail).toContain('body_html')
    expect(Object.isFrozen(columns.list)).toBe(true)
  })

  it('validates JSON before handing a value to a write', () => {
    const write = jsonColumn((value: unknown): value is { code: string } =>
      typeof value === 'object' && value !== null && 'code' in value && typeof value.code === 'string')
    const value = { code: 'TEST' }
    expect(write(value)).toBe(value)
    expect(() => write({ code: 42 })).toThrow('Invalid JSON column value')
  })
})
