import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it, vi } from 'vitest'
import pg from 'pg'
import { assertSafeIntegrationDatabase, verifyIntegrationDatabaseIdentity } from '../../../../scripts/validation/integration-database'
import { closeDatabase, getDatabase } from '../config/database-runtime'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { externalSyncService } from './ExternalSyncService'
import { FakeDav, vcard } from './fakeDavServer.testutil'
import { integrationAccountService } from './IntegrationAccountService'
import { integrationSyncService } from './IntegrationSyncService'

const fake = vi.hoisted(() => ({ server: null as null | { transport: (url: any, init: any) => Promise<Response> } }))
vi.mock('./providerEgress', async importOriginal => {
  const actual = await importOriginal<typeof import('./providerEgress')>()
  return { ...actual, providerFetch: (url: string, init: RequestInit, options: any) => actual.providerFetch(url, init,
    { ...options, transport: fake.server!.transport, resolve: async () => ['93.184.216.34'] }) }
})
vi.mock('../security/VersionedKeyRing', async importOriginal => {
  const keys = await importOriginal<typeof import('../security/VersionedKeyRing')>()
  const key = randomUUID()
  return { ...keys, getGeneralEncryptionKeyRing: () => ({ source: 'file', activeVersion: 'fixture',
    activeKey: () => key, legacyKey: () => key, keyForVersion: () => key }) }
})
const db = getDatabase()
afterAll(closeDatabase)

async function tenantWithUsers() {
  const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
  if (!url) throw new Error('Isolated Schema V1 admin database required')
  const guard = { ...process.env, TEST_DATABASE_URL: url } as NodeJS.ProcessEnv
  for (const key of ['DATABASE_URL', 'ADMIN_DATABASE_URL', 'SARA_MIGRATION_DATABASE_URL']) if (guard[key] === url) delete guard[key]
  await verifyIntegrationDatabaseIdentity(assertSafeIntegrationDatabase(guard), process.env)
  const tenantId = randomUUID(), users = [randomUUID(), randomUUID()]
  const admin = new pg.Client({ connectionString: url })
  await admin.connect()
  try {
    await admin.query("select set_config('app.is_platform_admin','true',false), set_config('app.tenant_id',$1,false)", [tenantId])
    await admin.query('insert into public.tenant(id,name) values ($1,$2)', [tenantId, 'Contacts ' + tenantId])
    for (const userId of users) {
      await admin.query("insert into auth.users(id,aud,role,email,encrypted_password) values ($1,'authenticated','authenticated',$2,'x')", [userId, userId + '@example.invalid'])
      await admin.query("insert into user_profiles(id,user_id,email,full_name,tenant_id,role) values ($1,$1,$2,'Contacts fixture',$3,'user') on conflict do nothing", [userId, userId + '@example.invalid', tenantId])
      await admin.query("insert into user_roles(tenant_id,user_id,role) values ($1,$2,'user') on conflict do nothing", [tenantId, userId])
    }
  } finally { await admin.end() }
  return { tenantId, users }
}

