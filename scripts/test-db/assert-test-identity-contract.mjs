#!/usr/bin/env node

import assert from 'node:assert/strict'

import pg from 'pg'

const databaseUrl = process.env.TEST_DATABASE_URL
const expectedIdentity = process.env.SARA_TEST_DATABASE_IDENTITY

assert.ok(databaseUrl, 'TEST_DATABASE_URL is required')
assert.ok(expectedIdentity, 'SARA_TEST_DATABASE_IDENTITY is required')

const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000 })
await client.connect()
try {
  const contract = await client.query(`
    SELECT
      pg_catalog.pg_get_userbyid(procedure.proowner) AS owner,
      procedure.prosecdef AS security_definer,
      procedure.proconfig AS configuration,
      pg_catalog.pg_get_functiondef(procedure.oid) AS definition,
      COALESCE((
        SELECT jsonb_agg(
          CASE
            WHEN expanded.grantee = 0 THEN 'PUBLIC'
            ELSE role_record.rolname
          END
          ORDER BY CASE
            WHEN expanded.grantee = 0 THEN 'PUBLIC'
            ELSE role_record.rolname
          END
        )
        FROM pg_catalog.aclexplode(
          COALESCE(procedure.proacl, pg_catalog.acldefault('f', procedure.proowner))
        ) AS expanded
        LEFT JOIN pg_catalog.pg_roles AS role_record ON role_record.oid = expanded.grantee
        WHERE expanded.privilege_type = 'EXECUTE'
      ), '[]'::jsonb) AS execute_grantees
    FROM pg_catalog.pg_proc AS procedure
    JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = procedure.pronamespace
    WHERE namespace.nspname = 'sara_test_identity'
      AND procedure.proname = 'sara_test_prove_server_identity'
      AND procedure.pronargs = 0
  `)
  assert.equal(contract.rowCount, 1, 'test identity function must exist exactly once')
  assert.equal(contract.rows[0].owner, 'supabase_admin')
  assert.equal(contract.rows[0].security_definer, true)
  assert.deepEqual(contract.rows[0].configuration, ['search_path=pg_catalog, pg_temp'])
  assert.match(contract.rows[0].definition, /FROM sara_test_control\.server_identity AS marker/u)
  assert.deepEqual(contract.rows[0].execute_grantees, ['sara_migration_executor', 'supabase_admin'])

  const proof = await client.query(
    'SELECT * FROM sara_test_identity.sara_test_prove_server_identity()'
  )
  assert.equal(proof.rowCount, 1)
  assert.equal(proof.rows[0].identity, expectedIdentity)
  assert.equal(Number(proof.rows[0].row_count), 1)
  process.stdout.write(
    `${JSON.stringify({
      schema: 'sara.test-identity-effective-acl.v1',
      execute_grantees: contract.rows[0].execute_grantees,
      row_count: proof.rowCount,
    })}\n`
  )
} finally {
  await client.end().catch(() => undefined)
}
