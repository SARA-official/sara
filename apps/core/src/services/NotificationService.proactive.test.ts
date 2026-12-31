import { expect, it } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { NotificationService } from './NotificationService'

it('queues one recipient-scoped save-failure Bell/toast per server attempt without prompt data', async () => {
  const queries: CompiledQuery[] = []; let exists = false
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.includes('from "user_profiles"')) return { rows: [{ id: 'profile-owner' }] }
    if (query.sql.startsWith('insert into "user_notification"')) { exists = true; return { rows: [], numAffectedRows: 1n } }
    return { rows: [], numAffectedRows: exists ? 1n : 0n }
  }, streamQuery: async function* () { yield { rows: [] } } }) as never
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
  try {
    const service = new NotificationService(db as never)
    const input = { tenantId: 'authenticated-tenant', userId: 'authenticated-owner', attemptId: 'server-attempt',
      facts: { reason: 'overLimit', field: 'wake_prompt', max_bytes: 32000, actual_bytes: 32004 } }
    expect(await service.notifyProactiveSettingsSaveFailed(input)).toBe(true)
    await service.notifyProactiveSettingsSaveFailed(input)
    const insert = queries.filter(q => q.sql.startsWith('insert into "user_notification"'))
    expect(insert).toHaveLength(1)
    const keys = insert[0].sql.match(/\(([^)]+)\) values/)![1].split(',').map(k => k.trim().replaceAll('"', ''))
    const value = (key: string) => insert[0].parameters[keys.indexOf(key)]
    expect(value('tenant_id')).toBe(input.tenantId); expect(value('user_id')).toBe(input.userId)
    expect(value('user_profile_id')).toBe('profile-owner')
    expect(value('dedupe_key')).toBe('proactive.settings_save_failed:server-attempt')
    expect(value('type')).toBe('proactive.settings_save_failed')
    expect(value('toast_shown_at')).toBeNull()
    expect(value('metadata')).toMatchObject(input.facts)
    await service.notifyProactiveSettingsSaveFailed({ ...input, attemptId: 'unknown-attempt', facts: { reason: 'failed' } })
    expect(queries.flatMap(query => query.parameters)).toContain('Proactive save could not be confirmed')
    expect(queries.flatMap(query => query.parameters)).toContain('Load the current settings before trying again. Your draft is unchanged.')
    expect(queries[0].parameters).toEqual(['authenticated-tenant', 'authenticated-owner'])
  } finally { await db.destroy() }
})
