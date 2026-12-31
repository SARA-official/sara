import { expect, it } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { NotificationService } from './NotificationService'

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '84485db2-0c69-411a-bb35-39eeb31349f1'

function fixture(rows: Array<Record<string, unknown>> = []) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    return { rows }
  } }) as never
  const db = new Kysely<any>({ dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  return { db, queries, service: new NotificationService(db) }
}

function info(id: string) {
  const created = new Date('2026-11-09T10:00:00.000Z')
  return {
    id, tenant_id: tenantId, user_id: userId, user_profile_id: 'profile', type: 'sara.info', severity: 'info',
    title: `Info ${id}`, body: 'Gespeicherter Hinweis.', href: '/tasks?task=source', entity_type: 'task', entity_id: 'source',
    metadata: { urgency: 'time_critical' }, dedupe_key: `sara.info:${id}`, read_at: created,
    dismissed_at: null, resolved_at: null, toast_shown_at: created, created_at: created, updated_at: created,
  }
}

it('reads the complete open recipient inventory and orders time-critical infos first', async () => {
  const rows = Array.from({ length: 61 }, (_, index) => info(`info-${index}`))
  const f = fixture(rows)
  try {
    const result = await f.service.readOpenSaraInfos({ tenantId, userId })
    expect(result).toHaveLength(61)
    expect(result[0]).toMatchObject({ id: 'info-0', type: 'sara.info', read_at: '2026-11-09T10:00:00.000Z' })
    expect(f.queries).toHaveLength(1)
    const query = f.queries[0]!
    expect(query.sql).toContain('from "user_notification"')
    expect(query.sql).toContain('"tenant_id" =')
    expect(query.sql).toContain('"user_id" =')
    expect(query.parameters).toEqual(expect.arrayContaining([tenantId, userId, 'sara.info']))
    expect(query.sql).toContain('"dismissed_at" is null')
    expect(query.sql).toContain('"resolved_at" is null')
    expect(query.sql).toContain("case when metadata->>'urgency' = 'time_critical' then 0 else 1 end asc")
    expect(query.sql).toContain('order by')
    expect(query.sql).toContain('"created_at" desc, "id" desc')
    expect(query.sql).not.toMatch(/\blimit\b|\boffset\b/i)
    expect(query.sql).not.toMatch(/"read_at"\s+is\s+null|legacy_test|origin/i)
    expect(query.sql).not.toMatch(/now\s*\(|interval|created_at.*[<>]/i)
    expect(query.sql).not.toMatch(/\b(join|insert|update|delete)\b/i)
  } finally {
    await f.db.destroy()
  }
})
