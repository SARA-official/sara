// Plans 24.6 and 24.2 S1: seven SECURITY DEFINER functions lose PUBLIC/anon/authenticated EXECUTE in
// the chain. Static pins: the migration is found by name (the version is allocated by the train), it never
// changes an owner (the functions run with their owner's privileges), and the REVOKE convergence runs
// before Flyway. The original three functions have the catalog proof in scripts/test-db/prove-definer-functions-rights.ts.

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  DbV1Error,
  DEFINER_EXPOSURE_FUNCTIONS,
  DEFINER_EXPOSURE_MIGRATION_SCRIPT,
  DEFINER_EXPOSURE_REST_FUNCTIONS,
  DEFINER_EXPOSURE_REST_MIGRATION_SCRIPT,
  definerExposureRemedy,
  definerExposureRevokePending,
  OWN_SIGN_INS_MIGRATION_SCRIPT,
} from './lib.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const read = (path) => readFileSync(resolve(root, path), 'utf8')
const row = (script, success = true) => ({ script, success, version: '1' })
const SCRIPT = 'V20261025000500__definer_functions_revoke_public_anon_authenticated.sql'
const REST_SCRIPT = 'V20261116194100__definer_functions_revoke_anon_authenticated_rest.sql'
const groups = [
  [DEFINER_EXPOSURE_MIGRATION_SCRIPT, SCRIPT, DEFINER_EXPOSURE_FUNCTIONS],
  [DEFINER_EXPOSURE_REST_MIGRATION_SCRIPT, REST_SCRIPT, DEFINER_EXPOSURE_REST_FUNCTIONS],
]

test('the revoke migration exists exactly once and matches the recogniser', () => {
  for (const [pattern, script] of groups) {
    const files = readdirSync(resolve(root, 'database/migrations')).filter((name) =>
      pattern.test(name)
    )
    assert.deepEqual(files, [script])
  }
})

test('each revoke migration stays pending independently until it succeeds', () => {
  for (const [pattern, script] of groups) {
    const release = [row('V1__a.sql'), row(SCRIPT), row(REST_SCRIPT)]
    const other = script === SCRIPT ? REST_SCRIPT : SCRIPT
    assert.equal(definerExposureRevokePending([row(other)], release, pattern), true)
    assert.equal(definerExposureRevokePending([row(script, false)], release, pattern), true)
    assert.equal(definerExposureRevokePending([row(script)], release, pattern), false)
    assert.equal(definerExposureRevokePending([], [row(other)], pattern), false)
    assert.equal(definerExposureRevokePending(null, null, pattern), false)
    assert.equal(
      definerExposureRevokePending(
        [],
        [row(script.replace(/^V[0-9]+/u, 'V20990101000000'))],
        pattern
      ),
      true
    )
  }
  assert.equal(definerExposureRevokePending([], [row(SCRIPT)]), true)
  assert.equal(definerExposureRevokePending([row(SCRIPT)], [row(SCRIPT)]), false)
})

test('the remedies name exactly the original three and the four remaining functions', () => {
  assert.deepEqual(DEFINER_EXPOSURE_FUNCTIONS, [
    'public.confirm_invited_auth_user_email(uuid,text,uuid)',
    'public.clear_closed_bootstrap_invitation_secret()',
    'public.handle_new_user()',
  ])
  assert.deepEqual(DEFINER_EXPOSURE_REST_FUNCTIONS, [
    'public.contact_overview_projection_invalidate_v1(uuid,uuid,uuid,boolean)',
    'public.atomic_unit_compatibility_record_fence_v2()',
    'public.atomic_unit_projection_lock_heads_v1(uuid,uuid,uuid)',
    'public.lookup_open_tenant_invitation_by_token(text)',
  ])
  for (const signature of [...DEFINER_EXPOSURE_FUNCTIONS, ...DEFINER_EXPOSURE_REST_FUNCTIONS]) {
    assert.equal(
      definerExposureRemedy(signature),
      `REVOKE EXECUTE ON FUNCTION ${signature} FROM PUBLIC, anon, authenticated;`
    )
  }
  assert.equal(
    definerExposureRemedy(DEFINER_EXPOSURE_FUNCTIONS[2]),
    'REVOKE EXECUTE ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;'
  )
})

