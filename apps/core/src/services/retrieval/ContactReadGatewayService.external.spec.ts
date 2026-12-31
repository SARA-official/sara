import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'
vi.mock('../../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('../read-adapters/ContactRelationshipReadGateway', () => ({
  readContactRelationships: vi.fn(),
}))
import {
  ContactReadGatewayService,
  isExternalContactSourceCursor,
} from './ContactReadGatewayService'
const tenant = '00000000-0000-4000-8000-000000000001',
  user = '00000000-0000-4000-8000-000000000002'
const source1 = '00000000-0000-4000-8000-000000000011',
  source2 = '00000000-0000-4000-8000-000000000012'
function row(id = source1, overrides: Record<string, unknown> = {}) {
  return {
    id,
    display_name: 'Lina Beispiel',
    given_name: 'Lina',
    family_name: 'Beispiel',
    emails: [{ value: 'lina@example.test' }],
    phones: [{ value: '+43 123' }],
    org_name: 'Example',
    source_provider: 'google',
    source_account_id: '00000000-0000-4000-8000-000000000003',
    source_etag: 'etag-1',
    ingested_at: new Date('2026-11-09T17:00:00Z'),
    linked_person_ids: [],
    ...overrides,
  }
}
function database(rows: ReturnType<typeof row>[], withheld = 0) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        if (query.sql.includes('policy_withheld_count'))
          return { rows: [{ policy_withheld_count: String(withheld) }] }
        if (query.sql.includes('SELECT e.id')) return { rows }
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('not used')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries }
}
beforeEach(() => {
  vi.clearAllMocks()
})
describe('canonical actor-owned external contact source fallback', () => {
  it('returns curated Google source metadata with real source refs, never fabricated CRM identities', async () => {
    const { db, queries } = database([row(source1, { raw: { private: 'never deliver raw' } })])
    const result = await new ContactReadGatewayService(db).externalSources({
      tenantId: tenant,
      userId: user,
      name: 'Lina Beispiel',
      crmNegativeClaimsAllowed: true,
    })
    expect(result.records).toHaveLength(1)
    expect(result.records[0]).toMatchObject({
      ref: `external_contact:${source1}`,
      crm_contact: false,
      record_type: 'external_contact',
      emails: ['lina@example.test'],
      phones: ['+43 123'],
      linked_person_refs: [],
    })
    expect(JSON.stringify(result.records)).not.toContain('never deliver raw')
    const read = queries.find((query) => query.sql.includes('SELECT e.id'))!
    expect(read.sql).toContain('e.tenant_id =')
    expect(read.sql).toContain('e.user_id =')
    expect(read.sql).toContain('account.user_id = e.user_id')
    expect(read.sql).toContain('account.provider = e.source_provider')
    expect(read.sql).toContain("account.status = 'active'")
    expect(read.sql).not.toContain("account.enabled_products")
    expect(read.sql).toContain('blocked.no_ai_usage')
    expect(read.sql).toContain('account.deleted_at IS NULL')
    expect(read.sql).toContain('e.deleted_at IS NULL')
    expect(read.sql).toContain('source_link.unlinked_at IS NULL')
    expect(read.parameters).toContain(tenant)
    expect(read.parameters).toContain(user)
    expect(queries.some((query) => /^insert|^update|^delete/iu.test(query.sql))).toBe(false)
  })
  it('matches whole name words only and exact normalized recorded emails, not email fragments or substrings', async () => {
    const { db } = database([
      row(),
      row(source2, {
        display_name: 'Lina Beispielmann',
        family_name: 'Beispielmann',
        emails: [{ value: 'other@example.test' }],
      }),
    ])
    const gateway = new ContactReadGatewayService(db)
    expect(
      (
        await gateway.externalSources({ tenantId: tenant, userId: user, name: 'Beispiel' })
      ).records.map((record) => record.ref)
    ).toEqual([`external_contact:${source1}`])
    expect(
      (
        await gateway.externalSources({
          tenantId: tenant,
          userId: user,
          email: ' LINA@EXAMPLE.TEST ',
        })
      ).records.map((record) => record.ref)
    ).toEqual([`external_contact:${source1}`])
    await expect(
      gateway.externalSources({ tenantId: tenant, userId: user, email: 'lina' })
    ).rejects.toThrow()
  })
  it('pages all matches through a separate actor/query-bound opaque contact cursor', async () => {
    const { db } = database([row(), row(source2)])
    const gateway = new ContactReadGatewayService(db)
    const first = await gateway.externalSources({
      tenantId: tenant,
      userId: user,
      name: 'Lina',
      count: 1,
    })
    const cursor = first.continuation.token!
    expect(first.coverage.has_more).toBe(true)
    expect(
      isExternalContactSourceCursor({ tenantId: tenant, userId: user, name: 'Lina', cursor })
    ).toBe(true)
    const second = await gateway.externalSources({
      tenantId: tenant,
      userId: user,
      name: 'Lina',
      count: 1,
      cursor,
    })
    expect(second.records.map((record) => record.ref)).toEqual([`external_contact:${source2}`])
    expect(second.continuation.token).toBeNull()
    expect(second.coverage.negative_claims_allowed).toBe(false)
    await expect(
      gateway.externalSources({
        tenantId: tenant,
        userId: '00000000-0000-4000-8000-000000000099',
        name: 'Lina',
        cursor,
      })
    ).rejects.toThrow()
    await expect(
      gateway.externalSources({ tenantId: tenant, userId: user, name: 'Another', cursor })
    ).rejects.toThrow()
    await expect(
      gateway.externalSources({
        tenantId: tenant,
        userId: user,
        email: 'lina@example.test',
        cursor,
      })
    ).rejects.toThrow()
  })
  it('groups only maintained source links, retaining every source and all different phone/email values', async () => {
    const person = '00000000-0000-4000-8000-000000000100'
    const { db } = database([
      row(source1, { linked_person_ids: [person] }),
      row(source2, {
        linked_person_ids: [person],
        emails: [{ value: 'second@example.test' }],
        phones: [{ value: '+43 456' }],
      }),
    ])
    const result = await new ContactReadGatewayService(db).externalSources({
      tenantId: tenant,
      userId: user,
      name: 'Beispiel',
      count: 1,
    })
    expect(result.records).toHaveLength(1)
    expect(result.records[0]!.linked_person_refs).toEqual([`person:${person}`])
    expect(result.records[0]!.source_records.map((source) => source.ref)).toEqual([
      `external_contact:${source1}`,
      `external_contact:${source2}`,
    ])
    expect(result.records[0]!.phones).toEqual(['+43 123', '+43 456'])
    expect(result.records[0]!.emails).toEqual(['lina@example.test', 'second@example.test'])
    expect(result.continuation.token).toBeNull()
  })
  it('does not merge unlinked people by the same name or address', async () => {
    const { db } = database([row(), row(source2)])
    expect(
      (
        await new ContactReadGatewayService(db).externalSources({
          tenantId: tenant,
          userId: user,
          name: 'Beispiel',
        })
      ).records
    ).toHaveLength(2)
  })
  it('forbids absence when source policy withholds data or the CRM search has no complete negative proof', async () => {
    const blocked = database([], 1)
    const denied = await new ContactReadGatewayService(blocked.db).externalSources({
      tenantId: tenant,
      userId: user,
      name: 'Beispiel',
      crmNegativeClaimsAllowed: true,
    })
    expect(denied.coverage.negative_claims_allowed).toBe(false)
    expect(denied.limitations.some((value) => value.includes('unavailable or exclude AI'))).toBe(
      true
    )
    const readable = database([])
    const gateway = new ContactReadGatewayService(readable.db)
    expect(
      (await gateway.externalSources({ tenantId: tenant, userId: user, name: 'Beispiel' })).coverage
        .negative_claims_allowed
    ).toBe(false)
    expect(
      (
        await gateway.externalSources({
          tenantId: tenant,
          userId: user,
          name: 'Beispiel',
          crmNegativeClaimsAllowed: true,
        })
      ).coverage.negative_claims_allowed
    ).toBe(true)
    expect(
      (
        await gateway.externalSources({
          tenantId: tenant,
          userId: '',
          name: 'Beispiel',
          crmNegativeClaimsAllowed: true,
        })
      ).coverage
    ).toMatchObject({ predicate_exhausted: false, negative_claims_allowed: false })
  })
})
