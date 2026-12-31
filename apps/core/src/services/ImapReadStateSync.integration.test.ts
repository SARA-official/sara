import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { sql } from 'kysely'

/**
 * The real read-state phase and the real IMAP mail sync against a real Schema V1 database. Only the
 * IMAP server and the object storage are fakes.
 */
const imap = vi.hoisted(() => ({
  folders: new Map<string, { uidValidity: bigint; specialUse?: string; messages: Map<number, { seen: boolean; source?: string; date?: Date }> }>(),
  /** UIDs whose FLAGS were downloaded. */
  fetchedFlags: [] as number[],
  searchFails: false,
  objects: new Map<string, Buffer>(),
}))

vi.mock('../lib/auth', async importOriginal => ({
  ...(await importOriginal<typeof import('../lib/auth')>()),
  getSupabaseServiceClient: () => ({ storage: { from: () => ({
    upload: async (key: string, bytes: Uint8Array) => { imap.objects.set(key, Buffer.from(bytes)); return { error: null } },
    download: async (key: string) => imap.objects.has(key)
      ? { data: new Blob([imap.objects.get(key)!]), error: null } : { data: null, error: new Error('missing') },
    remove: async () => ({ error: null }),
  }) } }),
}))

function fakeClient() {
  let open: ReturnType<typeof imap.folders.get>
  const select = async (path: string) => {
    open = imap.folders.get(path)
    if (!open) throw new Error('NO SUCH MAILBOX')
    const mailbox = { path, uidValidity: open.uidValidity, exists: open.messages.size, permanentFlags: new Set<string>(),
      uidNext: Math.max(0, ...open.messages.keys()) + 1 }
    client.mailbox = mailbox
    return mailbox
  }
  const client: any = {
    usable: true,
    mailbox: null,
    capabilities: new Map(),
    enabled: new Set(),
    on: () => {}, connect: async () => {}, logout: async () => {}, close: () => {},
    list: async () => [...imap.folders].map(([path, folder]) => ({ path, name: path, delimiter: '/',
      flags: new Set<string>(), specialUse: folder.specialUse ?? null, status: { messages: folder.messages.size } })),
    mailboxOpen: select,
    getMailboxLock: async (path: string) => { await select(path); return { release: () => {} } },
    search: async (query: Record<string, unknown>) => {
      if (imap.searchFails) return false
      return [...open!.messages].filter(([, message]) => query.seen !== false || !message.seen).map(([uid]) => uid)
    },
    fetch: async function* (range: number[] | string, query: Record<string, unknown>) {
      const uids = Array.isArray(range) ? range : String(range).split(',').flatMap(part => {
        const [from, to] = part.split(':').map(Number)
        return Array.from({ length: (to ?? from!) - from! + 1 }, (_, i) => from! + i)
      })
      for (const uid of uids) {
        const message = open!.messages.get(uid)
        if (!message) continue
        const flags = new Set(message.seen ? ['\\Seen'] : [])
        if (open!.specialUse === '\\Drafts') flags.add('\\Draft')
        if (!query.source) { imap.fetchedFlags.push(uid); yield { uid, flags }; continue }
        // imapflow hands out the envelope date and the internal date as Date objects.
        yield { seq: uid, uid, flags, source: Buffer.from(message.source!), internalDate: message.date,
          envelope: { date: message.date, subject: `draft ${uid}`, from: [{ address: 'me@example.test' }], to: [] } }
      }
    },
  }
  return client
}

import { getDatabase } from '../config/database'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { externalSyncService } from './ExternalSyncService'
import { imapMailboxService } from './ImapMailboxService'
import { refreshStoredImapReadState } from './ImapReadStateSync'
import { integrationAccountService } from './IntegrationAccountService'

const db = getDatabase()
const tenantId = randomUUID()
const userId = randomUUID()
const scoped = <T>(body: () => Promise<T>) =>
  runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'worker', isPlatformAdmin: false }, body)

