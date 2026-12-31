import { describe, expect, it } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { emailIndexSources } from './EmailIndexSource'

const db = new Kysely<unknown>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (k) => new PostgresIntrospector(k),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
})
const scope = { tenantId: '00000000-0000-4000-8000-000000000011', userId: '00000000-0000-4000-8000-000000000012' }
const id = (n: number) => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`
const compile = (ids?: string[]) => emailIndexSources(scope, new Date('2026-11-01T00:00:00Z'), { ids }).compile(db).sql

describe('emailIndexSources known_addresses materialization', () => {
  it('lets PostgreSQL push the sender condition down for exactly one id', () => {
    const sql = compile([id(1)])
    expect(sql).toContain('known_addresses AS NOT MATERIALIZED')
    expect(sql).not.toContain('known_addresses AS MATERIALIZED')
  })
  it('keeps AS MATERIALIZED for several ids and for no id', () => {
    for (const sql of [compile([id(1), id(2)]), compile()]) {
      expect(sql).toContain('known_addresses AS MATERIALIZED')
      expect(sql).not.toContain('NOT MATERIALIZED')
    }
  })
})
