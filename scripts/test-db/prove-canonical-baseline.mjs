import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

import { Client } from 'pg'

const TEST_IDENTITY = 'sara-local-postgres-test-v1'
const ALPHA_TENANT_ID = '11111111-1111-4111-8111-111111111111'
const BETA_TENANT_ID = '22222222-2222-4222-8222-222222222222'
const TEST_USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const ALPHA_COMPANY_ID = '33333333-3333-4333-8333-333333333331'
const BETA_COMPANY_ID = '33333333-3333-4333-8333-333333333332'

function requiredEnvironment(name) {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required`)
  return value
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function assertIsolatedUrl(databaseUrl) {
  const parsed = new URL(databaseUrl)
  assert.equal(parsed.protocol, 'postgresql:')
  assert.equal(parsed.hostname, '127.0.0.1')
  assert.equal(parsed.port, '25432')
  assert.match(parsed.pathname, /^\/sara_test_rehearsal_[a-z0-9_]+$/)
}

function proveExactlyOnce(databaseUrl, forwardManifest) {
  const environment = {
    ...process.env,
    SARA_BASELINE_DATABASE_URL: databaseUrl,
  }
  const runner = spawnSync(
    'node',
    [
      'scripts/db-baseline/cli.mjs',
      'run',
      '--root',
      '.',
      '--baseline-manifest',
      'database/baseline/manifest.json',
      '--forward-manifest',
      'database/forward/manifest.json',
    ],
    { cwd: process.cwd(), env: environment, encoding: 'utf8', timeout: 600_000 }
  )
  if (runner.error) throw runner.error
  if (runner.status !== 0) {
    throw new Error(
      `exactly-once runner proof failed (${runner.status}): ${runner.stderr.trim() || runner.stdout.trim()}`
    )
  }
  const result = JSON.parse(runner.stdout)
  assert.equal(result.baseline, 'verified')
  assert.deepEqual(result.forward, {
    applied: [],
    skipped: forwardManifest.migrations.map((migration) => migration.id),
  })
}

async function proveTenantIsolation(client) {
  await client.query('BEGIN')
  try {
    await client.query(
      `INSERT INTO public.company (id, tenant_id, name)
       VALUES ($1::uuid, $2::uuid, 'Baseline Alpha'), ($3::uuid, $4::uuid, 'Baseline Beta')
       ON CONFLICT (id) DO NOTHING`,
      [ALPHA_COMPANY_ID, ALPHA_TENANT_ID, BETA_COMPANY_ID, BETA_TENANT_ID]
    )
    await client.query('SET LOCAL ROLE sara_app')
    await client.query(`SELECT set_config('app.user_id', $1, true)`, [TEST_USER_ID])
    await client.query(`SELECT set_config('app.tenant_role', 'admin', true)`)

    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [ALPHA_TENANT_ID])
    const alpha = await client.query(
      `SELECT id::text
       FROM public.company
       WHERE id = ANY($1::uuid[])
       ORDER BY id`,
      [[ALPHA_COMPANY_ID, BETA_COMPANY_ID]]
    )
    assert.deepEqual(alpha.rows, [{ id: ALPHA_COMPANY_ID }])

    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [BETA_TENANT_ID])
    const beta = await client.query(
      `SELECT id::text
       FROM public.company
       WHERE id = ANY($1::uuid[])
       ORDER BY id`,
      [[ALPHA_COMPANY_ID, BETA_COMPANY_ID]]
    )
    assert.deepEqual(beta.rows, [{ id: BETA_COMPANY_ID }])

    await client.query(`SELECT set_config('app.tenant_id', '', true)`)
    const missing = await client.query(
      `SELECT count(*)::integer AS count
       FROM public.company
       WHERE id = ANY($1::uuid[])`,
      [[ALPHA_COMPANY_ID, BETA_COMPANY_ID]]
    )
    assert.equal(missing.rows[0]?.count, 0)

    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [BETA_TENANT_ID])
    await client.query('SAVEPOINT cross_tenant_write')
    let rejectedCode = null
    try {
      await client.query(
        `INSERT INTO public.company (tenant_id, name)
         VALUES ($1::uuid, 'Forbidden cross-tenant company')`,
        [ALPHA_TENANT_ID]
      )
    } catch (error) {
      rejectedCode = error?.code
      await client.query('ROLLBACK TO SAVEPOINT cross_tenant_write')
    }
    assert.equal(rejectedCode, '42501')
  } finally {
    await client.query('ROLLBACK')
  }
}

async function main() {
  assert.equal(process.env.SARA_INTEGRATION_TESTS, '1')
  const databaseUrl = requiredEnvironment('TEST_DATABASE_URL')
  assertIsolatedUrl(databaseUrl)

  const baselineManifest = readJson('database/baseline/manifest.json')
  const forwardManifest = readJson('database/forward/manifest.json')
  const seedAssertions = readJson('database/baseline/reference-seed-assertions.json')
  const seedSql = readFileSync('database/baseline/sql/30-reference-seeds.sql', 'utf8')
  const client = new Client({ connectionString: databaseUrl })

  proveExactlyOnce(databaseUrl, forwardManifest)

  await client.connect()
  try {
    const identity = await client.query(
      'SELECT identity FROM public.sara_test_server_identity WHERE singleton IS TRUE'
    )
    assert.deepEqual(identity.rows, [{ identity: TEST_IDENTITY }])

    const baseline = await client.query(
      `SELECT manifest_schema, manifest_version, manifest_sha256,
              schema_source_revision, schema_source_sha256, runner_version,
              installation_identity
       FROM public.sara_database_baseline`
    )
    assert.deepEqual(baseline.rows, [
      {
        manifest_schema: baselineManifest.schema,
        manifest_version: 1,
        manifest_sha256: baselineManifest.sha256,
        schema_source_revision: '1fcf6fee074ff4a728548ef03a1bca1bc85cdae2',
        schema_source_sha256: 'f6690be43db789ace4f578b87a9d57b51f5abe29b18009539cdc834a04cea82d',
        runner_version: 'sara-db-baseline-runner-v1',
        installation_identity: 'fresh-isolated',
      },
    ])

    const migrations = await client.query(
      `SELECT migration_id, sql_sha256, baseline_manifest_sha256,
              transaction_policy, runner_version
       FROM public.sara_schema_migration
       ORDER BY migration_id`
    )
    assert.deepEqual(
      migrations.rows,
      forwardManifest.migrations.map((migration) => ({
        migration_id: migration.id,
        sql_sha256: migration.sha256,
        baseline_manifest_sha256: migration.baseline_manifest_sha256,
        transaction_policy: migration.transaction_policy,
        runner_version: 'sara-db-baseline-runner-v1',
      }))
    )

    const probe = await client.query(
      `SELECT owner_role.rolname AS owner,
              class_record.relrowsecurity AS rls_enabled,
              class_record.relforcerowsecurity AS rls_forced
       FROM pg_catalog.pg_class class_record
       JOIN pg_catalog.pg_roles owner_role ON owner_role.oid = class_record.relowner
       WHERE class_record.oid = 'public.sara_isolated_forward_migration_probe'::regclass`
    )
    assert.deepEqual(probe.rows, [
      { owner: 'sara_migration_admin', rls_enabled: true, rls_forced: true },
    ])

    const observedCounts = {}
    for (const [table, expectation] of Object.entries(seedAssertions.tables)) {
      const result = await client.query(
        `SELECT count(*)::integer AS count FROM public.${table.replaceAll('"', '""')}`
      )
      observedCounts[table] = result.rows[0]?.count
      assert.equal(result.rows[0]?.count, expectation.expected_count, table)
    }
    assert.equal(
      Object.values(observedCounts).reduce((total, count) => total + count, 0),
      276
    )

    await client.query('BEGIN')
    try {
      await client.query(seedSql)
      for (const [table, expectedCount] of Object.entries(observedCounts)) {
        const result = await client.query(
          `SELECT count(*)::integer AS count FROM public.${table.replaceAll('"', '""')}`
        )
        assert.equal(result.rows[0]?.count, expectedCount, table)
      }
    } finally {
      await client.query('ROLLBACK')
    }

    await client.query('SELECT public.sara_assert_security_contract_v1(TRUE)')

    const security = await client.query(
      `SELECT
         (
           SELECT count(*)::integer
           FROM pg_catalog.pg_class class_record
           JOIN pg_catalog.pg_namespace namespace_record
             ON namespace_record.oid = class_record.relnamespace
           WHERE namespace_record.nspname = 'public'
             AND class_record.relkind IN ('p', 'r')
             AND EXISTS (
               SELECT 1
               FROM pg_catalog.pg_attribute attribute_record
               WHERE attribute_record.attrelid = class_record.oid
                 AND attribute_record.attname = 'tenant_id'
                 AND attribute_record.attnum > 0
                 AND NOT attribute_record.attisdropped
             )
             AND (NOT class_record.relrowsecurity OR NOT class_record.relforcerowsecurity)
         ) AS unsafe_tenant_relations,
         (
           SELECT count(*)::integer
           FROM pg_catalog.pg_proc procedure_record
           JOIN pg_catalog.pg_depend dependency
             ON dependency.classid = 'pg_catalog.pg_proc'::regclass
             AND dependency.objid = procedure_record.oid
             AND dependency.refclassid = 'pg_catalog.pg_extension'::regclass
             AND dependency.deptype = 'e'
           JOIN pg_catalog.pg_extension extension_record
             ON extension_record.oid = dependency.refobjid
           WHERE extension_record.extname = 'pageinspect'
             AND has_function_privilege('sara_app', procedure_record.oid, 'EXECUTE')
         ) AS runtime_pageinspect_functions`
    )
    assert.deepEqual(security.rows, [
      { unsafe_tenant_relations: 0, runtime_pageinspect_functions: 0 },
    ])

    await proveTenantIsolation(client)
  } finally {
    await client.end()
  }

  const bootstrap = spawnSync(
    'pnpm',
    ['exec', 'tsx', 'scripts/test-db/prove-bootstrap-encryption.ts'],
    { cwd: process.cwd(), env: process.env, encoding: 'utf8', timeout: 180_000 }
  )
  if (bootstrap.error) throw bootstrap.error
  if (bootstrap.status !== 0) {
    throw new Error(
      `bootstrap proof failed (${bootstrap.status}): ${bootstrap.stderr.trim() || bootstrap.stdout.trim()}`
    )
  }

  process.stdout.write(
    `${JSON.stringify({
      status: 'passed',
      database_identity: TEST_IDENTITY,
      baseline_manifest: baselineManifest.sha256,
      forward_migrations: forwardManifest.migrations.length,
      exactly_once_reapply: 'verified_and_skipped',
      reference_seed_rows: 276,
      reference_seed_reapply: 'stable',
      security_contract: 'passed',
      tenant_isolation: 'passed',
      bootstrap_encryption: 'passed',
    })}\n`
  )
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'canonical baseline proof failed')
  process.exitCode = 1
})
