import assert from 'node:assert/strict'
import test from 'node:test'

import { derivePluginInstallationNames } from '../../packages/plugin-contracts/src/installation-names.mjs'
import {
  BROKER_ROLE,
  DEPARSED_TENANT_CONTEXT_PREDICATE,
  DIRECT_ADMINISTRATOR_ROLE,
  FACT_KEYS,
  TEMPLATE_SCHEMA,
  TENANT_CONTEXT_PREDICATE,
  buildInstallationStorageProvisioningSql,
  buildInstallationStorageRollbackSql,
  buildInstallationStorageVerificationSql,
  evaluateInstallationStorageFacts,
  expectedTenantCheckDefinition,
  quoteIdentifier,
} from './plugin-installation-storage-template.mjs'

const INSTALLATION_ID = '5b1c3f2e-8a4d-4c6b-9e2f-0a1b2c3d4e5f'
const TENANT_ID = '11111111-2222-4333-8444-555555555555'
const SCHEMA = 'plugin_i_f708eedeca9b30b49160'
const ROLE = 'plugin_r_f708eedeca9b30b49160'
const OWNER = 'plugin_o_f708eedeca9b30b49160'

const GOLDEN_PROVISIONING_SQL = `BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path = pg_catalog;

DO $plugin_installation_storage_preflight$
DECLARE
  bound_tenant uuid;
  bound_schema text;
  bound_role text;
  bound_state text;
BEGIN
  IF session_user <> current_user
    OR current_user <> 'supabase_admin'
    OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles
      WHERE rolname = current_user AND rolsuper
    )
  THEN
    RAISE EXCEPTION
      'plugin installation storage requires a direct supabase_admin session, observed %/%',
      session_user, current_user
      USING ERRCODE = '42501';
  END IF;

  IF pg_catalog.to_regnamespace('plugin_i_f708eedeca9b30b49160') IS NOT NULL THEN
    RAISE EXCEPTION 'installation schema % already exists', 'plugin_i_f708eedeca9b30b49160'
      USING ERRCODE = '42P06';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname IN ('plugin_r_f708eedeca9b30b49160', 'plugin_o_f708eedeca9b30b49160')
  ) THEN
    RAISE EXCEPTION 'installation role % or % already exists', 'plugin_r_f708eedeca9b30b49160', 'plugin_o_f708eedeca9b30b49160'
      USING ERRCODE = '42710';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'sara_app') THEN
    RAISE EXCEPTION 'broker role % is missing', 'sara_app'
      USING ERRCODE = '42704';
  END IF;

  SELECT installation.tenant_id, installation.storage_schema,
         installation.storage_role, installation.state
    INTO bound_tenant, bound_schema, bound_role, bound_state
    FROM public.plugin_installation AS installation
   WHERE installation.id = '5b1c3f2e-8a4d-4c6b-9e2f-0a1b2c3d4e5f'::uuid
     FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'control-plane installation % is missing', '5b1c3f2e-8a4d-4c6b-9e2f-0a1b2c3d4e5f'
      USING ERRCODE = 'P0002';
  END IF;

  IF bound_tenant IS DISTINCT FROM '11111111-2222-4333-8444-555555555555'::uuid THEN
    RAISE EXCEPTION 'installation % is not bound to the requested tenant', '5b1c3f2e-8a4d-4c6b-9e2f-0a1b2c3d4e5f'
      USING ERRCODE = '42501';
  END IF;

  IF bound_schema IS DISTINCT FROM 'plugin_i_f708eedeca9b30b49160'
    OR bound_role IS DISTINCT FROM 'plugin_r_f708eedeca9b30b49160'
    OR 'plugin_o_' || pg_catalog.substr(bound_role, 10) IS DISTINCT FROM 'plugin_o_f708eedeca9b30b49160'
    OR 'plugin_i_' || pg_catalog.substr(bound_role, 10) IS DISTINCT FROM bound_schema
  THEN
    RAISE EXCEPTION 'installation % storage binding differs from the anchored derivation',
      '5b1c3f2e-8a4d-4c6b-9e2f-0a1b2c3d4e5f'
      USING ERRCODE = '42501';
  END IF;

  IF bound_state IN ('uninstall_pending', 'uninstalled') THEN
    RAISE EXCEPTION 'installation % is %; storage is not provisioned', '5b1c3f2e-8a4d-4c6b-9e2f-0a1b2c3d4e5f',
      bound_state
      USING ERRCODE = '55000';
  END IF;
END
$plugin_installation_storage_preflight$;

CREATE ROLE "plugin_r_f708eedeca9b30b49160"
  NOLOGIN NOSUPERUSER NOINHERIT NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;

CREATE ROLE "plugin_o_f708eedeca9b30b49160"
  NOLOGIN NOSUPERUSER NOINHERIT NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;

CREATE SCHEMA "plugin_i_f708eedeca9b30b49160" AUTHORIZATION "plugin_o_f708eedeca9b30b49160";

REVOKE ALL ON SCHEMA "plugin_i_f708eedeca9b30b49160" FROM PUBLIC;
GRANT USAGE ON SCHEMA "plugin_i_f708eedeca9b30b49160" TO "plugin_r_f708eedeca9b30b49160";

GRANT "plugin_r_f708eedeca9b30b49160" TO "sara_app"
  WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;

GRANT "plugin_o_f708eedeca9b30b49160" TO "sara_app"
  WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;

DO $plugin_installation_storage_postflight$
DECLARE
  schema_oid oid := pg_catalog.to_regnamespace('plugin_i_f708eedeca9b30b49160');
BEGIN
  IF (
    SELECT pg_catalog.count(*)
    FROM pg_catalog.pg_auth_members AS membership
    JOIN pg_catalog.pg_roles AS granted ON granted.oid = membership.roleid
    WHERE granted.rolname = 'plugin_r_f708eedeca9b30b49160'
  ) <> 1
    OR NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_auth_members AS membership
      JOIN pg_catalog.pg_roles AS granted ON granted.oid = membership.roleid
      JOIN pg_catalog.pg_roles AS member_role ON member_role.oid = membership.member
      WHERE granted.rolname = 'plugin_r_f708eedeca9b30b49160'
        AND member_role.rolname = 'sara_app'
        AND NOT membership.admin_option
        AND NOT membership.inherit_option
        AND membership.set_option
    )
    OR EXISTS (
      SELECT 1
      FROM pg_catalog.pg_auth_members AS membership
      JOIN pg_catalog.pg_roles AS member_role ON member_role.oid = membership.member
      WHERE member_role.rolname = 'plugin_r_f708eedeca9b30b49160'
    )
    OR (
    SELECT pg_catalog.count(*)
    FROM pg_catalog.pg_auth_members AS membership
    JOIN pg_catalog.pg_roles AS granted ON granted.oid = membership.roleid
    WHERE granted.rolname = 'plugin_o_f708eedeca9b30b49160'
  ) <> 1
    OR NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_auth_members AS membership
      JOIN pg_catalog.pg_roles AS granted ON granted.oid = membership.roleid
      JOIN pg_catalog.pg_roles AS member_role ON member_role.oid = membership.member
      WHERE granted.rolname = 'plugin_o_f708eedeca9b30b49160'
        AND member_role.rolname = 'sara_app'
        AND NOT membership.admin_option
        AND NOT membership.inherit_option
        AND membership.set_option
    )
    OR EXISTS (
      SELECT 1
      FROM pg_catalog.pg_auth_members AS membership
      JOIN pg_catalog.pg_roles AS member_role ON member_role.oid = membership.member
      WHERE member_role.rolname = 'plugin_o_f708eedeca9b30b49160'
    )
  THEN
    RAISE EXCEPTION 'installation roles % / % membership differs from the reviewed template',
      'plugin_r_f708eedeca9b30b49160', 'plugin_o_f708eedeca9b30b49160'
      USING ERRCODE = '42501';
  END IF;

  IF (SELECT namespace.nspowner FROM pg_catalog.pg_namespace AS namespace
      WHERE namespace.oid = schema_oid)
    IS DISTINCT FROM (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'plugin_o_f708eedeca9b30b49160')
  THEN
    RAISE EXCEPTION 'installation schema % is not owned by %', 'plugin_i_f708eedeca9b30b49160',
      'plugin_o_f708eedeca9b30b49160'
      USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_depend
    WHERE refclassid = 'pg_catalog.pg_namespace'::pg_catalog.regclass
      AND refobjid = schema_oid
  ) THEN
    RAISE EXCEPTION 'installation schema % is not empty after provisioning', 'plugin_i_f708eedeca9b30b49160'
      USING ERRCODE = '42501';
  END IF;
END
$plugin_installation_storage_postflight$;

COMMIT;
`

