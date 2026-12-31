// The registered-phase boards contract (verify-boards-either-owner.sql) and the board ownership
// transfer it exists for (board-ownership-transfer.sql, plus its rollback).
//
// The static tests run everywhere. The catalog test runs only inside the governed Schema V1
// test-db lifecycle (scripts/test-db/run-schema-v1-smokes), against a clone that `cli.mjs fresh`
// already transferred. Every mutation it makes is inside a transaction that is rolled back.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  buildGrantStateQuery,
  evaluateGrantState,
  parseGrantState,
} from './board-reference-grant-scope.mjs'
import { spliceBoardsContract } from './lib.mjs'

const require = createRequire(import.meta.url)
const { Client } = require('pg')

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const read = (path) => readFileSync(resolve(repositoryRoot, path), 'utf8')

const START = 'DO $sara_schema_v1_boards_contract$'
const END = '$sara_schema_v1_boards_contract$;'
const block = (sql) => sql.slice(sql.indexOf(START), sql.indexOf(END) + END.length)

const verifySql = read('database/schema-v1/verify.sql')
const overrideSql = read('scripts/db-v1/verify-boards-either-owner.sql')
const transferSql = read('scripts/db-v1/board-ownership-transfer.sql')
const rollbackSql = read('scripts/db-v1/board-ownership-transfer-rollback.sql')
const pinnedBlock = block(verifySql)
const overrideBlock = block(overrideSql)

const BOARD_TABLES = [
  'board_scope',
  'board_membership',
  'board_membership_origin',
  'board_view',
  'board_view_item_position',
]

test('the registered splice replaces only the pinned boards contract', () => {
  assert.notEqual(pinnedBlock, overrideBlock)
  assert.equal(
    spliceBoardsContract(verifySql, overrideSql).replace(overrideBlock, pinnedBlock),
    verifySql
  )
})

test('the splice refuses a missing or duplicated block on either side', () => {
  for (const [target, replacement] of [
    ['SELECT 1;', overrideSql],
    [verifySql, 'SELECT 1;'],
    [`${verifySql}\n${pinnedBlock}`, overrideSql],
    [verifySql, `${overrideSql}\n${overrideBlock}`],
  ]) {
    assert.throws(() => spliceBoardsContract(target, replacement), /BOARDS_CONTRACT_BLOCK_INVALID/u)
  }
})

const statements = (sql, keyword) =>
  sql
    .split('\n')
    .filter((line) => line.startsWith(keyword))
    .map((line) => line.replace(/ OWNER TO [a-z_]+;$/u, ''))

test('the transfer and its rollback name the same 15 objects the boards contract pins', () => {
  const tables = statements(transferSql, 'ALTER TABLE ')
  const functions = statements(transferSql, 'ALTER FUNCTION ')
  assert.deepEqual(
    tables,
    BOARD_TABLES.map((name) => `ALTER TABLE public.${name}`)
  )
  assert.equal(functions.length, 10)
  for (const signature of functions) {
    assert.ok(
      pinnedBlock.includes(`'${signature.replace('ALTER FUNCTION ', '')}'`),
      `${signature} is not pinned by the boards contract`
    )
  }
  assert.deepEqual(statements(rollbackSql, 'ALTER TABLE '), tables)
  assert.deepEqual(statements(rollbackSql, 'ALTER FUNCTION '), functions)
  assert.equal((transferSql.match(/ OWNER TO sara_migration_admin;$/gmu) ?? []).length, 15)
  assert.equal((rollbackSql.match(/ OWNER TO supabase_admin;$/gmu) ?? []).length, 15)
  assert.match(
    rollbackSql,
    /REVOKE REFERENCES \(tenant_id, board_id, id\) ON public\.board_membership FROM supabase_admin;\nGRANT REFERENCES \(tenant_id, board_id, id\) ON public\.board_membership TO sara_migration_admin;\n\nCOMMIT;/u
  )
  for (const sql of [transferSql, rollbackSql]) {
    assert.match(sql, /^\\set ON_ERROR_STOP on\n\nBEGIN;\nSET LOCAL lock_timeout = '5s';$/mu)
    assert.match(sql, /\nCOMMIT;\n$/u)
  }
})

