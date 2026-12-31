// Which login may read an open turn for an answer, against the real functions and row security. The logins are the
// real ones: SET SESSION AUTHORIZATION changes what session_user says, as another connection would.
import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Database } from '../../config/database'
import { dbStatementCounterPlugin, measureDbStatements } from '../../config/db-statement-counter'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { readChatContinuity } from './chatContinuity'
import { readHotDispatchBinding } from './chatDispatch'
import { readChatInstructions } from './chatInstructions'
import { readChatSource, type ChatSourceKey } from './chatSource'

const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
const db = url ? new Kysely<Database>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 1, idleTimeoutMillis: 0 }) }), plugins: [dbStatementCounterPlugin] }) : null!
const exec = (query: ReturnType<typeof sql>) => query.execute(db)
const [tenantId, otherTenantId, actorId, strangerId, agentId] = Array.from({ length: 5 }, () => randomUUID()) as [string, string, string, string, string]
const [release, replaced] = ['a'.repeat(40), 'b'.repeat(40)]

type Login = { login: 'sara_app' | 'sara_demo_hot'; sha?: string; actor?: string; tenant?: string }
const regular: Login = { login: 'sara_app' }
const hot: Login = { login: 'sara_demo_hot', sha: release }

/** One transaction as this login, with the role it takes and the person it works for. */
const as = <T>({ login, sha, actor = actorId, tenant = tenantId }: Login, work: (trx: Kysely<Database>) => Promise<T>) => runWithDatabaseTenantContext(
  { tenantId: tenant, userId: actor, tenantRole: 'user', isPlatformAdmin: false }, () => db.transaction().execute(async trx => {
  await sql`SET LOCAL SESSION AUTHORIZATION ${sql.id(login)}`.execute(trx)
  await sql`SET LOCAL ROLE sara_app`.execute(trx)
  await sql`SELECT set_config('app.tenant_id',${tenant},true), set_config('app.user_id',${actor},true), set_config('app.is_platform_admin','false',true),
    set_config('sara.hot_generation',${sha ? '1' : ''},true), set_config('sara.hot_release_sha',${sha ?? ''},true)`.execute(trx)
  return work(trx)
}))

