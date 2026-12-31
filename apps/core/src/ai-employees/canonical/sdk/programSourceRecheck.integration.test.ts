import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeDatabase, getDatabase } from '../../../config/database-runtime'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { readBackgroundSourceObject } from '../../../services/read-adapters/BackgroundWorkReadAdapter'
import { readCalendarEventContexts } from '../../../services/CalendarEventContext'
import { projectCurrentCalendarVisibility } from '../../../services/today/TodayCalendarVisibility'
import { EmailRetrievalGatewayService } from '../../../services/retrieval/EmailRetrievalGatewayService'
import { assertChatSdkReadEvidenceCurrent } from './sdkHost'

// Knowledge derived from a program is checked again inside the transaction that writes or
// publishes it. Kysely refuses a second transaction on that handle, so every reader the check
// reaches must join the one it was given.
const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
const admin = url ? new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 1 }) }) }) : null
const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '22222222-2222-4222-8222-222222222222'
const [owner, foreign, thread, message, note, asset, version, hat, initiative, task, account, mail, mailThread, calendar] =
  Array.from({ length: 14 }, () => randomUUID())
const scope = { tenantId, userId: owner!, threadId: thread!, sessionId: randomUUID(), runId: randomUUID() }
const evidence = (sourceRefs: string[], noteBodies: string[] = []) => ({ sourceRefs, noteBodies, wikiReads: [], dealReceipts: [] })
const as = <T>(userId: string, action: () => Promise<T>) =>
  runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, action)

