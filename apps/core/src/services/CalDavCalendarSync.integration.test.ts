import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it, vi } from 'vitest'
import pg from 'pg'
import { assertSafeIntegrationDatabase, verifyIntegrationDatabaseIdentity } from '../../../../scripts/validation/integration-database'
import { closeDatabase, getDatabase } from '../config/database-runtime'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { externalSyncService } from './ExternalSyncService'
import { integrationAccountService } from './IntegrationAccountService'

/** The real client and sync against an in-memory iCloud that answers like RFC 6578. */
const apple = vi.hoisted(() => {
  const state = { events: new Map<string, string>(), log: [] as string[], oldestToken: 0, tokens: true }
  const xml = (status: number, body: string) => new Response(`<?xml version="1.0"?>${body}`,
    { status, headers: { 'content-type': 'application/xml' } })
  const multi = (rows: string) => xml(207,
    `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${rows}</d:multistatus>`)
  const row = (href: string, props: string) =>
    `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
  const home = '/1/calendars/', calendar = home + 'work/'
  const object = (href: string) => row(href, `<d:getetag>"${href.length}"</d:getetag><c:calendar-data>${state.events.get(href)}</c:calendar-data>`)
  const transport = async (url: URL | string, init: RequestInit) => {
    const path = new URL(String(url)).pathname, body = String(init.body ?? '')
    if (path === '/') return multi(row(path, '<d:current-user-principal><d:href>/1/principal/</d:href></d:current-user-principal>'))
    if (path === '/1/principal/') return multi(row(path,
      `<c:calendar-home-set><d:href>https://p42-caldav.icloud.com${home}</d:href></c:calendar-home-set>`))
    if (path === home) return multi(row(calendar, `<d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
      <d:displayname>Work</d:displayname>${state.tokens ? `<d:sync-token>t${state.log.length}</d:sync-token>` : ''}
      <d:current-user-privilege-set><d:privilege><d:all/></d:privilege></d:current-user-privilege-set>`))
    if (body.includes('sync-collection')) {
      const since = Number(/sync-token>t(\d+)</.exec(body)?.[1])
      if (since < state.oldestToken) return xml(403, '<d:error xmlns:d="DAV:"><d:valid-sync-token/></d:error>')
      return multi([...new Set(state.log.slice(since))].map(href => state.events.has(href) ? object(href)
        : `<d:response><d:href>${href}</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>`).join('') +
        `<d:sync-token>t${state.log.length}</d:sync-token>`)
    }
    // A range query here only ever asks for the sliver the window moved on by, where nothing lies.
    return multi(body.includes('time-range') ? '' : [...state.events.keys()].map(object).join(''))
  }
  return { state, transport, calendar }
})
vi.mock('./providerEgress', async importOriginal => {
  const actual = await importOriginal<typeof import('./providerEgress')>()
  return { ...actual, providerFetch: (url: string, init: RequestInit, options: any) => actual.providerFetch(url, init,
    { ...options, transport: apple.transport, resolve: async () => ['93.184.216.34'] }) }
})
vi.mock('../security/VersionedKeyRing', async importOriginal => {
  const keys = await importOriginal<typeof import('../security/VersionedKeyRing')>()
  const key = randomUUID()
  return { ...keys, getGeneralEncryptionKeyRing: () => ({ source: 'file', activeVersion: 'fixture',
    activeKey: () => key, legacyKey: () => key, keyForVersion: () => key }) }
})
const db = getDatabase()
afterAll(closeDatabase)

const put = (uid: string, days: number) => {
  const day = new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10).replaceAll('-', '')
  const href = apple.calendar + uid + '.ics'
  apple.state.events.set(href, ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', 'BEGIN:VEVENT', `UID:${uid}`,
    'DTSTAMP:20261101T000000Z', `DTSTART:${day}T100000Z`, `DTEND:${day}T110000Z`, `SUMMARY:${uid}`,
    'END:VEVENT', 'END:VCALENDAR'].join('\n'))
  apple.state.log.push(href)
}
/** Gone at Apple; `named: false` leaves it out of the sync answers. */
const remove = (uid: string, named = true) => {
  apple.state.events.delete(apple.calendar + uid + '.ics')
  if (named) apple.state.log.push(apple.calendar + uid + '.ics')
}