const clone = (value) => JSON.parse(JSON.stringify(value))

const aclEntry = (grantee, privilege, grantable = false, grantor = OWNER) => ({
  grantee,
  grantor,
  privilege,
  grantable,
})

const roleFacts = ({ createSchemas, sharedDependencies }) => ({
  exists: true,
  superuser: false,
  inherit: false,
  create_role: false,
  create_db: false,
  login: false,
  replication: false,
  bypass_rls: false,
  setting_count: 0,
  database_create: false,
  create_schemas: createSchemas,
  members: [
    {
      member: 'sara_app',
      grantor: 'supabase_admin',
      admin_option: false,
      inherit_option: false,
      set_option: true,
    },
  ],
  member_of: [],
  shared_dependencies: sharedDependencies,
})

const inside = (catalog, deptype) => ({
  catalog,
  deptype,
  same_database: true,
  inside_installation: true,
})

/** The facts one freshly provisioned (empty) installation returns, as node-pg hands them over. */
const provisionedFacts = (overrides = {}) => ({
  installation_id: INSTALLATION_ID,
  schema_name: SCHEMA,
  role_name: ROLE,
  owner_role_name: OWNER,
  control_plane_row_present: true,
  bound_tenant_id: TENANT_ID,
  bound_storage_schema: SCHEMA,
  bound_storage_role: ROLE,
  schema_exists: true,
  schema_owner: OWNER,
  schema_acl: [aclEntry(OWNER, 'CREATE'), aclEntry(OWNER, 'USAGE'), aclEntry(ROLE, 'USAGE')],
  default_acl: [],
  schema_objects: [],
  relations: [],
  external_references: [],
  external_dependents: [],
  runtime_role: roleFacts({ createSchemas: [], sharedDependencies: [inside('pg_namespace', 'a')] }),
  owner_role: roleFacts({
    createSchemas: [SCHEMA],
    sharedDependencies: [inside('pg_namespace', 'o')],
  }),
  ...overrides,
})

const tablePolicy = (overrides = {}) => ({
  name: 'note_tenant',
  command: '*',
  permissive: true,
  roles: [ROLE],
  using: DEPARSED_TENANT_CONTEXT_PREDICATE,
  with_check: DEPARSED_TENANT_CONTEXT_PREDICATE,
  ...overrides,
})

const ownerAcl = (privileges) => privileges.map((privilege) => aclEntry(OWNER, privilege))