test('cli.mjs fresh transfers board ownership after the column grant it renames', () => {
  const cli = read('scripts/db-v1/cli.mjs')
  const fresh = cli.slice(cli.indexOf('const fresh = async'), cli.indexOf('const adoptV1 = async'))
  const order = [
    'await transferBaselineOwnership(context)',
    'await convergeBoardReferenceGrant(context)',
    'await runPsqlFile({ context, file: BOARD_OWNERSHIP_TRANSFER_SQL })',
    'await migrateAndVerify(context)',
  ].map((call) => fresh.indexOf(call))
  assert.ok(
    order.every((index) => index >= 0),
    JSON.stringify(order)
  )
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order
  )
  assert.match(
    cli,
    /BOARD_OWNERSHIP_TRANSFER_SQL = 'scripts\/db-v1\/board-ownership-transfer\.sql'/u
  )
})

// ---------------------------------------------------------------------------------------------
// Catalog proof, both poles, on a governed disposable clone.
// ---------------------------------------------------------------------------------------------

const integrationEnabled =
  process.env.SARA_INTEGRATION_TESTS === '1' &&
  typeof process.env.SARA_TEST_ADMIN_DATABASE_URL === 'string'

// The script bodies without their own psql directive and transaction, so a test can run them
// inside a transaction it rolls back.
const body = (sql) =>
  sql
    .split('\n')
    .filter((line) => !/^(\\set .*|BEGIN;|COMMIT;)$/u.test(line))
    .join('\n')

