import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'

const { db } = vi.hoisted(() => ({ db: {} as Record<string, any> }))
vi.mock('../config/database', () => ({ getDatabase: () => db }))

import { IntegrationAccountService } from './IntegrationAccountService'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'

function makeQuery(rows: any[], whereCalls: unknown[][] = []) {
  const query: Record<string, any> = {}
  query.selectAll = vi.fn(() => query)
  query.where = vi.fn((...args: unknown[]) => {
    whereCalls.push(args)
    return query
  })
  query.orderBy = vi.fn(() => query)
  query.execute = vi.fn(async () => rows)
  return query
}

function nativeAccount(overrides: Record<string, unknown> = {}) {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    tenant_id: tenantId,
    user_id: userId,
    provider: 'google',
    account_email: null,
    account_label: 'Google account',
    provider_account_id: 'provider-account',
    provider_tenant_id: null,
    oauth_client_config_id: null,
    is_primary: false,
    status: 'active',
    enabled_products: { mail: false, contacts: false, calendar: false },
    capabilities: { auto_sync_products: ['calendar'] },
    delta_cursor: {},
    last_full_sync_at: null,
    last_delta_sync_at: null,
    heartbeat_sync_enabled: false,
    next_sync_at: null,
    processing_lease_until: null,
    processing_lease_owner: null,
    processing_attempts: 0,
    next_retry_at: null,
    last_heartbeat_error: null,
    created_at: new Date(0),
    updated_at: new Date(0),
    ...overrides,
  }
}

beforeEach(() => {
  for (const key of Object.keys(db)) delete db[key]
})

it('retains the original audit rows when an insert acknowledgement is lost and replays them on the next scoped run', async () => {
  const accountId = nativeAccount().id
  const runId = '44444444-4444-4444-8444-444444444444'
  const nextRunId = '55555555-5555-4555-8555-555555555555'
  const inserts: CompiledQuery[] = []
  let replay: Record<string, unknown> = {}
  let replayScan: CompiledQuery | undefined
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      if (query.sql.startsWith('insert into "sync_item"')) {
        inserts.push(query)
        if (inserts.length === 1) throw new Error('fixture connection closed after commit')
      } else if (query.sql.includes('jsonb_set(coalesce(request_profile')) {
        replay = JSON.parse(String(query.parameters[0]))
        return { rows: [{ id: runId }] }
      } else if (query.sql.includes('as "replay"')) {
        replayScan = query
        return { rows: [{ id: runId, replay }] }
      } else if (query.sql.includes("request_profile - 'sync_item_replay'")) {
        replay = {}
      } else if (query.sql.startsWith('insert into "sync_run"')) {
        return { rows: [{ id: nextRunId }] }
      }
      return { rows: [] }
    },
    streamQuery: async function* () {},
  }) as never
  const database = new Kysely({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: db => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  db.selectFrom = database.selectFrom.bind(database)
  db.insertInto = database.insertInto.bind(database)
  db.updateTable = database.updateTable.bind(database)

  const batch = new IntegrationAccountService().createSyncItemBatch(runId)
  batch.add('email_message', 'fixture-uid', 'upsert')
  await expect(batch.flush()).rejects.toThrow('fixture connection closed after commit')
  expect(Object.values(replay)).toHaveLength(1)

  await expect(new IntegrationAccountService().startSyncRun(tenantId, userId, accountId, 'mail', 'delta'))
    .resolves.toBe(nextRunId)
  expect(replayScan?.parameters).toEqual(expect.arrayContaining([tenantId, userId, accountId, 'mail']))
  expect(inserts).toHaveLength(2)
  expect(JSON.parse(String(inserts[1]!.parameters[0]))).toEqual(JSON.parse(String(inserts[0]!.parameters[0])))
  expect(inserts[1]!.sql).toContain('on conflict ("id") do nothing')
  expect(replay).toEqual({})
})

