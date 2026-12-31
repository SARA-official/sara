import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'

const notices = vi.hoisted(() => ({ upsertIntegrationIssue: vi.fn(), resolveIntegrationIssue: vi.fn(), syncInfo: vi.fn() }))
vi.mock('../services/NotificationService', () => ({ notificationService: notices }))
vi.mock('../services/IntegrationSyncFailureInfo', () => ({ notifyIntegrationSyncFailureInfo: notices.syncInfo }))
import { extendIntegrationLease, releaseIntegrationLease,claimIntegrationLease } from './lease'

function fixture(owned = true, previous: Record<string, unknown> | null = null,status='active') {
  const events: string[] = []
  const queries:Array<{sql:string;parameters:readonly unknown[]}>=[]
  const failures: Record<string, unknown>[] = []
  let leaseUntil = new Date('2026-11-16T17:00:00Z')
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: { sql: string; parameters: readonly unknown[] }) => {
      queries.push(query)
      if (query.sql.includes('RETURNING processing_lease_until')) {
        const [seconds, tenantId, accountId, workerId] = query.parameters
        if (!owned || tenantId !== 'tenant' || accountId !== 'account' || workerId !== 'worker') return { rows: [] }
        leaseUntil = new Date(leaseUntil.getTime() + Number(seconds) * 1000)
        return { rows: [{ processing_lease_until: leaseUntil }] }
      }
      if(query.sql.includes('heartbeat_claim_integration_lease'))return {rows:[{result:{claimed:false,lease_until:null,reason:'OAUTH_RECONNECT_REQUIRED'}}]}
      if (query.sql.startsWith('select')) return { rows: owned ? [{ id: 'account',status,last_heartbeat_error: previous }] : [] }
      const error = query.parameters.at(-1)
      if (typeof error === 'string') { previous = JSON.parse(error); failures.push(previous!) }
      events.push('release')
      return { rows: [{ heartbeat_release_integration_lease: true }] }
    },
    streamQuery: async function* () { yield { rows: [] } },
  }) as never
  const db = new Kysely<any>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: (instance) => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  return { db, events, failures,queries, get leaseUntil() { return leaseUntil } }
}

