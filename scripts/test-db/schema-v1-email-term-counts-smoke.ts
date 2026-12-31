import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import pg from 'pg'
import {
  assertSafeIntegrationDatabase,
  verifyIntegrationDatabaseIdentity,
} from '../validation/integration-database'

async function main(): Promise<void> {
  const environment = { ...process.env, SARA_INTEGRATION_TESTS: '1' }
  const target = assertSafeIntegrationDatabase(environment)
  await verifyIntegrationDatabaseIdentity(target, environment)
  const client = new pg.Client({ connectionString: target.url })
  await client.connect()
  const evidence: Record<string, unknown> = {
    database_name: new URL(target.url).pathname.slice(1),
    check: 'schema-v1-email-term-counts',
  }
  try {
    const shape = (await client.query(`
      SELECT p.prosecdef,p.proconfig,p.provolatile,r.rolname AS owner,r.rolcanlogin,r.rolbypassrls,
             has_function_privilege('sara_app',p.oid,'EXECUTE') AS app_execute,
             has_function_privilege('anon',p.oid,'EXECUTE') AS anon_execute,
             has_function_privilege('authenticated',p.oid,'EXECUTE') AS auth_execute,
             has_function_privilege('service_role',p.oid,'EXECUTE') AS service_execute,
             EXISTS(SELECT 1 FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) a
                    WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS public_execute,
             pg_has_role('sara_app','sara_rls_definer','MEMBER') AS app_owner_member
      FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner
      WHERE p.oid='public.sara_email_term_counts(uuid,uuid,uuid[],text[])'::regprocedure
    `)).rows[0]
    assert.deepEqual(shape, {
      prosecdef: true, provolatile: 's', proconfig: ['search_path=pg_catalog, public, pg_temp'],
      owner: 'sara_rls_definer', rolcanlogin: false, rolbypassrls: true,
      app_execute: true, anon_execute: false, auth_execute: false, service_execute: false,
      public_execute: false, app_owner_member: false,
    })
    const accountColumns = (await client.query(`
      SELECT attname FROM pg_attribute
      WHERE attrelid='public.integration_account'::regclass AND attnum>0 AND NOT attisdropped
        AND has_column_privilege('sara_rls_definer',attrelid,attname,'SELECT')
      ORDER BY attname
    `)).rows.map(row => row.attname)
    assert.deepEqual(accountColumns, ['account_email', 'capabilities', 'deleted_at', 'id', 'status', 'tenant_id', 'user_id'])
    assert.equal((await client.query(`SELECT has_table_privilege(
      'sara_rls_definer','public.integration_account','SELECT') allowed`)).rows[0].allowed, false)
    assert.equal((await client.query(`SELECT count(*)::int n FROM pg_policies
      WHERE policyname IN ('email_message_term_count_select_v1',
                           'integration_account_term_count_select_v1')`)).rows[0].n, 0)
    evidence.function_contract = shape
    evidence.account_select_columns = accountColumns

    const tenant = randomUUID(), otherTenant = randomUUID()
    const actor = randomUUID(), otherActor = randomUUID()
    const owned = randomUUID(), secondOwned = randomUUID(), foreignOwner = randomUUID()
    const foreignTenant = randomUUID(), paused = randomUUID()
    await client.query('BEGIN')
    for (const id of [tenant, otherTenant]) {
      await client.query('INSERT INTO public.tenant(id,name) VALUES($1,$2)', [id, `term-count-smoke-${id}`])
    }
    for (const [id, tenantId, userId, status] of [
      [owned, tenant, actor, 'active'], [secondOwned, tenant, actor, 'active'],
      [foreignOwner, tenant, otherActor, 'active'],
      [foreignTenant, otherTenant, otherActor, 'active'], [paused, tenant, actor, 'paused'],
    ]) {
      await client.query(`INSERT INTO public.integration_account(
        id,tenant_id,user_id,provider,account_label,provider_account_id,status)
        VALUES($1::uuid,$2::uuid,$3::uuid,'imap','synthetic mailbox',$1::text,$4)`, [id, tenantId, userId, status])
    }
    async function mail(account: string, user: string, tenantId: string, subject: string,
      to: string[] = [], cc: string[] = [], deleted = false): Promise<void> {
      const id = randomUUID()
      await client.query(`INSERT INTO public.email_message(
        id,tenant_id,user_id,source_provider,source_account_id,source_object_id,
        direction,subject,to_emails_norm,cc_emails_norm,deleted_at)
        VALUES($1::uuid,$2::uuid,$3::uuid,'imap',$4::uuid,$1::text,'inbound',$5,$6::jsonb,$7::jsonb,
               CASE WHEN $8::boolean THEN now() ELSE NULL END)`,
        [id, tenantId, user, account, subject, JSON.stringify(to), JSON.stringify(cc), deleted])
    }
    await mail(owned, actor, tenant, 'Café needleunique')
    await mail(owned, actor, tenant, 'recipient only', ['reader@example.test'])
    await mail(owned, actor, tenant, 'cc only', [], ['reader@example.test'])
    await mail(owned, actor, tenant, 'reader@example.test', ['reader@example.test'])
    await mail(owned, actor, tenant, 'needleunique', [], [], true)
    await mail(secondOwned, actor, tenant, 'needleunique')
    await mail(foreignOwner, otherActor, tenant, 'needleunique')
    await mail(foreignTenant, otherActor, otherTenant, 'needleunique')
    await mail(paused, actor, tenant, 'needleunique')
    // Account ownership alone must not authorize a mail row owned by someone else.
    await mail(owned, otherActor, tenant, 'needleunique')
    // A selective real address-OR GIN plan on synthetic data, without planner switches.
    await client.query(`INSERT INTO public.email_message(
      tenant_id,user_id,source_provider,source_account_id,source_object_id,subject)
      SELECT $1::uuid,$2::uuid,'imap',$3::uuid,'term-count-filler-'||n,'synthetic corpus filler '||n
      FROM generate_series(1,2000) n`, [tenant, actor, owned])
    await client.query('ANALYZE public.email_message')
    // SESSION AUTHORIZATION makes SET ROLE denial reflect the runtime identity,
    // rather than the administrator that authenticated this fixture connection.
    await client.query('SET SESSION AUTHORIZATION sara_app')
    await client.query(`SELECT set_config('app.tenant_id',$1,true),
      set_config('app.user_id',$2,true)`, [tenant, actor])
    await client.query(`SET LOCAL statement_timeout='5s'`)
    async function counts(accounts: string[], terms: string[], tenantId = tenant, actorId = actor) {
      return (await client.query(`SELECT * FROM public.sara_email_term_counts(
        $1::uuid,$2::uuid,$3::uuid[],$4::text[])`, [tenantId, actorId, accounts, terms])).rows
    }
    const started = performance.now()
    const actual = await counts([owned], ['needleunique', 'Café', 'cafe', 'reader@example.test', 'absentterm'])
    const countMs = performance.now() - started
    assert.deepEqual(Object.fromEntries(actual.map(row => [row.term, row.matches])), {
      needleunique: 1, Café: 1, cafe: 1, 'reader@example.test': 3, absentterm: 0,
    })
    // Exercise the whole 16 + 7 term offer, including multiword and
    // recipient-only alternatives; the plan must cover every address OR arm.
    const batchTerms = ['needleunique', 'Café', 'cafe', 'reader@example.test',
      'absent-to@example.test', 'absent-cc@example.test',
      ...Array.from({ length: 17 }, (_, n) => `absent multiword term ${n}`)]
    const batchStarted = performance.now()
    const batch = await counts([owned], batchTerms)
    assert.equal(batch.length, 23)
    assert.deepEqual(Object.fromEntries(batch.map(row => [row.term, row.matches])),
      Object.fromEntries(batchTerms.map(term => [term,
        term === 'reader@example.test' ? 3 : ['needleunique', 'Café', 'cafe'].includes(term) ? 1 : 0])))
    evidence.batch_23_count_roundtrip_ms = performance.now() - batchStarted
    evidence.fixture_mail_count = 2010
    assert.deepEqual(await counts([owned], [' needleunique ', 'needleunique', '']),
      [{ term: 'needleunique', matches: 1 }])
    assert.deepEqual(await counts([owned, secondOwned], ['needleunique']),
      [{ term: 'needleunique', matches: 2 }])
    assert.deepEqual(await counts([owned, foreignOwner, foreignTenant, paused], ['needleunique']),
      [{ term: 'needleunique', matches: 2 }])
    // A paused mailbox keeps its stored mail; only a removed one is refused (below).
    assert.deepEqual(await counts([paused], ['needleunique']), [{ term: 'needleunique', matches: 1 }])
    await client.query('RESET SESSION AUTHORIZATION')
    const removed = randomUUID()
    await client.query(`INSERT INTO public.integration_account(
      id,tenant_id,user_id,provider,account_label,provider_account_id,status,capabilities)
      VALUES($1::uuid,$2::uuid,$3::uuid,'imap','synthetic mailbox',$1::text,'revoked','{"mail_archive":{}}')`, [removed, tenant, actor])
    await client.query('SET SESSION AUTHORIZATION sara_app')
    let denyCase = 0
    async function deny(operation: () => Promise<unknown>) {
      denyCase++
      await client.query('SAVEPOINT deny_case')
      let code: string | undefined
      try { await operation() } catch (error) { code = (error as { code?: string }).code }
      await client.query('ROLLBACK TO SAVEPOINT deny_case')
      await client.query('RELEASE SAVEPOINT deny_case')
      assert.equal(code, '42501', `deny case ${denyCase}`)
    }
    await deny(() => counts([foreignTenant], ['needleunique'], otherTenant))
    await deny(() => counts([owned], ['needleunique'], tenant, otherActor))
    await deny(() => counts([foreignOwner], ['needleunique']))
    await deny(() => counts([foreignTenant], ['needleunique']))
    await deny(() => counts([removed], ['needleunique']))
    await deny(() => counts([], ['needleunique']))
    await deny(() => client.query('SET LOCAL ROLE sara_rls_definer'))
    await client.query(`SELECT set_config('app.user_id','',true)`)
    await deny(() => counts([owned], ['needleunique']))
    await client.query(`SELECT set_config('app.user_id',$1,true),set_config('app.tenant_id','',true)`, [actor])
    await deny(() => counts([owned], ['needleunique']))
    await client.query(`SELECT set_config('app.tenant_id',$1,true)`, [tenant])
    evidence.count_roundtrip_ms = countMs
    evidence.actual_counts = actual
    evidence.allow_deny = 'owned counts, mixed intersection, foreign tenant/actor/mailbox, paused read, removed refused, empty and missing context passed'

    await client.query('RESET SESSION AUTHORIZATION')
    await client.query('SET LOCAL ROLE sara_rls_definer')
    await deny(() => client.query('SELECT account_label FROM public.integration_account LIMIT 0'))
    const explained = await client.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON)
      SELECT count(*) FROM public.email_message em
      WHERE em.tenant_id=$1 AND em.user_id=$2 AND em.source_account_id=ANY($3::uuid[])
        AND em.deleted_at IS NULL
        AND (em.search_vector @@ websearch_to_tsquery('simple',public.unaccent('reader@example.test'))
          OR em.to_emails_norm @> '["reader@example.test"]'::jsonb
          OR em.cc_emails_norm @> '["reader@example.test"]'::jsonb)`,
      [tenant, actor, [owned]])
    const plan = explained.rows[0]['QUERY PLAN'][0]
    const indexes: string[] = []
    function visit(node: Record<string, any>): void {
      if (node['Index Name']) indexes.push(node['Index Name'])
      for (const child of node.Plans ?? []) visit(child)
    }
    visit(plan.Plan)
    assert.ok(indexes.includes('idx_email_message_search_vector'))
    assert.ok(indexes.includes('idx_email_message_recipients_visible'))
    evidence.inner_plan = plan
    evidence.indexes = indexes
    evidence.planner_forcing = false
    await client.query('ROLLBACK')
    evidence.status = 'passed'
    const directory = process.env.SARA_TERM_COUNTS_EVIDENCE_DIR
    if (directory) {
      mkdirSync(directory, { recursive: true })
      writeFileSync(resolve(directory, 'final-smoke-safe.json'), JSON.stringify(evidence, null, 2) + '\n')
    }
    console.log(JSON.stringify({ check: evidence.check, status: evidence.status,
      count_roundtrip_ms: countMs, plan_execution_ms: plan['Execution Time'], indexes }))
  } finally {
    await client.query('ROLLBACK').catch(() => {})
    await client.query('RESET SESSION AUTHORIZATION').catch(() => {})
    await client.end()
  }
}
main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Email term-count smoke failed')
  process.exitCode = 1
})
