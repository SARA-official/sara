import Fastify, { type FastifyRequest } from 'fastify'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { expect, it, vi } from 'vitest'
import type { Database } from '../config/database'
import { companyRoutes } from './companies'

const state = vi.hoisted(() => ({ db: null as unknown }))
const tenant = '00000000-0000-4000-8000-000000000001'
const foreignTenant = '00000000-0000-4000-8000-000000000002'
const principal = '00000000-0000-4000-8000-000000000003'
const activeId = '00000000-0000-4000-8000-000000000004'

vi.mock('../config/database', () => ({ getDatabase: () => state.db }))
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest) => {
    request.tenantId = tenant
    request.user = { id: principal } as FastifyRequest['user']
  },
}))
vi.mock('../services/logging/AuditLogService', () => ({ auditLogService: {} }))
vi.mock('../services/KnowledgeJobService', () => ({ getKnowledgeJobService: vi.fn() }))
vi.mock('../services/prepared-metadata', () => ({ preparedObjectRegistrationService: {} }))
vi.mock('../services/NoteService', () => ({ noteService: {} }))
vi.mock('../services/AssetService', () => ({ assetService: {} }))
vi.mock('../services/CompanyProfileService', () => ({
  companyProfileService: { getListPrimaryAddressLocalityProjection: async () => [] },
}))
vi.mock('../services/TaskReadModelService', () => ({
  taskReadModelService: { getCompanyOpenTaskProjection: async () => [] },
}))
vi.mock('../services/contacts/read/list/ContactListReadService', () => ({
  ContactListReadService: class {},
}))
vi.mock('../services/contacts/relations/ContactRelationshipsReadService', () => ({}))
vi.mock('../services/contacts/preferences/service', () => ({
  ContactPreferenceService: class {},
}))

const rows = [
  { id: activeId, tenant_id: tenant, industry: 'Services', is_active: true, deleted_at: null },
  { tenant_id: tenant, industry: 'Services', is_active: false, deleted_at: null },
  { tenant_id: tenant, industry: 'Services', is_active: true, deleted_at: new Date() },
  { tenant_id: foreignTenant, industry: 'Services', is_active: true, deleted_at: null },
  { tenant_id: foreignTenant, industry: 'Foreign industry', is_active: true, deleted_at: null },
]

function boundValue(query: CompiledQuery, expression: RegExp): unknown {
  const match = expression.exec(query.sql)
  expect(match).not.toBeNull()
  return query.parameters[Number(match![1]) - 1]
}

function listFixture() {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      if (!query.sql.includes('from "company"')) return { rows: [] }
      statements.push(query)
      const tenantId = boundValue(query, /"company"\."tenant_id" = \$(\d+)/)
      const isActive = boundValue(query, /"company"\."is_active" = \$(\d+)/)
      const industries = boundValue(query, /company\.industry, ''\) = any\(\$(\d+)::text\[\]/)
      expect(query.sql).toContain('"company"."deleted_at" is null')
      const matches = rows.filter(
        (row) =>
          row.tenant_id === tenantId &&
          row.is_active === isActive &&
          row.deleted_at === null &&
          (industries as string[]).includes(row.industry)
      )
      return {
        rows: query.sql.includes('count(*)')
          ? [{ total: matches.length }]
          : matches.map((row) => ({
              ...row,
              name: 'Active company',
              is_favourite: false,
              favourite_version: 0,
            })),
      }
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

it('filters and counts active companies only in the authenticated tenant', async () => {
  const statements = listFixture()
  const app = Fastify()
  try {
    await app.register(companyRoutes, { prefix: '/api/companies' })
    const response = await app.inject({
      method: 'GET',
      url: `/api/companies?projection=list&industry=Services&industry=Other&tenant_id=${foreignTenant}`,
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      items: [{ id: activeId, tenant_id: tenant }],
      page_info: { total: 1 },
    })

    const foreign = await app.inject({
      method: 'GET',
      url: `/api/companies?projection=list&industry=Foreign%20industry&tenant_id=${foreignTenant}`,
    })
    expect(foreign.statusCode).toBe(200)
    expect(foreign.json()).toMatchObject({ items: [], page_info: { total: 0 } })
    expect(statements).toHaveLength(4)
    expect(statements.every((statement) => !statement.parameters.includes(foreignTenant))).toBe(true)
  } finally {
    await app.close()
  }
})