describe('integration lease terminal notification', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    notices.upsertIntegrationIssue.mockResolvedValue(undefined)
    notices.resolveIntegrationIssue.mockResolvedValue(undefined)
    notices.syncInfo.mockResolvedValue(undefined)
  })

  it('persists a scoped recovery notice before disabling heartbeat discovery', async () => {
    const { db, events } = fixture()
    notices.upsertIntegrationIssue.mockImplementation(async () => { events.push('notice') })
    const error = { code: 'MAX_ATTEMPTS_EXCEEDED', message: 'last provider failure: no result' }
    expect(await releaseIntegrationLease(db, 'tenant', 'account', 'worker', false, { error })).toBe(true)
    expect(events).toEqual(['notice', 'release'])
    expect(notices.upsertIntegrationIssue).toHaveBeenCalledTimes(1)
    expect(notices.upsertIntegrationIssue).toHaveBeenCalledWith({ tenantId: 'tenant', accountId: 'account', error })
    await db.destroy()
  })

  it('does not notify or release a lease owned by another worker or tenant', async () => {
    const { db, events } = fixture(false)
    expect(await releaseIntegrationLease(db, 'tenant', 'account', 'stale-worker', false, {
      error: { code: 'MAX_ATTEMPTS_EXCEEDED', message: 'no result' },
    })).toBe(false)
    expect(notices.upsertIntegrationIssue).not.toHaveBeenCalled()
    expect(events).toEqual([])
    await db.destroy()
  })

  it('does not disable discovery if the recovery notice cannot be persisted', async () => {
    const { db, events } = fixture()
    notices.upsertIntegrationIssue.mockRejectedValue(new Error('notification insert failed'))
    await expect(releaseIntegrationLease(db, 'tenant', 'account', 'worker', false, {
      error: { code: 'MAX_ATTEMPTS_EXCEEDED', message: 'no result' },
    })).rejects.toThrow('notification insert failed')
    expect(events).toEqual([])
    await db.destroy()
  })

  it('keeps the first mailbox failure and episode identity across later retry releases', async () => {
    const { db, failures } = fixture()
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        await releaseIntegrationLease(db, 'tenant', 'account', 'worker', false, {
          next_retry_at: new Date(), error: { code: 'SYNC_ERROR', mail_sync_failed: true },
        })
      }
      expect(failures).toHaveLength(2)
      expect(failures[0].sync_failure_episode_id).toMatch(/^[0-9a-f-]{36}$/)
      expect(failures[1].sync_failure_episode_id).toBe(failures[0].sync_failure_episode_id)
      expect(failures[1].sync_failure_started_at).toBe(failures[0].sync_failure_started_at)
      expect(failures[1].code).toBe('SYNC_ERROR')
    } finally { await db.destroy() }
  })

  it('neutral-releases an already rejected grant without overwriting its marker or scheduling another retry',async()=>{
    const marker={code:'OAUTH_RECONNECT_REQUIRED',message:'Neu verbinden nötig',occurred_at:'2026-11-12T08:04:01Z'}
    const {db,queries,failures}=fixture(true,marker,'error')
    expect(await releaseIntegrationLease(db,'tenant','account','worker',false,{
      next_retry_at:new Date('2026-11-12T10:00:00Z'),error:{code:'SYNC_ERROR',mail_sync_failed:true,message:'google integration not connected'},
    })).toBe(true)
    const release=queries.find(query=>query.sql.includes('heartbeat_release_integration_lease'))!
    expect(release.parameters.slice(3)).toEqual([null,null,null,null])
    expect(failures).toEqual([])
    expect(notices.upsertIntegrationIssue).not.toHaveBeenCalled()
    expect(notices.syncInfo).not.toHaveBeenCalled()
    await db.destroy()
  })

  it('refuses a queued claim for an error account with the reconnect marker inside the claim statement',async()=>{
    const {db,queries}=fixture()
    expect(await claimIntegrationLease(db,'tenant','account',{worker_id:'worker',lease_duration_seconds:120})).toMatchObject({claimed:false,reason:'OAUTH_RECONNECT_REQUIRED'})
    const statement=queries[0]
    expect(statement.sql).toContain('CASE WHEN EXISTS')
    expect(statement.sql).toContain("reconnect_account.status='error'")
    expect(statement.sql).toContain('reconnect_account.tenant_id=')
    expect(statement.parameters).toContain('OAUTH_RECONNECT_REQUIRED')
    await db.destroy()
  })

  it('starts a new mailbox episode without borrowing a different product failure', async () => {
    const { db, failures } = fixture(true, { code: 'SYNC_ERROR', mail_sync_failed: false })
    try {
      await releaseIntegrationLease(db, 'tenant', 'account', 'worker', false, {
        error: { code: 'SYNC_ERROR', mail_sync_failed: true },
      })
      expect(failures[0].sync_failure_started_at).toEqual(expect.any(String))
      expect(failures[0].sync_failure_episode_id).toEqual(expect.any(String))
    } finally { await db.destroy() }
  })
})


describe('integration lease renewal', () => {
  it('extends the owned lease with tenant, account and worker predicates', async () => {
    const state = fixture()
    const before = state.leaseUntil
    try {
      const extended = await extendIntegrationLease(state.db, 'tenant', 'account', 'worker', 120)
      expect(extended).toEqual(new Date(before.getTime() + 120_000))
      expect(state.leaseUntil).toEqual(extended)
      const query = state.queries[0]
      expect(query.sql).toContain("now() + $1 * interval '1 second'")
      expect(query.sql).toContain('tenant_id = $2::uuid AND id = $3::uuid')
      expect(query.sql).toContain('processing_lease_owner = $4::text')
      expect(query.parameters).toEqual([120, 'tenant', 'account', 'worker'])
    } finally { await state.db.destroy() }
  })

  it.each([
    ['tenant', 'account', 'other-worker'],
    ['other-tenant', 'account', 'worker'],
    ['tenant', 'other-account', 'worker'],
  ])('does not change a lease outside the owned scope (%s, %s, %s)', async (tenantId, accountId, workerId) => {
    const state = fixture()
    const before = state.leaseUntil
    try {
      expect(await extendIntegrationLease(state.db, tenantId, accountId, workerId, 120)).toBeNull()
      expect(state.leaseUntil).toEqual(before)
    } finally { await state.db.destroy() }
  })
})