async function user() {
  const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
  if (!url) throw new Error('Isolated Schema V1 admin database required')
  const guard = { ...process.env, TEST_DATABASE_URL: url } as NodeJS.ProcessEnv
  for (const key of ['DATABASE_URL', 'ADMIN_DATABASE_URL', 'SARA_MIGRATION_DATABASE_URL']) if (guard[key] === url) delete guard[key]
  await verifyIntegrationDatabaseIdentity(assertSafeIntegrationDatabase(guard), process.env)
  const tenantId = randomUUID(), userId = randomUUID()
  const admin = new pg.Client({ connectionString: url })
  await admin.connect()
  try {
    await admin.query("select set_config('app.is_platform_admin','true',false), set_config('app.tenant_id',$1,false)", [tenantId])
    await admin.query('insert into public.tenant(id,name) values ($1,$2)', [tenantId, 'Apple ' + tenantId])
    await admin.query("insert into auth.users(id,aud,role,email,encrypted_password) values ($1,'authenticated','authenticated',$2,'x')", [userId, userId + '@example.invalid'])
    await admin.query("insert into user_profiles(id,user_id,email,full_name,tenant_id,role) values ($1,$1,$2,'Apple fixture',$3,'user') on conflict do nothing", [userId, userId + '@example.invalid', tenantId])
    await admin.query("insert into user_roles(tenant_id,user_id,role) values ($1,$2,'user') on conflict do nothing", [tenantId, userId])
  } finally { await admin.end() }
  return { tenantId, userId }
}

describe('an event deleted at Apple disappears in SARA', () => {
  it('when sync names it, when the token expired, without any token, and after the old 14-day reading', async () => {
    const { tenantId, userId } = await user()
    await runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', login: { userId, guest: null } }, async () => {
      const { account } = await integrationAccountService.upsertCaldavAccount({ tenantId, userId,
        appleId: 'owner@example.test', appPassword: 'secret' })
      const run = async () => {
        const fresh = (await integrationAccountService.getActiveAccounts(tenantId, userId, 'caldav'))[0]!
        return (await externalSyncService.syncCalDav(tenantId, userId, fresh)).calendar as any
      }
      const live = async () => (await db.selectFrom('calendar_event').select('title').where('tenant_id', '=', tenantId)
        .where('source_account_id', '=', account.id).where('deleted_at', 'is', null).orderBy('title').execute())
        .map(row => row.title)
      for (const [uid, days] of [['a', 2], ['b', 3], ['c', 4], ['d', 40], ['past', -30], ['stays', 5]] as const) put(uid, days)
      expect(await run()).toMatchObject({ success: true, created: 6 })

      // (a) sync-collection names the deletion.
      remove('a')
      expect(await run()).toMatchObject({ success: true, deleted: 1 })

      // (b) The token expired: everything is read again.
      remove('b', false)
      apple.state.oldestToken = apple.state.log.length + 1
      expect(await run()).toMatchObject({ success: true, deleted: 1 })
      apple.state.oldestToken = 0

      // (d) Stored by the 14-day reading: a cursor with a token and a short window, without `full`.
      const stored = await db.selectFrom('integration_account').select('delta_cursor').where('id', '=', account.id).executeTakeFirstOrThrow()
      const cursor = (stored.delta_cursor as any).calendar
      for (const entry of Object.values(cursor) as any[]) {
        delete entry.full
        entry.window_start = new Date().toISOString()
        entry.window_end = new Date(Date.now() + 14 * 86_400_000).toISOString()
      }
      await db.updateTable('integration_account').set({ delta_cursor: { ...(stored.delta_cursor as any), calendar: cursor } as any })
        .where('id', '=', account.id).execute()
      remove('c', false)
      remove('past', false)
      expect(await run()).toMatchObject({ success: true, deleted: 2 })

      // (c) A calendar without any sync token.
      apple.state.tokens = false
      apple.state.oldestToken = Number.MAX_SAFE_INTEGER
      await run()
      remove('d', false)
      expect(await run()).toMatchObject({ success: true, deleted: 1 })
      expect(await live()).toEqual(['stays'])
    })
  })
})