describe('CardDAV contact sync', () => {
  it('keeps the connection and its contacts when a calendar turns up, and disconnects a refused one', async () => {
    const { tenantId, users: [userId] } = await tenantWithUsers()
    const context = { tenantId, userId: userId!, tenantRole: 'user' as const, login: { userId: userId!, guest: null } }
    await runWithDatabaseTenantContext(context, async () => {
      const login = { tenantId, userId: userId!, appleId: 'owner@example.test', appPassword: 'secret',
        contactsEndpoint: 'https://dav.example.test/card/' }
      const first = (await integrationAccountService.upsertCaldavAccount({ ...login, products: { calendar: false, contacts: true } })).account
      const second = await integrationAccountService.upsertCaldavAccount({ ...login,
        endpoint: 'https://dav.example.test/cal/', products: { calendar: true, contacts: true } })
      expect(second).toMatchObject({ wasCreated: false, account: { id: first.id } })
      expect(await integrationAccountService.getCalendarCredentials(second.account))
        .toMatchObject({ endpoint: 'https://dav.example.test/cal/', contactsEndpoint: login.contactsEndpoint })

      await db.updateTable('integration_account').set({ status: 'error' }).where('id', '=', first.id).execute()
      const row = () => db.selectFrom('integration_account').selectAll().where('id', '=', first.id).executeTakeFirstOrThrow()
      // Signing in again reads the stored login of the refused connection.
      expect(await integrationAccountService.getCalendarCredentials(second.account)).toMatchObject({ password: 'secret' })
      await integrationAccountService.keepCaldavProduct(tenantId, userId!, first.id, 'contacts')
      expect(await row()).toMatchObject({ status: 'error', enabled_products: { calendar: false, contacts: true } })
      await integrationAccountService.disconnectAccount(tenantId, userId!, 'caldav', first.id)
      expect((await row()).status).toBe('revoked')
    })
  })

  it('writes external contacts, follows changes and deletions, and fails apart from the calendar', async () => {
    const { tenantId, users: [userId, otherUser] } = await tenantWithUsers()
    const server = fake.server = new FakeDav()
    const fakeServer = server as FakeDav
    fakeServer.put('a.vcf', vcard('Ada', 'ada@example.test'))
    fakeServer.put('b.vcf', vcard('Bea', 'bea@example.test'))
    fakeServer.put('g.vcf', vcard('Team', 't@example.test', ['X-ADDRESSBOOKSERVER-KIND:group']))
    const context = { tenantId, userId: userId!, tenantRole: 'user' as const, login: { userId: userId!, guest: null } }
    await runWithDatabaseTenantContext(context, async () => {
      const account = (await integrationAccountService.upsertCaldavAccount({ tenantId, userId: userId!,
        appleId: 'owner@example.test', appPassword: 'secret', products: { calendar: true, contacts: true } })).account
      const rows = () => db.selectFrom('external_contact').selectAll().where('tenant_id', '=', tenantId)
        .where('source_account_id', '=', account.id).orderBy('display_name').execute()
      const active = async () => (await rows()).filter(row => !row.deleted_at).map(row => row.display_name)
      const sync = async () => {
        const fresh = (await integrationAccountService.getActiveAccounts(tenantId, userId!, 'caldav'))[0]!
        return externalSyncService.syncCardDav(tenantId, userId!, fresh)
      }

      expect(await sync()).toMatchObject({ success: true, contacts: { created: 2, skipped: 1 } })
      expect(await active()).toEqual(['Ada', 'Bea'])
      expect((await rows())[0]).toMatchObject({ source_provider: 'caldav', given_name: 'Ada',
        source_object_id: fakeServer.book + 'a.vcf' })
      expect((await db.selectFrom('external_contact_point_link').selectAll()
        .where('external_contact_id', '=', (await rows())[0]!.id).execute())).toHaveLength(1)

      fakeServer.put('a.vcf', vcard('Adele', 'ada@example.test'))
      fakeServer.remove('b.vcf')
      expect(await sync()).toMatchObject({ success: true, contacts: { updated: 1, deleted: 1 } })
      expect(await active()).toEqual(['Adele'])

      // Expired token: the whole inventory is compared, deletions included.
      fakeServer.remove('a.vcf')
      fakeServer.put('c.vcf', vcard('Cleo', 'cleo@example.test'))
      fakeServer.oldestToken = fakeServer.log.length
      expect(await sync()).toMatchObject({ success: true, contacts: { created: 1, deleted: 1 } })
      expect(await active()).toEqual(['Cleo'])

      // The calendar is refused, contacts keep working and the account stays connected.
      fakeServer.calendarStatus = 403
      fakeServer.put('d.vcf', vcard('Dan', 'dan@example.test'))
      const both = await integrationSyncService.runProviderSync({ tenantId, userId: userId!, provider: 'caldav',
        trigger: 'manual', connectedAccountId: account.id,
        request: integrationSyncService.buildRequestFromProfile(
          await (await import('./IntegrationSyncProfileService')).integrationSyncProfileService.getProfile(tenantId, userId!, 'caldav'),
          { account_scope: 'connected_account' }) })
      expect(both.results.calendar?.success).toBe(false)
      expect(both.results.contacts).toMatchObject({ success: true, created: 1 })
      expect((await db.selectFrom('integration_account').select('status').where('id', '=', account.id)
        .executeTakeFirstOrThrow()).status).toBe('active')

      // Another user can neither run nor read this account.
      await expect(externalSyncService.syncCardDav(tenantId, otherUser!, account)).rejects.toThrow()
      await expect(integrationAccountService.getCalendarCredentials({ ...account, user_id: otherUser! })).rejects.toThrow()

      // A rejected password asks for a reconnect and deletes nothing.
      fakeServer.password = 'owner@example.test:changed'
      expect((await sync()).success).toBe(false)
      expect(await active()).toEqual(['Cleo', 'Dan'])
      expect((await db.selectFrom('integration_account').select('status').where('id', '=', account.id)
        .executeTakeFirstOrThrow()).status).toBe('error')
    })
  })
})
