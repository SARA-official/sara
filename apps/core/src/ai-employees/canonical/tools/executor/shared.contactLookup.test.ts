import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'
import { describe, expect, it } from 'vitest'
import type { Db } from './shared'
import { loadContactBySelector } from './shared'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const CONTACT_ID = '22222222-2222-4222-8222-222222222222'

const contact = {
  id: CONTACT_ID,
  first_name: 'Ada',
  last_name: 'Lovelace',
  nickname: null,
  record_version: 9,
  contacts: { email: 'ada@example.test', phone: '+43 1 234' },
  company_name: 'Stale legacy employer',
  companies: [
    { id: 'primary-company', company_link_id: 'primary-link', name: 'Analytical Engines Ltd', is_primary: true },
    ...Array.from({ length: 10 }, (_, i) => ({
      id: `other-${i}`,
      name: `Additional ${i}`,
      is_primary: false,
    })),
  ],
}

function capturingDb(respond: (query: CompiledQuery) => unknown[]) {
  const statements: CompiledQuery[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      statements.push(query)
      return { rows: respond(query) as R[] }
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('streaming is not used by contact lookup')
    },
  }
  const driver: Driver = {
    async init() {},
    async acquireConnection() {
      return connection
    },
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async destroy() {},
  }
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (database) => new PostgresIntrospector(database),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db: db as Db, statements }
}

describe('exact CRM contact lookup version token', () => {
  it('returns the selected tenant contact record_version for a later OCC update', async () => {
    const { db, statements } = capturingDb(() => [contact])

    const result = await loadContactBySelector(db, TENANT_ID, {
      selector_type: 'contact_id',
      contact_id: CONTACT_ID,
    })

    expect(result).toEqual({
      ok: true,
      value: {
        id: CONTACT_ID,
        record_version: 9,
        first_name: 'Ada',
        last_name: 'Lovelace',
        nickname: null,
        emails: ['ada@example.test'],
        phone: '+43 1 234',
        company_id: 'primary-company',
        company_name: 'Analytical Engines Ltd',
        primary_company: contact.companies[0],
        companies: contact.companies,
      },
    })
    expect(result.ok && result.value.companies).toHaveLength(11)
    expect(result.ok && result.value.companies[0]?.company_link_id).toBe('primary-link')
    expect(statements[0]?.sql).toContain("'company_link_id', cc.id")
    expect(JSON.stringify(result)).not.toContain('Stale legacy employer')
    expect(statements[0]?.sql).toContain('cc.is_current = true')
    expect(statements[0]?.sql).toContain('c.tenant_id = cc.tenant_id')
    expect(statements[0]?.sql).not.toContain('left join')
    expect(statements).toHaveLength(1)
    expect(statements[0]?.sql).toContain('"p"."record_version"')
    expect(statements[0]?.parameters).toEqual([TENANT_ID, CONTACT_ID, 3])
  })

  it('also returns record_version through the exact-name fallback lookup', async () => {
    const { db, statements } = capturingDb((query) =>
      query.sql.toLowerCase().includes('ilike') ? [contact] : []
    )

    const result = await loadContactBySelector(db, TENANT_ID, {
      selector_type: 'name',
      first_name: 'Ada',
      last_name: 'Lovelace',
    })

    expect(result.ok && result.value.record_version).toBe(9)
    expect(result.ok && result.value.companies).toHaveLength(11)
    expect(statements.every((query) => !query.sql.includes('left join'))).toBe(true)
    expect(statements).toHaveLength(2)
    expect(statements.every((query) => query.sql.includes('"p"."record_version"'))).toBe(true)
    expect(statements.every((query) => query.parameters.includes(TENANT_ID))).toBe(true)
  })
  it('preserves real ambiguity between distinct contact candidates', async () => {
    const { db } = capturingDb(() => [
      contact,
      { ...contact, id: '33333333-3333-4333-8333-333333333333' },
    ])
    const result = await loadContactBySelector(db, TENANT_ID, {
      selector_type: 'name',
      first_name: 'Ada',
      last_name: 'Lovelace',
    })
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('AMBIGUOUS_MATCH')
  })
  it('does not invent a primary company when all current affiliations are additional', async () => {
    const { db } = capturingDb(() => [{ ...contact, companies: contact.companies.slice(1) }])
    const result = await loadContactBySelector(db, TENANT_ID, {
      selector_type: 'contact_id',
      contact_id: CONTACT_ID,
    })
    expect(result.ok && result.value.company_name).toBeNull()
    expect(result.ok && result.value.primary_company).toBeNull()
    expect(result.ok && result.value.companies).toHaveLength(10)
  })
})
