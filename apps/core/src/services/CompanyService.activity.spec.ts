import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'

const state = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('../config/database', () => ({ getDatabase: () => state.db }))
vi.mock('./logging/AuditLogService', () => ({ auditLogService: {} }))
vi.mock('./KnowledgeJobService', () => ({ getKnowledgeJobService: vi.fn() }))
vi.mock('./prepared-metadata', () => ({ preparedObjectRegistrationService: {} }))

import { CompanyService, type CompanyActivity } from './CompanyService'

const tenant = '00000000-0000-4000-8000-000000000001'
const user = '00000000-0000-4000-8000-000000000002'

function captureQueries() {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('not used')
      },
    }) as never
  state.db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return statements
}

function expectActivity(query: CompiledQuery, activity: CompanyActivity) {
  expect(query.sql).toMatch(/"tenant_id" = \$\d+/)
  expect(query.parameters).toContain(tenant)
  expect(query.sql).toContain('"deleted_at" is null')
  if (activity === 'all') {
    expect(query.sql).not.toContain('"is_active" =')
  } else {
    const match = query.sql.match(/"is_active" = \$(\d+)/)
    expect(match).not.toBeNull()
    expect(query.parameters[Number(match![1]) - 1]).toBe(activity === 'active')
  }
}

describe('company activity reads', () => {
  const service = new CompanyService()

  it('keeps inactive companies available to identity and relation callers by default', async () => {
    const statements = captureQueries()
    await service.list(tenant)
    expectActivity(statements[0]!, 'all')
  })

  it.each<CompanyActivity>(['active', 'inactive', 'all'])(
    'supports an explicit %s activity filter on the unpaged list',
    async (activity) => {
      const statements = captureQueries()
      await service.list(tenant, activity)
      expectActivity(statements[0]!, activity)
    }
  )

  it.each<CompanyActivity | undefined>([undefined, 'active', 'inactive', 'all'])(
    'uses the same %s activity predicate for paged items and their total',
    async (activity) => {
      const statements = captureQueries()
      await service.listPage(tenant, 2, 25, user, undefined, [], false, false, activity)
      expect(statements).toHaveLength(2)
      expect(statements.some((query) => query.sql.includes('count(*)'))).toBe(true)
      expect(statements.some((query) => query.sql.includes('limit'))).toBe(true)
      for (const query of statements) expectActivity(query, activity ?? 'active')
    }
  )
})