async function accept(generation: 0 | 1, status = 'dispatching') {
  const [threadId, sessionId, earlier, earlierAnswer, earlierTurn, messageId, turnId, eventId] = Array.from({ length: 8 }, () => randomUUID()) as string[]
  await exec(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility,demo_hot_generation) VALUES (${threadId}::uuid,${tenantId}::uuid,${actorId}::uuid,'Ownership','private',${generation})`)
  await exec(sql`INSERT INTO agent_session(id,tenant_id,session_type,source_entity_type,source_entity_id,agent_id,demo_hot_generation)
    VALUES (${sessionId}::uuid,${tenantId}::uuid,'chat','chat_thread',${threadId}::uuid,${agentId}::uuid,${generation})`)
  for (const [id, role, content, ago] of [[earlier, 'user', 'Before?', 3], [earlierAnswer, 'assistant', 'Before.', 2], [messageId, 'user', 'And now?', 0]] as const)
    await exec(sql`INSERT INTO chat_messages(id,thread_id,role,content,created_at,demo_hot_generation) VALUES (${id}::uuid,${threadId}::uuid,${role},${content},clock_timestamp()-${ago + ' minutes'}::interval,${generation})`)
  for (const [id, message, state, answer, ago] of [[earlierTurn, earlier, 'completed', earlierAnswer, 3], [turnId, messageId, status, null, 0]] as const)
    await exec(sql`INSERT INTO chat_turn(id,tenant_id,thread_id,user_message_id,requested_by_user_id,agent_id,agent_session_id,status,final_message_id,queue_job_id,demo_dispatch_id,created_at,demo_hot_generation)
      VALUES (${id}::uuid,${tenantId}::uuid,${threadId}::uuid,${message}::uuid,${actorId}::uuid,${agentId}::uuid,${sessionId}::uuid,${state},${answer}::uuid,${'ai_employee_chat_turn_' + id},${randomUUID()}::uuid,clock_timestamp()-${ago + ' minutes'}::interval,${generation})`)
  await exec(sql`UPDATE chat_messages SET chat_turn_id=${earlierTurn}::uuid WHERE id=${earlierAnswer}::uuid`)
  await exec(sql`INSERT INTO agent_session_pending_event(id,tenant_id,session_id,event_type,event_payload,demo_hot_generation)
    VALUES (${eventId}::uuid,${tenantId}::uuid,${sessionId}::uuid,'chat.message.created',${JSON.stringify({ message_id: messageId, chat_turn_id: turnId })}::jsonb,${generation})`)
  return { tenantId, actorId, threadId, turnId, messageId, sessionId, agentId } as ChatSourceKey
}
const reads = (who: Login, key: ChatSourceKey) => as(who, async trx => {
  const source = await readChatSource(trx, key), before = await readChatContinuity(trx, source)
  await readChatInstructions(trx, key)
  return [source.content, before?.answer?.text]
})
const refused = (who: Login, key: ChatSourceKey) => expect(reads(who, key)).rejects.toThrow('CHAT_START_SOURCE_UNAVAILABLE')

describe.skipIf(!url)('SARA answers exactly the chats that her own installation has accepted', () => {
  let own: ChatSourceKey, ofHot: ChatSourceKey
  beforeAll(async () => {
    await exec(sql`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='sara_demo_hot') THEN CREATE ROLE sara_demo_hot NOINHERIT; END IF; END $$`)
    await exec(sql`GRANT sara_app TO sara_demo_hot`)
    await exec(sql`INSERT INTO tenant(id,name) VALUES (${tenantId}::uuid,'Ownership'),(${otherTenantId}::uuid,'Other')`)
    for (const id of [actorId, strangerId]) {
      const email = id + '@test.example.com'
      await exec(sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${id}::uuid,'authenticated','authenticated',${email},'x')`)
      await exec(sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role) VALUES (${id}::uuid,${id}::uuid,${email},'Owner',${tenantId}::uuid,'user') ON CONFLICT DO NOTHING`)
      await exec(sql`UPDATE user_profiles SET tenant_id=${tenantId}::uuid, is_active=true WHERE user_id=${id}::uuid`)
      await exec(sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES (${tenantId}::uuid,${id}::uuid,'user') ON CONFLICT DO NOTHING`)
    }
    await exec(sql`INSERT INTO agent(id,tenant_id,name,role,agent_key,display_name) VALUES (${agentId}::uuid,${tenantId}::uuid,'ownership','communicator',${'own-' + agentId},'SARA')`)
    await exec(sql`INSERT INTO demo_hot_chat_activation(singleton,generation,release_sha,tenant_id,owner_user_id,phase) VALUES (true,1,${release},${tenantId}::uuid,${actorId}::uuid,'open')`)
    own = await accept(0)
    ofHot = await accept(1)
    // The first read loads the code of the memory reader, which takes longer than any read.
    await reads(hot, ofHot)
  }, 180_000)
  afterAll(async () => { await exec(sql`DELETE FROM demo_hot_chat_activation`); await db.destroy() })

  it('the regular login reads its own turn with its history, and no open turn of Hot', async () => {
    expect(await reads(regular, own)).toEqual(['And now?', 'Before.'])
    await refused(regular, ofHot)
  })
  it('the activated Hot release reads only turns of Hot', async () => {
    const { value, snapshot } = await measureDbStatements(() => reads(hot, ofHot))
    console.log(`[statements] source, history and instructions of a turn: ${snapshot.total}`)
    expect(value).toEqual(['And now?', 'Before.'])
    await refused(hot, own)
  })
  it('a replaced Hot release reads nothing, and after the way back it reads again', async () => {
    const old: Login = { ...hot, sha: replaced }
    await refused(old, ofHot)
    await refused(old, own)
    try {
      await exec(sql`UPDATE demo_hot_chat_activation SET release_sha=${replaced}`)
      expect(await reads(old, ofHot)).toEqual(['And now?', 'Before.'])
      await refused(hot, ofHot)
      await exec(sql`UPDATE demo_hot_chat_activation SET release_sha=${release}, phase='draining'`)
      expect(await reads(hot, ofHot)).toEqual(['And now?', 'Before.'])
    } finally { await exec(sql`UPDATE demo_hot_chat_activation SET release_sha=${release}, phase='open'`) }
  })
  it('a finished turn of Hot is visible history for the regular login, but never one to answer', async () => {
    await refused(regular, await accept(1, 'completed'))
  })
  it('another person, another workspace, a stopped turn and a message closed to AI stay refused', async () => {
    await refused({ ...regular, actor: strangerId }, own)
    await refused({ ...regular, actor: strangerId }, { ...own, actorId: strangerId })
    await refused({ ...regular, tenant: otherTenantId }, own)
    const stopped = await accept(0), closed = await accept(0)
    await exec(sql`UPDATE chat_turn SET cancel_requested_at=now() WHERE id=${stopped.turnId}::uuid`)
    await exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,no_ai_usage) VALUES (${tenantId}::uuid,'chat_message',${closed.messageId}::uuid,'t',true)`)
    await refused(regular, stopped)
    await refused(regular, closed)
  })
  it('the delivery binding of Hot follows the same rule', async () => {
    const binding = (who: Login, { turnId }: ChatSourceKey) => as(who, trx => readHotDispatchBinding(trx, { tenantId, turnId }))
    expect(await binding(hot, ofHot)).toMatchObject({ id: ofHot.turnId, demo_hot_generation: 1, release_sha: release })
    await expect(binding(hot, own)).rejects.toThrow('HOT_CHAT_DISPATCH_NOT_OWNED')
    await expect(binding({ ...hot, sha: replaced }, ofHot)).rejects.toThrow('HOT_CHAT_DISPATCH_NOT_OWNED')
    await expect(binding(regular, ofHot)).rejects.toThrow('HOT_CHAT_DISPATCH_NOT_OWNED')
  })
})
