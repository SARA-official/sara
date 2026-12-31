// register-epoch.sql must FAIL the psql process when the requested package or origin conflicts with
// an existing registration. It used to `\echo` and `\quit 3`; psql's \quit takes no exit status
// ("extra argument ignored"), so the conflict branch exited 0 and only the later cli-side epoch
// check kept the lifecycle closed. Found 2026-10-05 while rehearsing the re-baselining.
//
// The static tests run everywhere. The catalog test runs only inside the governed Schema V1
// test-db lifecycle (scripts/test-db/run-schema-v1-smokes), against a registered clone.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { Client } = require('pg')

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const read = (path) => readFileSync(resolve(repositoryRoot, path), 'utf8')
const registerEpochPath = resolve(repositoryRoot, 'scripts/db-v1/register-epoch.sql')

const activeSqlFiles = () =>
  ['scripts/db-v1', 'database/schema-v1', 'database/migrations'].flatMap((directory) =>
    readdirSync(resolve(repositoryRoot, directory))
      .filter((name) => name.endsWith('.sql'))
      .map((name) => `${directory}/${name}`)
  )

test('no active SQL script relies on an exit status passed to \\quit', () => {
  const offenders = activeSqlFiles().filter((path) =>
    read(path)
      .split('\n')
      .some((line) => /^\s*\\q(?:uit)?\s+\S/u.test(line))
  )
  assert.deepEqual(offenders, [])
})

test('the conflict branch of register-epoch.sql raises inside the transaction', () => {
  const sql = read('scripts/db-v1/register-epoch.sql')
  const check = sql.slice(
    sql.indexOf('ON CONFLICT (epoch) DO NOTHING;'),
    sql.indexOf('CREATE OR REPLACE FUNCTION')
  )
  assert.match(check, /RAISE EXCEPTION 'schema-v1 epoch registration conflicts/u)
  assert.ok(sql.indexOf('\\set ON_ERROR_STOP on') === 0)
  assert.ok(
    sql.indexOf('BEGIN;') < sql.indexOf('RAISE EXCEPTION') &&
      sql.indexOf('RAISE EXCEPTION') < sql.indexOf('COMMIT;')
  )
})

const integrationEnabled =
  process.env.SARA_INTEGRATION_TESTS === '1' &&
  typeof process.env.SARA_TEST_ADMIN_DATABASE_URL === 'string'

const runRegisterEpoch = (baselineSha256, origin) =>
  spawnSync(
    'psql',
    [
      '-X',
      '-q',
      process.env.SARA_TEST_ADMIN_DATABASE_URL,
      '-v',
      `baseline_sha256=${baselineSha256}`,
      '-v',
      `origin=${origin}`,
      '-f',
      registerEpochPath,
    ],
    { encoding: 'utf8', timeout: 60_000 }
  )

test(
  'on the registered clone: a conflicting registration exits non-zero and changes nothing',
  {
    skip: integrationEnabled ? false : 'run inside the governed Schema V1 test-db lifecycle',
    timeout: 120_000,
  },
  async () => {
    const client = new Client({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL })
    await client.connect()
    try {
      const epoch = async () =>
        (
          await client.query(
            'SELECT epoch, baseline_package_sha256, origin, registered_at::text FROM public.sara_v1_epoch'
          )
        ).rows
      const before = await epoch()
      assert.equal(before.length, 1)
      const [{ baseline_package_sha256: registered, origin }] = before

      // Conflict pole: another package digest.
      const conflicting = runRegisterEpoch(
        'f'.repeat(64) === registered ? 'e'.repeat(64) : 'f'.repeat(64),
        origin
      )
      assert.equal(conflicting.status, 3, conflicting.stderr)
      assert.match(conflicting.stderr, /schema-v1 epoch registration conflicts/u)
      assert.deepEqual(await epoch(), before)

      // Agreeing pole: the registered digest and origin re-run cleanly (idempotent).
      const agreeing = runRegisterEpoch(registered, origin)
      assert.equal(agreeing.status, 0, agreeing.stderr)
      assert.deepEqual(await epoch(), before)
    } finally {
      await client.end()
    }
  }
)
