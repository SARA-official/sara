// One isolated Schema V1 lifecycle; never accepts a shared or live database URL.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
const { Client } = createRequire(import.meta.url)('pg')
const url = new URL(process.env.SARA_TEST_ADMIN_DATABASE_URL ?? '')
assert.ok(['localhost', '127.0.0.1'].includes(url.hostname))
assert.equal(url.port, '25432')
assert.match(url.pathname, /^\/sara_test_/)
const ALPHA = '11111111-1111-4111-8111-111111111111'
const BETA = '22222222-2222-4222-8222-222222222222'
const clients = []
async function connect(role = null, tenant = ALPHA) {
  const client = new Client({ connectionString: url.toString() })
  clients.push(client)
  await client.connect()
  await client.query("SET statement_timeout='15s'")
  // Tiny synthetic tables otherwise choose sequential scans and produce unrelated SSI
  // predicate conflicts across different task IDs. Isolate the epoch's write/write conflict.
  await client.query('SET enable_seqscan=off')
  if (role) await client.query(`SET ROLE ${role}`)
  await client.query(`SELECT set_config('app.tenant_id',$1,false),
    set_config('app.is_platform_admin','false',false)`, [tenant])
  return client
}
const admin = await connect()
await admin.query("SELECT set_config('app.is_platform_admin','true',false)")
const reader = await connect('sara_app')
const writers = await Promise.all(Array.from({ length: 8 }, () => connect('sara_app')))
const epoch = async (client = reader, tenant = ALPHA) => BigInt((await client.query(
  'SELECT (SELECT epoch FROM public.board_query_epoch_current WHERE tenant_id=$1) AS epoch', [tenant]
)).rows[0].epoch)
const receipts = []
try {
  const hat = (await admin.query(`INSERT INTO public.hats(tenant_id,name)
    VALUES($1,'Board epoch concurrency proof') RETURNING id`, [ALPHA])).rows[0].id
  const tasks = (await admin.query(`INSERT INTO public.task(tenant_id,hat_id,title)
    SELECT $1,$2,'Epoch isolated writer '||n FROM generate_series(1,8) n RETURNING id`, [ALPHA, hat])).rows.map(row => row.id)
  const catalog = (await admin.query(`SELECT pg_get_userbyid(relowner) AS owner,
    relrowsecurity,relforcerowsecurity FROM pg_class
    WHERE oid='public.board_query_epoch_writer_counter'::regclass`)).rows[0]
  assert.deepEqual(catalog, { owner: 'sara_migration_admin', relrowsecurity: true, relforcerowsecurity: true })
  const census = (await admin.query(`SELECT count(*)::int AS count,
    bool_and((tgtype & 1)=0) AS statement_only,
    bool_and(tgoldtable IS NOT NULL OR tgnewtable IS NOT NULL) AS transitions
    FROM pg_trigger WHERE tgfoid='public.board_query_epoch_bump_trigger_v1()'::regprocedure AND NOT tgisinternal`)).rows[0]
  assert.deepEqual(census, { count: 75, statement_only: true, transitions: true })
  for (const privilege of ['INSERT','UPDATE','DELETE']) {
    assert.equal((await admin.query(`SELECT has_table_privilege('sara_app',
      'public.board_query_epoch_writer_counter',$1) AS allowed`, [privilege])).rows[0].allowed, false)
  }

  // A/B uses the exact pre-change advance and deferred-row trigger body from immutable history.
  // Only this disposable database is changed. Restore the new function and statement bindings
  // before the after-probe; do not weaken or edit the historical migration/test contract.
  const newAdvance = (await admin.query(`SELECT pg_get_functiondef(
    'public.board_query_epoch_advance_v1(uuid)'::regprocedure) AS definition`)).rows[0].definition
  const taskTriggers = (await admin.query(`SELECT tgname,pg_get_triggerdef(oid) AS definition
    FROM pg_trigger WHERE tgrelid='public.task'::regclass
      AND tgfoid='public.board_query_epoch_bump_trigger_v1()'::regprocedure`)).rows
  const legacy = readFileSync(new URL('../../../../../database/archive/schema-v1-folded-2026-10-05/migrations/V20260924220000__board_query_epoch.sql', import.meta.url), 'utf8')
  const oldAdvance = legacy.match(/CREATE OR REPLACE FUNCTION public\.board_query_epoch_advance_v1\(p_tenant_id UUID\)[\s\S]*?\$board_query_epoch_advance\$;/)?.[0]
  const oldTrigger = legacy.match(/CREATE OR REPLACE FUNCTION public\.board_query_epoch_bump_trigger_v1\(\)[\s\S]*?\$board_query_epoch_bump_trigger\$;/)?.[0]
  assert.ok(oldAdvance && oldTrigger)
  await admin.query('BEGIN')
  await admin.query(oldAdvance)
  await admin.query(oldTrigger.replace('board_query_epoch_bump_trigger_v1()', 'board_query_epoch_legacy_probe_trigger()'))
  await admin.query('ALTER FUNCTION public.board_query_epoch_legacy_probe_trigger() OWNER TO sara_migration_admin')
  for (const trigger of taskTriggers) await admin.query(`DROP TRIGGER ${trigger.tgname} ON public.task`)
  await admin.query(`CREATE CONSTRAINT TRIGGER board_query_epoch_bump AFTER INSERT OR UPDATE OR DELETE ON public.task
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.board_query_epoch_legacy_probe_trigger()`)
  await admin.query('COMMIT')
  try {
    for (const isolation of ['REPEATABLE READ', 'SERIALIZABLE']) {
      const [a,b] = writers
      await Promise.all([a,b].map(async (client, index) => {
        await client.query(`BEGIN ISOLATION LEVEL ${isolation}`)
        await client.query('SELECT id FROM public.task WHERE id=$1', [tasks[index]])
        await client.query('UPDATE public.task SET title=title||$2 WHERE id=$1', [tasks[index], ' legacy'])
      }))
      await a.query('COMMIT')
      await assert.rejects(b.query('COMMIT'), error => error.code === '40001')
      await b.query('ROLLBACK')
      receipts.push({ phase: 'legacy', isolation, committed: 1, serializationFailures: 1 })
    }
  } finally {
    for (const writer of writers) await writer.query('ROLLBACK')
    await admin.query('BEGIN')
    await admin.query('DROP TRIGGER board_query_epoch_bump ON public.task')
    await admin.query(newAdvance)
    for (const trigger of taskTriggers) await admin.query(trigger.definition)
    await admin.query('DROP FUNCTION public.board_query_epoch_legacy_probe_trigger()')
    await admin.query('COMMIT')
  }

  for (const isolation of ['REPEATABLE READ', 'SERIALIZABLE']) {
    // Reuse the same backend on a second round: prove both first INSERT and later own-row UPDATE.
    for (let round = 0; round < 2; round++) {
      const before = await epoch()
      const started = performance.now()
      await Promise.all(writers.map(async (client, index) => {
        await client.query(`BEGIN ISOLATION LEVEL ${isolation}`)
        await client.query('SELECT id FROM public.task WHERE id=$1', [tasks[index]])
        await client.query('UPDATE public.task SET title=title||$2 WHERE id=$1', [tasks[index], ' striped'])
        // Duplicate explicit bump in the same transaction must not add another contribution.
        await client.query('SELECT public.board_query_epoch_bump_v1($1)', [ALPHA])
      }))
      // Reverse commit order demonstrates that every late commit advances the visible fence.
      for (let index = writers.length-1; index >= 0; index--) {
        await writers[index].query('COMMIT')
        assert.equal(await epoch(), before + BigInt(writers.length-index))
      }
      receipts.push({ phase: 'writer_counters', isolation, round, committed: 8,
        serializationFailures: 0, elapsedMs: Math.round(performance.now()-started) })
    }
  }

  const writer = writers[0]
  let before = await epoch()
  await writer.query('BEGIN')
  const bulk = await writer.query(`INSERT INTO public.task(tenant_id,hat_id,title)
    SELECT $1,$2,'Epoch bulk proof '||n FROM generate_series(1,50) n RETURNING id`, [ALPHA,hat])
  await writer.query("UPDATE public.task SET title=title||' bulk-update' WHERE id=ANY($1::uuid[])", [bulk.rows.map(row => row.id)])
  await writer.query('DELETE FROM public.task WHERE id=ANY($1::uuid[])', [bulk.rows.map(row => row.id)])
  await writer.query("INSERT INTO public.company(tenant_id,name) VALUES($1,'Epoch multi-source proof')", [ALPHA])
  await writer.query('COMMIT')
  assert.equal(await epoch(), before+1n, '50-row INSERT/UPDATE/DELETE and a second source bump once per transaction')
  before = await epoch()
  await writer.query('BEGIN')
  await writer.query('UPDATE public.task SET title=title||\' rollback\' WHERE id=$1', [tasks[0]])
  assert.equal(await epoch(), before, 'uncommitted source changes cannot stale another snapshot')
  await writer.query('ROLLBACK')
  assert.equal(await epoch(), before, 'rollback does not advance the fence')
  await writer.query('BEGIN')
  await writer.query('SAVEPOINT undo_bump')
  await writer.query('UPDATE public.task SET title=title||\' savepoint\' WHERE id=$1', [tasks[0]])
  await writer.query('ROLLBACK TO SAVEPOINT undo_bump')
  await writer.query('UPDATE public.task SET title=title||\' kept\' WHERE id=$1', [tasks[0]])
  await writer.query('COMMIT')
  assert.equal(await epoch(), before+1n, 'savepoint rollback restores both contribution and guard')

  // Reader pagination fence and source rows share exactly the same MVCC visibility.
  await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  before = await epoch()
  const oldTitle = (await reader.query('SELECT title FROM public.task WHERE id=$1', [tasks[0]])).rows[0].title
  await writer.query('UPDATE public.task SET title=title||\' after-page\' WHERE id=$1', [tasks[0]])
  assert.equal(await epoch(), before)
  assert.equal((await reader.query('SELECT title FROM public.task WHERE id=$1', [tasks[0]])).rows[0].title, oldTitle)
  await reader.query('COMMIT')
  assert.equal(await epoch(), before+1n, 'a new page request rejects the old epoch fence')
  assert.notEqual((await reader.query('SELECT title FROM public.task WHERE id=$1', [tasks[0]])).rows[0].title, oldTitle)

  const beta = await connect('sara_app', BETA)
  const betaBefore = await epoch(beta, BETA)
  assert.equal((await beta.query('SELECT (SELECT epoch FROM public.board_query_epoch_current WHERE tenant_id=$1) AS epoch', [ALPHA])).rows[0].epoch, null)
  await assert.rejects(beta.query('SELECT public.board_query_epoch_bump_v1($1)', [ALPHA]), error => error.code === '42501')
  await assert.rejects(beta.query('SELECT public.board_query_epoch_advance_v1($1)', [ALPHA]), error => error.code === '42501')
  await writer.query('UPDATE public.task SET title=title||\' tenant-alpha\' WHERE id=$1', [tasks[0]])
  assert.equal(await epoch(beta, BETA), betaBefore, 'other-tenant writes leave this tenant fence unchanged')
  const unscoped = await connect('sara_app', '')
  assert.equal((await unscoped.query('SELECT (SELECT epoch FROM public.board_query_epoch_current WHERE tenant_id=$1) AS epoch', [ALPHA])).rows[0].epoch, null)
  assert.equal((await unscoped.query('SELECT * FROM public.board_query_epoch_writer_counter')).rowCount, 0)

  const profileIds = (await admin.query(`INSERT INTO auth.users(id,email)
    SELECT gen_random_uuid(),'epoch-profile-'||n||'@example.test' FROM generate_series(1,2) n RETURNING id`)).rows.map(row => row.id)
  await admin.query(`INSERT INTO public.user_profiles(id,user_id,tenant_id,email,role)
    VALUES($1,$1,$2,'epoch-profile-proof@example.test','user')`, [profileIds[0],ALPHA])
  before = await epoch()
  await admin.query(`UPDATE public.user_profiles SET avatar_url='https://example.test/avatar.png' WHERE id=$1`, [profileIds[0]])
  assert.equal(await epoch(), before, 'profile content alone does not change the access fence')
  await admin.query(`UPDATE public.user_profiles SET id=$2,role='viewer' WHERE id=$1`, profileIds)
  assert.equal(await epoch(), before+1n, 'an access change accompanying a profile PK change still invalidates')

  // A privileged source writer without app context must still commit and invalidate.
  before = await epoch()
  await admin.query(`SELECT set_config('app.tenant_id','',false),set_config('app.is_platform_admin','false',false)`)
  await admin.query('UPDATE public.task SET title=title||\' no-context\' WHERE id=$1', [tasks[0]])
  assert.equal(await epoch(), before+1n)

  // A restricted writer does not need SELECT on either the source or counter tables.
  await admin.query(`CREATE ROLE board_epoch_insert_only NOLOGIN`)
  await admin.query(`GRANT USAGE ON SCHEMA public TO board_epoch_insert_only`)
  await admin.query(`GRANT INSERT ON public.task TO board_epoch_insert_only`)
  // The existing independent Lagebild source trigger joins user_profiles, even for an
  // unassigned task. Grant its established dependency, without SELECT on task/counters.
  await admin.query(`GRANT SELECT ON public.user_profiles TO board_epoch_insert_only`)
  await admin.query(`GRANT EXECUTE ON FUNCTION public.task_ai_routing_keys_valid_v1(text[]) TO board_epoch_insert_only`)
  await admin.query(`CREATE POLICY board_epoch_insert_only ON public.task FOR INSERT TO board_epoch_insert_only
    WITH CHECK (public.app_can_access_tenant(tenant_id))`)
  for (const table of ['task', 'board_query_epoch_writer_counter']) {
    assert.equal((await admin.query(`SELECT has_table_privilege('board_epoch_insert_only',$1,'SELECT') AS allowed`,
      ['public.'+table])).rows[0].allowed, false)
  }
  const insertOnly = await connect('board_epoch_insert_only')
  before = await epoch()
  await insertOnly.query(`INSERT INTO public.task(tenant_id,hat_id,title) VALUES($1,$2,'No source SELECT grant')`, [ALPHA,hat])
  assert.equal(await epoch(), before+1n)
  receipts.push({ phase: 'contracts', rollback: true, savepoint: true, sameSnapshotPagination: true,
    tenantAllowDeny: true, noContextSourceCommit: true, insertOnlyWriter: true, statementTriggers: 75 })
  console.log(JSON.stringify({ boardEpochProof: 'passed', receipts }, null, 2))
} finally {
  for (const client of clients) await client.query('ROLLBACK').catch(() => {})
  // Cluster-level fixture role cannot be left behind by the disposable DB lifecycle.
  await admin.query('RESET ROLE').catch(() => {})
  await admin.query('DROP OWNED BY board_epoch_insert_only').catch(() => {})
  await admin.query('DROP ROLE IF EXISTS board_epoch_insert_only').catch(() => {})
  await Promise.all(clients.map(client => client.end()))
}
