import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
const state = vi.hoisted(() => ({ db: {} as Record<string, any>, notify: vi.fn() }))
vi.mock('../config/database', () => ({ getDatabase: () => state.db }))
vi.mock('./NotificationService', () => ({ notificationService: { recordMailImportActivity: state.notify } }))
import { IntegrationAccountService } from './IntegrationAccountService'
beforeEach(() => { vi.clearAllMocks(); state.notify.mockResolvedValue(undefined) })
function fixture(backgroundJob?: string) {
  const queries: CompiledQuery[] = [], driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (q: CompiledQuery) => {
    queries.push(q)
    return q.sql.startsWith('update') ? { rows: [{ request_profile: backgroundJob ? { background_job_id: backgroundJob } : {} }], numAffectedRows: 1n }
      : { rows: [{ tenant_id: 'tenant-a', user_id: 'user-a', integration_account_id: 'account-a',
        request_profile: { background_job_id: backgroundJob }, account_label: 'Testkonto' }] }
  }, streamQuery: async function* () { yield { rows: [] } } }) as never
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
  state.db.updateTable = db.updateTable.bind(db); state.db.selectFrom = db.selectFrom.bind(db)
  return { db, queries }
}
describe('real import progress writer to the existing notification registry', () => {
  it('publishes counts only for the durable job and matching tenant/user/account join', async () => {
    const { db, queries } = fixture('imap-import-account-a-once')
    await new IntegrationAccountService().updateSyncRunProgress('run-a', { fetched: 25, expected_total: 100, upserted: 11, skipped: 14 })
    expect(state.notify).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-a', userId: 'user-a',
      accountId: 'account-a', jobId: 'imap-import-account-a-once', phase: 'running', fetched: 25,
      expectedTotal: 100, imported: 11, skipped: 14 }))
    const joined = queries.find(q => q.sql.startsWith('select'))!
    expect(joined.sql).toContain('"account"."tenant_id" = "run"."tenant_id"')
    expect(joined.sql).toContain('"account"."user_id" = "run"."user_id"')
    expect(joined.parameters).toEqual(expect.arrayContaining(['run-a', 'mail', 'heartbeat', 'imap']))
    await db.destroy()
  })
  it('does not add notification reads or rows for ordinary heartbeat progress', async () => {
    const { db, queries } = fixture()
    await new IntegrationAccountService().updateSyncRunProgress('run-a', { fetched: 1 })
    expect(state.notify).not.toHaveBeenCalled(); expect(queries).toHaveLength(1)
    await db.destroy()
  })
  it('does not accept another account job ID or make a notification failure retry the import', async () => {
    const first = fixture('imap-import-other-account-once')
    await new IntegrationAccountService().updateSyncRunProgress('run-a', { fetched: 1 })
    expect(state.notify).not.toHaveBeenCalled(); await first.db.destroy()
    const second = fixture('imap-import-account-a-once')
    state.notify.mockRejectedValueOnce(new Error('notification unavailable'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try { await expect(new IntegrationAccountService().updateSyncRunProgress('run-a', { fetched: 1 })).resolves.toBeUndefined() }
    finally { warn.mockRestore(); await second.db.destroy() }
  })
})