describe.skipIf(!url)('program sources are rechecked inside the calling transaction', () => {
  beforeAll(async () => {
    const run = (query: ReturnType<typeof sql>) => query.execute(admin!)
    await run(sql`SELECT set_config('app.tenant_id',${tenantId},false)`)
    for (const id of [owner, foreign]) {
      await run(sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${id}::uuid,'authenticated','authenticated',${id + '@test.example.com'},'x')`)
      await run(sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role) VALUES (${id}::uuid,${id}::uuid,${id + '@test.example.com'},'Recheck',${tenantId}::uuid,'user') ON CONFLICT DO NOTHING`)
      await run(sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES (${tenantId}::uuid,${id}::uuid,'user') ON CONFLICT DO NOTHING`)
    }
    await run(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility) VALUES (${thread}::uuid,${tenantId}::uuid,${owner}::uuid,'Recheck','private')`)
    await run(sql`INSERT INTO chat_messages(id,thread_id,role,content) VALUES (${message}::uuid,${thread}::uuid,'user','recheck me')`)
    await run(sql`INSERT INTO assets(id,tenant_id,owner_id,original_filename,mime,current_version) VALUES (${asset}::uuid,${tenantId}::uuid,${owner}::uuid,'n.md','text/markdown',1)`)
    await run(sql`INSERT INTO asset_versions(id,asset_id,version_number,storage_path,filename,mime,created_by) VALUES (${version}::uuid,${asset}::uuid,1,${asset},'n.md','text/markdown',${owner}::uuid)`)
    await run(sql`INSERT INTO asset_text(asset_version_id,text_plain,text_source) SELECT ${version}::uuid,'note body',(enum_range(NULL::asset_text_source_enum))[1]`)
    await run(sql`INSERT INTO notes(id,tenant_id,owner_id,title,current_asset_id,current_asset_version_id) VALUES (${note}::uuid,${tenantId}::uuid,${owner}::uuid,'Recheck',${asset}::uuid,${version}::uuid)`)
    await run(sql`INSERT INTO hats(id,tenant_id,name) VALUES (${hat}::uuid,${tenantId}::uuid,'Recheck')`)
    await run(sql`INSERT INTO initiative(id,tenant_id,hat_id,name) VALUES (${initiative}::uuid,${tenantId}::uuid,${hat}::uuid,'Recheck')`)
    await run(sql`INSERT INTO task(id,tenant_id,hat_id,title) VALUES (${task}::uuid,${tenantId}::uuid,${hat}::uuid,'Recheck')`)
    await run(sql`INSERT INTO integration_account(id,tenant_id,user_id,account_label,provider,provider_account_id,status) VALUES (${account}::uuid,${tenantId}::uuid,${owner}::uuid,'Recheck','google',${account},'active')`)
    await run(sql`INSERT INTO email_thread(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,last_message_at) VALUES (${mailThread}::uuid,${tenantId}::uuid,${owner}::uuid,'google',${account}::uuid,${mailThread},now())`)
    await run(sql`INSERT INTO email_message(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,subject,thread_id,body_text,received_at) VALUES (${mail}::uuid,${tenantId}::uuid,${owner}::uuid,'google',${account}::uuid,${mail},'Recheck',${mailThread}::uuid,'mail body',now())`)
    await run(sql`INSERT INTO calendar_event(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,title,start_time,end_time) VALUES (${calendar}::uuid,${tenantId}::uuid,${owner}::uuid,'google',${account}::uuid,${calendar},'Recheck',now(),now()+interval '1 hour')`)
  })
  afterAll(async () => { await admin?.destroy(); await closeDatabase() })

  const sources = (): Array<[string, string[], string[]]> => [
    ['chat', [`chat_message:${message}`, `chat_thread:${thread}`], []],
    ['mail', [`email_message:${mail}`, `email_thread:${mailThread}`], []],
    ['records', [`task:${task}`, `initiative:${initiative}`], []],
    ['note body', [`note:${note}`], [`note:${note}`]],
  ]

  it.each(sources())('%s: same answer as on the pool, and earlier writes stay in the one transaction', async (_name, refs, bodies) => {
    const db = getDatabase()
    await as(owner!, () => assertChatSdkReadEvidenceCurrent(db, scope, evidence(refs, bodies)))
    const title = 'atomic ' + randomUUID()
    await expect(as(owner!, () => db.transaction().execute(async trx => {
      await trx.updateTable('chat_threads').set({ title }).where('id', '=', thread!).execute()
      const timeout = async () => (await sql<{ v: string }>`SELECT current_setting('statement_timeout') v`.execute(trx)).rows[0]!.v
      const before = await timeout()
      await assertChatSdkReadEvidenceCurrent(trx, scope, evidence(refs, bodies))
      expect(await timeout()).toBe(before)
      expect((await trx.selectFrom('chat_threads').select('title').where('id', '=', thread!).executeTakeFirstOrThrow()).title).toBe(title)
      throw new Error('ROLL_BACK_TOGETHER')
    }))).rejects.toThrow('ROLL_BACK_TOGETHER')
    const kept = await as(owner!, () => db.selectFrom('chat_threads').select('title').where('id', '=', thread!).executeTakeFirstOrThrow())
    expect(kept.title).not.toBe(title)
  })

  it('keeps every existing refusal inside a transaction', async () => {
    const inside = (userId: string, tenant: string, refs: string[], bodies: string[] = []) =>
      runWithDatabaseTenantContext({ tenantId: tenant, userId, tenantRole: 'user', isPlatformAdmin: false }, () =>
        getDatabase().transaction().execute(trx =>
          assertChatSdkReadEvidenceCurrent(trx, { ...scope, tenantId: tenant, userId }, evidence(refs, bodies))))
    const refused = 'SDK_SOURCE_NOT_AUTHORIZED'
    // Mail and private chats belong to one user; notes and records belong to one workspace.
    await expect(inside(foreign!, tenantId, [`email_message:${mail}`])).rejects.toThrow(refused)
    await expect(inside(foreign!, tenantId, [`email_thread:${mailThread}`])).rejects.toThrow(refused)
    await expect(inside(foreign!, tenantId, [`chat_message:${message}`])).rejects.toThrow(refused)
    await expect(inside(owner!, otherTenantId, [`note:${note}`], [`note:${note}`])).rejects.toThrow(refused)
    await expect(inside(owner!, otherTenantId, [`task:${task}`])).rejects.toThrow(refused)
    await sql`UPDATE assets SET no_ai_usage=true WHERE id=${asset}::uuid`.execute(admin!)
    try { await expect(inside(owner!, tenantId, [`note:${note}`], [`note:${note}`])).rejects.toThrow(refused) }
    finally { await sql`UPDATE assets SET no_ai_usage=false WHERE id=${asset}::uuid`.execute(admin!) }
  })

  it('resolves every source kind an owner reply can carry inside the reply transaction', async () => {
    const refs = [`chat_message:${message}`, `task:${task}`, `initiative:${initiative}`, `note:${note}`,
      `email_message:${mail}`, `email_thread:${mailThread}`, `calendar_event:${calendar}`]
    const onPool: unknown[] = [], inside: unknown[] = []
    for (const ref of refs) onPool.push([ref, (await as(owner!, () => readBackgroundSourceObject(getDatabase(), scope, ref)))?.title])
    await as(owner!, () => getDatabase().transaction().execute(async trx => {
      for (const ref of refs) inside.push([ref, (await readBackgroundSourceObject(trx, scope, ref).catch(error => ({ title: String(error) })))?.title])
    }))
    expect(inside).toEqual(onPool)
    // A thread without a readable conversation body has no title; it must still answer the same.
    expect(onPool.filter(row => (row as unknown[])[1]).map(row => String((row as unknown[])[0]).split(':')[0]))
      .toEqual(['chat_message', 'task', 'initiative', 'note', 'email_message', 'calendar_event'])
  })

  it('projects saved calendar entries for a notice written into a chat', async () => {
    const saved = { items: [{ ref: `calendar_event:${calendar}` }] }
    const read = (db: any) => Promise.all([readCalendarEventContexts(db, scope, [calendar!]).then(map => [...map.keys()]),
      projectCurrentCalendarVisibility(db, scope, saved)])
    const expected = await as(owner!, () => read(getDatabase()))
    expect(expected[0]).toEqual([calendar])
    expect(await as(owner!, () => getDatabase().transaction().execute(trx => read(trx)))).toEqual(expected)
  })

  it('reads a mail quote for a memory entry inside its commit', async () => {
    const read = (db: any) => new EmailRetrievalGatewayService(db).readStoredMessageQuoteCandidates({
      tenantId, userId: owner!, refs: [`email_message:${mail}`], quote: 'mail body' })
    const expected = await as(owner!, () => read(getDatabase()))
    expect(expected.matchingRefs.size).toBe(1)
    expect(await as(owner!, () => getDatabase().transaction().execute(trx => read(trx)))).toEqual(expected)
  })
})
