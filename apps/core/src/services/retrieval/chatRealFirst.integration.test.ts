// The chat search lists the user's own conversations before test material and loses neither.
import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { closeDatabase, getDatabase } from '../../config/database-runtime'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { PreparedEmbeddingService } from '../prepared-work/PreparedEmbeddingService'
import { deliveredMailKey } from '../read-adapters/EmailReadCursor'
import { ChatReadGatewayService } from './ChatReadGatewayService'

const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
const admin = url ? new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 1 }) }) }) : null
const tenantId = '11111111-1111-4111-8111-111111111111'
const owner = randomUUID(), stranger = randomUUID()
const ids = new Map<string, string>()
const name = (ref: string) => [...ids].find(([, id]) => ref === 'chat_thread:' + id)?.[0]
const search = (question: string, more: { count?: number; continuationToken?: string; deliveredChats?: ReadonlySet<string> } = {}) =>
  runWithDatabaseTenantContext({ tenantId, userId: owner, tenantRole: 'user', isPlatformAdmin: false }, () =>
    new ChatReadGatewayService(getDatabase()).topicSearch({ tenantId, ownerUserId: owner, question, ...more }))

describe.skipIf(!url)('own conversations before test material in the chat search', () => {
  beforeAll(async () => {
    vi.spyOn(PreparedEmbeddingService.prototype, 'embedQuery').mockRejectedValue(new Error('no provider in this test'))
    const run = (query: ReturnType<typeof sql>) => query.execute(admin!)
    await run(sql`SELECT set_config('app.tenant_id',${tenantId},false)`)
    for (const user of [owner, stranger]) {
      await run(sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${user}::uuid,'authenticated','authenticated',${user + '@test.example.com'},'x')`)
      await run(sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role) VALUES (${user}::uuid,${user}::uuid,${user + '@test.example.com'},'Order',${tenantId}::uuid,'user') ON CONFLICT DO NOTHING`)
    }
    // Written oldest first: the ranking alone would put the last ones on top.
    const chats: [string, string, string, object][] = [
      ['own', owner, 'own', {}],
      ['guest', owner, 'guest', { sender: { class: 'owner_delegate', guest: 'Ina' } }],
      ['secondOwn', owner, 'second', {}],
      ['delegate', owner, 'agent run', { sender: { class: 'owner_delegate' } }],
      ['titled', owner, 'TEST run', {}],
      ['lane', owner, 'lane run', { origin: 'lane_test' }],
      ['foreign', stranger, 'foreign', {}],
    ]
    for (const [index, [key, user, title, params]] of chats.entries()) {
      const thread = randomUUID(), at = `2026-03-0${index + 1}T10:00:00Z`
      ids.set(key, thread)
      await run(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility) VALUES (${thread}::uuid,${tenantId}::uuid,${user}::uuid,${title},'private')`)
      await run(sql`INSERT INTO chat_messages(id,thread_id,role,content,message_params,created_at)
        VALUES (${randomUUID()}::uuid,${thread}::uuid,'user','Lindwurm Termin',${JSON.stringify(params)}::jsonb,${at}::timestamptz)`)
    }
  })
  afterAll(async () => { vi.restoreAllMocks(); await admin?.destroy(); await closeDatabase() })

  it('lists own conversations first and reaches every test conversation through the continuation', async () => {
    const pages = [await search('Lindwurm', { count: 2 })]
    while (pages.at(-1)!.continuation_token) pages.push(await search('Lindwurm', { count: 2, continuationToken: pages.at(-1)!.continuation_token! }))
    const threads = pages.flatMap(page => page.threads)
    // Both groups keep the order of the ranking, so only the groups are fixed here. Another user's chat is in neither.
    const names = threads.map(thread => name(thread.ref))
    expect(names.slice(0, 3).sort()).toEqual(['guest', 'own', 'secondOwn'])
    expect(names.slice(3).sort()).toEqual(['delegate', 'lane', 'titled'])
    expect((await search('Lindwurm', { count: 10 })).threads.map(thread => name(thread.ref))).toEqual(names)
    expect(threads.map(thread => Boolean(thread.matched_test_material))).toEqual([false, false, false, true, true, true])
    const said = pages.map(page => page.limitations.find(line => line.includes('remaining conversations are test material'))?.split(' conversations')[0])
    expect(said).toEqual(['3 of the 4 remaining', '2 of the 2 remaining', undefined])
  })

  it('keeps the order behind the conversations an earlier answer delivered', async () => {
    const all = (await search('Lindwurm', { count: 10 })).threads.map(thread => thread.ref)
    const first = await search('Lindwurm', { count: 2 })
    const next = await search('Lindwurm', { count: 10, continuationToken: first.continuation_token!,
      deliveredChats: new Set(first.threads.map(thread => deliveredMailKey(thread))) })
    expect(next.threads.map(thread => thread.ref)).toEqual(all.slice(2))
  })

  it('says so when the whole result is test material', async () => {
    const run = (query: ReturnType<typeof sql>) => query.execute(admin!)
    const thread = randomUUID()
    await run(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility) VALUES (${thread}::uuid,${tenantId}::uuid,${owner}::uuid,'TEST only','private')`)
    await run(sql`INSERT INTO chat_messages(id,thread_id,role,content) VALUES (${randomUUID()}::uuid,${thread}::uuid,'user','Basilisk')`)
    const result = await search('Basilisk')
    expect(result.threads).toHaveLength(1)
    expect(result.limitations).toContain('Every matching conversation of this search is test material.')
  })
})
