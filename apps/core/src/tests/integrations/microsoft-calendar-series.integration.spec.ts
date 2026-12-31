import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import pg, { type PoolClient } from 'pg'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'

vi.mock('@microsoft/microsoft-graph-client', () => ({ Client: { initWithMiddleware: () => { throw new Error('Provider client forbidden in SQL proof') } } }))
vi.mock('../../services/AssetService', () => ({ assetService: {} }))
const invalidate = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../../services/KnowledgeJobService', () => ({ getKnowledgeJobService: () => ({ invalidatePrimaryEntity: invalidate }) }))
import { externalSyncService } from '../../services/ExternalSyncService'
import { integrationAccountService } from '../../services/IntegrationAccountService'

const admin = new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL || process.env.SARA_MIGRATION_DATABASE_URL || process.env.ADMIN_DATABASE_URL, max: 1 })
const tenantId = randomUUID(), otherTenant = randomUUID(), userId = randomUUID(), otherUser = randomUUID()
const accountId = randomUUID(), otherAccount = randomUUID(), foreignAccount = randomUUID()
const calendarId = randomUUID(), otherCalendar = randomUUID(), foreignCalendar = randomUUID()
const active = randomUUID(), exception = randomUUID()
const untouched = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()]
const service = externalSyncService as any
const context = { tenantId, userId, tenantRole: 'worker', isPlatformAdmin: false }


