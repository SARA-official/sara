import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'

const state = vi.hoisted(() => ({ db: null as any, resolve: vi.fn() }))
vi.mock('../config/database', () => ({ getDatabase: () => state.db }))
vi.mock('./NotificationService', () => ({ notificationService: { resolveIntegrationIssue: state.resolve } }))
import { IntegrationAccountService } from './IntegrationAccountService'

const input = { tenantId: 'tenant-a', userId: 'user-a', provider: 'google' as const, accountId: 'account-a', enabled: true }
const account: Record<string, string> = { tenant_id: input.tenantId, user_id: input.userId, provider: input.provider, id: input.accountId, status: 'active' }
const databases: Kysely<any>[] = []
beforeEach(() => { vi.clearAllMocks(); state.resolve.mockResolvedValue(undefined) })
afterEach(async () => { for (const db of databases.splice(0)) await db.destroy() })

function fixture(options: { acquired?: boolean; account?: Record<string, string>; failWrite?: boolean; updated?: bigint } = {}) {
  const queries: Array<CompiledQuery & { connection: number }> = []
  const driver = new DummyDriver()
  let connectionId = 0
  driver.acquireConnection = async () => {
    const connection = ++connectionId
    return { executeQuery: async (q: CompiledQuery) => {
      queries.push({ ...q, connection })
      if (q.sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: options.acquired !== false }] }
      if (q.sql.includes('pg_advisory_unlock')) return { rows: [{}] }
      if (q.sql.startsWith('update')) {
        if (options.failWrite) throw new Error('write failed')
        return { rows: [], numAffectedRows: options.updated ?? 1n }
      }
      const owned = options.account ?? account
      const expected = ['tenant_id', 'user_id', 'provider', 'id', 'status'].map(key => owned[key])
      return { rows: expected.every((value, index) => value === q.parameters[index]) ? [{ id: owned.id }] : [] }
    }, streamQuery: async function* () { yield { rows: [] } } } as never
  }
  state.db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  databases.push(state.db)
  return queries
}

function fields(q: CompiledQuery) {
  const assignments = q.sql.split(' set ')[1]!.split(' where ')[0]!
  return Object.fromEntries([...assignments.matchAll(/"([^"]+)" = \$(\d+)/g)].map(([, key, index]) => [key!, q.parameters[Number(index) - 1]]))
}

describe('owned account cursor restart', () => {
  it('clears cursors and retry state only for calendar and contacts, preserving mail in one scoped UPDATE on the lock connection', async () => {
    const queries = fixture()
    const before = new Date()
    await new IntegrationAccountService().setHeartbeatSyncForAccount({ ...input, resetSyncTokens: true })
    const writes = queries.filter(q => q.sql.startsWith('update'))
    expect(writes).toHaveLength(1)
    const write = writes[0]!
    expect(fields(write)).toEqual({ heartbeat_sync_enabled: true, processing_attempts: 0,
      next_sync_at: expect.any(Date), next_retry_at: null, processing_lease_until: null,
      processing_lease_owner: null, last_heartbeat_error: null, updated_at: expect.any(Date) })
    expect(write.sql).toContain('"delta_cursor" = coalesce(delta_cursor, \'{}\'::jsonb) - \'calendar\' - \'contacts\'')
    expect(write.sql).not.toContain("- 'mail'")
    expect(write.parameters).not.toContain('mail')
    expect((fields(write).next_sync_at as Date).getTime()).toBeGreaterThanOrEqual(before.getTime())
    for (const key of ['tenant_id', 'user_id', 'provider', 'id', 'status']) expect(write.sql).toContain(`"${key}" = $`)
    expect(write.parameters.slice(-5)).toEqual(['tenant-a', 'user-a', 'google', 'account-a', 'active'])
    const lock = queries.find(q => q.sql.includes('pg_try_advisory_lock'))!
    const unlock = queries.find(q => q.sql.includes('pg_advisory_unlock'))!
    expect(lock.sql).toBe('select pg_try_advisory_lock(hashtextextended($1, 0)) as acquired')
    expect(lock.parameters).toEqual(['connector-fetch:tenant-a:account-a'])
    expect(unlock.parameters).toEqual(lock.parameters)
    expect(write.connection).toBe(lock.connection)
    expect(unlock.connection).toBe(lock.connection)
    expect(state.resolve).toHaveBeenCalledWith({ tenantId: 'tenant-a', accountId: 'account-a' })
  })

  it.each([undefined, false])('ordinary enable preserves cursors (reset=%s)', async resetSyncTokens => {
    const queries = fixture()
    await new IntegrationAccountService().setHeartbeatSyncForAccount({ ...input, resetSyncTokens })
    expect(fields(queries.find(q => q.sql.startsWith('update'))!)).not.toHaveProperty('delta_cursor')
    expect(queries.some(q => q.sql.includes('advisory'))).toBe(false)
  })

  it('busy returns SYNC_BUSY/409 without any writes or issue resolution', async () => {
    const queries = fixture({ acquired: false })
    await expect(new IntegrationAccountService().setHeartbeatSyncForAccount({ ...input, resetSyncTokens: true }))
      .rejects.toMatchObject({ code: 'SYNC_BUSY', statusCode: 409 })
    expect(queries.some(q => q.sql.startsWith('update') || q.sql.includes('pg_advisory_unlock'))).toBe(false)
    expect(state.resolve).not.toHaveBeenCalled()
  })

  it.each([{ tenant_id: 'other' }, { user_id: 'other' }, { provider: 'microsoft' }, { id: 'other' }, { status: 'revoked' }])('denies a non-owned or inactive account: %o', async override => {
    const queries = fixture({ account: { ...account, ...override } })
    await expect(new IntegrationAccountService().setHeartbeatSyncForAccount({ ...input, resetSyncTokens: true }))
      .rejects.toThrow('must be an active account')
    expect(queries).toHaveLength(1)
    expect(state.resolve).not.toHaveBeenCalled()
  })

  it('unlocks when the reset write fails', async () => {
    const queries = fixture({ failWrite: true })
    await expect(new IntegrationAccountService().setHeartbeatSyncForAccount({ ...input, resetSyncTokens: true })).rejects.toThrow('write failed')
    expect(queries.at(-1)?.sql).toContain('pg_advisory_unlock')
    expect(state.resolve).not.toHaveBeenCalled()
  })

  it('denies an account that becomes inactive before the scoped UPDATE', async () => {
    const queries = fixture({ updated: 0n })
    await expect(new IntegrationAccountService().setHeartbeatSyncForAccount({ ...input, resetSyncTokens: true })).rejects.toThrow('must be an active account')
    expect(queries.at(-1)?.sql).toContain('pg_advisory_unlock')
    expect(state.resolve).not.toHaveBeenCalled()
  })
})
