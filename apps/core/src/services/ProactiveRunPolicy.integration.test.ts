import pg from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { proactiveQueueWaitExempt } from './ProactiveRunPolicy'
import { createProactiveDisclosureCheck } from './ProactivePolicy'

const id = (n: number) => `81000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const tenant = id(1), owner = id(2), agent = id(3), thread = id(4), session = id(5), run = id(6), turn = id(7)
const otherTenant = id(8), otherUser = id(9), otherSession = id(10)
let close: (() => Promise<void>) | undefined
afterEach(async () => { await close?.(); close = undefined })

async function fixture() {
  // Integration guard proves DATABASE_URL is an isolated test target before this file connects.
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()
  await client.query('BEGIN')
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    const result = await client.query(query.sql, [...query.parameters])
    return { rows: result.rows, numAffectedRows: BigInt(result.rowCount ?? 0) }
  }, streamQuery: async function* () { yield { rows: [] } } }) as never
  const db = new Kysely<any>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  close = async () => { try { await client.query('ROLLBACK') } finally { await db.destroy(); await client.end() } }
  await client.query(`
    CREATE TEMP TABLE user_settings(tenant_id uuid, user_id uuid, key text, value jsonb) ON COMMIT DROP;
    CREATE TEMP TABLE agent_session(id uuid, tenant_id uuid, agent_id uuid, source_entity_id uuid,
      active_run_id uuid, session_type text, source_entity_type text) ON COMMIT DROP;
    CREATE TEMP TABLE chat_threads(id uuid, tenant_id uuid, assigned_agent_id uuid,
      owner_user_id uuid, visibility text, is_archived boolean) ON COMMIT DROP;
    CREATE TEMP TABLE chat_turn(id uuid, tenant_id uuid, thread_id uuid, requested_by_user_id uuid,
      agent_session_id uuid, active_run_id uuid, status text) ON COMMIT DROP;
    CREATE TEMP TABLE agent_session_pending_event(id uuid, tenant_id uuid, session_id uuid,
      event_type text, event_payload jsonb, created_at timestamptz) ON COMMIT DROP;
  `)
  const settings = { schema: 'sara.proactive.settings.v2', thread_id: thread, session_id: session, agent_id: agent }
  await client.query('INSERT INTO user_settings VALUES($1,$2,$3,$4)', [tenant, owner, 'sara.proactive', JSON.stringify(settings)])
  await client.query('INSERT INTO agent_session VALUES($1,$2,$3,$4,$5,$6,$7)', [session, tenant, agent, thread, run, 'chat', 'chat_thread'])
  await client.query('INSERT INTO chat_threads VALUES($1,$2,$3,$4,$5,$6)', [thread, tenant, agent, owner, 'private', false])
  await client.query('INSERT INTO chat_turn VALUES($1,$2,$3,$4,$5,$6,$7)', [turn, tenant, thread, owner, session, run, 'running'])
  return { client, db, queries, settings }
}

describe('9.15 policy SQL on isolated PostgreSQL', () => {
  it('grants queue exemption only to the exact tenant, private owner thread and relational binding in one SELECT', async () => {
    const f = await fixture()
    const check = async (expected: boolean, tenantId = tenant) => {
      const before = f.queries.length
      expect(await proactiveQueueWaitExempt(f.db, tenantId, thread)).toBe(expected)
      expect(f.queries.slice(before)).toHaveLength(1)
      expect(f.queries[before].sql).toMatch(/^select /i)
    }
    await check(true)
    await check(false, otherTenant)
    await f.client.query('UPDATE agent_session SET tenant_id=$1', [otherTenant]); await check(false)
    await f.client.query('UPDATE agent_session SET tenant_id=$1', [tenant])
    await f.client.query('UPDATE chat_threads SET tenant_id=$1', [otherTenant]); await check(false)
    await f.client.query('UPDATE chat_threads SET tenant_id=$1', [tenant])
    await f.client.query('UPDATE chat_threads SET owner_user_id=$1', [otherUser]); await check(false)
    await f.client.query('UPDATE chat_threads SET owner_user_id=$1', [owner])
    await f.client.query("UPDATE chat_threads SET visibility='tenant'"); await check(false)
    await f.client.query("UPDATE chat_threads SET visibility='private',is_archived=true"); await check(false)
    await f.client.query('UPDATE chat_threads SET is_archived=false,assigned_agent_id=$1', [id(11)]); await check(false)
    await f.client.query('UPDATE chat_threads SET assigned_agent_id=$1', [agent])
    await check(true)
    for (const value of [null, {}, { ...f.settings, schema: 'invalid' }, { ...f.settings, agent_id: 'not-a-uuid' },
      { ...f.settings, session_id: 'not-a-uuid' }, { ...f.settings, thread_id: id(12) }]) {
      await f.client.query('UPDATE user_settings SET value=$1', [JSON.stringify(value)])
      await check(false)
    }
    await f.client.query('UPDATE user_settings SET value=$1,key=$2', [JSON.stringify(f.settings), 'other.setting'])
    await check(false)
    await f.client.query("UPDATE user_settings SET key='sara.proactive'")
    await check(true)
  })

  it('selects the newest three carriers plus the exact active older carrier and withholds older siblings without source IO', async () => {
    const f = await fixture()
    const wakes = Array.from({ length: 6 }, (_, index) => id(100 + index))
    // Reverse insertion order and tied dates exercise the explicit created_at/id ordering.
    for (let index = 5; index >= 0; index--) await f.client.query(
      'INSERT INTO agent_session_pending_event VALUES($1,$2,$3,$4,$5,$6)',
      [wakes[index], tenant, session, 'proactive.wakeup', JSON.stringify({ message_id: id(200 + index),
        ...(index === 0 ? { chat_turn_id: turn } : {}) }), new Date(Date.UTC(2026, 10, 3, 0, Math.min(index, 3)))])
    const insertForeign = (eventId: string, tenantId: string, sessionId: string, payload: object) => f.client.query(
      'INSERT INTO agent_session_pending_event VALUES($1,$2,$3,$4,$5,$6)',
      [eventId, tenantId, sessionId, 'proactive.wakeup', JSON.stringify(payload), new Date('2026-11-04T00:00:00Z')])
    await insertForeign(id(300), otherTenant, session, { message_id: id(301) })
    await insertForeign(id(302), tenant, otherSession, { message_id: id(303) })
    await insertForeign(id(304), tenant, session, {}) // No message carrier: must not consume a window slot.
    const scope = { tenantId: tenant, userId: owner, threadId: thread, sessionId: session }
    const check = createProactiveDisclosureCheck()
    for (const [index, wakeId] of wakes.entries()) {
      const result = await check(f.db, scope, [], wakeId)
      expect(result.carrierWithheld).toBe(index === 1 || index === 2)
      expect(result.size).toBe(0)
    }
    expect(f.queries).toHaveLength(1)
    expect(f.queries[0].sql).toMatch(/^select /i)
    // A fresh assembly must re-evaluate active-run authority; a foreign user or changed run cannot retain an old carrier.
    expect((await createProactiveDisclosureCheck()(f.db, { ...scope, userId: otherUser }, [], wakes[0])).carrierWithheld).toBe(true)
    await f.client.query('UPDATE chat_turn SET active_run_id=$1', [id(400)])
    expect((await createProactiveDisclosureCheck()(f.db, scope, [], wakes[0])).carrierWithheld).toBe(true)
    await f.client.query("UPDATE chat_turn SET active_run_id=$1,status='completed'", [run])
    expect((await createProactiveDisclosureCheck()(f.db, scope, [], wakes[0])).carrierWithheld).toBe(true)
  })
})
