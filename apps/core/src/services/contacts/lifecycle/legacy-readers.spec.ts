import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'

const holder = vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgresql://unit:unit@127.0.0.1:5432/unit'
  return { db: null as unknown as Record<string | symbol, unknown> }
})
vi.mock('../../../config/database', () => ({
  getDatabase: () =>
    new Proxy(
      {},
      {
        get: (_target, property) => {
          const value = holder.db?.[property]
          return typeof value === 'function' ? value.bind(holder.db) : value
        },
      }
    ),
}))
vi.mock('../../logging/AuditLogService', () => ({
  auditLogService: { logMutation: vi.fn(async () => undefined) },
}))

import { ContactService } from '../../ContactService'

const tenant = '00000000-0000-4000-8000-000000000001'
const id = '00000000-0000-4000-8000-000000000101'
// The lifecycle of a Schema-V1 `contact` view row is read from its person row: not trashed, not
// merged away.
const ACTIVE =
  /exists \(select 1 from public\.contact lifecycle\s+where lifecycle\.id = "(contact|c)"\."id"[\s\S]*"lifecycle"\."deleted_at" is null[\s\S]*contact_merge_redirect merged_away/

function install(respond: (query: CompiledQuery) => unknown[] = () => []) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        return { rows: respond(query) }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used')
      },
    }) as never
  holder.db = new Kysely({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  }) as unknown as Record<string | symbol, unknown>
  return statements
}

describe('A-1 legacy contact readers read the active domain only', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('GET /api/contacts (pickers and comboboxes): list', async () => {
    const statements = install()
    await new ContactService().list(tenant)
    expect(statements).toHaveLength(1)
    expect(statements[0]!.sql).toMatch(ACTIVE)
    const match = statements[0]!.sql.match(/"contact"\."is_active" = \$(\d+)/)
    expect(match).not.toBeNull()
    expect(statements[0]!.parameters[Number(match![1]) - 1]).toBe(true)
  })

  it.each(['inactive', 'all'] as const)('supports explicit %s service reads without changing lifecycle', async (activity) => {
    const statements = install()
    await new ContactService().list(tenant, activity)
    expect(statements[0]!.sql).toMatch(ACTIVE)
    if (activity === 'all') expect(statements[0]!.sql).not.toContain('"contact"."is_active"')
    else {
      const match = statements[0]!.sql.match(/"contact"\."is_active" = \$(\d+)/)
      expect(match).not.toBeNull()
      expect(statements[0]!.parameters[Number(match![1]) - 1]).toBe(false)
    }
  })

  it('getById and the legacy detail', async () => {
    let statements = install()
    await new ContactService().getById(id)
    expect(statements[0]!.sql).toMatch(ACTIVE)

    statements = install()
    await expect(new ContactService().getContactWithDetails(id, tenant)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    expect(statements[0]!.sql).toMatch(ACTIVE)
  })

  it('lookup-by-email checks the lifecycle on the selected row and returns every normalized match', async () => {
    const primary = { contacts: { email: ' Ada@Example.Test ' } }
    const additional = { contacts: { emails: [{ address: ' ada@example.test ' }] } }
    const other = { contacts: { email: 'other@example.test' } }
    const statements = install(() => [primary, additional, other])

    await expect(new ContactService().findByEmails(tenant, [' ADA@example.test '])).resolves.toEqual([
      primary,
      additional,
    ])
    expect(statements).toHaveLength(1)
    const statement = statements[0]!
    // The database leaves out every contact that cannot hold the address. Nobody loads the whole contact book.
    expect(statement.parameters).toEqual([tenant, '%ada@example.test%'])
    expect(statement.sql).toContain('from "contact" where "tenant_id" = $1')
    expect(statement.sql).toContain('lower("contact"."contacts"::text) LIKE $2')
    expect(statement.sql).toContain('"contact"."deleted_at" is null')
    expect(statement.sql).toMatch(
      /not exists \(select 1 from public\.contact_merge_redirect merged_away\s+where merged_away\.tenant_id = "contact"\."tenant_id"\s+and merged_away\.source_id = "contact"\."id"\)/
    )
    expect(statement.sql).not.toContain('from public.contact lifecycle')
  })

  it('lookup-by-email returns an empty result without reading contacts for empty input', async () => {
    const statements = install()
    await expect(new ContactService().findByEmails(tenant, [])).resolves.toEqual([])
    expect(statements).toHaveLength(0)
  })

  it('contacts-enhanced list, enriched list, filter options and their totals', async () => {
    const statements = install((query) => (query.sql.includes('count(') ? [{ count: '0' }] : []))
    const service = new ContactService()
    await service.getPeopleList({ tenantId: tenant, search: 'Ada', formality: 'Sie' })
    await service.getTagFilterOptions({ tenantId: tenant, limit: 25 })
    const reads = statements.filter((statement) =>
      /from "?contact"? (as )?"?c"?/.test(statement.sql)
    )
    // Page and total of the list, rows and total of the tag options.
    expect(reads.length).toBe(4)
    for (const read of reads) expect(read.sql).toMatch(ACTIVE)
  })
})

describe('A-1 legacy writers refuse a trashed contact', () => {
  it('does not edit a contact in the trash through the legacy update', async () => {
    const statements = install((query) => {
      if (query.sql.includes('for update')) return [{ id, tenant_id: tenant, contacts: {} }]
      if (query.sql.includes('select deleted_at from public.contact'))
        return [{ deleted_at: new Date() }]
      return []
    })
    await expect(
      new ContactService().update(id, { first_name: 'Grace' }, tenant)
    ).rejects.toMatchObject({ code: 'CONTACT_IN_TRASH', statusCode: 409 })
    expect(statements.some((statement) => statement.sql.startsWith('update'))).toBe(false)
  })
})
