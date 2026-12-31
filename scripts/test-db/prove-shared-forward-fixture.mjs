#!/usr/bin/env node
// Executable proof of the Database v2 pre-adoption fixture.
//
// Run through the lifecycle, which is what provides the fixture and the
// credentials:
//
//   pnpm test-db run --mode shared-forward --timeout 1200 \
//     -- node scripts/test-db/prove-shared-forward-fixture.mjs
//
// What this has to prove is narrow and specific, because the failure it guards
// against is a test that passes for the wrong reason:
//
//   * the governed executor is a real non-superuser login, and the frozen
//     capability contract accepts it over that login - not over the
//     supabase_admin connection every previous test used;
//   * no fresh-install, legacy bridge, or v2 ledger exists before adoption;
//   * canonical reference data is present, so a migration whose postcondition
//     depends on a seeded row is testable at all;
//   * every reviewed pre-v2 schema change is present while the first v2
//     migration remains pending;
//   * the executor's privilege boundary is what the contract says it is. It
//     must NOT reach application objects implicitly, and it MUST reach them
//     after SET ROLE. A fixture that over-grants would make every later
//     privilege assertion vacuous.

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

import {
  FIRST_V2_MIGRATION_ID,
  FORBIDDEN_RELATIONS,
  PRE_V2_MIGRATION_IDS,
  REVIEWED_GRANT_PG_NET_ACCESS_DEFINITION_SHA256,
  REQUIRED_SEED_PROBES,
} from './shared-forward-fixture.mjs'
import {
  MIGRATION_ADMIN_ROLE,
  MIGRATION_EXECUTOR_ROLE,
  roleContractAssertionSql,
} from '../db-forward-shared/role-contract.mjs'

const require = createRequire(import.meta.url)
const { Client } = require('pg')

function required(name) {
  const value = process.env[name]
  if (typeof value !== 'string' || value === '') {
    throw new Error(`${name} is required; run this through pnpm test-db run --mode shared-forward`)
  }
  return value
}

async function connect(url, applicationName) {
  const client = new Client({
    connectionString: url,
    application_name: applicationName,
    connectionTimeoutMillis: 10_000,
    query_timeout: 60_000,
  })
  await client.connect()
  return client
}