async function withFixtureTenantContext(
  scopedTenant: string,
  scopedUser: string,
  work: (client: PoolClient) => Promise<unknown>
): Promise<void> {
  const client = await admin.connect()
  try {
    await client.query('BEGIN')
    // Deferred source triggers run at COMMIT, so context and mutation must share this transaction.
    await client.query(`SELECT
      set_config('app.tenant_id', $1, true),
      set_config('app.user_id', $2, true),
      set_config('app.tenant_role', 'worker', true),
      set_config('app.is_platform_admin', 'false', true)`, [scopedTenant, scopedUser])
    await work(client)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

beforeAll(async () => {
  for (const id of [tenantId, otherTenant]) await withFixtureTenantContext(id, userId, client =>
    client.query('INSERT INTO tenant(id,name) VALUES($1,$2)', [id, `calendar-series-${id}`]))
  for (const [id, tenant] of [[accountId, tenantId], [otherAccount, tenantId], [foreignAccount, otherTenant]])
    await withFixtureTenantContext(tenant, userId, client => client.query("INSERT INTO integration_account(id,tenant_id,user_id,provider,account_label,provider_account_id) VALUES($1::uuid,$2::uuid,$3::uuid,'microsoft','series-test',$1::text)", [id, tenant, userId]))
  for (const [id, tenant, account] of [[calendarId, tenantId, accountId], [otherCalendar, tenantId, accountId], [foreignCalendar, otherTenant, foreignAccount]])
    await withFixtureTenantContext(tenant, userId, client => client.query("INSERT INTO external_container(id,tenant_id,user_id,source_provider,source_account_id,product,container_type,source_container_id,name) VALUES($1::uuid,$2::uuid,$3::uuid,'microsoft',$4::uuid,'calendar','calendar',$1::text,'series-test')", [id, tenant, userId, account]))
  const fixtures = [
    [active, tenantId, userId, accountId, calendarId, 'master', 'occurrence'],
    [exception, tenantId, userId, accountId, calendarId, 'master', 'exception'],
    [untouched[0], tenantId, userId, otherAccount, calendarId, 'master', 'occurrence'],
    [untouched[1], tenantId, userId, accountId, otherCalendar, 'master', 'occurrence'],
    [untouched[2], tenantId, userId, accountId, calendarId, 'other-series', 'occurrence'],
    [untouched[3], tenantId, otherUser, accountId, calendarId, 'master', 'occurrence'],
    [untouched[4], otherTenant, userId, foreignAccount, foreignCalendar, 'master', 'occurrence'],
  ]
  for (const [id, tenant, owner, account, calendar, series, type] of fixtures)
    await withFixtureTenantContext(tenant, owner, client => client.query(`INSERT INTO calendar_event(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,calendar_container_id,series_master_source_object_id,title,description,status,start_time,raw)
      VALUES($1::uuid,$2::uuid,$3::uuid,'microsoft',$4::uuid,$1::text,$5::uuid,$6,'Original title','Keep this content','tentative',now(),$7::jsonb)`,
    [id, tenant, owner, account, calendar, series, JSON.stringify({ id, type, seriesMasterId: series, isCancelled: false })]))
})

afterAll(async () => {
  // Cascading account deletions fire the same tenant-scoped source triggers as fixture inserts.
  try {
    for (const id of [tenantId, otherTenant]) await withFixtureTenantContext(id, userId, client =>
      client.query('DELETE FROM tenant WHERE id = $1::uuid', [id]))
  } finally {
    await admin.end()
  }
})

it('soft-deletes only the scoped series, audits restorable prior state, preserves the first deletion and prevents late revival', async () => {
  await runWithDatabaseTenantContext(context, async () => {
    const syncRunId = await integrationAccountService.startSyncRun(tenantId, userId, accountId, 'calendar', 'delta')
    const syncItems = integrationAccountService.createSyncItemBatch(syncRunId)
    const input = { tenantId, userId, sourceAccountId: accountId, calendarContainerId: calendarId, sourceObjectId: 'master', series: true, syncItems }
    const lock = { tenantId, sourceAccountId: accountId, containerId: calendarId, seriesId: 'master' }
    expect(await service.withMicrosoftCalendarSeriesLock(lock, () => service.tombstoneMicrosoftCalendarEvent(input))).toBe(2)
    await syncItems.flush()
    const first = (await admin.query('SELECT * FROM calendar_event WHERE id=$1', [active])).rows[0]
    expect(first.title).toBe('Original title')
    expect(first.description).toBe('Keep this content')
    const master = (await admin.query("SELECT raw FROM calendar_event WHERE tenant_id=$1 AND source_account_id=$2 AND source_object_id='master'", [tenantId, accountId])).rows[0]
    expect(master.raw['@removed']).toBeUndefined()
    expect(master.raw.sara_provider_deletion.proof).toBe('series_reconciliation')
    expect(first.sync_state).toBe('tombstoned')
    expect(first.raw.sara_provider_deletion.reason).toBe('provider_series_deleted')
    expect(new Date(first.raw.sara_provider_deletion.restore_until).getTime() - first.deleted_at.getTime()).toBe(30 * 24 * 60 * 60 * 1000)
    const revisions = (await admin.query(`SELECT "before", "after" FROM audit_revisions WHERE record_pk=$1 AND "after"->>'sync_state'='tombstoned'`, [active])).rows
    expect(revisions).toHaveLength(1)
    expect(revisions[0].before.status).toBe('tentative')
    expect(revisions[0].before.is_cancelled_instance).toBe(false)
    expect(revisions[0].after.raw.sara_provider_deletion.reason).toBe('provider_series_deleted')
    const denied = await admin.query('SELECT id FROM calendar_event WHERE id=ANY($1::uuid[]) AND deleted_at IS NOT NULL', [untouched])
    expect(denied.rows).toEqual([])
    expect(await service.withMicrosoftCalendarSeriesLock(lock, () => service.tombstoneMicrosoftCalendarEvent(input))).toBe(0)
    expect((await admin.query('SELECT deleted_at FROM calendar_event WHERE id=$1', [active])).rows[0].deleted_at).toEqual(first.deleted_at)
    const result = { success: true, synced_count: 0, created: 0, updated: 0, deleted: 0, skipped: 0, errors: [] }
    await service.applyMicrosoftCalendarEvent({ tenantId, userId, account: { id: accountId }, containerId: calendarId,
      event: { id: 'late-occurrence', type: 'occurrence', seriesMasterId: 'master', start: { dateTime: '2026-10-28T10:00:00Z' } }, syncItems, result })
    expect(result.skipped).toBe(1)
    expect((await admin.query("SELECT id FROM calendar_event WHERE tenant_id=$1 AND source_object_id='late-occurrence'", [tenantId])).rows).toEqual([])
    expect(invalidate).toHaveBeenCalledWith(tenantId, 'calendar_event', active)
  })
})
