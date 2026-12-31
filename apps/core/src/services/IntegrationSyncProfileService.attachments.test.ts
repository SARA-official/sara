import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'
const state = vi.hoisted(() => ({ db: null as any }))
vi.mock('../config/database', () => ({ getDatabase: () => state.db }))
import { IntegrationSyncProfileService, type SyncProfileProvider } from './IntegrationSyncProfileService'

const databases: Kysely<any>[] = []
afterEach(async () => { for (const db of databases.splice(0)) await db.destroy() })
function fixture(provider: SyncProfileProvider, email: Record<string, unknown> = {}) {
  const queries: CompiledQuery[] = []
  const row = { id: 'profile-a', tenant_id: 'tenant-a', user_id: 'user-a', provider,
    email_preferences: { range_mode: 'months', months_back: 6, max_results: 20000, ...email } }
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.startsWith('insert')) {
      const json = query.parameters.filter(value => typeof value === 'string' && value.startsWith('{'))
        .map(value => JSON.parse(value as string))
      row.email_preferences = json.find(value => 'download_attachments' in value)
    }
    return { rows: [row] }
  }, streamQuery: async function* () { yield { rows: [] } } }) as never
  state.db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  databases.push(state.db)
  return { service: new IntegrationSyncProfileService(), queries }
}

describe.each(['google', 'microsoft', 'imap'] as const)('%s attachment download preference', provider => {
  it('defaults new profiles and legacy missing flags to downloading attachments', async () => {
    const { service } = fixture(provider)
    expect(service.buildDefaultProfile('tenant-a', 'user-a', provider).email_preferences.download_attachments).toBe(true)
    expect((await service.getProfile('tenant-a', 'user-a', provider)).email_preferences.download_attachments).toBe(true)
  })

  it.each([true, false])('preserves explicit %s across an unrelated partial email save', async download_attachments => {
    const { service, queries } = fixture(provider, { download_attachments })
    const profile = await service.upsertProfile('tenant-a', 'user-a', provider, {
      email_preferences: { range_mode: 'months', months_back: 9, max_results: 20000 },
    })
    expect(profile.email_preferences).toMatchObject({ months_back: 9, download_attachments })
    const persisted = queries.find(query => query.sql.startsWith('insert'))!
    expect(persisted.parameters).toContain(JSON.stringify(profile.email_preferences))
    expect(queries[0]?.parameters).toEqual(['tenant-a', 'user-a', provider])
  })

  it('honors an explicit false save when the previous flag was missing', async () => {
    const { service } = fixture(provider)
    const profile = await service.upsertProfile('tenant-a', 'user-a', provider, {
      email_preferences: { range_mode: 'months', months_back: 6, max_results: 20000, download_attachments: false },
    })
    expect(profile.email_preferences.download_attachments).toBe(false)
  })
})
