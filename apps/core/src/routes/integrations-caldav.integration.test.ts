import { randomUUID } from 'node:crypto'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import pg from 'pg'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { assertSafeIntegrationDatabase, verifyIntegrationDatabaseIdentity } from '../../../../scripts/validation/integration-database'
import { closeDatabase, getDatabase } from '../config/database-runtime'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { FakeDav } from '../services/fakeDavServer.testutil'
import { integrationAccountService } from '../services/IntegrationAccountService'
import { registerCalDavIntegrationRoutes } from './integrations-caldav'

// Contacts exist on the provider, a calendar does not: every other request is answered by the fake server.
const fake = vi.hoisted(() => ({ server: null as null | { transport: (url: any, init: any) => Promise<Response> } }))
vi.mock('../services/providerEgress', async importOriginal => {
  const actual = await importOriginal<typeof import('../services/providerEgress')>()
  return { ...actual, providerFetch: (url: string, init: RequestInit, options: any) => actual.providerFetch(url, init,
    { ...options, resolve: async () => ['93.184.216.34'], transport: async (target: URL, request: RequestInit) =>
      options?.serverPurpose === 'dav_discovery'
        ? new Response(null, { status: String(target).endsWith('/.well-known/carddav') ? 401 : 404 })
        : fake.server!.transport(target, request) }) }
})
vi.mock('node:dns/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:dns/promises')>()
  const none = async () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }) }
  return { ...actual, resolveSrv: none, resolveTxt: none }
})
vi.mock('../security/VersionedKeyRing', async importOriginal => {
  const keys = await importOriginal<typeof import('../security/VersionedKeyRing')>()
  const key = randomUUID()
  return { ...keys, getGeneralEncryptionKeyRing: () => ({ source: 'file', activeVersion: 'fixture',
    activeKey: () => key, legacyKey: () => key, keyForVersion: () => key }) }
})
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, _reply: FastifyReply) => {
    request.tenantId = String(request.headers['x-test-tenant-id'])
    request.user = { id: String(request.headers['x-test-user-id']), email: 'dav@example.invalid',
      tenant_id: request.tenantId, role: 'user' } as never
  },
}))

/**
 * The fake server is shaped like iCloud: it keeps the address books on a shard host and answers any path.
 * A server of one's own redirects the well-known address to its root and keeps to its own origin.
 */
function ownServer() {
  const server = Object.assign(new FakeDav(), { shard: 'https://example.test' })
  const answer = server.transport
  return Object.assign(server, { transport: async (url: URL | string, init: RequestInit) =>
    new URL(String(url)).pathname === '/.well-known/carddav'
      ? new Response(null, { status: 301, headers: { location: '/' } }) : answer(url, init) })
}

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
    await admin.query('insert into public.tenant(id,name) values ($1,$2)', [tenantId, 'DAV routes ' + tenantId])
    for (const userId of users) {
      await admin.query("insert into auth.users(id,aud,role,email,encrypted_password) values ($1,'authenticated','authenticated',$2,'x')", [userId, userId + '@example.invalid'])
      await admin.query("insert into user_profiles(id,user_id,email,full_name,tenant_id,role) values ($1,$1,$2,'DAV fixture',$3,'user') on conflict do nothing", [userId, userId + '@example.invalid', tenantId])
      await admin.query("insert into user_roles(tenant_id,user_id,role) values ($1,$2,'user') on conflict do nothing", [tenantId, userId])
    }
  } finally { await admin.end() }
  return { tenantId, users: users as [string, string] }
}

describe('provider connect, status and part disconnect', () => {
  it('signs a refused connection in again, shows each part by its own run and disconnects it', async () => {
    fake.server = ownServer()
    const { tenantId, users: [userId, otherId] } = await tenantWithUsers()
    const app = Fastify()
    await registerCalDavIntegrationRoutes(app)
    const as = <T>(user: string, work: () => Promise<T>) => runWithDatabaseTenantContext(
      { tenantId, userId: user, tenantRole: 'user', login: { userId: user, guest: null } }, work)
    const call = (user: string, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) => as(user, async () =>
      app.inject({ method, url, payload, headers: { 'x-test-tenant-id': tenantId, 'x-test-user-id': user } }))

    const mailbox = await as(userId, () => integrationAccountService.upsertImapAccount({ tenantId, userId,
      accountLabel: 'Jo', accountEmail: 'jo@example.test', host: 'imap.example.test', port: 993, secure: true,
      username: 'jo@example.test', password: 'secret', enabledProducts: { mail: true, calendar: false, contacts: false },
      capabilities: {} }))
    const followUp = { provider: 'other', mail_account_id: mailbox.account.id }

    // Somebody else's mailbox is not there for them.
    expect((await call(otherId, 'POST', '/api/integrations/connect-provider', followUp)).statusCode).toBe(404)

    const first = (await call(userId, 'POST', '/api/integrations/connect-provider', followUp)).json().data
    expect(first).toMatchObject({ mail: { status: 'connected' }, contacts: { status: 'connected' },
      calendar: { status: 'not_found' } })
    const id = first.dav_account_id as string
    const row = () => as(userId, () => db.selectFrom('integration_account').selectAll().where('id', '=', id).executeTakeFirstOrThrow())
    const status = async () => (await call(userId, 'GET', '/api/integrations/caldav/status')).json().accounts

    await as(userId, async () => {
      const run = await integrationAccountService.startSyncRun(tenantId, userId, id, 'contacts', 'delta')
      await integrationAccountService.completeSyncRun(run, 'error', {}, { code: 'CARDDAV_CONTACT_SYNC_FAILED' })
    })
    expect((await status())[0]).toMatchObject({ contacts_status: 'failed', products: { calendar: false, contacts: true } })

    // S6: signing in again after a refused password finds the connection instead of adding one.
    await as(userId, () => db.updateTable('integration_account').set({ status: 'error' }).where('id', '=', id).execute())
    const again = (await call(userId, 'POST', '/api/integrations/connect-provider', followUp)).json().data
    expect(again.dav_account_id).toBe(id)
    expect((await row()).status).toBe('active')
    expect(await status()).toHaveLength(1)

    // S7: a refused connection can be taken apart and off.
    await as(userId, () => db.updateTable('integration_account')
      .set({ status: 'error', enabled_products: { mail: false, calendar: true, contacts: true } }).where('id', '=', id).execute())
    expect((await call(otherId, 'DELETE', `/api/integrations/caldav/accounts/${id}?part=calendar`)).statusCode).toBe(404)
    expect((await call(userId, 'DELETE', `/api/integrations/caldav/accounts/${id}?part=calendar`)).statusCode).toBe(200)
    expect(await row()).toMatchObject({ status: 'error', enabled_products: { calendar: false, contacts: true } })
    expect((await call(userId, 'DELETE', `/api/integrations/caldav/accounts/${id}?part=contacts`)).statusCode).toBe(200)
    expect((await row()).status).toBe('revoked')
    await app.close()
  })
})
