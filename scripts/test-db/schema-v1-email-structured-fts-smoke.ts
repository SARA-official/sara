import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import {
  assertSafeIntegrationDatabase,
  verifyIntegrationDatabaseIdentity,
} from '../validation/integration-database'

async function main() {
  const env = { ...process.env, SARA_INTEGRATION_TESTS: '1' }
  const target = assertSafeIntegrationDatabase(env)
  await verifyIntegrationDatabaseIdentity(target, env)
  const c = new pg.Client({ connectionString: target.url })
  await c.connect()
  try {
    await c.query('BEGIN')
    const tenant = randomUUID(),
      foreignTenant = randomUUID()
    const actor = randomUUID(),
      owner = randomUUID(),
      stranger = randomUUID()
    const own = randomUUID(),
      shared = randomUUID(),
      privateBox = randomUUID(),
      foreign = randomUUID(),
      paused = randomUUID()
    for (const id of [tenant, foreignTenant]) {
      await c.query('INSERT INTO public.tenant(id,name) VALUES($1,$2)', [id, `fts-smoke-${id}`])
    }
    for (const user of [actor, owner]) {
      await c.query('INSERT INTO auth.users(id,email) VALUES($1,$2)', [
        user,
        `${user}@example.test`,
      ])
      await c.query(
        'INSERT INTO public.user_profiles(id,user_id,tenant_id,email) VALUES($1,$1,$2,$3)',
        [user, tenant, `${user}@example.test`]
      )
    }
    for (const [id, t, user, status] of [
      [own, tenant, actor, 'active'],
      [shared, tenant, owner, 'active'],
      [privateBox, tenant, stranger, 'active'],
      [foreign, foreignTenant, actor, 'active'],
      [paused, tenant, actor, 'paused'],
    ]) {
      await c.query(
        `INSERT INTO public.integration_account(id,tenant_id,user_id,provider,account_label,provider_account_id,status)
        VALUES($1::uuid,$2::uuid,$3::uuid,'imap','synthetic',$1::text,$4)`,
        [id, t, user, status]
      )
    }
    await c.query(
      `INSERT INTO public.tenant_settings(tenant_id,key,value) VALUES($1,'mailbox_read_grants',$2)`,
      [tenant, JSON.stringify({ owners: { [owner]: [actor] } })]
    )
    const expected: string[] = []
    async function mail(account: string, user: string, t = tenant, deleted = false) {
      const id = randomUUID()
      await c.query(
        `INSERT INTO public.email_message(id,tenant_id,user_id,source_provider,source_account_id,
        source_object_id,subject,deleted_at) VALUES($1::uuid,$2::uuid,$3::uuid,'imap',$4::uuid,$1::text,'Grüße Notar alpha beta',
          CASE WHEN $5::boolean THEN now() ELSE NULL END)`,
        [id, t, user, account, deleted]
      )
      return id
    }
    expected.push(await mail(own, actor), await mail(shared, owner))
    await mail(privateBox, stranger)
    await mail(foreign, actor, foreignTenant)
    await mail(paused, actor)
    await mail(own, actor, tenant, true)
    await mail(own, stranger) // A mailbox id never authorizes a differently owned row.
    // Above the old sparse candidate cap: pagination must remain complete.
    for (let i = 0; i < 510; i++) expected.push(await mail(own, actor))
    await c.query(
      `INSERT INTO public.email_message(tenant_id,user_id,source_provider,source_account_id,source_object_id,subject)
      SELECT $1::uuid,$2::uuid,'imap',$3::uuid,'fts-filler-'||n,'unrelated corpus filler '||n FROM generate_series(1,10000) n`,
      [tenant, actor, own]
    )
    await c.query('ANALYZE public.email_message')
    const contract = (
      await c.query(`SELECT r.rolname,p.prosecdef,p.proconfig,
      has_function_privilege('sara_app',p.oid,'EXECUTE') AS app,
      has_function_privilege('anon',p.oid,'EXECUTE') AS anon,
      has_function_privilege('authenticated',p.oid,'EXECUTE') AS authenticated,
      has_function_privilege('service_role',p.oid,'EXECUTE') AS service,
      EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS public
      FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner
      WHERE p.oid='public.sara_email_structured_fts_candidates(uuid,uuid,uuid[],text[])'::regprocedure`)
    ).rows[0]
    assert.deepEqual(contract, {
      rolname: 'sara_rls_definer',
      prosecdef: true,
      proconfig: ['search_path=pg_catalog, public, pg_temp'],
      app: true,
      anon: false,
      authenticated: false,
      service: false,
      public: false,
    })
    await c.query('SET SESSION AUTHORIZATION sara_app')
    await c.query(`SELECT set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true)`, [
      tenant,
      actor,
    ])
    await c.query("SET LOCAL statement_timeout='2s'")
    const searchSql =
      'SELECT id FROM public.sara_email_structured_fts_candidates($1,$2,$3,$4) ORDER BY id'
    const search = async (
      boxes = [own, shared, privateBox, foreign, paused],
      terms = ['grüße', 'Notar']
    ) => (await c.query(searchSql, [tenant, actor, boxes, terms])).rows.map((r) => r.id)
    assert.deepEqual(await search(), expected.sort())
    assert.deepEqual(await search([own], ['grusse']), await search([own], ['grüße']))
    assert.equal((await search([own], ['"alpha beta" OR absent', 'Notar'])).length, 511)
    assert.deepEqual(await search([own], ['Notar', 'absent']), [])
    assert.deepEqual(await search([own], ['']), [])
    await c.query('RESET SESSION AUTHORIZATION')
    const blocked = expected[0]
    await c.query(
      `INSERT INTO public.object_ref(tenant_id,object_type,object_id,source_hash,no_ai_usage)
      VALUES($1,'email_message',$2,'synthetic-fts-noai',true)
      ON CONFLICT(tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=true`,
      [tenant, blocked]
    )
    await c.query('SET SESSION AUTHORIZATION sara_app')
    assert.deepEqual(
      await search(),
      expected.filter((id) => id !== blocked)
    )
    async function deny(args: unknown[]) {
      await c.query('SAVEPOINT denial')
      let code: string | undefined
      try {
        await c.query(searchSql, args)
      } catch (e) {
        code = (e as { code?: string }).code
      }
      await c.query('ROLLBACK TO SAVEPOINT denial')
      await c.query('RELEASE SAVEPOINT denial')
      assert.equal(code, '42501')
    }
    await deny([foreignTenant, actor, [foreign], ['Notar']])
    await deny([tenant, owner, [own], ['Notar']])
    for (const boxes of [[privateBox], [foreign], [paused], []])
      await deny([tenant, actor, boxes, ['Notar']])
    await c.query('RESET SESSION AUTHORIZATION')
    await c.query(
      `UPDATE public.tenant_settings SET value='{}' WHERE tenant_id=$1 AND key='mailbox_read_grants'`,
      [tenant]
    )
    await c.query('SET SESSION AUTHORIZATION sara_app')
    await deny([tenant, actor, [shared], ['Notar']])
    await c.query("SELECT set_config('app.user_id','',true)")
    await deny([tenant, actor, [own], ['Notar']])
    await c.query('RESET SESSION AUTHORIZATION')
    // EXPLAIN the exact nested search body as its actual NOLOGIN definer owner.
    await c.query('SET LOCAL ROLE sara_rls_definer')
    const plan = (
      await c.query(
        `EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON)
      SELECT em.id FROM public.email_message em JOIN public.integration_account ia
      ON ia.id=em.source_account_id AND ia.tenant_id=em.tenant_id AND ia.user_id=em.user_id
      WHERE em.tenant_id=$1 AND em.source_account_id=ANY($2)
      AND em.deleted_at IS NULL AND em.search_vector @@ websearch_to_tsquery('simple',public.unaccent('Notar'))
      AND NOT EXISTS(SELECT 1 FROM public.object_ref mr WHERE mr.tenant_id=em.tenant_id
        AND mr.object_type='email_message' AND mr.object_id=em.id AND mr.work_capture_owner_id IS NULL
        AND (mr.no_ai_usage=true OR mr.deleted_at IS NOT NULL))`,
        [tenant, [own]]
      )
    ).rows[0]['QUERY PLAN']
    assert.match(JSON.stringify(plan), /idx_email_message_search_vector/)
    console.log(
      JSON.stringify({
        check: 'structured-fts',
        unbounded_rows: expected.length,
        contract,
        allow_deny:
          'own/shared/mixed/revoked/foreign-tenant/foreign-actor/foreign-mailbox/paused/missing actor',
        gin: true,
        execution_ms: plan[0]['Execution Time'],
      })
    )
    await c.query('ROLLBACK')
  } finally {
    await c.query('ROLLBACK').catch(() => undefined)
    await c.end()
  }
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