async function main() {
  const adminUrl = required('SARA_TEST_ADMIN_DATABASE_URL')
  const executorUrl = required('SARA_TEST_EXECUTOR_DATABASE_URL')
  const executorRole = required('SARA_TEST_EXECUTOR_ROLE')
  assert.equal(executorRole, MIGRATION_EXECUTOR_ROLE)

  const results = []
  const record = (id, detail) => {
    results.push({ id, detail })
    process.stdout.write(`PASS ${id.padEnd(46)} ${detail}\n`)
  }

  const admin = await connect(adminUrl, 'sara-shared-forward-proof-admin')
  const executor = await connect(executorUrl, 'sara-shared-forward-proof-executor')
  try {
    // 1. A real non-superuser login.
    const identity = await executor.query(`
      SELECT session_user AS session_role,
             current_user  AS active_role,
             (SELECT rolsuper      FROM pg_roles WHERE rolname = session_user) AS is_superuser,
             (SELECT rolbypassrls  FROM pg_roles WHERE rolname = session_user) AS bypasses_rls,
             (SELECT rolcreaterole FROM pg_roles WHERE rolname = session_user) AS creates_roles,
             (SELECT rolinherit    FROM pg_roles WHERE rolname = session_user) AS inherits
    `)
    const row = identity.rows[0]
    assert.equal(row.session_role, MIGRATION_EXECUTOR_ROLE)
    assert.equal(row.is_superuser, false)
    assert.equal(row.bypasses_rls, false)
    assert.equal(row.creates_roles, false)
    assert.equal(row.inherits, false)
    record('executor-is-non-superuser-login', `session_user=${row.session_role} rolsuper=false`)

    // 2. The frozen contract, asserted over that login. This is the branch that
    //    every previous test skipped by connecting as a superuser.
    await executor.query(roleContractAssertionSql())
    record('frozen-role-contract-accepts-executor', 'roleContractAssertionSql() over a real login')

    // 3. Pre-adoption boundary. Catalog lookups, deliberately: the executor
    //    holds no schema USAGE, so a to_regclass probe would fail with
    //    permission denied rather than report absence.
    const ledgers = await admin.query(
      `SELECT relation, to_regclass(relation) IS NOT NULL AS present
       FROM unnest($1::text[]) AS t(relation)`,
      [[...FORBIDDEN_RELATIONS]]
    )
    const present = ledgers.rows.filter((entry) => entry.present).map((entry) => entry.relation)
    assert.deepEqual(present, [], `unexpected ledger relations: ${present.join(', ')}`)
    record('no-migration-ledger-present', `${FORBIDDEN_RELATIONS.length} relations absent`)

    // 4. Canonical reference data present.
    for (const probe of REQUIRED_SEED_PROBES) {
      const seeded = await admin.query(probe.sql)
      const observed = Number(seeded.rows[0].observed)
      assert.ok(
        observed >= probe.minimum,
        `${probe.label}: observed ${observed}, required >= ${probe.minimum}`
      )
      record('canonical-reference-seed-present', `${probe.label} = ${observed}`)
    }

    // 5. The complete pre-v2 schema is present and the 20260729 change is not.
    const baseline = await admin.query(`
      SELECT
        to_regclass('public.semantic_source_admission_checkpoint') IS NOT NULL
          AS atomic_source_processing_present,
        to_regclass('public.workplanner_queue_intent') IS NOT NULL
          AS workplanner_outbox_present,
        (
          SELECT value->>'catalog_version'
          FROM public.platform_runtime_settings
          WHERE key = 'ai.workload_rollout'
        ) AS workload_catalog_version,
        pg_get_functiondef(
          'public.sara_asset_document_parent_candidate_page_lookup(uuid,text[],jsonb,text[],text[],text,uuid[],timestamptz,timestamptz,integer,integer)'::regprocedure
        ) AS candidate_function_body,
        (
          SELECT owner.rolname
          FROM pg_catalog.pg_proc routine
          JOIN pg_catalog.pg_roles owner ON owner.oid = routine.proowner
          WHERE routine.oid =
            'public.sara_asset_document_parent_candidate_page_lookup(uuid,text[],jsonb,text[],text[],text,uuid[],timestamptz,timestamptz,integer,integer)'::regprocedure
        ) AS candidate_function_owner,
        (
          SELECT runtime_role.rolinherit
          FROM pg_catalog.pg_roles AS runtime_role
          WHERE runtime_role.rolname = 'sara_app'
        ) AS sara_app_inherits,
        pg_catalog.encode(
          pg_catalog.sha256(
            pg_catalog.convert_to(
              pg_catalog.pg_get_functiondef(
                'extensions.grant_pg_net_access()'::pg_catalog.regprocedure
              ),
              'UTF8'
            )
          ),
          'hex'
        ) AS grant_pg_net_access_definition_sha256
    `)
    assert.equal(baseline.rows[0].atomic_source_processing_present, true)
    assert.equal(baseline.rows[0].workplanner_outbox_present, true)
    assert.equal(baseline.rows[0].workload_catalog_version, '2026-07-28.v2')
    assert.match(baseline.rows[0].candidate_function_body, /COALESCE\(text\.text_plain/u)
    assert.equal(baseline.rows[0].candidate_function_owner, 'sara_rls_definer')
    assert.equal(baseline.rows[0].sara_app_inherits, false)
    assert.equal(
      baseline.rows[0].grant_pg_net_access_definition_sha256,
      REVIEWED_GRANT_PG_NET_ACCESS_DEFINITION_SHA256
    )
    record(
      'reviewed-pre-v2-schema-present',
      `${PRE_V2_MIGRATION_IDS.length} migrations present; bounded owner sara_rls_definer; ` +
        `${FIRST_V2_MIGRATION_ID} pending`
    )

    // 6. The privilege boundary, in both directions. Without SET ROLE the
    //    executor must be refused; with it, the same statement must succeed.
    let refused = null
    try {
      await executor.query('SELECT count(*) FROM public.tenant')
    } catch (error) {
      refused = error.code
    }
    assert.equal(
      refused,
      '42501',
      'executor reached an application table implicitly; the fixture over-granted'
    )
    record('executor-has-no-implicit-access', 'SELECT public.tenant refused with SQLSTATE 42501')

    await executor.query('BEGIN')
    try {
      await executor.query(`SET LOCAL ROLE "${MIGRATION_ADMIN_ROLE}"`)
      const owned = await executor.query('SELECT count(*)::int AS n FROM public.tenant')
      assert.ok(Number.isInteger(owned.rows[0].n))
      record(
        'executor-reaches-objects-after-set-role',
        `SET ROLE ${MIGRATION_ADMIN_ROLE} then read`
      )
    } finally {
      await executor.query('ROLLBACK').catch(() => {})
    }

    // 7. Server stability, specification section 10 "Server stability".
    const stability = await admin.query(`
      SELECT pg_postmaster_start_time() AS started_at,
             (SELECT count(*)::int FROM pg_stat_activity) AS backends
    `)
    record('server-alive-after-fixture', `backends=${stability.rows[0].backends}`)

    process.stdout.write(
      `\n${JSON.stringify({ schema: 'sara.db-v2-baseline-fixture-proof.v1', passed: true, checks: results }, null, 2)}\n`
    )
  } finally {
    await executor.end().catch(() => {})
    await admin.end().catch(() => {})
  }
}

main().catch((error) => {
  process.stderr.write(`[shared-forward-proof] FAILED: ${error.message}\n`)
  process.exitCode = 1
})
