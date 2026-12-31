import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
import { TenantApiKeyService } from './TenantApiKeyService'
const TENANT = '81d0c5d3-0000-4000-8000-000000000001'
const OTHER = '81d0c5d3-0000-4000-8000-000000000002'
const KEY = 'fixture-key-a'
const SECOND_KEY = 'fixture-key-b'
const at = new Date('2026-11-07T12:00:00Z')
function fixture(status: number | null) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (!query.parameters.includes(TENANT)) return { rows: [] }
    if (query.sql.includes('inner join')) return { rows: [{ credential_id: KEY, http_status: status }] }
    if (query.sql.includes('ai_provider_attempt')) return { rows: [{ credential_id: KEY, started_at: at }] }
    return { rows: [KEY, SECOND_KEY].map(id => ({ id, tenant_id: TENANT, provider_type: 'openai',
      provider_name: 'google', is_active: true, created_at: at, key_last_four: '1234', base_url: null })) }
  }, streamQuery: async function* () { throw new Error('Unused') } }) as never
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { service: new TenantApiKeyService(db), queries }
}
describe('durable per-credential billing projection', () => {
  it('shows the persisted 402 only on its credential, including after a fresh service read', async () => {
    const { service, queries } = fixture(402)
    for (let read = 0; read < 2; read++) {
      const keys = await service.listTenantApiKeys(TENANT)
      expect(keys[0]).toMatchObject({ id: KEY, billing_status: 'blocked' })
      expect(keys[1]).toMatchObject({ id: SECOND_KEY, billing_status: null })
    }
    const query = queries.find(query => query.sql.includes('inner join'))!
    expect(query.sql).toContain('"outcome"."tenant_id" = "attempt"."tenant_id"')
    expect(query.sql).toMatch(/"attempt"\."tenant_id" = \$/)
    expect(query.parameters).toContain(TENANT)
    expect(query.parameters).toContain(KEY)
    expect(query.parameters).toContain(402)
    expect(query.parameters).toContain('succeeded')
    expect(query.parameters).toContain('provider_control_plane')
    expect(query.sql).toContain('("outcome"."http_status" =')
    expect(query.sql).toContain('or ("outcome"."terminal_status" =')
    expect(query.sql).toContain('"attempt"."protocol" !=')
    expect(query.sql).toContain('"outcome"."ended_at" desc')
  })
  it('clears only when the latest qualifying outcome is successful', async () => {
    const { service } = fixture(200)
    expect((await service.listTenantApiKeys(TENANT))[0].billing_status).toBeNull()
  })
  it('never returns another tenant’s credential or reads its outcomes', async () => {
    const { service, queries } = fixture(402)
    expect(await service.listTenantApiKeys(OTHER)).toEqual([])
    expect(queries).toHaveLength(1)
    expect(queries[0].parameters).toContain(OTHER)
  })
})