test('cli.mjs converges the REVOKE after the 24.2 step and before Flyway; the migration never changes owners', () => {
  const cli = read('scripts/db-v1/cli.mjs')
  const migrate = cli.slice(
    cli.indexOf('const migrateAndVerify = async'),
    cli.indexOf('const reportTarget = ')
  )
  const order = [
    'await convergeCreateMonthlyPartitionAccess(context)',
    'await convergeDefinerFunctionAccess(context)',
    "await runFlyway({ command: 'migrate', context })",
  ].map((call) => migrate.indexOf(call))
  assert.ok(
    order.every((index) => index >= 0),
    JSON.stringify(order)
  )
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order
  )
  assert.match(cli, /\[DEFINER_EXPOSURE_MIGRATION_SCRIPT, DEFINER_EXPOSURE_FUNCTIONS\]/u)
  assert.match(cli, /\[DEFINER_EXPOSURE_REST_MIGRATION_SCRIPT, DEFINER_EXPOSURE_REST_FUNCTIONS\]/u)
  assert.match(
    cli,
    /definerExposureRevokePending\(history\?\.rows, context.expectedHistory.rows, pattern\)/u
  )
  assert.match(cli, /readDefinerExposureState\(context, signatures\)/u)
  for (const [, script, signatures] of groups) {
    const sql = read(`database/migrations/${script}`).replace(/--.*$/gmu, '')
    assert.ok(!/OWNER\s+TO/iu.test(sql), 'a SECURITY DEFINER function keeps its owner')
    assert.ok(
      !/GRANT\s/iu.test(sql),
      'EXECUTE for sara_app and service_role is kept, not re-granted'
    )
    assert.match(sql, /SET LOCAL lock_timeout = '2s'/u)
    for (const signature of signatures) assert.ok(sql.includes(signature), signature)
    assert.match(sql, /REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated/u)
  }
})

test('the remaining-functions migration checks forbidden access and preserves sara_app on all non-triggers', () => {
  const sql = read(`database/migrations/${REST_SCRIPT}`).replace(/--.*$/gmu, '')
  assert.match(sql, /IF exposed THEN/u)
  assert.match(sql, /pg_has_role\(current_user, routine_record.proowner, 'USAGE'\)/u)
  assert.match(
    sql,
    /an administrator runs once: REVOKE EXECUTE ON FUNCTION % FROM PUBLIC, anon, authenticated/u
  )
  assert.match(sql, /ERRCODE = '42501'/u)
  assert.match(sql, /has_function_privilege\('anon', target, 'EXECUTE'\)/u)
  assert.match(sql, /has_function_privilege\('authenticated', target, 'EXECUTE'\)/u)
  assert.match(sql, /privilege.grantee = 0/u)
  const appCheck = sql.slice(sql.lastIndexOf('FOREACH target_name'))
  assert.match(appCheck, /has_function_privilege\('sara_app', target_name, 'EXECUTE'\)/u)
  for (const signature of DEFINER_EXPOSURE_REST_FUNCTIONS.filter((name) => !name.endsWith('()'))) {
    assert.ok(appCheck.includes(signature), signature)
  }
  assert.ok(!appCheck.includes('public.atomic_unit_compatibility_record_fence_v2()'))
})

