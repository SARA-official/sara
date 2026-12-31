// One isolated Schema V1 apply probe for 5.45 G; no live/remote target and no integration suite.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
const url = new URL(process.env.SARA_TEST_ADMIN_DATABASE_URL ?? '')
assert.equal(url.hostname, '127.0.0.1')
assert.equal(url.port, '25432')
assert.match(url.pathname, /^\/sara_test_run_[a-z0-9_]+$/)
const db = new pg.Client({ connectionString: url.href })
await db.connect()
try {
  const catalog = (await db.query(`select relrowsecurity, relforcerowsecurity, pg_get_userbyid(relowner) as owner
    from pg_class where oid = 'public.tool_argument_repair_log'::regclass`)).rows[0]
  assert.deepEqual(catalog, { relrowsecurity: true, relforcerowsecurity: true, owner: 'sara_migration_admin' })
  await db.query('begin')
  const tenants = [randomUUID(), randomUUID()], runs = [randomUUID(), randomUUID()]
  for (let i = 0; i < 2; i++) {
    const agent = randomUUID(), session = randomUUID()
    await db.query(`insert into tenant(id,name) values ($1,'TEST repair log')`, [tenants[i]])
    await db.query(`insert into agent(id,tenant_id,name,role,agent_key,display_name)
      values ($1,$2,'TEST','planner',$1,'TEST')`, [agent, tenants[i]])
    await db.query(`insert into agent_session(id,tenant_id,session_type,source_entity_type,source_entity_id,agent_id)
      values ($1,$2,'chat','chat_thread',$3,$4)`, [session, tenants[i], randomUUID(), agent])
    await db.query(`insert into agent_session_run(id,tenant_id,session_id,model_id) values ($1,$2,$3,'test-model')`, [runs[i], tenants[i], session])
  }
  await db.query('set local role sara_app')
  await db.query(`select set_config('app.is_platform_admin','false',true), set_config('app.tenant_id',$1,true)`, [tenants[0]])
  const insert = `insert into tool_argument_repair_log(tenant_id,run_id,tool,stage,field_paths,before_json,after_json,reason,duration_ms,outcome)
    values ($1,$2,'test','A','["limit"]','{"limit":"8"}','{"limit":8}','schema_numeric_text',1,'executed_ok')`
  await db.query(insert, [tenants[0], runs[0]])
  for (const values of [[tenants[1], runs[1]], [tenants[0], runs[1]]]) {
    await db.query('savepoint denied')
    let code
    try { await db.query(insert, values) } catch (error) { code = error.code }
    await db.query('rollback to savepoint denied')
    assert.equal(code, '42501', 'foreign tenant or run must be denied')
  }
  assert.equal((await db.query('select count(*)::int as n from tool_argument_repair_daily')).rows[0].n, 1)
  assert.equal((await db.query('select a::int from tool_argument_repair_daily')).rows[0].a, 1)
  await db.query(`select set_config('app.tenant_id',$1,true)`, [tenants[1]])
  for (const table of ['tool_argument_repair_log', 'tool_argument_repair_daily', 'tool_argument_repair_daily_reasons']) {
    assert.equal((await db.query(`select count(*)::int as n from ${table}`)).rows[0].n, 0, table)
  }
  await db.query(`select set_config('app.tenant_id','',true)`)
  assert.equal((await db.query('select count(*)::int as n from tool_argument_repair_log')).rows[0].n, 0)
  await db.query('rollback')
  console.log('PASS: Schema V1 migration applied; forced RLS, owner, same-tenant insert, foreign tenant/run denial, both invoker views and missing-context denial.')
} finally { await db.end() }