const relation = (overrides = {}) => ({
  name: 'note',
  kind: 'r',
  owner: OWNER,
  persistence: 'p',
  row_security: true,
  force_row_security: true,
  acl: [
    ...ownerAcl([
      'DELETE',
      'INSERT',
      'MAINTAIN',
      'REFERENCES',
      'SELECT',
      'TRIGGER',
      'TRUNCATE',
      'UPDATE',
    ]),
    ...['DELETE', 'INSERT', 'SELECT', 'UPDATE'].map((privilege) => aclEntry(ROLE, privilege)),
  ],
  column_acl_count: 0,
  tenant_column: { type: 'uuid', not_null: true },
  checks: [
    'CHECK ((length(body) <= 4000))',
    "CHECK ((tenant_id = '11111111-2222-4333-8444-555555555555'::uuid))",
  ],
  policies: [tablePolicy()],
  ...overrides,
})

const auxiliary = (name, kind, acl = []) => ({
  name,
  kind,
  owner: OWNER,
  persistence: 'p',
  row_security: false,
  force_row_security: false,
  acl,
  column_acl_count: 0,
  tenant_column: null,
  checks: [],
  policies: [],
})

/**
 * The facts a populated, contract-conforming installation returns. Shape measured on the
 * disposable Schema V1 cluster by plugin-installation-storage-template-proof.mjs (PostgreSQL 17).
 */
const populatedFacts = (overrides = {}) =>
  provisionedFacts({
    schema_objects: [
      { catalog: 'pg_type', kind: 'table_rowtype', object: `type ${SCHEMA}.note` },
      { catalog: 'pg_type', kind: 'table_rowtype_array', object: `type ${SCHEMA}.note[]` },
      { catalog: 'pg_class', kind: 'toast', object: 'index pg_toast.pg_toast_1_index' },
      { catalog: 'pg_class', kind: 'i', object: `index ${SCHEMA}.note_pkey` },
      { catalog: 'pg_class', kind: 'S', object: `sequence ${SCHEMA}.note_id_seq` },
      { catalog: 'pg_class', kind: 'r', object: `table ${SCHEMA}.note` },
      { catalog: 'pg_class', kind: 'toast', object: 'toast table pg_toast.pg_toast_1' },
      {
        catalog: 'pg_attrdef',
        kind: '',
        object: `default value for column body of table ${SCHEMA}.note`,
      },
      {
        catalog: 'pg_constraint',
        kind: 'c',
        object: `constraint note_tenant_binding on table ${SCHEMA}.note`,
      },
      {
        catalog: 'pg_constraint',
        kind: 'f',
        object: `constraint note_parent_fkey on table ${SCHEMA}.note`,
      },
      {
        catalog: 'pg_constraint',
        kind: 'p',
        object: `constraint note_pkey on table ${SCHEMA}.note`,
      },
      {
        catalog: 'pg_trigger',
        kind: 'internal',
        object: `trigger RI_ConstraintTrigger_a_1 on table ${SCHEMA}.note`,
      },
      { catalog: 'pg_policy', kind: '', object: `policy note_tenant on table ${SCHEMA}.note` },
    ],
    relations: [
      relation(),
      auxiliary('note_export_seq', 'S', [
        ...ownerAcl(['SELECT', 'UPDATE', 'USAGE']),
        aclEntry(ROLE, 'SELECT'),
        aclEntry(ROLE, 'USAGE'),
      ]),
      auxiliary('note_id_seq', 'S', ownerAcl(['SELECT', 'UPDATE', 'USAGE'])),
      auxiliary('note_pkey', 'i'),
    ],
    runtime_role: roleFacts({
      createSchemas: [],
      sharedDependencies: [
        inside('pg_class', 'a'),
        inside('pg_class', 'a'),
        inside('pg_namespace', 'a'),
        inside('pg_policy', 'r'),
      ],
    }),
    owner_role: roleFacts({
      createSchemas: [SCHEMA],
      sharedDependencies: [
        inside('pg_class', 'o'),
        inside('pg_class', 'o'),
        inside('pg_class', 'o'),
        inside('pg_namespace', 'o'),
      ],
    }),
    ...overrides,
  })

const evaluateFacts = (facts) =>
  evaluateInstallationStorageFacts(facts, { installationId: INSTALLATION_ID })

const evaluate = (overrides) => evaluateFacts(provisionedFacts(overrides))

const assertRejected = (facts, pattern) => {
  const result = evaluateFacts(facts)
  assert.equal(result.ok, false)
  assert.equal(result.status, 'violation')
  assert.ok(
    result.violations.some((violation) => pattern.test(violation)),
    `expected ${pattern} in ${JSON.stringify(result.violations)}`
  )
}

const assertViolation = (overrides, pattern) => assertRejected(provisionedFacts(overrides), pattern)

/** Mutate a clone of the populated facts and expect exactly this rejection. */
const assertPopulatedViolation = (mutate, pattern) => {
  const facts = clone(populatedFacts())
  mutate(facts)
  assertRejected(facts, pattern)
}

test('names come only from the anchored derivation, all three from one suffix', () => {
  assert.deepEqual(derivePluginInstallationNames(INSTALLATION_ID), {
    schemaName: SCHEMA,
    roleName: ROLE,
    ownerRoleName: OWNER,
  })
  assert.equal(TEMPLATE_SCHEMA, 'sara.plugin-installation-storage-template.v2')
  assert.equal(DIRECT_ADMINISTRATOR_ROLE, 'supabase_admin')
  assert.equal(BROKER_ROLE, 'sara_app')
})

