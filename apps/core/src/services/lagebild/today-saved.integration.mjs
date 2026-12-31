import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
const { Client } = createRequire(import.meta.url)('pg')
const url = new URL(process.env.SARA_TEST_ADMIN_DATABASE_URL ?? '')
assert.ok(['localhost', '127.0.0.1'].includes(url.hostname))
assert.equal(url.port, '25432')
assert.match(url.pathname, /^\/sara_test_/)
const db = new Client({ connectionString: url.toString() }),
  a = '11111111-1111-4111-8111-111111111111',
  b = '22222222-2222-4222-8222-222222222222',
  u = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3',
  other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
  bu = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee5'
const sections = ['start_continue', 'start_workforce', 'start_learnings', 'start_context']
let checks = 0
async function scope(tenant, user) {
  await db.query(
    `SELECT set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true),set_config('app.tenant_role','user',true),set_config('app.is_platform_admin','false',true)`,
    [tenant, user]
  )
}
await db.connect()
try {
  await db.query('BEGIN')
  await scope(a, u)
  await db.query(
    `INSERT INTO public.lagebild_section(tenant_id,user_id,section,state,as_of,stale_since,payload)
 SELECT $1,$2,section,'ready',now(),NULL,'{"snapshot":{},"items":[],"test_items":[],"source_refs":[],"limitations":[]}'::jsonb FROM unnest($3::text[]) section`,
    [a, u, [...sections, 'calendar']]
  )
  await db.query(
    `INSERT INTO public.lagebild_section(tenant_id,user_id,section,state,payload) VALUES($1,$2,'start_context','ready','{}'),($3,$4,'start_context','ready','{}')`,
    [a, other, b, bu]
  )
  checks++
  const account = (
    await db.query(
      `INSERT INTO public.integration_account(tenant_id,user_id,provider,account_label,provider_account_id) VALUES($1,$2,'google','Today saved fixture',$3) RETURNING id`,
      [a, u, randomUUID()]
    )
  ).rows[0].id
  const event = (
    await db.query(
      `INSERT INTO public.calendar_event(tenant_id,user_id,source_provider,source_account_id,source_object_id,title,is_all_day,start_date,end_date) VALUES($1,$2,'google',$3,$4,'[SARA-Test] Today saved',true,'2026-10-26','2026-10-26') RETURNING id`,
      [a, u, account, randomUUID()]
    )
  ).rows[0].id
  await db.query(
    `UPDATE public.lagebild_section SET stale_since=NULL WHERE tenant_id=$1 AND user_id=$2`,
    [a, u]
  )
  const before = (
    await db.query(
      `SELECT section,dirty_version FROM public.lagebild_section WHERE tenant_id=$1 AND user_id=$2 AND section=ANY($3::text[]) ORDER BY section`,
      [a, u, sections]
    )
  ).rows
  await db.query(`UPDATE public.calendar_event SET source_etag='bookkeeping' WHERE id=$1`, [event])
  const bookkeeping = (
    await db.query(
      `SELECT section,dirty_version FROM public.lagebild_section WHERE tenant_id=$1 AND user_id=$2 AND section=ANY($3::text[]) ORDER BY section`,
      [a, u, sections]
    )
  ).rows
  assert.deepEqual(bookkeeping, before)
  checks++
  await db.query(
    `UPDATE public.calendar_event SET start_date='2026-10-27',end_date='2026-10-27' WHERE id=$1`,
    [event]
  )
  const moved = (
    await db.query(
      `SELECT section,dirty_version,stale_since FROM public.lagebild_section WHERE tenant_id=$1 AND user_id=$2 AND section=ANY($3::text[]) ORDER BY section`,
      [a, u, sections]
    )
  ).rows
  assert.ok(
    moved.every(
      (row, i) =>
        BigInt(row.dirty_version) === BigInt(before[i].dirty_version) + 1n && row.stale_since
    )
  )
  checks++
  assert.equal(
    (
      await db.query(
        `UPDATE public.lagebild_section SET payload='{"wrong_old_writer":true}' WHERE tenant_id=$1 AND user_id=$2 AND section=$3 AND dirty_version=$4`,
        [a, u, before[0].section, before[0].dirty_version]
      )
    ).rowCount,
    0
  )
  checks++
  await db.query('SET LOCAL ROLE sara_app')
  await scope(a, u)
  assert.equal((await db.query('SELECT * FROM public.lagebild_section')).rowCount, 5)
  assert.equal(
    (await db.query(`UPDATE public.lagebild_section SET error_code=NULL WHERE user_id=$1`, [other]))
      .rowCount,
    0
  )
  checks++
  await scope(b, bu)
  assert.equal((await db.query('SELECT * FROM public.lagebild_section')).rowCount, 1)
  await scope('', '')
  assert.equal((await db.query('SELECT * FROM public.lagebild_section')).rowCount, 0)
  checks++
  await db.query('RESET ROLE')
  await scope(a, u)
  const object = event
  await db.query(
    `INSERT INTO public.object_ref(tenant_id,object_type,object_id,source_hash) VALUES($1,'calendar_event',$2,'today-saved-fixture')`,
    [a, object]
  )
  const buildPayload = { today: { page: {} }, items: [] }
  async function saveToday(payload, sourceRefs) {
    await db.query(
      `INSERT INTO public.lagebild_section(tenant_id,user_id,section,state,stale_since,payload,source_refs)
       VALUES($1,$2,'today','ready',NULL,$3,$4)
       ON CONFLICT (tenant_id,user_id,section) DO UPDATE SET
         state='ready',stale_since=NULL,payload=excluded.payload,source_refs=excluded.source_refs`,
      [a, u, payload, sourceRefs]
    )
  }
  async function assertRevokedToday(payload) {
    const result = await db.query(
      `SELECT payload,state,source_refs FROM public.lagebild_section
       WHERE tenant_id=$1 AND user_id=$2 AND section='today'`,
      [a, u]
    )
    assert.deepEqual(result.rows, [{ payload, state: 'pending', source_refs: [] }])
    checks++
  }
  await saveToday(buildPayload, [`calendar_event:${event}`])
  await db.query(
    `UPDATE public.object_ref SET no_ai_usage=true WHERE tenant_id=$1 AND object_type='calendar_event' AND object_id=$2`,
    [a, object]
  )
  const revoked = (
    await db.query(
      `SELECT payload,state FROM public.lagebild_section WHERE tenant_id=$1 AND section=ANY($2::text[])`,
      [a, sections]
    )
  ).rows
  assert.ok(revoked.every((r) => r.payload === null && r.state === 'pending'))
  await assertRevokedToday(null)
  assert.notEqual(
    (await db.query(`SELECT payload FROM public.lagebild_section WHERE tenant_id=$1`, [b])).rows[0]
      .payload,
    null
  )
  checks++
  const editorial = {
    system_c: { version: 1 },
    system_c_run: { state: 'ok' },
    system_c_request: { request_id: randomUUID() },
    system_c_pending: null,
  }
  for (const change of ['deleted_at=now()', 'no_ai_usage=true']) {
    const threadIds = Array.from({ length: 3 }, () => randomUUID())
    await db.query(
      `INSERT INTO public.chat_threads(id,tenant_id,owner_user_id,title,visibility)
       SELECT id,$1,$2,'TEST Today saved privacy','private' FROM unnest($3::uuid[]) AS thread(id)`,
      [a, u, threadIds]
    )
    await db.query(
      `INSERT INTO public.object_ref(tenant_id,object_type,object_id,source_hash)
       SELECT $1,'chat_thread',id,'today-saved-fixture' FROM unnest($2::uuid[]) AS thread(id)`,
      [a, threadIds]
    )
    const unrelated = `chat_thread:${threadIds[0]}`
    const cited = `chat_thread:${threadIds[1]}`
    const currentEdition = { ...editorial, system_c_source_refs: [cited] }
    const cases = [
      { saved: currentEdition, buildRefs: [unrelated], retained: currentEdition },
      { saved: currentEdition, buildRefs: [], retained: null },
      { saved: editorial, buildRefs: [], retained: null },
    ]
    for (const [i, { saved, buildRefs, retained }] of cases.entries()) {
      await saveToday({ ...buildPayload, ...saved }, buildRefs)
      const changed = await db.query(
        `UPDATE public.object_ref SET ${change}
         WHERE tenant_id=$1 AND object_type='chat_thread' AND object_id=$2`,
        [a, threadIds[i]]
      )
      assert.equal(changed.rowCount, 1)
      await assertRevokedToday(retained)
    }
  }
  console.log(
    JSON.stringify({
      checks,
      stored_sections: 4,
      scope: 'isolated test-db only',
      privacy: 'clears Start and Today build snapshots; retains only unrelated System C editions',
      result: 'PASS',
    })
  )
} finally {
  await db.query('ROLLBACK').catch(() => {})
  await db.end()
}