test('admin converges all four; executor names only foreign owners and defers its own functions to Flyway', async () => {
  const cli = read('scripts/db-v1/cli.mjs')
  const source = cli.slice(
    cli.indexOf('const readDefinerExposureState = '),
    cli.indexOf('const migrateAndVerify = ')
  )
  const writes = []
  const rows = DEFINER_EXPOSURE_REST_FUNCTIONS.map((signature, index) => ({
    signature,
    owner: index < 2 ? 'sara_migration_admin' : index === 2 ? 'supabase_admin' : 'postgres',
    exposed: true,
    can_revoke: true,
  }))
  const converge = new Function(
    'readHistoryState',
    'DEFINER_EXPOSURE_MIGRATION_SCRIPT',
    'DEFINER_EXPOSURE_FUNCTIONS',
    'DEFINER_EXPOSURE_REST_MIGRATION_SCRIPT',
    'DEFINER_EXPOSURE_REST_FUNCTIONS',
    'definerExposureRevokePending',
    'definerExposureRemedy',
    'DbV1Error',
    'process',
    `${source}; return convergeDefinerFunctionAccess`
  )(
    async () => ({ rows: [row(SCRIPT)] }),
    DEFINER_EXPOSURE_MIGRATION_SCRIPT,
    DEFINER_EXPOSURE_FUNCTIONS,
    DEFINER_EXPOSURE_REST_MIGRATION_SCRIPT,
    DEFINER_EXPOSURE_REST_FUNCTIONS,
    definerExposureRevokePending,
    definerExposureRemedy,
    DbV1Error,
    { stdout: { write() {} } }
  )
  const context = {
    expectedHistory: { rows: [row(SCRIPT), row(REST_SCRIPT)] },
    client: {
      async query(sql, params) {
        if (params) {
          assert.deepEqual(params, [DEFINER_EXPOSURE_REST_FUNCTIONS])
          return { rows: rows.map((value) => ({ ...value })) }
        }
        writes.push(sql)
        rows.find((value) => sql === definerExposureRemedy(value.signature)).exposed = false
        return { rows: [] }
      },
    },
  }
  assert.equal(await converge(context), true)
  assert.deepEqual(writes, DEFINER_EXPOSURE_REST_FUNCTIONS.map(definerExposureRemedy))
  writes.length = 0
  for (const value of rows) Object.assign(value, { exposed: true, can_revoke: false })
  await assert.rejects(converge(context), (error) => {
    assert.equal(error.code, 'DEFINER_FUNCTION_EXPOSURE_REVOKE_REQUIRED')
    for (const value of rows.slice(2))
      assert.ok(error.message.includes(definerExposureRemedy(value.signature)))
    for (const value of rows.slice(0, 2)) assert.ok(!error.message.includes(value.signature))
    return true
  })
  assert.deepEqual(writes, [], 'refusal precedes all mutation')
  for (const value of rows.slice(2)) value.exposed = false
  assert.equal(await converge(context), false, 'Flyway can now close its two owned functions')
  assert.deepEqual(writes, [])
})

test('the functions for own sign-ins are created by an administrator before Flyway, for postgres and sara_app only', () => {
  const [script, ...more] = readdirSync(resolve(root, 'database/migrations')).filter((name) =>
    OWN_SIGN_INS_MIGRATION_SCRIPT.test(name)
  )
  assert.ok(script)
  assert.deepEqual(more, [])
  const cli = read('scripts/db-v1/cli.mjs')
  const migrate = cli.slice(cli.indexOf('const migrateAndVerify = async'), cli.indexOf('const reportTarget = '))
  assert.ok(migrate.indexOf('await convergeOwnSignIns(context)') < migrate.indexOf("command: 'migrate'"))
  assert.match(cli, /OWN_SIGN_INS_ADMINISTRATOR_REQUIRED/u)
  const sql = read(`database/migrations/${script}`).replace(/--.*$/gmu, '')
  assert.ok(!/ON\s+(?:SCHEMA|TABLE)|auth\.sessions\s+TO/iu.test(sql), 'no rights on schema auth or its tables')
  assert.match(sql, /REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role/u)
})
