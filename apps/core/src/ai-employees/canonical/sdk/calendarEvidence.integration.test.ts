// The one-statement recheck of calendar events and routines against the reader that serves them, under row
// security. Whatever the single read refuses, the set must refuse, and nothing else.
import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeDatabase, getDatabase } from '../../../config/database-runtime'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { readBackgroundSourceObject } from '../../../services/read-adapters/BackgroundWorkReadAdapter'
import { assertChatSdkReadEvidenceCurrent } from './sdkHost'

const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
const admin = url ? new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 1 }) }) }) : null
const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '22222222-2222-4222-8222-222222222222'
const [owner, colleague, account, colleagueAccount, own, shared, inOwn, inShared, plain, theirs, routine, run, mailThread, mail, thread] =
  Array.from({ length: 15 }, () => randomUUID()) as string[]
const exec = (query: ReturnType<typeof sql>) => query.execute(admin!)
const refused = 'SDK_SOURCE_NOT_AUTHORIZED'
const events = [inOwn!, inShared!, plain!].map(id => `calendar_event:${id}`)
const routines = [`routine:${routine}`, `automation_run:${run}`]

const as = <T>(userId: string, tenant: string, action: () => Promise<T>) =>
  runWithDatabaseTenantContext({ tenantId: tenant, userId, tenantRole: 'user', isPlatformAdmin: false }, action)
const check = (refs: string[], userId = owner!, tenant = tenantId) => as(userId, tenant, () =>
  assertChatSdkReadEvidenceCurrent(getDatabase(), { tenantId: tenant, userId, threadId: thread!, sessionId: randomUUID(), runId: randomUUID() },
    { sourceRefs: refs, noteBodies: [], wikiReads: [], dealReceipts: [] })).then(() => 'admitted', (error: Error) => error.message)
/** The single read, one source at a time: the authority the set is compared with. */
const single = (ref: string, userId = owner!, tenant = tenantId) => as(userId, tenant, () =>
  readBackgroundSourceObject(getDatabase(), { tenantId: tenant, userId }, ref)).then(Boolean, () => false)

