import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import {
  PROBE_SCHEMA,
  expectDenied,
  makeProbeNames,
  rollbackTransaction,
  validateAuthorityRoleRows,
  validateRuntimeRoleRow,
  validateProbeTargetEnvironment,
} from './schema-v1-plugin-authority-probe.mjs'

const targetEnvironment = (overrides = {}) => ({
  SARA_DB_V1_DATABASE_URL:
    'postgresql://supabase_admin:test-password@127.0.0.1:25432/sara_test_run_fixture',
  SARA_DB_V1_TARGET_CLASS: 'disposable',
  SARA_DB_V1_EXPECT_DATABASE: 'sara_test_run_fixture',
  SARA_DB_V1_EXPECT_ROLE: 'supabase_admin',
  SARA_DB_V1_EXPECT_SERVER_ADDRESS: '127.0.0.1',
  SARA_DB_V1_EXPECT_SERVER_PORT: '5432',
  SARA_DB_V1_EXPECT_SYSTEM_IDENTIFIER: '7612345678901234567',
  SARA_DB_V1_EXPECT_DATABASE_OID: '16384',
  SARA_DB_V1_DISPOSABLE_PROOF: 'disposable:7612345678901234567:16384',
  ...overrides,
})

test('probe target contract accepts only the disposable loopback endpoint', () => {
  const target = validateProbeTargetEnvironment(targetEnvironment())
  assert.equal(target.targetClass, 'disposable')
  assert.equal(target.host, '127.0.0.1')
  assert.equal(target.port, '25432')
  assert.equal(target.expectedRole, 'supabase_admin')
})

test('probe target contract fails closed for the live port and identity drift', () => {
  assert.throws(
    () =>
      validateProbeTargetEnvironment(
        targetEnvironment({
          SARA_DB_V1_DATABASE_URL:
            'postgresql://supabase_admin:test-password@127.0.0.1:54322/sara_test_run_fixture',
        })
      ),
    /TARGET_URL_MISMATCH|DISPOSABLE_RUNTIME_REQUIRED/u
  )
  assert.throws(
    () =>
      validateProbeTargetEnvironment(targetEnvironment({ SARA_DB_V1_DISPOSABLE_PROOF: 'wrong' })),
    /DISPOSABLE_PROOF_ENV|exact target identity/u
  )
  assert.throws(
    () => validateProbeTargetEnvironment(targetEnvironment({ SARA_DB_V1_TARGET_CLASS: 'shared' })),
    /DISPOSABLE_RUNTIME_REQUIRED/u
  )
})

test('probe names are quoted test-only identifiers', () => {
  const names = makeProbeNames('ABCDEF12-3456-7890-aaaa-bbbbccccdddd')
  assert.match(names.schema, /^sara_probe_schema_[a-z0-9]+$/u)
  assert.match(names.role, /^sara_probe_role_[a-z0-9]+$/u)
  assert.ok(names.schema.length <= 63)
  assert.ok(names.role.length <= 63)
})

test('runtime role contract requires non-inherited restricted authority and no migration membership', () => {
  const row = {
    current_user: 'sara_app',
    session_user: 'supabase_admin',
    database_create: false,
    public_create: false,
    public_usage: true,
    migration_membership: false,
    rolsuper: false,
    rolinherit: false,
    rolcreaterole: false,
    rolcreatedb: false,
    rolbypassrls: false,
  }
  assert.equal(validateRuntimeRoleRow(row), true)
  assert.equal(validateRuntimeRoleRow({ ...row, session_user: 'sara_app' }), true)
  assert.throws(() => validateRuntimeRoleRow({ ...row, rolcreaterole: true }), /restricted/u)
  assert.throws(() => validateRuntimeRoleRow({ ...row, rolinherit: true }), /restricted/u)
})

