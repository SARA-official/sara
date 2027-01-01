// Real tables and RLS as sara_app: a mailbox sync between two pages of the contacts list,
// or of the mail of a contact or a company, goes on, and every withdrawal of a right still ends the
// cursor that was signed before it.
import { ContactsV2ListQuerySchema } from '@sara/contracts'
import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Database } from '../../../../config/database'
import {
  createIntegrationAccount,
  createTenantContextTestDb,
  createTestDb,
  ensureTenant,
  id,
  scopedFixtureWrite,
} from '../../../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../../../DatabaseTenantContext'
import { TenantAccessService } from '../../../TenantAccessService'
import { ContactCommunicationReadService } from '../../communication/ContactCommunicationReadService'
import { testFastifyRequest } from '../test-helpers'
import { ContactListReadService } from './ContactListReadService'

const admin = createTestDb()
let db: Kysely<Database>

beforeAll(() => {
  db = createTenantContextTestDb()
})
afterAll(async () => {
  await Promise.all([db?.destroy(), admin.destroy()])
})

const day = 86_400_000
const ago = (days: number) => new Date(Date.now() - days * day)

interface World {
  tenantId: string
  owner: string
  first: string
  second: string
  contacts: string[]
  address: (index: number) => string
}

async function person(tenantId: string, userId: string) {
  await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES(${userId}::uuid,'authenticated','authenticated',${userId + '@example.test'},'x','{}','{}',now(),now())`.execute(admin)
  await sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES(${tenantId}::uuid,${userId}::uuid,'user')`.execute(admin)
  await sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role)
    VALUES (${userId}::uuid,${userId}::uuid,${userId + '@example.test'},'TEST',${tenantId}::uuid,'user') ON CONFLICT DO NOTHING`.execute(admin)
}

async function mail(
  world: Pick<World, 'tenantId'>,
  userId: string,
  accountId: string,
  from: string,
  at: Date,
  count = 1
) {
  await scopedFixtureWrite(admin, world.tenantId, async (trx) => {
    for (let n = 0; n < count; n += 1) {
      const messageId = id()
      await sql`INSERT INTO email_message(id,tenant_id,user_id,source_account_id,source_provider,source_object_id,
          subject,received_at,sent_at,from_email_norm,direction,sync_state)
        VALUES(${messageId}::uuid,${world.tenantId}::uuid,${userId}::uuid,${accountId}::uuid,'imap',${messageId},
          'TEST',${at},${at},${from},'inbound','active')`.execute(trx)
    }
  })
}

/** What a sync writes on the mailbox row: its lease, its cursor, its time, and `updated_at`. */
async function sync(world: World) {
  await scopedFixtureWrite(admin, world.tenantId, async (trx) => {
    await sql`UPDATE integration_account SET last_delta_sync_at = clock_timestamp(),
        delta_cursor = jsonb_build_object('mail', clock_timestamp()::text),
        processing_lease_until = now() + interval '1 minute', updated_at = clock_timestamp()
      WHERE tenant_id = ${world.tenantId}::uuid AND user_id = ${world.owner}::uuid`.execute(trx)
  })
}

async function mailbox(world: World, accountId: string, set: Record<string, unknown>) {
  await scopedFixtureWrite(admin, world.tenantId, async (trx) => {
    await trx.updateTable('integration_account').set(set as never).where('id', '=', accountId).execute()
  })
}

/**
 * Thirty contacts (two pages of 25), each with one recent mail in the first mailbox; the first
 * three have one more in the second one.
 */
async function createWorld(): Promise<World> {
  const tenantId = id()
  const owner = id()
  await ensureTenant(admin, tenantId)
  await person(tenantId, owner)
  const first = await createIntegrationAccount(admin, { tenantId, userId: owner })
  const second = await createIntegrationAccount(admin, { tenantId, userId: owner })
  const contacts = Array.from({ length: 30 }, () => id())
  const address = (index: number) => `c${index}-${tenantId.slice(0, 8)}@example.test`
  const world = { tenantId, owner, first, second, contacts, address }
  await scopedFixtureWrite(admin, tenantId, async (trx) => {
    for (const [index, contactId] of contacts.entries()) {
      const name = `C${String(index).padStart(2, '0')}`
      await sql`INSERT INTO public.contact(id,tenant_id,first_name,last_name,contacts,tags)
        VALUES(${contactId}::uuid,${tenantId}::uuid,${name},'Test',
          ${JSON.stringify({ email: address(index) })}::jsonb,
          ${JSON.stringify({ topic: [`tag-${name}`] })}::jsonb)`.execute(trx)
    }
  })
  for (let index = 0; index < 30; index += 1) {
    await mail(world, owner, first, address(index), ago(1 + index / 100))
    if (index < 3) await mail(world, owner, second, address(index), ago(2))
  }
  await sync(world)
  return world
}

function reader(world: World, userId = world.owner) {
  const service = new ContactListReadService(db, { cursorSecret: Buffer.alloc(32, 7) })
  const request = testFastifyRequest(world.tenantId, userId)
  const as = <T>(work: () => Promise<T>) =>
    runWithDatabaseTenantContext(
      { tenantId: world.tenantId, userId, tenantRole: 'user', isPlatformAdmin: false },
      work
    )
  return {
    read: (query: Record<string, unknown> = {}) => as(() => service.read(request, query)),
    mailPage: (ids: string[]) =>
      as(() =>
        service.readContactMailPage(
          request,
          ContactsV2ListQuerySchema.parse({ mail_metrics: 'deferred' }),
          ids
        )
      ),
    facets: (query: Record<string, unknown>) => as(() => service.readFacets(request, query)),
  }
}

type ListResponse = Awaited<ReturnType<ReturnType<typeof reader>['read']>>

const ids = (response: ListResponse) => response.data!.items.map((item) => item.id)
const cursorOf = (response: ListResponse) => {
  const cursor = response.data!.page_info.next_cursor
  expect(cursor).toEqual(expect.any(String))
  return cursor!
}
const trafficOf = (response: ListResponse, contactId: string) =>
  response.data!.items.find((item) => item.id === contactId)?.traffic?.total.value

/** Every row of a view, followed cursor by cursor to the end. */
async function everyRow(list: ReturnType<typeof reader>, query: Record<string, unknown>) {
  let page = await list.read(query)
  const items = [...page.data!.items]
  while (page.data!.page_info.next_cursor) {
    page = await list.read({ ...query, cursor: page.data!.page_info.next_cursor })
    items.push(...page.data!.items)
  }
  return items
}

describe('a sync between two pages', () => {
  it('goes on without error, gap or double', async () => {
    const world = await createWorld()
    const list = reader(world)
    const page1 = await list.read()
    await sync(world)
    const page2 = await list.read({ cursor: cursorOf(page1) })
    expect(ids(page2)).toHaveLength(5)
    expect(new Set([...ids(page1), ...ids(page2)])).toEqual(new Set(world.contacts))
    expect(page2.scope.permission_revision).toBe(page1.scope.permission_revision)
    expect(page2.data!.page_info.dataset_revision).toBe(page1.data!.page_info.dataset_revision)
  })

  it('goes on for the cursor of the two part read the browser makes', async () => {
    const world = await createWorld()
    const list = reader(world)
    const rows = await list.read({ mail_metrics: 'deferred' })
    const mails = await list.mailPage(ids(rows))
    await sync(world)
    const page2 = await list.read({ cursor: mails.page_info.next_cursor! })
    expect(new Set([...ids(rows), ...ids(page2)])).toEqual(new Set(world.contacts))
    expect(page2.scope.permission_revision).toBe(rows.scope.permission_revision)
  })

  it('goes on when it imports older mail that leaves the order as it is', async () => {
    const world = await createWorld()
    const list = reader(world)
    const page1 = await list.read()
    await mail(world, world.owner, world.first, world.address(29), ago(30), 2)
    await sync(world)
    const page2 = await list.read({ cursor: cursorOf(page1) })
    expect(new Set([...ids(page1), ...ids(page2)])).toEqual(new Set(world.contacts))
    expect(trafficOf(page2, world.contacts[29]!)).toBe(3)
  })

  it('goes on for a facet list', async () => {
    const world = await createWorld()
    const list = reader(world)
    const page1 = await list.facets({ facet: 'tag' })
    await sync(world)
    const page2 = await list.facets({ facet: 'tag', cursor: page1.data!.page_info.next_cursor })
    expect(page2.data!.items).toHaveLength(5)
    expect(
      new Set([...page1.data!.items, ...page2.data!.items].map((item) => item.key)).size
    ).toBe(30)
  })
})

describe('mail that moves a contact ends the cursor, so no row is skipped or repeated', () => {
  const byVolume = { sort: 'volume', order: 'desc' }

  it('older mail imported under the volume sort', async () => {
    const world = await createWorld()
    const list = reader(world)
    const page1 = await list.read(byVolume)
    const cursor = cursorOf(page1)
    const waiting = ids(await list.read({ ...byVolume, cursor }))[0]!
    await mail(world, world.owner, world.first, world.address(world.contacts.indexOf(waiting)), ago(30), 5)
    await expect(list.read({ ...byVolume, cursor })).rejects.toMatchObject({ code: 'stale_cursor' })
    expect((await list.read(byVolume)).scope.permission_revision).toBe(page1.scope.permission_revision)
  })

  it('a mail deleted under the volume sort', async () => {
    const world = await createWorld()
    const list = reader(world)
    const cursor = cursorOf(await list.read(byVolume))
    await scopedFixtureWrite(admin, world.tenantId, async (trx) => {
      await sql`UPDATE email_message SET deleted_at = now() WHERE tenant_id = ${world.tenantId}::uuid
        AND source_account_id = ${world.second}::uuid AND from_email_norm = ${world.address(0)}`.execute(trx)
    })
    await expect(list.read({ ...byVolume, cursor })).rejects.toMatchObject({ code: 'stale_cursor' })
    // 28 contacts now tie at one mail, ordered by their ID: the pages still hold each exactly once.
    const rows = await everyRow(list, byVolume)
    expect(rows).toHaveLength(30)
    expect(new Set(rows.map((item) => item.id))).toEqual(new Set(world.contacts))
    expect(rows.find((item) => item.id === world.contacts[0])?.traffic?.total.value).toBe(1)
  })
})

describe('a withdrawal still ends the cursor signed before it', () => {
  // `traffic` is what the first contact counts afterwards: a removed mailbox takes its mail along,
  // a disconnected one keeps the stored mail readable.
  const withdrawals: Array<[string, Record<string, unknown>, number]> = [
    ['disconnected by withdrawal', { status: 'revoked' }, 2],
    ['blocked until it is connected again', { status: 'error' }, 2],
    ['paused', { status: 'paused' }, 2],
    ['removed with its mail', { capabilities: { mail_archive: true } }, 1],
    ['deleted', { deleted_at: new Date() }, 1],
  ]

  it.each(withdrawals)('mailbox %s', async (_name, set, traffic) => {
    const world = await createWorld()
    const list = reader(world)
    const page1 = await list.read()
    const facets = await list.facets({ facet: 'tag' })
    const cursor = cursorOf(page1)
    await mailbox(world, world.second, set)
    await expect(list.read({ cursor })).rejects.toMatchObject({ code: 'invalid_cursor' })
    await expect(
      list.facets({ facet: 'tag', cursor: facets.data!.page_info.next_cursor })
    ).rejects.toMatchObject({ code: 'invalid_cursor' })
    const after = await list.read()
    expect(after.scope.permission_revision).not.toBe(page1.scope.permission_revision)
    expect(trafficOf(after, world.contacts[0]!)).toBe(traffic)
  })

  it('contact closed (in the trash)', async () => {
    const world = await createWorld()
    const list = reader(world)
    const cursor = cursorOf(await list.read())
    await scopedFixtureWrite(admin, world.tenantId, async (trx) => {
      await sql`UPDATE public.contact SET deleted_at = t.moment, deleted_by = ${world.owner}::uuid,
          purge_at = t.moment + interval '720 hours' FROM (SELECT now() AS moment) t
        WHERE id = ${world.contacts[29]!}::uuid`.execute(trx)
    })
    await expect(list.read({ cursor })).rejects.toMatchObject({ code: 'stale_cursor' })
    expect((await list.read()).data!.count).toMatchObject({ value: 29 })
  })

  it('a shared mailbox of another member is no part of this list, with the share or without', async () => {
    const world = await createWorld()
    const member = id()
    await person(world.tenantId, member)
    const theirs = await createIntegrationAccount(admin, { tenantId: world.tenantId, userId: member })
    await mail(world, member, theirs, world.address(0), ago(1), 4)
    await scopedFixtureWrite(admin, world.tenantId, async (trx) => {
      await sql`INSERT INTO tenant_settings(tenant_id,key,value) VALUES (${world.tenantId}::uuid,'mailbox_read_grants',
        ${JSON.stringify({ owners: { [member]: [world.owner] } })}::jsonb)`.execute(trx)
    })
    const list = reader(world)
    const shared = await list.read()
    expect(shared.scope.account_ids).not.toContain(theirs)
    expect(trafficOf(shared, world.contacts[0]!)).toBe(2)
    await scopedFixtureWrite(admin, world.tenantId, async (trx) => {
      await sql`DELETE FROM tenant_settings WHERE tenant_id = ${world.tenantId}::uuid AND key = 'mailbox_read_grants'`.execute(trx)
    })
    const after = await list.read({ cursor: cursorOf(shared) })
    expect(after.scope.account_ids).not.toContain(theirs)
  })

  it('the cursor belongs to its reader, and a lost membership is refused at the door', async () => {
    const world = await createWorld()
    const member = id()
    await person(world.tenantId, member)
    const cursor = cursorOf(await reader(world).read())
    await expect(reader(world, member).read({ cursor })).rejects.toMatchObject({ code: 'invalid_cursor' })
    const access = new TenantAccessService({ db: admin as never, cacheTtlMs: 0 })
    const resolve = () =>
      access.resolveTenantContextFresh({ userId: world.owner, requestedTenantId: world.tenantId })
    await expect(resolve()).resolves.toMatchObject({ tenantId: world.tenantId })
    await scopedFixtureWrite(admin, world.tenantId, async (trx) => {
      await sql`DELETE FROM user_roles WHERE user_id = ${world.owner}::uuid`.execute(trx)
      await sql`DELETE FROM user_profiles WHERE user_id = ${world.owner}::uuid`.execute(trx)
    })
    await expect(resolve()).rejects.toThrow()
  })
})

/** The world above, with 30 more mails of the first contact and a company of the first two. */
async function createCorrespondence() {
  const world = await createWorld()
  for (let index = 0; index < 30; index += 1)
    await mail(world, world.owner, world.first, world.address(0), ago(3 + index))
  const companyId = id()
  await scopedFixtureWrite(admin, world.tenantId, async (trx) => {
    await sql`INSERT INTO public.company(id,tenant_id,name)
      VALUES(${companyId}::uuid,${world.tenantId}::uuid,'TEST Company')`.execute(trx)
    for (const contactId of world.contacts.slice(0, 2))
      await sql`INSERT INTO public.contact_company(tenant_id,contact_id,company_id,is_current)
        VALUES(${world.tenantId}::uuid,${contactId}::uuid,${companyId}::uuid,true)`.execute(trx)
  })
  return { world, companyId }
}

/** The two mail pages that bind the contact scope: of one contact, and of a company. */
function correspondence(
  { world, companyId }: Awaited<ReturnType<typeof createCorrespondence>>,
  userId = world.owner
) {
  const service = new ContactCommunicationReadService(db, Buffer.alloc(32, 7))
  const request = testFastifyRequest(world.tenantId, userId)
  const as = <T>(work: () => Promise<T>) =>
    runWithDatabaseTenantContext(
      { tenantId: world.tenantId, userId, tenantRole: 'user', isPlatformAdmin: false },
      work
    )
  return {
    contact: (cursor?: string) =>
      as(() => service.read(request, world.contacts[0]!, { section: 'messages', limit: 25, cursor })),
    company: (cursor?: string) =>
      as(() => service.readCompanyMessages(request, companyId, { limit: 25, cursor })),
  }
}

type MailPage = { data: null | { items: Array<{ id: string }>; page_info: { next_cursor: string | null } } }
const next = (page: MailPage) => {
  const cursor = page.data!.page_info.next_cursor
  expect(cursor).toEqual(expect.any(String))
  return cursor!
}
const mailIds = (...pages: MailPage[]) => pages.flatMap((page) => page.data!.items.map((item) => item.id))

// Contact 0 has 32 mails (31 in the first mailbox, 1 in the second), contact 1 has 2 more.
const sides = [
  ['contact', 32],
  ['company', 34],
] as const

describe('the mail of a contact and of a company', () => {
  it.each(sides)('%s: a sync between two pages goes on without error, gap or double', async (side, total) => {
    const set = await createCorrespondence()
    const read = correspondence(set)[side]
    const page1 = await read()
    await sync(set.world)
    const page2 = await read(next(page1))
    expect(mailIds(page1, page2)).toHaveLength(total)
    expect(new Set(mailIds(page1, page2)).size).toBe(total)
    expect(page2.scope.permission_revision).toBe(page1.scope.permission_revision)
  })

  it.each(sides)('%s: a mail that arrives still ends the cursor, as changed values', async (side) => {
    const set = await createCorrespondence()
    const read = correspondence(set)[side]
    const cursor = next(await read())
    await mail(set.world, set.world.owner, set.world.first, set.world.address(0), ago(0))
    await expect(read(cursor)).rejects.toMatchObject({ code: 'stale_cursor' })
  })

  // The last number: mails of each contact that leave with the second mailbox.
  it.each<[string, Record<string, unknown>, number]>([
    ['disconnected by withdrawal', { status: 'revoked' }, 0],
    ['blocked until it is connected again', { status: 'error' }, 0],
    ['paused', { status: 'paused' }, 0],
    ['removed with its mail', { capabilities: { mail_archive: true } }, 1],
    ['deleted', { deleted_at: new Date() }, 1],
  ])('mailbox %s ends both cursors', async (_name, change, gone) => {
    const set = await createCorrespondence()
    const read = correspondence(set)
    const before = { contact: await read.contact(), company: await read.company() }
    await mailbox(set.world, set.world.second, change)
    for (const [side, total] of sides) {
      await expect(read[side](next(before[side]))).rejects.toMatchObject({ code: 'invalid_cursor' })
      const after = await read[side]()
      expect(after.scope.permission_revision).not.toBe(before[side].scope.permission_revision)
      const rest = after.data!.page_info.next_cursor
      // The second mailbox holds one mail of contact 0 and one of contact 1, both in the company.
      expect(mailIds(after, await read[side](rest!))).toHaveLength(total - gone * (side === 'company' ? 2 : 1))
    }
  })

  it('a contact closed (in the trash) ends both cursors', async () => {
    const set = await createCorrespondence()
    const read = correspondence(set)
    const cursors = { contact: next(await read.contact()), company: next(await read.company()) }
    await scopedFixtureWrite(admin, set.world.tenantId, async (trx) => {
      await sql`UPDATE public.contact SET deleted_at = t.moment, deleted_by = ${set.world.owner}::uuid,
          purge_at = t.moment + interval '720 hours' FROM (SELECT now() AS moment) t
        WHERE id = ${set.world.contacts[0]!}::uuid`.execute(trx)
    })
    await expect(read.contact(cursors.contact)).rejects.toMatchObject({ code: 'invalid_cursor' })
    await expect(read.company(cursors.company)).rejects.toMatchObject({ code: 'invalid_cursor' })
  })

  it('a shared mailbox of another member stays out, and that member reads none of this mail', async () => {
    const set = await createCorrespondence()
    const { world } = set
    const member = id()
    await person(world.tenantId, member)
    const theirs = await createIntegrationAccount(admin, { tenantId: world.tenantId, userId: member })
    await mail(world, member, theirs, world.address(0), ago(1), 4)
    await scopedFixtureWrite(admin, world.tenantId, async (trx) => {
      await sql`INSERT INTO tenant_settings(tenant_id,key,value) VALUES (${world.tenantId}::uuid,'mailbox_read_grants',
        ${JSON.stringify({ owners: { [member]: [world.owner], [world.owner]: [member] } })}::jsonb)`.execute(trx)
    })
    const own = correspondence(set)
    for (const [side, total] of sides) {
      const page1 = await own[side]()
      expect(page1.scope.account_ids).not.toContain(theirs)
      expect(mailIds(page1, await own[side](next(page1)))).toHaveLength(total)
      expect((await correspondence(set, member)[side]()).scope.account_ids).toEqual([theirs])
    }
  })
})