beforeAll(async () => {
  await db.insertInto('tenant').values({ id: tenantId, name: `read-state-${tenantId}`, created_at: new Date() }).execute()
  await sql`INSERT INTO auth.users (id) VALUES (${userId})`.execute(db)
  await scoped(() => db.insertInto('user_profiles').values({ id: userId, user_id: userId, tenant_id: tenantId,
    email: `${userId}@example.test` } as any).execute())
  vi.spyOn(imapMailboxService, 'createClient').mockImplementation(async () => fakeClient())
  vi.spyOn(integrationAccountService, 'getImapSecret').mockResolvedValue({ password: 'fixture',
    metadata: { host: 'imap.example.test', username: 'me@example.test' } } as any)
})
afterAll(async () => { await db.destroy() })

async function account() {
  const id = randomUUID()
  await db.insertInto('integration_account').values({ id, tenant_id: tenantId, user_id: userId, provider: 'imap',
    account_label: 'imap', provider_account_id: `imap-${id}`, account_email: 'me@example.test', status: 'active',
    enabled_products: {}, capabilities: {}, delta_cursor: {}, processing_attempts: 0 } as any).execute()
  return db.selectFrom('integration_account').selectAll().where('id', '=', id).executeTakeFirstOrThrow() as Promise<any>
}

async function mail(accountId: string, folder: string, uid: number, seen: boolean | null,
  options: { validity?: string; rawOnly?: boolean } = {}) {
  const locator = { folder, uid, uidvalidity: options.validity ?? '7' }
  const row = await db.insertInto('email_message').values({ tenant_id: tenantId, user_id: userId,
    source_provider: 'imap', source_account_id: accountId, source_object_id: randomUUID(), direction: 'inbound', subject: 'mail',
    from_addr: {}, to_addrs: JSON.stringify([]), cc_addrs: JSON.stringify([]), bcc_addrs: JSON.stringify([]),
    reply_to_addrs: JSON.stringify([]), received_at: new Date(), flags: seen === null ? {} : { seen },
    // The database derives the typed locator columns from the raw metadata.
    raw: JSON.stringify(locator),
  } as any).returning('id').executeTakeFirstOrThrow()
  // Older rows carry the locator in the raw metadata only.
  if (options.rawOnly) await sql`UPDATE email_message SET imap_folder = NULL, imap_uid = NULL, imap_uidvalidity = NULL
    WHERE id = ${row.id}`.execute(db)
  // As on Demo: the database clock stamps microseconds, which a JavaScript Date cannot hold.
  await sql`UPDATE email_message SET flags = flags WHERE id = ${row.id}`.execute(db)
  return row.id
}

const seenById = async (accountId: string) => Object.fromEntries((await db.selectFrom('email_message')
  .select(['id', sql<string | null>`flags->>'seen'`.as('seen')]).where('source_account_id', '=', accountId).execute())
  .map(row => [row.id, row.seen]))
const versions = async (accountId: string) => (await sql<any>`SELECT id, xmin::text AS v FROM email_message
  WHERE source_account_id = ${accountId} ORDER BY id`.execute(db)).rows

function folder(messages: Array<[number, boolean]>, uidValidity = 7n) {
  return { uidValidity, messages: new Map(messages.map(([uid, seen]) => [uid, { seen }])) }
}