describe('IntegrationAccountService native identity boundary', () => {
  it('filters provider-null generic identities from native account lists', async () => {
    const whereCalls: unknown[][] = []
    const query = makeQuery([], whereCalls)
    db.selectFrom = vi.fn(() => query)

    await expect(new IntegrationAccountService().listAccounts(tenantId, userId)).resolves.toEqual(
      []
    )

    expect(whereCalls).toContainEqual(['provider', 'is not', null])
  })

  it('uses heartbeat_sync_enabled as the auto-sync truth even when capabilities are stale', async () => {
    const query = makeQuery([nativeAccount()])
    db.selectFrom = vi.fn(() => query)

    const [account] = await new IntegrationAccountService().listAccounts(tenantId, userId)

    expect(account?.auto_sync_products).toEqual(['calendar'])
    expect(account?.future_sync_enabled).toBe(false)
  })

  it('resumes a disabled account without carrying its exhausted retry budget into the next sync', async () => {
    const account = nativeAccount({
      processing_attempts: 6,
      next_retry_at: new Date(0),
      last_heartbeat_error: { code: 'MAX_ATTEMPTS_EXCEEDED' },
    })
    const service = new IntegrationAccountService()
    vi.spyOn(service, 'getActiveAccount').mockResolvedValue(account as any)
    const update = makeQuery([])
    update.set = vi.fn(() => update)
    update.returningAll = vi.fn(() => update)
    update.executeTakeFirstOrThrow = vi.fn(async () => ({
      ...account,
      ...update.set.mock.calls[0][0],
      capabilities: account.capabilities,
    }))
    db.updateTable = vi.fn(() => update)
    const nextSyncAt = new Date('2026-10-08T09:51:28Z')

    await service.updateAccountAutoSyncProducts({
      tenantId,
      userId,
      provider: 'google',
      accountId: account.id,
      products: ['calendar', 'contacts'],
      nextSyncAt,
    })

    expect(update.set).toHaveBeenCalledWith(expect.objectContaining({
      heartbeat_sync_enabled: true,
      processing_attempts: 0,
      next_sync_at: nextSyncAt,
      next_retry_at: null,
      processing_lease_until: null,
      processing_lease_owner: null,
      last_heartbeat_error: null,
    }))
    expect(update.where.mock.calls).toEqual(expect.arrayContaining([
      ['tenant_id', '=', tenantId],
      ['user_id', '=', userId],
      ['provider', '=', 'google'],
      ['id', '=', account.id],
      ['status', '=', 'active'],
    ]))
  })

  it('rejects unsupported providers instead of presenting them as SARA', async () => {
    const query = makeQuery([nativeAccount({ provider: 'unknown' })])
    db.selectFrom = vi.fn(() => query)

    await expect(new IntegrationAccountService().listAccounts(tenantId, userId)).rejects.toThrow(
      'Integration account provider is not a supported native provider.'
    )
  })
})


describe('explicit heartbeat restart', () => {
  function setup(found = true) {
    const reads: unknown[][] = []
    const writes: unknown[][] = []
    const read: Record<string, any> = {}
    read.select = vi.fn(() => read)
    read.where = vi.fn((...args: unknown[]) => { reads.push(args); return read })
    read.executeTakeFirst = vi.fn(async () => found ? { id: 'account' } : undefined)
    const update: Record<string, any> = {}
    update.set = vi.fn(() => update)
    update.where = vi.fn((...args: unknown[]) => { writes.push(args); return update })
    update.execute = vi.fn(async () => [])
    db.selectFrom = vi.fn(() => read)
    db.updateTable = vi.fn(() => update)
    return { reads, writes, update }
  }

  it.each(['imap', 'google', 'microsoft'] as const)('restarts exhausted %s syncing through the same owner-scoped path', async provider => {
    const { reads, writes, update } = setup()
    const next = new Date('2026-10-28T14:25:00Z')
    await new IntegrationAccountService().setHeartbeatSyncForAccount({
      tenantId, userId, provider, accountId: 'account', enabled: true, nextSyncAt: next,
    })
    expect(update.set).toHaveBeenCalledWith(expect.objectContaining({
      heartbeat_sync_enabled: true, processing_attempts: 0, next_sync_at: next,
      next_retry_at: null, last_heartbeat_error: null,
      processing_lease_owner: null, processing_lease_until: null,
    }))
    for (const predicates of [reads, writes]) {
      expect(predicates).toEqual(expect.arrayContaining([
        ['tenant_id', '=', tenantId], ['user_id', '=', userId],
        ['provider', '=', provider], ['id', '=', 'account'],
      ]))
    }
  })

  it('pausing does not grant a fresh retry budget', async () => {
    const { update } = setup()
    await new IntegrationAccountService().setHeartbeatSyncForAccount({
      tenantId, userId, provider: 'imap', accountId: 'account', enabled: false,
    })
    expect(update.set.mock.calls[0][0]).not.toHaveProperty('processing_attempts')
  })

  it('does not update a missing or unowned account', async () => {
    setup(false)
    await expect(new IntegrationAccountService().setHeartbeatSyncForAccount({
      tenantId, userId, provider: 'imap', accountId: 'account', enabled: true,
    })).rejects.toThrow('must be an active account')
    expect(db.updateTable).not.toHaveBeenCalled()
  })
})
