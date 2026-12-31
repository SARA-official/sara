import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'
import {
  POINT_VISIBILITY_UNITS, readRelationDerivations, readRelationEvidence, readRelationTransitions,
} from './atomicUnitRelationLists'

const connections = vi.hoisted(() => ({ db: undefined as unknown }))
vi.mock('../connection', () => ({ resolveTenantConnection: () => connections.db }))

/** Keeps only what matters here: the mode each relation read ran under, per connection. */
function modeDatabase() {
  const reads: string[] = []
  const opened: { mode: string }[] = []
  const driver = {
    async init() {}, async destroy() {}, async releaseConnection() {},
    async beginTransaction() {}, async commitTransaction() {}, async rollbackTransaction() {},
    async acquireConnection() {
      const settings = { mode: '' }
      opened.push(settings)
      return {
        async executeQuery({ sql, parameters }: CompiledQuery) {
          await new Promise(resolve => setImmediate(resolve))
          if (sql.includes('set_config')) {
            const prior = { mode: settings.mode, ids: '', edges: '' }
            settings.mode = String(parameters[0])
            return { rows: [prior] }
          }
          const table = /from "(\w+)"/u.exec(sql)![1]
          reads.push(`${table}:${settings.mode}`)
          return { rows: [] }
        },
        async *streamQuery() {},
      }
    },
  }
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver as never,
    createIntrospector: inner => new PostgresIntrospector(inner), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  connections.db = db
  return { db, reads, opened }
}

const input = (size: number) => ({ tenantId: 'tenant', unitIds: Array.from({ length: size }, (_, i) => `unit-${i}`) })
const all = (db: Kysely<Database>, size: number) => Promise.all([
  readRelationTransitions(db, input(size)), readRelationDerivations(db, input(size)), readRelationEvidence(db, input(size)),
])
const tables = ['atomic_unit_transition', 'atomic_unit_derivation_source', 'atomic_unit_evidence']

it('leaves the transaction in its former mode after reads side by side', async () => {
  const { db, reads, opened } = modeDatabase()
  await db.transaction().execute(async trx => { await all(trx, 3) })
  expect(reads).toEqual(tables.map(table => `${table}:point`))
  expect(opened.map(settings => settings.mode)).toEqual([''])
})

it('reads outside a transaction in point mode and gives the connection back unchanged', async () => {
  const { db, reads, opened } = modeDatabase()
  await all(db, POINT_VISIBILITY_UNITS)
  expect(reads.sort()).toEqual(tables.map(table => `${table}:point`).sort())
  expect(opened.map(settings => settings.mode)).toEqual(['', '', ''])
})

it('keeps the list plan above the measured size', async () => {
  const { db, reads } = modeDatabase()
  await all(db, POINT_VISIBILITY_UNITS + 1)
  expect(reads.sort()).toEqual(tables.map(table => `${table}:`).sort())
})