test('provisioning SQL is the exact reviewed transaction for one installation', () => {
  assert.equal(
    buildInstallationStorageProvisioningSql({
      installationId: INSTALLATION_ID,
      tenantId: TENANT_ID,
    }),
    GOLDEN_PROVISIONING_SQL
  )
})

test('provisioning makes the owner role the schema owner and gives sara_app SET-only access', () => {
  const sql = GOLDEN_PROVISIONING_SQL
  assert.match(sql, new RegExp(`^CREATE SCHEMA "${SCHEMA}" AUTHORIZATION "${OWNER}";$`, 'mu'))
  for (const role of [ROLE, OWNER]) {
    assert.match(
      sql,
      new RegExp(
        `^CREATE ROLE "${role}"\\n  NOLOGIN NOSUPERUSER NOINHERIT NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;$`,
        'mu'
      )
    )
    assert.match(
      sql,
      new RegExp(
        `^GRANT "${role}" TO "sara_app"\\n  WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;$`,
        'mu'
      )
    )
  }
  // The owner name is asserted against the bound runtime role's suffix, not only re-derived.
  assert.match(sql, /'plugin_o_' \|\| pg_catalog\.substr\(bound_role, 10\) IS DISTINCT FROM/u)
  assert.match(sql, /is not owned by %', 'plugin_i_f708eedeca9b30b49160'/u)
})

test('every builder rejects non-canonical, uppercase, and injected UUIDs', () => {
  const rejected = [
    undefined,
    '',
    '5B1C3F2E-8A4D-4C6B-9E2F-0A1B2C3D4E5F',
    '{5b1c3f2e-8a4d-4c6b-9e2f-0a1b2c3d4e5f}',
    '5b1c3f2e8a4d4c6b9e2f0a1b2c3d4e5f',
    ' 5b1c3f2e-8a4d-4c6b-9e2f-0a1b2c3d4e5f',
    "5b1c3f2e-8a4d-4c6b-9e2f-0a1b2c3d4e5f'; DROP ROLE sara_app; --",
    '5b1c3f2e-8a4d-4c6b-9e2f-0a1b2c3d4e5f\n',
  ]
  for (const value of rejected) {
    assert.throws(
      () => buildInstallationStorageProvisioningSql({ installationId: value, tenantId: TENANT_ID }),
      TypeError
    )
    assert.throws(
      () =>
        buildInstallationStorageProvisioningSql({
          installationId: INSTALLATION_ID,
          tenantId: value,
        }),
      TypeError
    )
    assert.throws(
      () => buildInstallationStorageVerificationSql({ installationId: value }),
      TypeError
    )
    assert.throws(() => buildInstallationStorageRollbackSql({ installationId: value }), TypeError)
    assert.throws(() => evaluateInstallationStorageFacts({}, { installationId: value }), TypeError)
    assert.throws(() => expectedTenantCheckDefinition(value), TypeError)
  }
  assert.throws(() => buildInstallationStorageProvisioningSql(), TypeError)
  assert.throws(() => quoteIdentifier('plugin_i_x"; DROP SCHEMA public; --'), TypeError)
})

test('provisioning grants no new authority to migration roles or the database', () => {
  const sql = GOLDEN_PROVISIONING_SQL
  assert.doesNotMatch(sql, /sara_migration_/u)
  assert.doesNotMatch(sql, /\bON\s+DATABASE\b/iu)
  assert.doesNotMatch(sql, /(?<!NO)CREATEROLE|(?<!NO)CREATEDB|(?<!NO)BYPASSRLS|(?<!NO)LOGIN/u)
  assert.doesNotMatch(sql, /\bALTER\s+(?:ROLE|DEFAULT\s+PRIVILEGES)\b/iu)
  assert.doesNotMatch(sql, /\bCREATE\s+(?:TABLE|EXTENSION|FUNCTION|VIEW|SEQUENCE|TYPE)\b/iu)
  assert.doesNotMatch(sql, /WITH\s+ADMIN\s+TRUE|WITH\s+ADMIN\s+OPTION|INHERIT\s+TRUE/iu)
  assert.doesNotMatch(sql, /GRANT\s+(?:ALL|CREATE)\b/iu)
  assert.equal(sql.match(/^CREATE (?:ROLE|SCHEMA) /gmu).length, 3)
  const quotedNames = new Set(sql.match(/plugin_[iro]_[0-9a-f]{20}/gu))
  assert.deepEqual([...quotedNames].sort(), [SCHEMA, OWNER, ROLE])
})

test('verification SQL is one read-only catalog query over the anchored names', () => {
  const sql = buildInstallationStorageVerificationSql({ installationId: INSTALLATION_ID })
  assert.match(sql, /^WITH target AS \(/u)
  const code = sql.replaceAll(/'[^']*'/gu, "''")
  assert.doesNotMatch(
    code,
    /\b(?:INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|GRANT|REVOKE|TRUNCATE|BEGIN|COMMIT|SET|FOR)\b/u
  )
  assert.equal(sql.trimEnd().split(';').length, 2)
  for (const catalog of [
    'pg_namespace',
    'pg_roles',
    'pg_auth_members',
    'aclexplode',
    'pg_default_acl',
    'pg_class',
    'pg_shdepend',
    'pg_depend',
    'pg_policy',
    'pg_constraint',
    'pg_trigger',
    'pg_rewrite',
    'pg_proc',
    'pg_statistic_ext',
  ]) {
    assert.match(sql, new RegExp(`pg_catalog\\.${catalog}\\b`, 'u'))
  }
  for (const key of FACT_KEYS) assert.match(sql, new RegExp(`\\bAS ${key}\\b`, 'u'))
  assert.match(sql, /'plugin_i_f708eedeca9b30b49160'::text AS schema_name/u)
  assert.match(sql, /'plugin_r_f708eedeca9b30b49160'::text AS role_name/u)
  assert.match(sql, /'plugin_o_f708eedeca9b30b49160'::text AS owner_role_name/u)
})

test('rollback drops only an empty schema and two roles holding nothing else', () => {
  const sql = buildInstallationStorageRollbackSql({ installationId: INSTALLATION_ID })
  const guard = sql.indexOf('is not empty; rollback refused')
  const drop = sql.indexOf(`DROP SCHEMA "${SCHEMA}" RESTRICT;`)
  assert.ok(guard > 0 && drop > guard, 'the non-empty guard precedes DROP SCHEMA')
  assert.match(
    sql,
    /FROM pg_catalog\.pg_depend\s+WHERE refclassid = 'pg_catalog\.pg_namespace'::pg_catalog\.regclass\s+AND refobjid = schema_oid/u
  )
  for (const catalog of [
    'pg_class WHERE relnamespace',
    'pg_type WHERE typnamespace',
    'pg_proc WHERE pronamespace',
  ]) {
    assert.ok(sql.includes(`SELECT 1 FROM pg_catalog.${catalog} = schema_oid`), catalog)
  }
  assert.match(sql, /hold authority outside the reviewed template; rollback refused/u)
  const ownerGuard = sql.indexOf('is not owned by %; rollback refused')
  const shapeGuard = sql.indexOf('differ from the reviewed template; rollback refused')
  assert.ok(ownerGuard > 0 && ownerGuard < drop, 'the schema-owner guard precedes DROP SCHEMA')
  assert.ok(shapeGuard > 0 && shapeGuard < drop, 'the role-shape guard precedes DROP SCHEMA')
  assert.match(sql, /IS DISTINCT FROM owner_oid/u)
  for (const flag of [
    'rolsuper',
    'rolinherit',
    'rolcreaterole',
    'rolcreatedb',
    'rolcanlogin',
    'rolreplication',
    'rolbypassrls',
  ]) {
    assert.match(sql, new RegExp(`AND NOT role_record\\.${flag}\\n`, 'u'))
  }
  assert.match(sql, /\) <> 2 OR EXISTS/u)
  assert.match(sql, /pg_db_role_setting WHERE setrole IN \(role_oid, owner_oid\)/u)
  assert.match(
    sql,
    /pg_default_acl\s+WHERE defaclrole IN \(role_oid, owner_oid\) OR defaclnamespace = schema_oid/u
  )
  assert.ok(sql.indexOf(`REVOKE "${ROLE}" FROM "sara_app";`) > guard)
  assert.ok(sql.indexOf(`REVOKE "${OWNER}" FROM "sara_app";`) > guard)
  assert.ok(sql.indexOf(`DROP ROLE "${ROLE}";`) > drop)
  assert.ok(sql.indexOf(`DROP ROLE "${OWNER}";`) > drop)
  assert.doesNotMatch(sql, /\bCASCADE\b/u)
  assert.match(sql, /^BEGIN;\n[\s\S]*\nCOMMIT;\n$/u)
})

test('comparator accepts exactly the reviewed empty template', () => {
  assert.deepEqual(evaluate({}), { ok: true, status: 'ok', populated: false, violations: [] })
})

test('comparator accepts a populated instance in the one reviewed shape', () => {
  assert.deepEqual(evaluateFacts(populatedFacts()), {
    ok: true,
    status: 'ok',
    populated: true,
    violations: [],
  })
  // Every command form of a policy is accepted when its applicable clauses carry the predicate.
  for (const [command, using, withCheck] of [
    ['r', DEPARSED_TENANT_CONTEXT_PREDICATE, null],
    ['a', null, DEPARSED_TENANT_CONTEXT_PREDICATE],
    ['w', DEPARSED_TENANT_CONTEXT_PREDICATE, DEPARSED_TENANT_CONTEXT_PREDICATE],
    ['d', DEPARSED_TENANT_CONTEXT_PREDICATE, null],
  ]) {
    const facts = clone(populatedFacts())
    facts.relations[0].policies = [tablePolicy({ command, using, with_check: withCheck })]
    assert.equal(evaluateFacts(facts).ok, true, command)
  }
})

test('the plugin-facing predicate and its deparsed form describe the same expression', () => {
  assert.equal(
    TENANT_CONTEXT_PREDICATE,
    "tenant_id = NULLIF(pg_catalog.current_setting('app.tenant_id', true), '')::uuid"
  )
  assert.equal(
    DEPARSED_TENANT_CONTEXT_PREDICATE,
    "(tenant_id = (NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid)"
  )
  assert.equal(
    expectedTenantCheckDefinition(TENANT_ID),
    "CHECK ((tenant_id = '11111111-2222-4333-8444-555555555555'::uuid))"
  )
})

test('comparator reports an absent schema and both roles as not_provisioned, never ok', () => {
  const result = evaluate({
    schema_exists: false,
    schema_owner: null,
    schema_acl: [],
    runtime_role: { exists: false },
    owner_role: { exists: false },
  })
  assert.deepEqual(result, {
    ok: false,
    status: 'not_provisioned',
    populated: false,
    violations: [],
  })
})

test('comparator rejects partial provisioning', () => {
  assertViolation({ runtime_role: { exists: false } }, /^runtime_role\.exists: expected true/u)
  assertViolation({ owner_role: { exists: false } }, /^owner_role\.exists: expected true/u)
  assertViolation({ schema_exists: false }, /^schema_exists: expected true/u)
})

test('comparator rejects a schema not owned by the installation owner role', () => {
  for (const owner of ['supabase_admin', ROLE, 'sara_app']) {
    assertViolation(
      { schema_owner: owner },
      /^schema_owner: expected "plugin_o_f708eedeca9b30b49160"/u
    )
  }
})

test('comparator rejects extra and missing schema ACL entries', () => {
  const facts = provisionedFacts()
  assertViolation(
    { schema_acl: [...facts.schema_acl, aclEntry(ROLE, 'CREATE')] },
    /^schema_acl: unexpected entry .*"privilege":"CREATE"/u
  )
  assertViolation(
    { schema_acl: facts.schema_acl.filter((entry) => entry.grantee !== ROLE) },
    /^schema_acl: missing entry .*plugin_r_f708eedeca9b30b49160/u
  )
  assertViolation(
    { schema_acl: [...facts.schema_acl, aclEntry('PUBLIC', 'USAGE')] },
    /^schema_acl: unexpected entry .*"PUBLIC"/u
  )
  assertViolation(
    { schema_acl: [...facts.schema_acl, aclEntry('sara_app', 'USAGE')] },
    /^schema_acl: unexpected entry .*"sara_app"/u
  )
})

test('comparator rejects every widened flag on either role', () => {
  for (const role of ['runtime_role', 'owner_role']) {
    for (const flag of [
      'superuser',
      'inherit',
      'create_role',
      'create_db',
      'login',
      'replication',
      'bypass_rls',
      'database_create',
    ]) {
      const facts = provisionedFacts()
      assertViolation(
        { [role]: { ...facts[role], [flag]: true } },
        new RegExp(`^${role}\\.${flag}: expected false, observed true$`, 'u')
      )
      assertViolation(
        { [role]: { ...facts[role], [flag]: null } },
        new RegExp(`^${role}\\.${flag}: expected false, observed null$`, 'u')
      )
    }
    assertViolation(
      { [role]: { ...provisionedFacts()[role], setting_count: 1 } },
      new RegExp(`^${role}\\.setting_count: expected 0`, 'u')
    )
  }
})

test('comparator rejects CREATE outside the one installation schema', () => {
  const facts = provisionedFacts()
  assertViolation(
    { owner_role: { ...facts.owner_role, create_schemas: [SCHEMA, 'public'] } },
    /^owner_role\.create_schemas: unexpected entry "public"/u
  )
  assertViolation(
    { owner_role: { ...facts.owner_role, create_schemas: [] } },
    /^owner_role\.create_schemas: missing entry/u
  )
  assertViolation(
    { runtime_role: { ...facts.runtime_role, create_schemas: [SCHEMA] } },
    /^runtime_role\.create_schemas: unexpected entry/u
  )
})

test('comparator rejects any membership other than the broker SET-only grant', () => {
  for (const role of ['runtime_role', 'owner_role']) {
    const facts = provisionedFacts()
    const [broker] = facts[role].members
    const withRole = (patch) => ({ [role]: { ...facts[role], ...patch } })
    assertViolation(
      withRole({ members: [broker, { ...broker, member: 'sara_migration_executor' }] }),
      new RegExp(`^${role}\\.members: unexpected entry .*sara_migration_executor`, 'u')
    )
    assertViolation(
      withRole({ members: [{ ...broker, admin_option: true }] }),
      new RegExp(`^${role}\\.members: unexpected entry .*"admin_option":true`, 'u')
    )
    assertViolation(
      withRole({ members: [{ ...broker, inherit_option: true }] }),
      new RegExp(`^${role}\\.members: unexpected entry .*"inherit_option":true`, 'u')
    )
    assertViolation(withRole({ members: [] }), new RegExp(`^${role}\\.members: missing entry`, 'u'))
    assertViolation(
      withRole({ member_of: ['sara_app'] }),
      new RegExp(`^${role}\\.member_of: unexpected entry "sara_app"`, 'u')
    )
  }
})

test('comparator rejects shared dependencies outside the installation or of the wrong kind', () => {
  const facts = provisionedFacts()
  const withDependency = (role, dependency) => ({
    [role]: {
      ...facts[role],
      shared_dependencies: [...facts[role].shared_dependencies, dependency],
    },
  })
  assertViolation(
    withDependency('runtime_role', { ...inside('pg_class', 'a'), inside_installation: false }),
    /^runtime_role\.shared_dependencies: unexpected entry .*"inside_installation":false/u
  )
  assertViolation(
    withDependency('owner_role', { ...inside('pg_class', 'o'), inside_installation: false }),
    /^owner_role\.shared_dependencies: unexpected entry/u
  )
  assertViolation(
    withDependency('owner_role', { ...inside('pg_class', 'o'), same_database: false }),
    /^owner_role\.shared_dependencies: unexpected entry .*"same_database":false/u
  )
  // The runtime role never owns anything; the owner role is never a grantee or policy target.
  assertViolation(
    withDependency('runtime_role', inside('pg_class', 'o')),
    /^runtime_role\.shared_dependencies: unexpected entry .*"deptype":"o"/u
  )
  assertViolation(
    withDependency('owner_role', inside('pg_policy', 'r')),
    /^owner_role\.shared_dependencies: unexpected entry .*"deptype":"r"/u
  )
  assertViolation(
    { owner_role: { ...facts.owner_role, shared_dependencies: [] } },
    /^owner_role\.shared_dependencies: missing entry .*pg_namespace/u
  )
})

test('comparator rejects default privilege drift in the schema or for either role', () => {
  for (const entry of [
    { role: OWNER, schema: SCHEMA, object_type: 'r', acl: ['=r/plugin_o_f708eedeca9b30b49160'] },
    { role: OWNER, schema: '-', object_type: 'r', acl: ['=r/plugin_o_f708eedeca9b30b49160'] },
    { role: 'supabase_admin', schema: SCHEMA, object_type: 'S', acl: ['anon=r/supabase_admin'] },
  ]) {
    assertViolation({ default_acl: [entry] }, /^default_acl: unexpected entry/u)
  }
})

test('comparator rejects every object kind outside tables, indexes, sequences and constraints', () => {
  for (const object of [
    { catalog: 'pg_proc', kind: '', object: `function ${SCHEMA}.f()` },
    { catalog: 'pg_class', kind: 'v', object: `view ${SCHEMA}.v` },
    { catalog: 'pg_class', kind: 'm', object: `materialized view ${SCHEMA}.m` },
    { catalog: 'pg_class', kind: 'f', object: `foreign table ${SCHEMA}.f` },
    { catalog: 'pg_class', kind: 'p', object: `table ${SCHEMA}.p` },
    { catalog: 'pg_class', kind: 'c', object: `type ${SCHEMA}.c` },
    { catalog: 'pg_type', kind: 'type:c', object: `type ${SCHEMA}.v` },
    { catalog: 'pg_type', kind: 'type:e', object: `type ${SCHEMA}.mood` },
    { catalog: 'pg_type', kind: 'type:d', object: `type ${SCHEMA}.domain` },
    { catalog: 'pg_constraint', kind: 'domain', object: `constraint c on domain ${SCHEMA}.d` },
    { catalog: 'pg_constraint', kind: 'x', object: `constraint x on table ${SCHEMA}.note` },
    { catalog: 'pg_constraint', kind: 't', object: `constraint t on table ${SCHEMA}.note` },
    { catalog: 'pg_trigger', kind: 'user', object: `trigger t on table ${SCHEMA}.note` },
    { catalog: 'pg_rewrite', kind: '', object: `rule r on table ${SCHEMA}.note` },
    { catalog: 'pg_statistic_ext', kind: '', object: `statistics object ${SCHEMA}.s` },
    { catalog: 'pg_operator', kind: '', object: `operator ${SCHEMA}.===` },
  ]) {
    assertPopulatedViolation(
      (facts) => facts.schema_objects.push(object),
      /^schema_objects: object kind is not allowed/u
    )
  }
})

test('comparator rejects relations of a disallowed kind, owner, or persistence', () => {
  for (const kind of ['v', 'm', 'p', 'f', 'c', 't', 'I']) {
    assertPopulatedViolation(
      (facts) => facts.relations.push({ ...auxiliary('x', kind) }),
      new RegExp(`^relations\\.x\\.kind: relation kind "${kind}" is not allowed$`, 'u')
    )
  }
  assertPopulatedViolation(
    (facts) => (facts.relations[0].owner = 'supabase_admin'),
    /^relations\.note\.owner: expected "plugin_o_/u
  )
  assertPopulatedViolation(
    (facts) => (facts.relations[3].owner = ROLE),
    /^relations\.note_pkey\.owner: expected "plugin_o_/u
  )
  assertPopulatedViolation(
    (facts) => (facts.relations[0].persistence = 'u'),
    /^relations\.note\.persistence: expected "p", observed "u"$/u
  )
  assertPopulatedViolation(
    (facts) => facts.relations.push('note'),
    /^relations: malformed entry "note"$/u
  )
})

test('comparator requires FORCE RLS, tenant column, and the bound tenant CHECK on every table', () => {
  assertPopulatedViolation(
    (facts) => (facts.relations[0].force_row_security = false),
    /^relations\.note\.force_row_security: expected true, observed false$/u
  )
  assertPopulatedViolation(
    (facts) => (facts.relations[0].row_security = false),
    /^relations\.note\.row_security: expected true, observed false$/u
  )
  for (const column of [
    null,
    { type: 'uuid', not_null: false },
    { type: 'text', not_null: true },
  ]) {
    assertPopulatedViolation(
      (facts) => (facts.relations[0].tenant_column = column),
      /^relations\.note\.tenant_column: expected/u
    )
  }
  for (const checks of [
    [],
    ["CHECK ((tenant_id = '22222222-2222-4222-8222-222222222222'::uuid))"],
    ["CHECK ((tenant_id = '11111111-2222-4333-8444-555555555555'::uuid)) NOT VALID"],
    ["CHECK (((tenant_id = '11111111-2222-4333-8444-555555555555'::uuid) OR true))"],
  ]) {
    assertPopulatedViolation(
      (facts) => (facts.relations[0].checks = checks),
      /^relations\.note\.checks: missing tenant binding/u
    )
  }
  // The CHECK is bound to the control-plane tenant, so a different binding moves the expectation.
  assertPopulatedViolation(
    (facts) => (facts.bound_tenant_id = '22222222-2222-4222-8222-222222222222'),
    /^relations\.note\.checks: missing tenant binding "CHECK \(\(tenant_id = '22222222/u
  )
  assertPopulatedViolation(
    (facts) => (facts.bound_tenant_id = null),
    /^bound_tenant_id: expected a canonical UUID/u
  )
})

test('comparator requires a policy and accepts only the exact tenant predicate for the runtime role', () => {
  assertPopulatedViolation(
    (facts) => (facts.relations[0].policies = []),
    /^relations\.note\.policies: a table requires a policy$/u
  )
  for (const patch of [
    { permissive: false },
    { roles: ['PUBLIC'] },
    { roles: [OWNER] },
    { roles: [ROLE, 'sara_app'] },
    { using: 'true' },
    { using: `(${DEPARSED_TENANT_CONTEXT_PREDICATE} OR true)` },
    { using: '(tenant_id = app_current_tenant_id())' },
    { with_check: null },
    { command: 'r', with_check: DEPARSED_TENANT_CONTEXT_PREDICATE, using: null },
    { command: 'a', using: DEPARSED_TENANT_CONTEXT_PREDICATE },
    { command: 'x' },
  ]) {
    assertPopulatedViolation(
      (facts) => (facts.relations[0].policies = [tablePolicy(patch)]),
      /^relations\.note\.policies: unexpected policy/u
    )
  }
  // A widening policy next to a correct one is still rejected: permissive policies OR together.
  assertPopulatedViolation(
    (facts) =>
      facts.relations[0].policies.push(
        tablePolicy({ name: 'widen', command: 'r', using: 'true', with_check: null })
      ),
    /^relations\.note\.policies: unexpected policy .*"widen"/u
  )
  assertPopulatedViolation(
    (facts) => facts.relations[1].policies.push(tablePolicy()),
    /^relations\.note_export_seq\.policies: unexpected entry/u
  )
})

test('comparator accepts only DML grants to the runtime role and nothing to anyone else', () => {
  for (const entry of [
    aclEntry('PUBLIC', 'SELECT'),
    aclEntry('sara_app', 'SELECT'),
    aclEntry('anon', 'SELECT', false, OWNER),
    aclEntry(ROLE, 'TRUNCATE'),
    aclEntry(ROLE, 'REFERENCES'),
    aclEntry(ROLE, 'TRIGGER'),
    aclEntry(ROLE, 'MAINTAIN'),
    aclEntry(ROLE, 'SELECT', true),
    aclEntry(ROLE, 'SELECT', false, 'supabase_admin'),
  ]) {
    assertPopulatedViolation(
      (facts) => facts.relations[0].acl.push(entry),
      /^relations\.note\.acl: unexpected entry/u
    )
  }
  assertPopulatedViolation(
    (facts) => facts.relations[1].acl.push(aclEntry(ROLE, 'UPDATE')),
    /^relations\.note_export_seq\.acl: unexpected entry/u
  )
  assertPopulatedViolation(
    (facts) => facts.relations[3].acl.push(aclEntry(OWNER, 'SELECT')),
    /^relations\.note_pkey\.acl: unexpected entry/u
  )
  assertPopulatedViolation(
    (facts) => (facts.relations[0].column_acl_count = 1),
    /^relations\.note\.column_acl_count: expected 0, observed 1$/u
  )
})

test('comparator rejects any dependency crossing the installation boundary', () => {
  assertPopulatedViolation(
    (facts) =>
      facts.external_references.push({
        object: `constraint fk on table ${SCHEMA}.note`,
        referenced: 'column id of table tenant',
        deptype: 'n',
      }),
    /^external_references: unexpected entry/u
  )
  assertPopulatedViolation(
    (facts) =>
      facts.external_dependents.push({
        object: 'rule _RETURN on view leak',
        referenced: `column id of table ${SCHEMA}.note`,
        deptype: 'n',
      }),
    /^external_dependents: unexpected entry/u
  )
  assertPopulatedViolation(
    (facts) => (facts.external_references = null),
    /^external_references: expected a list/u
  )
})

test('comparator rejects names or bindings that differ from the anchored derivation', () => {
  assertViolation({ schema_name: 'plugin_i_00000000000000000000' }, /^schema_name: expected/u)
  assertViolation({ role_name: 'plugin_r_00000000000000000000' }, /^role_name: expected/u)
  assertViolation(
    { owner_role_name: 'plugin_o_00000000000000000000' },
    /^owner_role_name: expected/u
  )
  assertViolation(
    { owner_role_name: 'plugin_o_00000000000000000000' },
    /^owner_role_name: not derived from the runtime role suffix$/u
  )
  assertViolation(
    { bound_storage_schema: 'plugin_i_00000000000000000000' },
    /^bound_storage_schema/u
  )
  assertViolation({ bound_storage_role: null }, /^bound_storage_role/u)
  assertViolation({ control_plane_row_present: false }, /^control_plane_row_present/u)
  const other = evaluateInstallationStorageFacts(provisionedFacts(), {
    installationId: TENANT_ID,
  })
  assert.equal(other.ok, false)
  assert.ok(other.violations.some((violation) => violation.startsWith('schema_name: expected')))
})

test('comparator fails closed on unknown, missing, or malformed facts', () => {
  assertViolation({ extra_fact: true }, /^unknown fact extra_fact$/u)
  const facts = provisionedFacts()
  delete facts.relations
  const missing = evaluateInstallationStorageFacts(facts, { installationId: INSTALLATION_ID })
  assert.equal(missing.ok, false)
  assert.ok(missing.violations.includes('missing fact relations'))
  assert.ok(
    missing.violations.some((violation) => violation.startsWith('relations: expected a list'))
  )
  assertViolation(
    { runtime_role: { ...provisionedFacts().runtime_role, surprise: true } },
    /^runtime_role: unknown fact surprise$/u
  )
  const partialRole = { ...provisionedFacts().owner_role }
  delete partialRole.members
  assertViolation({ owner_role: partialRole }, /^owner_role: missing fact members$/u)
  for (const value of [null, [], 'row']) {
    assert.deepEqual(evaluateInstallationStorageFacts(value, { installationId: INSTALLATION_ID }), {
      ok: false,
      status: 'violation',
      populated: false,
      violations: ['facts must be one catalog row object'],
    })
  }
})