test(
  'on a transferred clone, the contract accepts both owners and refuses a third or a stray grantor',
  {
    skip: integrationEnabled ? false : 'run inside the governed Schema V1 test-db lifecycle',
    timeout: 120_000,
  },
  async () => {
    const client = new Client({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL })
    await client.connect()
    const outcome = async (mutation, contract) => {
      await client.query('BEGIN')
      try {
        await client.query(
          'SET LOCAL search_path = pg_catalog, public; SET LOCAL row_security = on'
        )
        if (mutation !== '') await client.query(mutation)
        await client.query(contract)
        return 'pass'
      } catch (error) {
        return error.message
      } finally {
        await client.query('ROLLBACK')
      }
    }
    const grantState = async (mutation) => {
      await client.query('BEGIN')
      try {
        if (mutation !== '') await client.query(mutation)
        const { rows } = await client.query(buildGrantStateQuery())
        return evaluateGrantState(parseGrantState(Object.values(rows[0])[0]))
      } finally {
        await client.query('ROLLBACK')
      }
    }
    try {
      const { rows } = await client.query(
        `SELECT pg_catalog.pg_get_userbyid(relowner) AS owner, relacl::text AS acl
           FROM pg_catalog.pg_class WHERE oid = 'public.board_scope'::regclass`
      )
      assert.deepEqual(rows, [
        {
          owner: 'sara_migration_admin',
          acl:
            '{sara_migration_admin=arwdDxtm/sara_migration_admin,' +
            'postgres=arwdDxtm/sara_migration_admin,sara_app=arwd/sara_migration_admin}',
        },
      ])

      // Transferred: the contract passes. (Since the 2026-10-05 baseline verify.sql carries this
      // either-owner block itself; the supabase_admin-only block it replaced no longer exists.)
      assert.equal(await outcome('', overrideBlock), 'pass')

      const batch20Pending = `
        UPDATE sara_migrations.flyway_schema_history
        SET success = FALSE WHERE version = '20261204141619';
      `
      const legacyPolicy = (table) => `
        ALTER POLICY sara_app_tenant_isolation ON public.${table}
          USING (app_can_access_tenant(tenant_id))
          WITH CHECK (app_can_access_tenant(tenant_id));
      `
      const legacyBatch20 = ['board_scope', 'board_view', 'board_view_item_position']
        .map(legacyPolicy)
        .join('\n')
      assert.equal(await outcome(batch20Pending + legacyBatch20, overrideBlock), 'pass')
      assert.match(
        await outcome(batch20Pending, overrideBlock),
        /board table public\.board_scope policy differs/u
      )
      assert.match(
        await outcome(
          batch20Pending + legacyBatch20 + legacyPolicy('board_membership'),
          overrideBlock
        ),
        /board table public\.board_membership policy differs/u
      )
      assert.match(
        await outcome(
          `ALTER POLICY sara_app_tenant_isolation ON public.board_scope
            WITH CHECK (app_can_access_tenant(tenant_id))`,
          overrideBlock
        ),
        /board table public\.board_scope policy differs/u
      )

      // Rolled back: it still passes, and the column grant is the original one again.
      const rollback = body(rollbackSql)
      assert.equal(await outcome(rollback, overrideBlock), 'pass')
      assert.equal(
        await outcome(
          `${rollback};
           DO $probe$ BEGIN
             IF (SELECT pg_catalog.array_agg(attacl::text ORDER BY attnum)
                   FROM pg_catalog.pg_attribute
                  WHERE attrelid = 'public.board_membership'::regclass AND attacl IS NOT NULL)
                <> ARRAY[
                  '{sara_migration_admin=x/supabase_admin}',
                  '{sara_migration_admin=x/supabase_admin}',
                  '{sara_migration_admin=x/supabase_admin}'
                ]
             THEN RAISE EXCEPTION 'column grant not restored'; END IF;
           END $probe$`,
          'SELECT 1'
        ),
        'pass'
      )
      // And the transfer from there reaches the same state again (idempotent path).
      assert.equal(await outcome(`${rollback}; ${body(transferSql)}`, overrideBlock), 'pass')

      // A third owner fails, for a table and for a function.
      assert.match(
        await outcome('ALTER TABLE public.board_view OWNER TO postgres', overrideBlock),
        /board table public\.board_view authority differs/u
      )
      assert.match(
        await outcome(
          'ALTER FUNCTION public.board_scope_touch_updated_at_v1() OWNER TO postgres',
          overrideBlock
        ),
        /board function public\.board_scope_touch_updated_at_v1\(\) authority differs/u
      )

      // A grantor that is not the owner fails, with grantees, privileges and counts untouched.
      assert.match(
        await outcome(
          `UPDATE pg_catalog.pg_class
              SET relacl = pg_catalog.replace(relacl::text, '/sara_migration_admin', '/supabase_admin')::aclitem[]
            WHERE oid = 'public.board_scope'::regclass`,
          overrideBlock
        ),
        /board table public\.board_scope ACL differs/u
      )
      assert.match(
        await outcome(
          `UPDATE pg_catalog.pg_proc
              SET proacl = pg_catalog.replace(proacl::text, '/sara_migration_admin', '/supabase_admin')::aclitem[]
            WHERE oid = 'public.board_membership_resolve_v1(uuid, uuid)'::regprocedure`,
          overrideBlock
        ),
        /board function public\.board_membership_resolve_v1\(uuid, uuid\) ACL differs/u
      )
      // The old owner left behind as a grantee is not in {owner, postgres, sara_app}.
      assert.match(
        await outcome(
          `UPDATE pg_catalog.pg_class
              SET relacl = pg_catalog.replace(relacl::text, '{sara_migration_admin=', '{supabase_admin=')::aclitem[]
            WHERE oid = 'public.board_view'::regclass`,
          overrideBlock
        ),
        /board table public\.board_view ACL differs/u
      )

      // The migrate-time grant scope reads the same catalogue the same way.
      const transferred = await grantState('')
      assert.equal(transferred.converged, true)
      assert.equal(transferred.granteeOwns, true)
      const restored = await grantState(rollback)
      assert.equal(restored.converged, true)
      assert.equal(restored.granteeOwns, false)
      const foreign = await grantState('ALTER TABLE public.board_membership OWNER TO postgres')
      assert.equal(foreign.converged, false)
      assert.match(foreign.blocking.join(' '), /is owned by postgres/u)
    } finally {
      await client.end()
    }
  }
)
