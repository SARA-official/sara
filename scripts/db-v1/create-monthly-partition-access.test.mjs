// Plan 24.2 / TD-017: create_monthly_partition loses EXECUTE for PUBLIC, anon and authenticated in the
// chain. Static pins: the migration is found by name (the version is allocated by the train), the owner
// statement is the one cli.mjs runs or names, and the convergence runs before Flyway.
// The catalog behaviour is proved by scripts/test-db/prove-create-monthly-partition-rights.ts.

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  CREATE_MONTHLY_PARTITION_MIGRATION_SCRIPT,
  CREATE_MONTHLY_PARTITION_OWNER_REMEDY,
  createMonthlyPartitionRevokePending,
} from './lib.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const read = (path) => readFileSync(resolve(root, path), 'utf8')
const row = (script, success = true) => ({ script, success, version: '1' })
const SCRIPT = 'V20261024220100__create_monthly_partition_revoke_public_anon_authenticated.sql'

test('the revoke migration exists exactly once and matches the recogniser', () => {
  const files = readdirSync(resolve(root, 'database/migrations')).filter((name) =>
    CREATE_MONTHLY_PARTITION_MIGRATION_SCRIPT.test(name)
  )
  assert.equal(files.length, 1)
})

test('pending only while the release carries the migration and the database has not run it', () => {
  const release = [row('V1__a.sql'), row(SCRIPT)]
  assert.equal(createMonthlyPartitionRevokePending([row('V1__a.sql')], release), true)
  assert.equal(
    createMonthlyPartitionRevokePending([row('V1__a.sql'), row(SCRIPT, false)], release),
    true
  )
  assert.equal(createMonthlyPartitionRevokePending([row('V1__a.sql'), row(SCRIPT)], release), false)
  assert.equal(createMonthlyPartitionRevokePending([], [row('V1__a.sql')]), false)
  assert.equal(createMonthlyPartitionRevokePending(null, null), false)
  // renumbered by the train: still recognised
  assert.equal(
    createMonthlyPartitionRevokePending(
      [],
      [row('V20261101000000__create_monthly_partition_revoke_public_anon_authenticated.sql')]
    ),
    true
  )
})

test('cli.mjs converges the owner after the contact view and before Flyway; the migration never changes owners', () => {
  const cli = read('scripts/db-v1/cli.mjs')
  const migrate = cli.slice(
    cli.indexOf('const migrateAndVerify = async'),
    cli.indexOf('const reportTarget = ')
  )
  const order = [
    'await convergeContactViewOwnership(context)',
    'await convergeCreateMonthlyPartitionAccess(context)',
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
  assert.equal(
    CREATE_MONTHLY_PARTITION_OWNER_REMEDY,
    'ALTER FUNCTION public.create_monthly_partition(text, date) OWNER TO sara_migration_admin;'
  )
  const sql = read(`database/migrations/${SCRIPT}`).replace(/--.*$/gmu, '')
  assert.ok(
    !/OWNER\s+TO/iu.test(sql),
    'ownership is cluster convergence, never a migration statement'
  )
  assert.match(sql, /SET LOCAL lock_timeout = '2s'/u)
  assert.match(
    sql,
    /REVOKE EXECUTE ON FUNCTION public\.create_monthly_partition\(text, date\) FROM PUBLIC, anon, authenticated/u
  )
  assert.ok(!/GRANT\s/iu.test(sql), 'EXECUTE for sara_app and service_role is kept, not re-granted')
})