test('authority role inventory covers runtime and migration roles with explicit memberships', () => {
  const base = {
    rolsuper: false,
    rolinherit: false,
    rolcreaterole: false,
    rolcreatedb: false,
    rolbypassrls: false,
    database_create: false,
    public_create: false,
    public_usage: false,
  }
  assert.equal(
    validateAuthorityRoleRows([
      { ...base, rolname: 'sara_app', memberships: [] },
      { ...base, rolname: 'sara_migration_admin', memberships: [] },
      {
        ...base,
        rolname: 'sara_migration_executor',
        memberships: [
          {
            role: 'sara_migration_admin',
            admin_option: false,
            inherit_option: false,
            set_option: true,
          },
          {
            role: 'sara_rls_definer',
            admin_option: false,
            inherit_option: false,
            set_option: true,
          },
        ],
      },
    ]),
    true
  )
  assert.throws(
    () => validateAuthorityRoleRows([{ ...base, rolname: 'sara_app', memberships: [] }]),
    /incomplete/u
  )
  assert.throws(
    () =>
      validateAuthorityRoleRows([
        { ...base, rolname: 'sara_app', memberships: ['sara_migration_admin'] },
        { ...base, rolname: 'sara_migration_admin', memberships: [] },
        {
          ...base,
          rolname: 'sara_migration_executor',
          memberships: [
            {
              role: 'sara_migration_admin',
              admin_option: false,
              inherit_option: false,
              set_option: true,
            },
            {
              role: 'sara_rls_definer',
              admin_option: false,
              inherit_option: false,
              set_option: true,
            },
          ],
        },
      ]),
    /forbidden role membership/u
  )
  assert.throws(
    () =>
      validateAuthorityRoleRows([
        { ...base, rolname: 'sara_app', memberships: [], database_create: true },
        { ...base, rolname: 'sara_migration_admin', memberships: [] },
        {
          ...base,
          rolname: 'sara_migration_executor',
          memberships: [
            {
              role: 'sara_migration_admin',
              admin_option: false,
              inherit_option: false,
              set_option: true,
            },
            {
              role: 'sara_rls_definer',
              admin_option: false,
              inherit_option: false,
              set_option: true,
            },
          ],
        },
      ]),
    /unexpected create authority/u
  )
  assert.throws(
    () =>
      validateAuthorityRoleRows([
        { ...base, rolname: 'sara_app', memberships: [], rolcreaterole: true },
        { ...base, rolname: 'sara_migration_admin', memberships: [] },
        {
          ...base,
          rolname: 'sara_migration_executor',
          memberships: [
            {
              role: 'sara_migration_admin',
              admin_option: false,
              inherit_option: false,
              set_option: true,
            },
            {
              role: 'sara_rls_definer',
              admin_option: false,
              inherit_option: false,
              set_option: true,
            },
          ],
        },
      ]),
    /unexpected create authority/u
  )
})

test('denial helper requires PostgreSQL privilege SQLSTATE and rollback helper always rolls back', async () => {
  const deniedClient = {
    query: async () => {
      throw Object.assign(new Error('denied'), { code: '42501' })
    },
  }
  assert.deepEqual(await expectDenied(deniedClient, 'CREATE ROLE x', 'test denial'), {
    denied: true,
    sqlstate: '42501',
  })
  const successClient = { query: async () => ({}) }
  await assert.rejects(
    () => expectDenied(successClient, 'CREATE ROLE x', 'test success'),
    /unexpectedly succeeded/u
  )
  const wrongStateClient = {
    query: async () => {
      throw Object.assign(new Error('wrong'), { code: '42601' })
    },
  }
  await assert.rejects(
    () => expectDenied(wrongStateClient, 'CREATE ROLE x', 'test wrong state'),
    /unexpected SQLSTATE 42601/u
  )

  const calls = []
  const transactionClient = {
    query: async (sql) => {
      calls.push(sql)
      return { rows: [] }
    },
  }
  assert.equal(
    await rollbackTransaction(transactionClient, async () => 'rolled back'),
    'rolled back'
  )
  assert.deepEqual(calls, ['BEGIN', 'ROLLBACK'])
  await assert.rejects(
    () =>
      rollbackTransaction(transactionClient, async () => {
        throw new Error('body failure')
      }),
    /body failure/u
  )
  assert.deepEqual(calls.slice(-2), ['BEGIN', 'ROLLBACK'])
})

test('probe source contains no persistent or generated-artifact write path', () => {
  const source = readFileSync(
    new URL('./schema-v1-plugin-authority-probe.mjs', import.meta.url),
    'utf8'
  )
  assert.doesNotMatch(
    source,
    /database\/(?:migrations|schema-v1)|schema-v1-semantic-inventory|PR #1165/u
  )
  assert.doesNotMatch(source, /\b(?:writeFile|appendFile|rmSync|unlinkSync|mkdirSync)\b/u)
  assert.match(source, new RegExp(PROBE_SCHEMA.replaceAll('.', '\\.'), 'u'))
  assert.match(source, /CREATE SCHEMA/u)
  assert.match(source, /CREATE ROLE/u)
  assert.match(source, /ROLLBACK/u)
})
