import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const version = '20261103102500'
const run = (args, cwd, env = process.env) => new Promise((resolveRun) => {
  const child = spawn(args[0], args.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  child.once('error', error => resolveRun({ code: null, output: error.message }))
  child.once('exit', code => resolveRun({ code, output }))
})

// Deliberately fails outside test-db instead of turning missing database proof into a green skip.
test('10.72: Flyway applies decision options once; owner allow and tenant/user RLS deny', { timeout: 900_000 }, async () => {
  assert.equal(process.env.SARA_TEST_DATABASE_IDENTITY, 'sara-local-postgres-test-v1')
  assert.equal(process.env.SARA_TEST_HOST_ADDRESS, '127.0.0.1')
  assert.equal(process.env.SARA_TEST_HOST_PORT, '25432')
  assert.match(process.env.SARA_TEST_CONTAINER_ID ?? '', /^[a-f0-9]{64}$/u)
  const raw = process.env.SARA_TEST_ADMIN_DATABASE_URL
  assert.ok(raw, 'run through pnpm test-db run --mode schema-v1')
  const url = new URL(raw)
  assert.equal(url.hostname, '127.0.0.1')
  assert.equal(url.port, '25432')
  assert.match(url.pathname, /^\/sara_test_run_[a-z0-9_]+$/u)
  const client = new pg.Client({ connectionString: raw, application_name: 'sara-1072-isolated-options-proof' })
  const temporary = await mkdtemp(join(tmpdir(), 'sara-1072-options-'))
  await client.connect()
  try {
    const identity = (await client.query(`SELECT current_database() AS database_name,
      database_record.oid::text AS database_oid, inet_server_addr()::text AS server_address,
      inet_server_port()::text AS server_port, control.system_identifier::text AS system_identifier,
      marker.identity FROM pg_database database_record CROSS JOIN pg_control_system() control
      CROSS JOIN public.sara_test_server_identity marker
      WHERE database_record.datname=current_database() AND marker.singleton`)).rows[0]
    assert.equal(identity.identity, process.env.SARA_TEST_DATABASE_IDENTITY)
    assert.equal('/' + identity.database_name, url.pathname)
    assert.equal((await client.query("SELECT to_regclass('public.decision_option_set') AS relation")).rows[0].relation, null,
      'proof expects a fresh pre-10.72 isolated baseline')
    // Generate only in a disposable copy; shared checkout/worktree history pins stay untouched.
    await symlink(join(root, 'node_modules'), join(temporary, 'node_modules'))
    await mkdir(join(temporary, 'scripts/schema-v1'), { recursive: true })
    for (const path of ['database/schema-v1', 'database/migrations', 'scripts/db-v1'])
      await cp(join(root, path), join(temporary, path), { recursive: true })
    await cp(join(root, 'scripts/schema-v1/compare-data-evidence.mjs'), join(temporary, 'scripts/schema-v1/compare-data-evidence.mjs'))
    const generated = await run([process.execPath, 'scripts/db-v1/generate-expected-history.mjs', '--write'], temporary)
    assert.equal(generated.code, 0, generated.output)
    const password = randomBytes(32).toString('hex')
    await client.query(`ALTER ROLE sara_migration_executor PASSWORD '${password}'`)
    const passwordFile = join(temporary, '.executor-password')
    await writeFile(passwordFile, password + '\n', { mode: 0o600 })
    url.username = 'sara_migration_executor'; url.password = ''
    const env = { ...process.env, SARA_DB_V1_DATABASE_URL: url.toString(),
      SARA_DB_V1_DATABASE_PASSWORD_FILE: passwordFile, SARA_DB_V1_TARGET_CLASS: 'disposable',
      SARA_DB_V1_EXPECT_DATABASE: identity.database_name, SARA_DB_V1_EXPECT_DATABASE_OID: identity.database_oid,
      SARA_DB_V1_EXPECT_ROLE: 'sara_migration_executor', SARA_DB_V1_EXPECT_SERVER_ADDRESS: identity.server_address,
      SARA_DB_V1_EXPECT_SERVER_PORT: identity.server_port, SARA_DB_V1_EXPECT_SYSTEM_IDENTIFIER: identity.system_identifier }
    const migrated = await run([process.execPath, 'scripts/db-v1/cli.mjs', 'migrate'], temporary, env)
    assert.equal(migrated.code, 0, migrated.output)
    await client.query('SET ROLE sara_migration_admin')
    const history = await client.query('SELECT count(*)::int AS n FROM sara_migrations.flyway_schema_history WHERE version=$1 AND success', [version])
    assert.equal(history.rows[0].n, 1)
    await client.query('RESET ROLE')
    const table = (await client.query(`SELECT c.relrowsecurity AS enabled,c.relforcerowsecurity AS forced,
      pg_get_userbyid(c.relowner) AS owner,(SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid='public.outbound_draft'::regclass) AS draft_owner
      FROM pg_class c WHERE c.oid='public.decision_option_set'::regclass`)).rows[0]
    assert.deepEqual(table, { enabled: true, forced: true, owner: 'sara_migration_admin', draft_owner: 'sara_migration_admin' })
    const owner = { tenant: randomUUID(), user: randomUUID() }, foreign = { tenant: randomUUID(), user: randomUUID() }
    const draftId = randomUUID(), otherDraftId = randomUUID()
    for (const actor of [owner, foreign]) {
      await client.query('INSERT INTO public.tenant(id,name) VALUES($1,$2)', [actor.tenant, 'TEST 10.72 isolated ' + actor.tenant])
      await client.query(`INSERT INTO auth.users(id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
        VALUES($1,'authenticated','authenticated',$2,'',$3::jsonb,'{}',now(),now())`,
      [actor.user, 'test-1072-' + actor.user + '@example.invalid', JSON.stringify({ tenant_id: actor.tenant })])
    }
    await client.query(`INSERT INTO public.outbound_draft(id,tenant_id,user_id,subject,body_text)
      VALUES($1,$2,$3,'TEST 10.72','Original'),($4,$5,$6,'TEST 10.72 foreign','Foreign')`,
    [draftId, owner.tenant, owner.user, otherDraftId, foreign.tenant, foreign.user])
    const asActor = async (actor, fn) => {
      await client.query('BEGIN'); await client.query('SET LOCAL ROLE sara_app')
      try {
        await client.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true),set_config('app.is_platform_admin','false',true)", [actor.tenant, actor.user])
        const result = await fn(); await client.query('COMMIT'); return result
      } catch (error) { await client.query('ROLLBACK'); throw error }
    }
    const optionId = randomUUID()
    const insert = (id, tenant, user, target, targetVersion = 1) => client.query(`INSERT INTO public.decision_option_set
      (id,tenant_id,user_id,target_type,target_id,target_version,alternatives,rejection_reasons,producer,prompt_id,model)
      VALUES($1,$2,$3,'outbound_draft',$4,$5,'[{"label":"Absage","subject":"TEST 10.72","body_text":"Danke, ich sage ab."}]','["Termin passt nicht"]','background','test.1072','fixture')`,
    [id, tenant, user, target, targetVersion])
    await asActor(owner, () => insert(optionId, owner.tenant, owner.user, draftId))
    assert.equal((await asActor(owner, () => client.query('SELECT id FROM public.decision_option_set WHERE id=$1', [optionId]))).rows.length, 1)
    for (const actor of [foreign, { tenant: owner.tenant, user: foreign.user }, { tenant: foreign.tenant, user: owner.user }]) {
      assert.equal((await asActor(actor, () => client.query('SELECT id FROM public.decision_option_set WHERE id=$1', [optionId]))).rows.length, 0)
      await assert.rejects(asActor(actor, () => insert(randomUUID(), owner.tenant, owner.user, draftId)), { code: '42501' })
    }
    await assert.rejects(asActor(owner, () => insert(randomUUID(), owner.tenant, owner.user, otherDraftId)), { code: '42501' })
    await assert.rejects(asActor(owner, () => insert(randomUUID(), owner.tenant, owner.user, draftId, 2)), { code: '42501' })
    await assert.rejects(asActor(owner, () => insert(randomUUID(), owner.tenant, owner.user, draftId)), { code: '23505' })
    await assert.rejects(asActor(owner, () => client.query('UPDATE public.decision_option_set SET model=$1 WHERE id=$2', ['changed', optionId])), { code: '42501' })
    console.log('10.72 schema: Flyway1, FORCE/owner1, owner read/write2, foreign read/write6, target/version2, uniqueness1, immutable1 PASS')
  } finally {
    await client.end()
    await rm(temporary, { recursive: true, force: true })
  }
})