describe.skipIf(!url)('set recheck of calendar events and routines on the real gates', () => {
  beforeAll(async () => {
    await exec(sql`SELECT set_config('app.is_platform_admin','true',false), set_config('app.tenant_id',${tenantId},false)`)
    for (const id of [owner, colleague]) {
      await exec(sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${id}::uuid,'authenticated','authenticated',${id + '@test.example.com'},'x')`)
      await exec(sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role) VALUES (${id}::uuid,${id}::uuid,${id + '@test.example.com'},'Recheck',${tenantId}::uuid,'user') ON CONFLICT DO NOTHING`)
      await exec(sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES (${tenantId}::uuid,${id}::uuid,'user') ON CONFLICT DO NOTHING`)
    }
    // Mail may only be used in a private chat, so the check needs one that exists.
    await exec(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility) VALUES (${thread}::uuid,${tenantId}::uuid,${owner}::uuid,'Recheck','private')`)
    for (const [id, user] of [[account, owner], [colleagueAccount, colleague]])
      await exec(sql`INSERT INTO integration_account(id,tenant_id,user_id,account_label,provider,provider_account_id,status) VALUES (${id}::uuid,${tenantId}::uuid,${user}::uuid,'Recheck','google',${id},'active')`)
    for (const [id, role] of [[own, 'owner'], [shared, 'reader']])
      await exec(sql`INSERT INTO external_container(id,tenant_id,user_id,source_provider,source_account_id,product,container_type,source_container_id,name,attributes)
        VALUES (${id}::uuid,${tenantId}::uuid,${owner}::uuid,'google',${account}::uuid,'calendar','calendar',${id},'Recheck',${JSON.stringify({ accessRole: role })}::jsonb)`)
    for (const [id, user, from, calendar] of [[inOwn, owner, account, own], [inShared, owner, account, shared],
      [plain, owner, account, null], [theirs, colleague, colleagueAccount, null]])
      await exec(sql`INSERT INTO calendar_event(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,calendar_container_id,title,start_time,end_time)
        VALUES (${id}::uuid,${tenantId}::uuid,${user}::uuid,'google',${from}::uuid,${id},${calendar}::uuid,'Recheck',now(),now()+interval '1 hour')`)
    await exec(sql`INSERT INTO email_thread(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,last_message_at) VALUES (${mailThread}::uuid,${tenantId}::uuid,${owner}::uuid,'google',${account}::uuid,${mailThread},now())`)
    await exec(sql`INSERT INTO email_message(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,subject,thread_id,body_text,received_at) VALUES (${mail}::uuid,${tenantId}::uuid,${owner}::uuid,'google',${account}::uuid,${mail},'Recheck',${mailThread}::uuid,'mail body',now())`)
    await exec(sql`SET session_replication_role=replica`)
    await exec(sql`INSERT INTO automation(id,tenant_id,name,created_by,signoff_user_id) VALUES (${routine}::uuid,${tenantId}::uuid,'Recheck',${owner}::uuid,${owner}::uuid)`)
    await exec(sql`INSERT INTO automation_trigger(automation_id,trigger_type,schedule_cron,cadence) VALUES (${routine}::uuid,'schedule','0 8 * * *','{}'::jsonb)`)
    await exec(sql`INSERT INTO automation_graph(automation_id,graph_json,graph_hash) VALUES (${routine}::uuid,'{}'::jsonb,'t')`)
    await exec(sql`INSERT INTO automation_run(id,tenant_id,automation_id,trace_id,status) VALUES (${run}::uuid,${tenantId}::uuid,${routine}::uuid,gen_random_uuid(),'success')`)
    await exec(sql`SET session_replication_role=origin`)
  })
  afterAll(async () => { await admin?.destroy(); await closeDatabase() })

  const policy = (type: string, id: string, column: string, value: ReturnType<typeof sql>) => exec(sql`
    INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,${sql.ref(column)}) VALUES (${tenantId}::uuid,${type},${id}::uuid,'t',${value})
    ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET ${sql.ref(column)}=EXCLUDED.${sql.ref(column)}`)

  it('goes on after an event it had read was changed', async () => {
    expect(await check([events[0]!])).toBe('admitted')
    await exec(sql`UPDATE calendar_event SET title='Moved', start_time=now()+interval '1 day', end_time=now()+interval '25 hours', updated_at=now() WHERE id=${inOwn}::uuid`)
    expect(await check([events[0]!])).toBe('admitted')
  })

  it('admits what the single read admits, alone and as one set', async () => {
    for (const ref of [...events, ...routines]) expect([ref, await single(ref), await check([ref])]).toEqual([ref, true, 'admitted'])
    expect(await check([...events, ...routines])).toBe('admitted')
    // An upper-case copy of a reference names the same event.
    expect(await check([events[0]!, `calendar_event:${inOwn!.toUpperCase()}`])).toBe('admitted')
  })

  it.each([
    ['a deleted event', inOwn, (on: boolean) => exec(sql`UPDATE calendar_event SET deleted_at=${on ? sql`now()` : sql`NULL`} WHERE id=${inOwn}::uuid`)],
    ['NoAI on an event', plain, (on: boolean) => policy('calendar_event', plain!, 'no_ai_usage', sql`${on}`)],
    ['a withdrawn event', plain, (on: boolean) => policy('calendar_event', plain!, 'deleted_at', on ? sql`now()` : sql`NULL::timestamptz`)],
    ['a calendar switched off', inOwn, (on: boolean) => exec(sql`UPDATE external_container SET owner_settings=${JSON.stringify(on ? { enabled: false } : {})}::jsonb WHERE id=${own}::uuid`)],
    ['a shared calendar switched off', inShared, (on: boolean) => exec(sql`UPDATE external_container SET owner_settings=${JSON.stringify(on ? { enabled: false } : {})}::jsonb WHERE id=${shared}::uuid`)],
    // The provider sync removes the events of a calendar whose sharing ended.
    ['a shared calendar whose sharing ended', inShared, (on: boolean) => exec(sql`UPDATE calendar_event SET deleted_at=${on ? sql`now()` : sql`NULL`} WHERE calendar_container_id=${shared}::uuid`)],
  ] as const)('refuses the set for %s, like the single read', async (_, id, change) => {
    await change(true)
    try {
      for (const ref of events) {
        const readable = ref !== `calendar_event:${id}`
        expect([ref, await single(ref), await check([ref])]).toEqual([ref, readable, readable ? 'admitted' : refused])
      }
      expect(await check([...events, ...routines])).toBe(refused)
    } finally { await change(false) }
    expect(await check([...events, ...routines])).toBe('admitted')
  })

  it.each([
    ['a deleted routine', routines, (on: boolean) => exec(sql`UPDATE automation_graph SET graph_json=${JSON.stringify(on ? { metadata: { routine_deleted_at: 'x' } } : {})}::jsonb WHERE automation_id=${routine}::uuid`)],
    ['NoAI on a routine', routines, (on: boolean) => policy('automation', routine!, 'no_ai_usage', sql`${on}`)],
    ['NoAI on a run', routines.slice(1), (on: boolean) => policy('automation_run', run!, 'no_ai_usage', sql`${on}`)],
    ['a routine of someone else', routines, (on: boolean) => exec(sql`UPDATE automation SET created_by=${on ? colleague : owner}::uuid, signoff_user_id=${on ? colleague : owner}::uuid WHERE id=${routine}::uuid`)],
  ] as const)('refuses the set for %s', async (_, affected, change) => {
    await exec(sql`SET session_replication_role=replica`)
    await change(true)
    try {
      for (const ref of routines) {
        const readable = !(affected as readonly string[]).includes(ref)
        expect([ref, await single(ref), await check([ref])]).toEqual([ref, readable, readable ? 'admitted' : refused])
      }
      expect(await check([...events, ...routines])).toBe(refused)
    } finally { await change(false); await exec(sql`SET session_replication_role=origin`) }
    expect(await check([...events, ...routines])).toBe('admitted')
  })

  it('refuses the set when the mailbox was withdrawn, while a stored event keeps the answer of its own reader', async () => {
    const message = `email_message:${mail}`
    expect(await check([...events, message])).toBe('admitted')
    await exec(sql`UPDATE integration_account SET status='revoked' WHERE id=${account}::uuid`)
    try {
      expect([await single(message), await check([message]), await check([...events, message])]).toEqual([false, refused, refused])
      expect(await check(events)).toBe(await single(events[0]!) ? 'admitted' : refused)
    } finally { await exec(sql`UPDATE integration_account SET status='active' WHERE id=${account}::uuid`) }
    expect(await check([...events, message])).toBe('admitted')
  })

  it('refuses events of a colleague, of another workspace and unknown ones inside an otherwise valid set', async () => {
    for (const ref of [`calendar_event:${theirs}`, `calendar_event:${randomUUID()}`]) {
      expect([await single(ref), await check([ref]), await check([...events, ref])]).toEqual([false, refused, refused])
    }
    expect([await single(events[0]!, colleague), await check(events, colleague)]).toEqual([false, refused])
    expect([await single(events[0]!, owner, otherTenantId), await check(events, owner, otherTenantId)]).toEqual([false, refused])
    expect(await check([`calendar_event:${theirs}`], colleague)).toBe('admitted')
  })
})