describe('IMAP stored read state', () => {
  it('applies every changed read state once and downloads flags only where needed', () => scoped(async () => {
    const owner = await account()
    imap.folders.clear()
    imap.folders.set('INBOX', folder([[1, true], [2, false], [3, false], [4, true], [5, false]]))
    imap.folders.set('Archive', folder([[1, false], [2, true]]))
    const ids = {
      readNow: await mail(owner.id, 'INBOX', 1, false),
      unreadNow: await mail(owner.id, 'INBOX', 2, true),
      stillUnread: await mail(owner.id, 'INBOX', 3, false),
      stillRead: await mail(owner.id, 'INBOX', 4, true),
      neverRecorded: await mail(owner.id, 'INBOX', 5, null),
      gone: await mail(owner.id, 'INBOX', 99, false),
      otherFolder: await mail(owner.id, 'Archive', 1, true),
      legacy: await mail(owner.id, 'Archive', 2, false, { rawOnly: true }),
    }
    const first = await refreshStoredImapReadState(owner)
    const stored = await seenById(owner.id)
    expect(Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, stored[id]]))).toEqual({
      readNow: 'true', unreadNow: 'false', stillUnread: 'false', stillRead: 'true', neverRecorded: 'false',
      gone: 'false', otherFolder: 'false', legacy: 'true' })
    expect(first).toMatchObject({ changed: 5, concurrent: 0, missing: 1, checked: 7, complete: false })

    const before = await versions(owner.id)
    imap.fetchedFlags.length = 0
    expect(await refreshStoredImapReadState(owner)).toMatchObject({ changed: 0, concurrent: 0, missing: 1 })
    expect(await versions(owner.id)).toEqual(before)
    // Only the stored-unread mail that the server no longer lists as unread is looked at again.
    expect(imap.fetchedFlags).toEqual([])

    // Offsetting changes while nothing ran (same unread count) are both picked up.
    imap.folders.get('INBOX')!.messages.get(2)!.seen = true
    imap.folders.get('INBOX')!.messages.get(4)!.seen = false
    expect(await refreshStoredImapReadState(owner)).toMatchObject({ changed: 2, concurrent: 0 })
    expect(await seenById(owner.id)).toMatchObject({ [ids.unreadNow]: 'true', [ids.stillRead]: 'false' })
  }))

  it('never invents a read state after a new UIDVALIDITY, a missing folder or a failed search', () => scoped(async () => {
    const owner = await account()
    imap.folders.clear()
    imap.folders.set('INBOX', folder([[1, true]], 8n))
    imap.folders.set('Work', folder([[1, true]]))
    await mail(owner.id, 'INBOX', 1, false)
    await mail(owner.id, 'Gone', 1, false)
    await mail(owner.id, 'Work', 1, false)
    const before = await versions(owner.id)
    imap.searchFails = true
    expect(await refreshStoredImapReadState(owner)).toMatchObject({ changed: 0, missing: 3, checked: 0, complete: false })
    expect(await versions(owner.id)).toEqual(before)
    imap.searchFails = false
    // INBOX was rebuilt on the server: the stored UID now names another message.
    expect(await refreshStoredImapReadState(owner)).toMatchObject({ changed: 1, missing: 2, checked: 1 })
    // Once the mail sync stored the new identity, its read state follows.
    const renewed = await mail(owner.id, 'INBOX', 1, false, { validity: '8' })
    expect(await refreshStoredImapReadState(owner)).toMatchObject({ changed: 1 })
    expect((await seenById(owner.id))[renewed]).toBe('true')
  }))

  it('mirrors an unchanged draft folder without rewriting it', () => scoped(async () => {
    const owner = await account()
    imap.folders.clear()
    const source = (uid: number) => ['From: me@example.test', 'To: you@example.test', `Subject: draft ${uid}`,
      `Message-ID: <draft-${uid}-${owner.id}@example.test>`, 'Date: Mon, 01 Jan 2024 10:00:00 +0000', '', 'text'].join('\r\n')
    imap.folders.set('Drafts', { uidValidity: 7n, specialUse: '\\Drafts', messages: new Map([1, 2].map(uid =>
      [uid, { seen: true, source: source(uid), date: new Date('2024-01-01T10:00:00Z') }])) })
    const run = async () => externalSyncService.syncImapMail(tenantId, userId,
      await db.selectFrom('integration_account').selectAll().where('id', '=', owner.id).executeTakeFirstOrThrow() as any,
      { rangeMode: 'all', resumeMode: 'restart' })
    const initial = await run()
    expect(initial.errors).toEqual([])
    expect(initial).toMatchObject({ success: true, created: 2 })
    const before = await versions(owner.id)
    expect(await run()).toMatchObject({ success: true, created: 0, updated: 0, skipped: 2 })
    expect(await versions(owner.id)).toEqual(before)
    // A real edit of one draft on the server is still taken over.
    imap.folders.get('Drafts')!.messages.get(1)!.seen = false
    expect(await run()).toMatchObject({ updated: 1, skipped: 1 })
  }))
})
