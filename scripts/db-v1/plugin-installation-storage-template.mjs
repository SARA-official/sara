// PLAT-101 installation storage template v2 (S2, decision D-A; unapplied).
//
// Authority. The Schema V1 migration roles keep zero database CREATE and zero CREATEROLE
// (database/schema-v1/platform-and-roles.sql; the W1-A authority probe measured that only the
// direct supabase_admin session holds both). Each installation's plugin_i_<suffix> schema and its
// two roles are therefore still created by ONE reviewed direct-administrator transaction per
// installation, run as supabase_admin with session_user = current_user. What v2 changes is who
// may run plugin DDL afterwards: v1 left the schema owned by supabase_admin, so every plugin
// migration needed a superuser session. D-A (design record
// docs/progress/plugin-system/plat-101-104-installation-storage-design-2026-09-28.md) moves
// plugin DDL to Core as sara_app with SET LOCAL ROLE plugin_o_<suffix>, so a parser gap in plugin
// SQL can never execute as a superuser.
//
// Nothing calls the builders yet. They create nothing and connect to nothing: they render SQL text
// and compare catalog facts. The canonical Schema V1 verifier
// (scripts/test-db/schema-v1-semantic-inventory.mjs) calls buildInstallationStorageVerificationSql
// and evaluateInstallationStorageFacts for every dynamic plugin_i_/plugin_r_/plugin_o_ name before
// excluding exactly that validated instance's roles from its static comparison.
//
// Reviewed template choices (contract: docs/progress/plugin-system/
// wave-01-plat-101-schema-v1-contract-2026-09-21.md, items 2-5):
// - Three names, one suffix. plugin_i_<suffix> (schema), plugin_r_<suffix> (runtime DML role) and
//   plugin_o_<suffix> (DDL owner role) all come from derivePluginInstallationNames. Only schema
//   and runtime role are bound in public.plugin_installation (the W1-B storage_role CHECK stays
//   anchored to plugin_r_); the owner role is always re-derived from the same suffix, and both the
//   provisioning preflight and the comparator assert that derivation.
// - The schema is owned by plugin_o_<suffix>. Ownership carries CREATE on that one schema and
//   nothing else: the owner role has no database CREATE, no CREATEROLE, and no USAGE on public.
//   Every relation the owner creates is therefore owned by it and lives only in its own schema.
// - The runtime role keeps schema USAGE only. It receives DML on individual relations from the
//   owner (SELECT/INSERT/UPDATE/DELETE on tables, USAGE/SELECT on sequences), never DDL.
// - Only sara_app may assume either role: GRANT ... WITH ADMIN FALSE, INHERIT FALSE, SET TRUE. Both
//   roles are NOINHERIT and the memberships do not inherit, so sara_app gains nothing until it
//   runs SET ROLE, which Core scopes to one transaction (SET LOCAL ROLE). The narrow token guard
//   (apps/core/src/plugins/installation/sql-guard.ts) keeps plugin SQL from leaving that role.
// - No default privileges, in the schema or globally for either role. Each relation receives
//   explicit grants; a default ACL is drift.
// - A populated instance is accepted only in one shape: tables, indexes, sequences and their
//   constraints, all owned by the owner role; every table carries tenant_id uuid NOT NULL, the
//   provisioner-bound CHECK (tenant_id = '<installation tenant>'::uuid), ENABLE + FORCE RLS, and
//   only permissive policies for the runtime role whose USING/WITH CHECK are exactly the inline
//   tenant-context predicate (D-C; inline so the policy needs no USAGE on public). No functions,
//   views, triggers, rules, types, extensions, column ACLs, or dependencies outside the schema.
// - Least-privilege resolution beyond the contract text: provisioning refuses an installation
//   whose control-plane state is uninstall_pending or uninstalled, and the provisioning and
//   rollback transactions verify their own result before COMMIT. Rollback refuses a non-empty
//   schema; it never drops plugin data.

import { derivePluginInstallationNames } from '../../packages/plugin-contracts/src/installation-names.mjs'

export const TEMPLATE_SCHEMA = 'sara.plugin-installation-storage-template.v2'
export const DIRECT_ADMINISTRATOR_ROLE = 'supabase_admin'
export const BROKER_ROLE = 'sara_app'

/**
 * The inline tenant-context predicate every dynamic table policy must carry in USING and WITH
 * CHECK (D-C). It is the body of public.app_current_tenant_id(), inlined so that neither
 * installation role needs USAGE on public or EXECUTE on a Core function.
 */
export const TENANT_CONTEXT_PREDICATE =
  "tenant_id = NULLIF(pg_catalog.current_setting('app.tenant_id', true), '')::uuid"

/**
 * TENANT_CONTEXT_PREDICATE as PostgreSQL 17 deparses it through pg_get_expr. The comparator
 * matches this text exactly; any other spelling is a different policy.
 */
export const DEPARSED_TENANT_CONTEXT_PREDICATE =
  "(tenant_id = (NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid)"

/** Privileges the runtime role may hold on one installation relation, per relation kind. */
export const RUNTIME_RELATION_PRIVILEGES = Object.freeze({
  r: Object.freeze(['DELETE', 'INSERT', 'SELECT', 'UPDATE']),
  S: Object.freeze(['SELECT', 'USAGE']),
})

const ALLOWED_RELATION_KINDS = Object.freeze(['r', 'i', 'S'])
const ALLOWED_CONSTRAINT_KINDS = Object.freeze(['c', 'f', 'n', 'p', 'u'])
const POLICY_USING_COMMANDS = Object.freeze(['*', 'r', 'w', 'd'])
const POLICY_CHECK_COMMANDS = Object.freeze(['*', 'a', 'w'])

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/u
const REFUSED_STATES = Object.freeze(['uninstall_pending', 'uninstalled'])

/**
 * The catalog facts returned by buildInstallationStorageVerificationSql, in column order.
 * @type {readonly string[]}
 */
export const FACT_KEYS = Object.freeze([
  'installation_id',
  'schema_name',
  'role_name',
  'owner_role_name',
  'control_plane_row_present',
  'bound_tenant_id',
  'bound_storage_schema',
  'bound_storage_role',
  'schema_exists',
  'schema_owner',
  'schema_acl',
  'default_acl',
  'schema_objects',
  'relations',
  'external_references',
  'external_dependents',
  'runtime_role',
  'owner_role',
])

/**
 * @param {string} value
 * @param {string} label
 * @returns {string}
 */
const requireCanonicalUuid = (value, label) => {
  if (typeof value !== 'string' || !CANONICAL_UUID.test(value)) {
    throw new TypeError(`${label} must be a canonical lowercase UUID.`)
  }
  return value
}

/**
 * Quote a reviewed identifier. Only fixed role names and derived installation names reach it.
 * @param {string} value
 * @returns {string}
 */
export const quoteIdentifier = (value) => {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) {
    throw new TypeError(`Refusing to quote an unreviewed identifier: ${JSON.stringify(value)}`)
  }
  return `"${value.replaceAll('"', '""')}"`
}

/**
 * Quote a text literal for a validated UUID or identifier.
 * @param {string} value
 * @returns {string}
 */
export const quoteLiteral = (value) => {
  if (typeof value !== 'string' || !(IDENTIFIER.test(value) || CANONICAL_UUID.test(value))) {
    throw new TypeError(`Refusing to quote an unreviewed literal: ${JSON.stringify(value)}`)
  }
  return `'${value.replaceAll("'", "''")}'`
}

/**
 * The exact tenant-binding CHECK every installation table carries, as pg_get_constraintdef
 * renders it. The provisioner substitutes the control-plane tenant; plugin SQL cannot choose it.
 * @param {string} tenantId
 * @returns {string}
 */
export const expectedTenantCheckDefinition = (tenantId) =>
  `CHECK ((tenant_id = ${quoteLiteral(requireCanonicalUuid(tenantId, 'tenantId'))}::uuid))`

/**
 * @param {string} installationId
 */
const templateNames = (installationId) => {
  requireCanonicalUuid(installationId, 'installationId')
  const { schemaName, roleName, ownerRoleName } = derivePluginInstallationNames(installationId)
  return Object.freeze({
    installationId,
    schemaName,
    roleName,
    ownerRoleName,
    schema: quoteIdentifier(schemaName),
    role: quoteIdentifier(roleName),
    owner: quoteIdentifier(ownerRoleName),
    schemaLiteral: quoteLiteral(schemaName),
    roleLiteral: quoteLiteral(roleName),
    ownerLiteral: quoteLiteral(ownerRoleName),
    installationLiteral: quoteLiteral(installationId),
    adminLiteral: quoteLiteral(DIRECT_ADMINISTRATOR_ROLE),
    broker: quoteIdentifier(BROKER_ROLE),
    brokerLiteral: quoteLiteral(BROKER_ROLE),
  })
}

/** @param {ReturnType<typeof templateNames>} n */
const directAdministratorGuard = (n) => `  IF session_user <> current_user
    OR current_user <> ${n.adminLiteral}
    OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles
      WHERE rolname = current_user AND rolsuper
    )
  THEN
    RAISE EXCEPTION
      'plugin installation storage requires a direct ${DIRECT_ADMINISTRATOR_ROLE} session, observed %/%',
      session_user, current_user
      USING ERRCODE = '42501';
  END IF;`

const transactionSettings = `SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path = pg_catalog;`

/**
 * One membership check: the role has exactly one member, the broker, with SET only, and is a
 * member of nothing.
 * @param {string} roleLiteral
 * @param {string} brokerLiteral
 */
const brokerOnlyMembership = (roleLiteral, brokerLiteral) => `(
    SELECT pg_catalog.count(*)
    FROM pg_catalog.pg_auth_members AS membership
    JOIN pg_catalog.pg_roles AS granted ON granted.oid = membership.roleid
    WHERE granted.rolname = ${roleLiteral}
  ) <> 1
    OR NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_auth_members AS membership
      JOIN pg_catalog.pg_roles AS granted ON granted.oid = membership.roleid
      JOIN pg_catalog.pg_roles AS member_role ON member_role.oid = membership.member
      WHERE granted.rolname = ${roleLiteral}
        AND member_role.rolname = ${brokerLiteral}
        AND NOT membership.admin_option
        AND NOT membership.inherit_option
        AND membership.set_option
    )
    OR EXISTS (
      SELECT 1
      FROM pg_catalog.pg_auth_members AS membership
      JOIN pg_catalog.pg_roles AS member_role ON member_role.oid = membership.member
      WHERE member_role.rolname = ${roleLiteral}
    )`

/**
 * Render the reviewed direct-administrator transaction that provisions storage for exactly one
 * installation. The caller supplies only two UUIDs; every identifier comes from the anchored
 * derivation in packages/plugin-contracts.
 *
 * @param {{installationId: string, tenantId: string}} input
 * @returns {string}
 */
export function buildInstallationStorageProvisioningSql({ installationId, tenantId } = {}) {
  const n = templateNames(installationId)
  const tenantLiteral = quoteLiteral(requireCanonicalUuid(tenantId, 'tenantId'))
  const refusedStates = REFUSED_STATES.map(quoteLiteral).join(', ')
  return `BEGIN;

${transactionSettings}

DO $plugin_installation_storage_preflight$
DECLARE
  bound_tenant uuid;
  bound_schema text;
  bound_role text;
  bound_state text;
BEGIN
${directAdministratorGuard(n)}

  IF pg_catalog.to_regnamespace(${n.schemaLiteral}) IS NOT NULL THEN
    RAISE EXCEPTION 'installation schema % already exists', ${n.schemaLiteral}
      USING ERRCODE = '42P06';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname IN (${n.roleLiteral}, ${n.ownerLiteral})
  ) THEN
    RAISE EXCEPTION 'installation role % or % already exists', ${n.roleLiteral}, ${n.ownerLiteral}
      USING ERRCODE = '42710';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = ${n.brokerLiteral}) THEN
    RAISE EXCEPTION 'broker role % is missing', ${n.brokerLiteral}
      USING ERRCODE = '42704';
  END IF;

  SELECT installation.tenant_id, installation.storage_schema,
         installation.storage_role, installation.state
    INTO bound_tenant, bound_schema, bound_role, bound_state
    FROM public.plugin_installation AS installation
   WHERE installation.id = ${n.installationLiteral}::uuid
     FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'control-plane installation % is missing', ${n.installationLiteral}
      USING ERRCODE = 'P0002';
  END IF;

  IF bound_tenant IS DISTINCT FROM ${tenantLiteral}::uuid THEN
    RAISE EXCEPTION 'installation % is not bound to the requested tenant', ${n.installationLiteral}
      USING ERRCODE = '42501';
  END IF;

  IF bound_schema IS DISTINCT FROM ${n.schemaLiteral}
    OR bound_role IS DISTINCT FROM ${n.roleLiteral}
    OR 'plugin_o_' || pg_catalog.substr(bound_role, 10) IS DISTINCT FROM ${n.ownerLiteral}
    OR 'plugin_i_' || pg_catalog.substr(bound_role, 10) IS DISTINCT FROM bound_schema
  THEN
    RAISE EXCEPTION 'installation % storage binding differs from the anchored derivation',
      ${n.installationLiteral}
      USING ERRCODE = '42501';
  END IF;

  IF bound_state IN (${refusedStates}) THEN
    RAISE EXCEPTION 'installation % is %; storage is not provisioned', ${n.installationLiteral},
      bound_state
      USING ERRCODE = '55000';
  END IF;
END
$plugin_installation_storage_preflight$;

CREATE ROLE ${n.role}
  NOLOGIN NOSUPERUSER NOINHERIT NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;

CREATE ROLE ${n.owner}
  NOLOGIN NOSUPERUSER NOINHERIT NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;

CREATE SCHEMA ${n.schema} AUTHORIZATION ${n.owner};

REVOKE ALL ON SCHEMA ${n.schema} FROM PUBLIC;
GRANT USAGE ON SCHEMA ${n.schema} TO ${n.role};

GRANT ${n.role} TO ${n.broker}
  WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;

GRANT ${n.owner} TO ${n.broker}
  WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;

DO $plugin_installation_storage_postflight$
DECLARE
  schema_oid oid := pg_catalog.to_regnamespace(${n.schemaLiteral});
BEGIN
  IF ${brokerOnlyMembership(n.roleLiteral, n.brokerLiteral)}
    OR ${brokerOnlyMembership(n.ownerLiteral, n.brokerLiteral)}
  THEN
    RAISE EXCEPTION 'installation roles % / % membership differs from the reviewed template',
      ${n.roleLiteral}, ${n.ownerLiteral}
      USING ERRCODE = '42501';
  END IF;

  IF (SELECT namespace.nspowner FROM pg_catalog.pg_namespace AS namespace
      WHERE namespace.oid = schema_oid)
    IS DISTINCT FROM (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = ${n.ownerLiteral})
  THEN
    RAISE EXCEPTION 'installation schema % is not owned by %', ${n.schemaLiteral},
      ${n.ownerLiteral}
      USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_depend
    WHERE refclassid = 'pg_catalog.pg_namespace'::pg_catalog.regclass
      AND refobjid = schema_oid
  ) THEN
    RAISE EXCEPTION 'installation schema % is not empty after provisioning', ${n.schemaLiteral}
      USING ERRCODE = '42501';
  END IF;
END
$plugin_installation_storage_postflight$;

COMMIT;
`
}

/**
 * One ACL, exploded, as a sorted jsonb list of {grantee, grantor, privilege, grantable}.
 * @param {string} aclExpression
 */
const explodedAcl = (aclExpression) => `COALESCE((
      SELECT pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'grantee', CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                          ELSE pg_catalog.pg_get_userbyid(acl.grantee) END,
          'grantor', pg_catalog.pg_get_userbyid(acl.grantor),
          'privilege', acl.privilege_type,
          'grantable', acl.is_grantable
        )
        ORDER BY CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                      ELSE pg_catalog.pg_get_userbyid(acl.grantee)::text END,
                 acl.privilege_type
      )
      FROM pg_catalog.aclexplode(${aclExpression}) AS acl
    ), '[]'::jsonb)`

/**
 * The facts about one installation role as a single jsonb object.
 * @param {string} cteName
 */
const roleFacts = (cteName) => `COALESCE((
    SELECT pg_catalog.jsonb_build_object(
      'exists', true,
      'superuser', role_record.rolsuper,
      'inherit', role_record.rolinherit,
      'create_role', role_record.rolcreaterole,
      'create_db', role_record.rolcreatedb,
      'login', role_record.rolcanlogin,
      'replication', role_record.rolreplication,
      'bypass_rls', role_record.rolbypassrls,
      'setting_count', (
        SELECT pg_catalog.count(*)::integer
        FROM pg_catalog.pg_db_role_setting AS setting
        WHERE setting.setrole = role_record.oid
      ),
      'database_create', pg_catalog.has_database_privilege(
        role_record.oid, pg_catalog.current_database(), 'CREATE'
      ),
      'create_schemas', COALESCE((
        SELECT pg_catalog.jsonb_agg(namespace.nspname ORDER BY namespace.nspname)
        FROM pg_catalog.pg_namespace AS namespace
        WHERE pg_catalog.has_schema_privilege(role_record.oid, namespace.oid, 'CREATE')
      ), '[]'::jsonb),
      'members', COALESCE((
        SELECT pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'member', pg_catalog.pg_get_userbyid(membership.member),
            'grantor', pg_catalog.pg_get_userbyid(membership.grantor),
            'admin_option', membership.admin_option,
            'inherit_option', membership.inherit_option,
            'set_option', membership.set_option
          )
          ORDER BY pg_catalog.pg_get_userbyid(membership.member),
                   pg_catalog.pg_get_userbyid(membership.grantor)
        )
        FROM pg_catalog.pg_auth_members AS membership
        WHERE membership.roleid = role_record.oid
      ), '[]'::jsonb),
      'member_of', COALESCE((
        SELECT pg_catalog.jsonb_agg(
          pg_catalog.pg_get_userbyid(membership.roleid)
          ORDER BY pg_catalog.pg_get_userbyid(membership.roleid)
        )
        FROM pg_catalog.pg_auth_members AS membership
        WHERE membership.member = role_record.oid
      ), '[]'::jsonb),
      'shared_dependencies', COALESCE((
        SELECT pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'catalog', dependency.classid::pg_catalog.regclass::text,
            'deptype', dependency.deptype::text,
            'same_database', dependency.dbid = (
              SELECT oid FROM pg_catalog.pg_database
              WHERE datname = pg_catalog.current_database()
            ),
            'inside_installation', EXISTS (
              SELECT 1 FROM installation_object AS member
              WHERE member.classid = dependency.classid AND member.objid = dependency.objid
            )
          )
          ORDER BY dependency.dbid, dependency.classid, dependency.objid, dependency.deptype
        )
        FROM pg_catalog.pg_shdepend AS dependency
        WHERE dependency.refclassid = 'pg_catalog.pg_authid'::pg_catalog.regclass
          AND dependency.refobjid = role_record.oid
      ), '[]'::jsonb)
    )
    FROM ${cteName} AS role_record
  ), pg_catalog.jsonb_build_object('exists', false))`

/**
 * Render a read-only catalog query that returns exactly one row of facts (FACT_KEYS) about one
 * installation's storage, empty or populated. It runs as supabase_admin so the FORCE-RLS
 * control-plane row is visible; under any other role an absent row is reported, which the
 * comparator rejects.
 *
 * installation_object is the closed set of catalog objects that belong to the installation: the
 * schema, its relations (plus their TOAST storage), types, constraints, defaults, policies,
 * triggers, rules, functions, and extended statistics. Every pg_depend edge leaving that set is an
 * external reference and every edge entering it is an external dependent; the comparator accepts
 * neither, so an object kind this query does not enumerate (an operator, a collation, an
 * extension, a view elsewhere) still surfaces as an edge.
 *
 * @param {{installationId: string}} input
 * @returns {string}
 */
export function buildInstallationStorageVerificationSql({ installationId } = {}) {
  const n = templateNames(installationId)
  return `WITH target AS (
  SELECT ${n.installationLiteral}::uuid AS installation_id,
         ${n.schemaLiteral}::text AS schema_name,
         ${n.roleLiteral}::text AS role_name,
         ${n.ownerLiteral}::text AS owner_role_name
),
installation_schema AS (
  SELECT namespace.oid, namespace.nspowner, namespace.nspacl
  FROM pg_catalog.pg_namespace AS namespace
  JOIN target ON namespace.nspname = target.schema_name
),
runtime_role AS (
  SELECT role_record.*
  FROM pg_catalog.pg_roles AS role_record
  JOIN target ON role_record.rolname = target.role_name
),
owner_role AS (
  SELECT role_record.*
  FROM pg_catalog.pg_roles AS role_record
  JOIN target ON role_record.rolname = target.owner_role_name
),
binding AS (
  SELECT installation.tenant_id, installation.storage_schema, installation.storage_role
  FROM public.plugin_installation AS installation
  JOIN target ON installation.id = target.installation_id
),
schema_class AS (
  SELECT relation.*
  FROM pg_catalog.pg_class AS relation
  JOIN installation_schema ON relation.relnamespace = installation_schema.oid
),
toast_class AS (
  SELECT toast.oid, toast.reltype
  FROM pg_catalog.pg_class AS toast
  WHERE toast.oid IN (SELECT reltoastrelid FROM schema_class WHERE reltoastrelid <> 0)
  UNION ALL
  SELECT toast_index.indexrelid, 0::oid
  FROM pg_catalog.pg_index AS toast_index
  WHERE toast_index.indrelid IN (
    SELECT reltoastrelid FROM schema_class WHERE reltoastrelid <> 0
  )
),
installation_object AS (
  SELECT 'pg_catalog.pg_namespace'::pg_catalog.regclass::oid AS classid, oid AS objid
  FROM installation_schema
  UNION ALL
  SELECT 'pg_catalog.pg_class'::pg_catalog.regclass::oid, oid FROM schema_class
  UNION ALL
  SELECT 'pg_catalog.pg_class'::pg_catalog.regclass::oid, oid FROM toast_class
  UNION ALL
  SELECT 'pg_catalog.pg_type'::pg_catalog.regclass::oid, type_record.oid
  FROM pg_catalog.pg_type AS type_record
  WHERE type_record.typnamespace IN (SELECT oid FROM installation_schema)
     OR type_record.oid IN (SELECT reltype FROM toast_class WHERE reltype <> 0)
  UNION ALL
  SELECT 'pg_catalog.pg_constraint'::pg_catalog.regclass::oid, constraint_record.oid
  FROM pg_catalog.pg_constraint AS constraint_record
  WHERE constraint_record.connamespace IN (SELECT oid FROM installation_schema)
     OR constraint_record.conrelid IN (SELECT oid FROM schema_class)
  UNION ALL
  SELECT 'pg_catalog.pg_attrdef'::pg_catalog.regclass::oid, column_default.oid
  FROM pg_catalog.pg_attrdef AS column_default
  WHERE column_default.adrelid IN (SELECT oid FROM schema_class)
  UNION ALL
  SELECT 'pg_catalog.pg_policy'::pg_catalog.regclass::oid, policy.oid
  FROM pg_catalog.pg_policy AS policy
  WHERE policy.polrelid IN (SELECT oid FROM schema_class)
  UNION ALL
  SELECT 'pg_catalog.pg_trigger'::pg_catalog.regclass::oid, trigger_record.oid
  FROM pg_catalog.pg_trigger AS trigger_record
  WHERE trigger_record.tgrelid IN (SELECT oid FROM schema_class)
  UNION ALL
  SELECT 'pg_catalog.pg_rewrite'::pg_catalog.regclass::oid, rule_record.oid
  FROM pg_catalog.pg_rewrite AS rule_record
  WHERE rule_record.ev_class IN (SELECT oid FROM schema_class)
  UNION ALL
  SELECT 'pg_catalog.pg_proc'::pg_catalog.regclass::oid, routine.oid
  FROM pg_catalog.pg_proc AS routine
  WHERE routine.pronamespace IN (SELECT oid FROM installation_schema)
  UNION ALL
  SELECT 'pg_catalog.pg_statistic_ext'::pg_catalog.regclass::oid, statistic.oid
  FROM pg_catalog.pg_statistic_ext AS statistic
  WHERE statistic.stxnamespace IN (SELECT oid FROM installation_schema)
)
SELECT
  target.installation_id::text AS installation_id,
  target.schema_name,
  target.role_name,
  target.owner_role_name,
  EXISTS (SELECT 1 FROM binding) AS control_plane_row_present,
  (SELECT tenant_id::text FROM binding) AS bound_tenant_id,
  (SELECT storage_schema FROM binding) AS bound_storage_schema,
  (SELECT storage_role FROM binding) AS bound_storage_role,
  EXISTS (SELECT 1 FROM installation_schema) AS schema_exists,
  (SELECT pg_catalog.pg_get_userbyid(nspowner) FROM installation_schema) AS schema_owner,
  COALESCE((
    SELECT ${explodedAcl(`COALESCE(installation_schema.nspacl,
               pg_catalog.acldefault('n', installation_schema.nspowner))`)}
    FROM installation_schema
  ), '[]'::jsonb) AS schema_acl,
  COALESCE((
    SELECT pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'role', pg_catalog.pg_get_userbyid(default_acl.defaclrole),
        'schema', COALESCE(default_acl.defaclnamespace::pg_catalog.regnamespace::text, ''),
        'object_type', default_acl.defaclobjtype::text,
        'acl', default_acl.defaclacl::text[]
      )
      ORDER BY default_acl.defaclrole, default_acl.defaclnamespace, default_acl.defaclobjtype
    )
    FROM pg_catalog.pg_default_acl AS default_acl
    WHERE default_acl.defaclnamespace IN (SELECT oid FROM installation_schema)
       OR default_acl.defaclrole IN (SELECT oid FROM runtime_role)
       OR default_acl.defaclrole IN (SELECT oid FROM owner_role)
  ), '[]'::jsonb) AS default_acl,
  COALESCE((
    SELECT pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'catalog', member.classid::pg_catalog.regclass::text,
        'kind', CASE member.classid
          WHEN 'pg_catalog.pg_class'::pg_catalog.regclass::oid THEN (
            SELECT CASE WHEN relation.relnamespace IN (SELECT oid FROM installation_schema)
                        THEN relation.relkind::text ELSE 'toast' END
            FROM pg_catalog.pg_class AS relation WHERE relation.oid = member.objid
          )
          WHEN 'pg_catalog.pg_type'::pg_catalog.regclass::oid THEN (
            SELECT CASE
              WHEN type_record.typrelid IN (
                SELECT oid FROM schema_class WHERE relkind = 'r'
              ) THEN 'table_rowtype'
              WHEN type_record.typrelid IN (
                SELECT oid FROM schema_class WHERE relkind = 'S'
              ) THEN 'sequence_rowtype'
              WHEN type_record.typrelid IN (SELECT oid FROM toast_class) THEN 'toast'
              WHEN type_record.typelem <> 0 AND type_record.typelem IN (
                SELECT reltype FROM schema_class WHERE relkind = 'r'
              ) THEN 'table_rowtype_array'
              ELSE 'type:' || type_record.typtype::text
            END
            FROM pg_catalog.pg_type AS type_record WHERE type_record.oid = member.objid
          )
          WHEN 'pg_catalog.pg_constraint'::pg_catalog.regclass::oid THEN (
            SELECT CASE WHEN constraint_record.conrelid IN (SELECT oid FROM schema_class)
                        THEN constraint_record.contype::text ELSE 'domain' END
            FROM pg_catalog.pg_constraint AS constraint_record
            WHERE constraint_record.oid = member.objid
          )
          WHEN 'pg_catalog.pg_trigger'::pg_catalog.regclass::oid THEN (
            SELECT CASE WHEN trigger_record.tgisinternal THEN 'internal' ELSE 'user' END
            FROM pg_catalog.pg_trigger AS trigger_record
            WHERE trigger_record.oid = member.objid
          )
          ELSE ''
        END,
        'object', pg_catalog.pg_describe_object(member.classid, member.objid, 0)
      )
      ORDER BY member.classid, pg_catalog.pg_describe_object(member.classid, member.objid, 0)
    )
    FROM installation_object AS member
    WHERE member.classid <> 'pg_catalog.pg_namespace'::pg_catalog.regclass
  ), '[]'::jsonb) AS schema_objects,
  COALESCE((
    SELECT pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'name', relation.relname,
        'kind', relation.relkind::text,
        'owner', pg_catalog.pg_get_userbyid(relation.relowner),
        'persistence', relation.relpersistence::text,
        'row_security', relation.relrowsecurity,
        'force_row_security', relation.relforcerowsecurity,
        'acl', CASE WHEN relation.relkind IN ('r', 'S') THEN ${explodedAcl(`COALESCE(relation.relacl,
                 pg_catalog.acldefault(
                   CASE WHEN relation.relkind = 'S' THEN 's' ELSE 'r' END::"char",
                   relation.relowner
                 ))`)} ELSE ${explodedAcl('relation.relacl')} END,
        'column_acl_count', (
          SELECT pg_catalog.count(*)::integer
          FROM pg_catalog.pg_attribute AS attribute
          WHERE attribute.attrelid = relation.oid AND attribute.attacl IS NOT NULL
        ),
        'tenant_column', (
          SELECT pg_catalog.jsonb_build_object(
            'type', pg_catalog.format_type(attribute.atttypid, attribute.atttypmod),
            'not_null', attribute.attnotnull
          )
          FROM pg_catalog.pg_attribute AS attribute
          WHERE attribute.attrelid = relation.oid
            AND attribute.attname = 'tenant_id'
            AND attribute.attnum > 0
            AND NOT attribute.attisdropped
        ),
        'checks', COALESCE((
          SELECT pg_catalog.jsonb_agg(
            pg_catalog.pg_get_constraintdef(constraint_record.oid)
            ORDER BY pg_catalog.pg_get_constraintdef(constraint_record.oid)
          )
          FROM pg_catalog.pg_constraint AS constraint_record
          WHERE constraint_record.conrelid = relation.oid AND constraint_record.contype = 'c'
        ), '[]'::jsonb),
        'policies', COALESCE((
          SELECT pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
              'name', policy.polname,
              'command', policy.polcmd::text,
              'permissive', policy.polpermissive,
              'roles', (
                SELECT pg_catalog.jsonb_agg(
                  CASE WHEN policy_role = 0 THEN 'PUBLIC'
                       ELSE pg_catalog.pg_get_userbyid(policy_role)::text END
                  ORDER BY policy_role
                )
                FROM pg_catalog.unnest(policy.polroles) AS policy_role
              ),
              'using', pg_catalog.pg_get_expr(policy.polqual, policy.polrelid),
              'with_check', pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid)
            )
            ORDER BY policy.polname
          )
          FROM pg_catalog.pg_policy AS policy
          WHERE policy.polrelid = relation.oid
        ), '[]'::jsonb)
      )
      ORDER BY relation.relname
    )
    FROM schema_class AS relation
  ), '[]'::jsonb) AS relations,
  COALESCE((
    SELECT pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'object', pg_catalog.pg_describe_object(dependency.classid, dependency.objid,
                                                dependency.objsubid),
        'referenced', pg_catalog.pg_describe_object(dependency.refclassid, dependency.refobjid,
                                                    dependency.refobjsubid),
        'deptype', dependency.deptype::text
      )
      ORDER BY dependency.classid, dependency.objid, dependency.refclassid, dependency.refobjid
    )
    FROM pg_catalog.pg_depend AS dependency
    JOIN installation_object AS member
      ON member.classid = dependency.classid AND member.objid = dependency.objid
    WHERE NOT EXISTS (
      SELECT 1 FROM installation_object AS referenced
      WHERE referenced.classid = dependency.refclassid
        AND referenced.objid = dependency.refobjid
    )
      AND NOT (
        dependency.refclassid = 'pg_catalog.pg_namespace'::pg_catalog.regclass
        AND dependency.refobjid = 'pg_toast'::pg_catalog.regnamespace
        AND member.classid = 'pg_catalog.pg_class'::pg_catalog.regclass
        AND member.objid IN (SELECT oid FROM toast_class)
      )
  ), '[]'::jsonb) AS external_references,
  COALESCE((
    SELECT pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'object', pg_catalog.pg_describe_object(dependency.classid, dependency.objid,
                                                dependency.objsubid),
        'referenced', pg_catalog.pg_describe_object(dependency.refclassid, dependency.refobjid,
                                                    dependency.refobjsubid),
        'deptype', dependency.deptype::text
      )
      ORDER BY dependency.classid, dependency.objid, dependency.refclassid, dependency.refobjid
    )
    FROM pg_catalog.pg_depend AS dependency
    JOIN installation_object AS referenced
      ON referenced.classid = dependency.refclassid AND referenced.objid = dependency.refobjid
    WHERE NOT EXISTS (
      SELECT 1 FROM installation_object AS member
      WHERE member.classid = dependency.classid AND member.objid = dependency.objid
    )
  ), '[]'::jsonb) AS external_dependents,
  ${roleFacts('runtime_role')} AS runtime_role,
  ${roleFacts('owner_role')} AS owner_role
FROM target;
`
}

/**
 * Render the reviewed reverse transaction for one installation. It refuses a schema not owned by
 * the installation owner role, a non-empty schema, a role whose flags or settings differ from the
 * reviewed template, and a role that holds anything beyond it, before it drops anything. An
 * occupied derived name that this template did not produce is therefore never dropped, and
 * plugin data is never dropped: a populated installation must be emptied through its own
 * reviewed migrations first.
 *
 * @param {{installationId: string}} input
 * @returns {string}
 */
export function buildInstallationStorageRollbackSql({ installationId } = {}) {
  const n = templateNames(installationId)
  return `BEGIN;

${transactionSettings}

DO $plugin_installation_storage_rollback_preflight$
DECLARE
  schema_oid oid := pg_catalog.to_regnamespace(${n.schemaLiteral});
  role_oid oid := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = ${n.roleLiteral});
  owner_oid oid := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = ${n.ownerLiteral});
  current_database_oid oid := (
    SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()
  );
BEGIN
${directAdministratorGuard(n)}

  IF schema_oid IS NULL OR role_oid IS NULL OR owner_oid IS NULL THEN
    RAISE EXCEPTION 'installation storage % / % / % is not provisioned', ${n.schemaLiteral},
      ${n.roleLiteral}, ${n.ownerLiteral}
      USING ERRCODE = '42704';
  END IF;

  IF (SELECT namespace.nspowner FROM pg_catalog.pg_namespace AS namespace
      WHERE namespace.oid = schema_oid)
    IS DISTINCT FROM owner_oid
  THEN
    RAISE EXCEPTION 'installation schema % is not owned by %; rollback refused',
      ${n.schemaLiteral}, ${n.ownerLiteral}
      USING ERRCODE = '42501';
  END IF;

  IF (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_roles AS role_record
    WHERE role_record.oid IN (role_oid, owner_oid)
      AND NOT role_record.rolsuper
      AND NOT role_record.rolinherit
      AND NOT role_record.rolcreaterole
      AND NOT role_record.rolcreatedb
      AND NOT role_record.rolcanlogin
      AND NOT role_record.rolreplication
      AND NOT role_record.rolbypassrls
  ) <> 2 OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_db_role_setting WHERE setrole IN (role_oid, owner_oid)
  ) THEN
    RAISE EXCEPTION 'installation roles % / % differ from the reviewed template; rollback refused',
      ${n.roleLiteral}, ${n.ownerLiteral}
      USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_depend
    WHERE refclassid = 'pg_catalog.pg_namespace'::pg_catalog.regclass
      AND refobjid = schema_oid
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_class WHERE relnamespace = schema_oid
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_type WHERE typnamespace = schema_oid
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc WHERE pronamespace = schema_oid
  ) THEN
    RAISE EXCEPTION 'installation schema % is not empty; rollback refused', ${n.schemaLiteral}
      USING ERRCODE = '2BP01';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_shdepend AS dependency
    WHERE dependency.refclassid = 'pg_catalog.pg_authid'::pg_catalog.regclass
      AND dependency.refobjid IN (role_oid, owner_oid)
      AND NOT (
        dependency.dbid = current_database_oid
        AND dependency.classid = 'pg_catalog.pg_namespace'::pg_catalog.regclass
        AND dependency.objid = schema_oid
        AND (
          (dependency.refobjid = role_oid AND dependency.deptype = 'a')
          OR (dependency.refobjid = owner_oid AND dependency.deptype = 'o')
        )
      )
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members WHERE member IN (role_oid, owner_oid)
  ) OR EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members AS membership
    JOIN pg_catalog.pg_roles AS member_role ON member_role.oid = membership.member
    WHERE membership.roleid IN (role_oid, owner_oid)
      AND member_role.rolname <> ${n.brokerLiteral}
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_default_acl
    WHERE defaclrole IN (role_oid, owner_oid) OR defaclnamespace = schema_oid
  ) THEN
    RAISE EXCEPTION 'installation roles % / % hold authority outside the reviewed template; rollback refused',
      ${n.roleLiteral}, ${n.ownerLiteral}
      USING ERRCODE = '2BP01';
  END IF;
END
$plugin_installation_storage_rollback_preflight$;

REVOKE ${n.role} FROM ${n.broker};
REVOKE ${n.owner} FROM ${n.broker};
DROP SCHEMA ${n.schema} RESTRICT;
DROP ROLE ${n.role};
DROP ROLE ${n.owner};

DO $plugin_installation_storage_rollback_postflight$
BEGIN
  IF pg_catalog.to_regnamespace(${n.schemaLiteral}) IS NOT NULL
    OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles
      WHERE rolname IN (${n.roleLiteral}, ${n.ownerLiteral})
    )
  THEN
    RAISE EXCEPTION 'installation storage rollback left an object behind'
      USING ERRCODE = '42501';
  END IF;
END
$plugin_installation_storage_rollback_postflight$;

COMMIT;
`
}

/** @param {unknown} value */
const canonical = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(/** @type {any} */ (value)[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

/** @param {unknown} value */
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * Compare an actual list with the reviewed list as a multiset; each extra or missing entry is one
 * violation. A non-array is itself a violation.
 * @param {string} label
 * @param {unknown} actual
 * @param {readonly unknown[]} expected
 * @param {string[]} violations
 */
const compareEntries = (label, actual, expected, violations) => {
  if (!Array.isArray(actual)) {
    violations.push(`${label}: expected a list, observed ${canonical(actual ?? null)}`)
    return
  }
  const remaining = expected.map(canonical)
  for (const entry of actual.map(canonical)) {
    const index = remaining.indexOf(entry)
    if (index === -1) violations.push(`${label}: unexpected entry ${entry}`)
    else remaining.splice(index, 1)
  }
  for (const entry of remaining) violations.push(`${label}: missing entry ${entry}`)
}

/**
 * @param {string} label
 * @param {unknown} actual
 * @param {unknown} expected
 * @param {string[]} violations
 */
const compareValue = (label, actual, expected, violations) => {
  if (!Object.is(actual, expected)) {
    violations.push(`${label}: expected ${canonical(expected)}, observed ${canonical(actual)}`)
  }
}

/**
 * @param {string} label
 * @param {unknown} actual
 * @param {string[]} violations
 * @returns {unknown[]}
 */
const requireList = (label, actual, violations) => {
  if (Array.isArray(actual)) return actual
  violations.push(`${label}: expected a list, observed ${canonical(actual ?? null)}`)
  return []
}

const ROLE_FLAG_KEYS = Object.freeze([
  'superuser',
  'inherit',
  'create_role',
  'create_db',
  'login',
  'replication',
  'bypass_rls',
  'database_create',
])
const ROLE_FACT_KEYS = Object.freeze([
  'exists',
  ...ROLE_FLAG_KEYS,
  'setting_count',
  'create_schemas',
  'members',
  'member_of',
  'shared_dependencies',
])

/**
 * Compare one installation role with the template: no flags, no settings, CREATE on exactly the
 * expected schemas, only the broker's SET-only membership, member of nothing, and every shared
 * dependency an allowed kind on an object inside this installation.
 *
 * @param {string} label
 * @param {unknown} role
 * @param {{createSchemas: string[], dependencyTypes: string[], requiredDependency: {catalog: string, deptype: string}}} expected
 * @param {string[]} violations
 */
const compareRole = (label, role, expected, violations) => {
  if (!isRecord(role) || role.exists !== true) {
    violations.push(`${label}.exists: expected true, observed ${canonical(role?.exists ?? null)}`)
    return
  }
  const present = new Set(Object.keys(role))
  for (const key of ROLE_FACT_KEYS)
    if (!present.has(key)) violations.push(`${label}: missing fact ${key}`)
  for (const key of present) {
    if (!ROLE_FACT_KEYS.includes(key)) violations.push(`${label}: unknown fact ${key}`)
  }
  for (const key of ROLE_FLAG_KEYS) compareValue(`${label}.${key}`, role[key], false, violations)
  compareValue(`${label}.setting_count`, role.setting_count, 0, violations)
  compareEntries(`${label}.create_schemas`, role.create_schemas, expected.createSchemas, violations)
  compareEntries(
    `${label}.members`,
    role.members,
    [
      {
        member: BROKER_ROLE,
        grantor: DIRECT_ADMINISTRATOR_ROLE,
        admin_option: false,
        inherit_option: false,
        set_option: true,
      },
    ],
    violations
  )
  compareEntries(`${label}.member_of`, role.member_of, [], violations)
  let requiredSeen = false
  for (const dependency of requireList(
    `${label}.shared_dependencies`,
    role.shared_dependencies,
    violations
  )) {
    const entry = /** @type {Record<string, unknown>} */ (dependency ?? {})
    if (
      entry.same_database !== true ||
      entry.inside_installation !== true ||
      !expected.dependencyTypes.includes(/** @type {string} */ (entry.deptype))
    ) {
      violations.push(`${label}.shared_dependencies: unexpected entry ${canonical(dependency)}`)
    }
    if (
      entry.catalog === expected.requiredDependency.catalog &&
      entry.deptype === expected.requiredDependency.deptype &&
      entry.inside_installation === true
    ) {
      requiredSeen = true
    }
  }
  if (!requiredSeen) {
    violations.push(
      `${label}.shared_dependencies: missing entry ${canonical(expected.requiredDependency)}`
    )
  }
}

/**
 * Allowed members of the closed installation object set, by catalog and kind.
 * @type {Readonly<Record<string, readonly string[]>>}
 */
const ALLOWED_SCHEMA_OBJECTS = Object.freeze({
  pg_class: Object.freeze([...ALLOWED_RELATION_KINDS, 'toast']),
  pg_type: Object.freeze(['table_rowtype', 'table_rowtype_array', 'sequence_rowtype', 'toast']),
  pg_constraint: ALLOWED_CONSTRAINT_KINDS,
  pg_attrdef: Object.freeze(['']),
  pg_policy: Object.freeze(['']),
  pg_trigger: Object.freeze(['internal']),
})

/**
 * @param {string} runtimeRole
 * @param {string} ownerRole
 * @param {string} relationKind
 */
const expectedAclEntries = (runtimeRole, ownerRole, relationKind) => ({
  allowedGrantees: [ownerRole, runtimeRole],
  runtimePrivileges: RUNTIME_RELATION_PRIVILEGES[/** @type {'r' | 'S'} */ (relationKind)] ?? [],
})

/**
 * Compare one relation of a populated installation with the only accepted shape.
 * @param {unknown} relation
 * @param {{roleName: string, ownerRoleName: string, tenantCheck: string | null}} context
 * @param {string[]} violations
 */
const compareRelation = (relation, context, violations) => {
  if (!isRecord(relation) || typeof relation.name !== 'string') {
    violations.push(`relations: malformed entry ${canonical(relation ?? null)}`)
    return
  }
  const label = `relations.${relation.name}`
  const kind = relation.kind
  if (typeof kind !== 'string' || !ALLOWED_RELATION_KINDS.includes(kind)) {
    violations.push(`${label}.kind: relation kind ${canonical(kind)} is not allowed`)
    return
  }
  compareValue(`${label}.owner`, relation.owner, context.ownerRoleName, violations)
  compareValue(`${label}.persistence`, relation.persistence, 'p', violations)
  compareValue(`${label}.column_acl_count`, relation.column_acl_count, 0, violations)

  const { allowedGrantees, runtimePrivileges } = expectedAclEntries(
    context.roleName,
    context.ownerRoleName,
    kind
  )
  for (const grant of requireList(`${label}.acl`, relation.acl, violations)) {
    const entry = /** @type {Record<string, unknown>} */ (grant ?? {})
    const allowed =
      kind !== 'i' &&
      allowedGrantees.includes(/** @type {string} */ (entry.grantee)) &&
      entry.grantor === context.ownerRoleName &&
      (entry.grantee === context.ownerRoleName ||
        (entry.grantable === false &&
          runtimePrivileges.includes(/** @type {string} */ (entry.privilege))))
    if (!allowed) violations.push(`${label}.acl: unexpected entry ${canonical(grant)}`)
  }

  if (kind !== 'r') {
    compareEntries(`${label}.policies`, relation.policies, [], violations)
    return
  }
  compareValue(`${label}.row_security`, relation.row_security, true, violations)
  compareValue(`${label}.force_row_security`, relation.force_row_security, true, violations)
  compareValue(
    `${label}.tenant_column`,
    canonical(relation.tenant_column ?? null),
    canonical({ not_null: true, type: 'uuid' }),
    violations
  )
  const checks = requireList(`${label}.checks`, relation.checks, violations)
  if (context.tenantCheck === null || !checks.includes(context.tenantCheck)) {
    violations.push(
      `${label}.checks: missing tenant binding ${canonical(context.tenantCheck)}, observed ${canonical(checks)}`
    )
  }
  const policies = requireList(`${label}.policies`, relation.policies, violations)
  if (policies.length === 0) violations.push(`${label}.policies: a table requires a policy`)
  for (const policy of policies) {
    const entry = /** @type {Record<string, unknown>} */ (policy ?? {})
    const command = /** @type {string} */ (entry.command)
    const expectedUsing = POLICY_USING_COMMANDS.includes(command)
      ? DEPARSED_TENANT_CONTEXT_PREDICATE
      : null
    const expectedCheck = POLICY_CHECK_COMMANDS.includes(command)
      ? DEPARSED_TENANT_CONTEXT_PREDICATE
      : null
    if (
      !['*', 'r', 'a', 'w', 'd'].includes(command) ||
      entry.permissive !== true ||
      canonical(entry.roles ?? null) !== canonical([context.roleName]) ||
      entry.using !== expectedUsing ||
      entry.with_check !== expectedCheck
    ) {
      violations.push(`${label}.policies: unexpected policy ${canonical(policy)}`)
    }
  }
}

/**
 * Compare one row of catalog facts with the single reviewed template. It accepts an installation
 * that is freshly provisioned (empty) or populated in the one reviewed shape; unknown, missing, or
 * mistyped facts are violations. An installation with neither schema nor roles is reported as
 * not_provisioned, which is never ok.
 *
 * @param {Record<string, unknown>} facts
 * @param {{installationId: string}} options
 * @returns {{ok: boolean, status: 'ok' | 'not_provisioned' | 'violation', populated: boolean, violations: string[]}}
 */
export function evaluateInstallationStorageFacts(facts, { installationId } = {}) {
  requireCanonicalUuid(installationId, 'installationId')
  const { schemaName, roleName, ownerRoleName } = derivePluginInstallationNames(installationId)
  /** @type {string[]} */
  const violations = []
  if (!isRecord(facts)) {
    return {
      ok: false,
      status: 'violation',
      populated: false,
      violations: ['facts must be one catalog row object'],
    }
  }
  const present = new Set(Object.keys(facts))
  for (const key of FACT_KEYS) if (!present.has(key)) violations.push(`missing fact ${key}`)
  for (const key of present) if (!FACT_KEYS.includes(key)) violations.push(`unknown fact ${key}`)

  compareValue('installation_id', facts.installation_id, installationId, violations)
  compareValue('schema_name', facts.schema_name, schemaName, violations)
  compareValue('role_name', facts.role_name, roleName, violations)
  compareValue('owner_role_name', facts.owner_role_name, ownerRoleName, violations)
  if (
    typeof facts.role_name === 'string' &&
    `plugin_o_${facts.role_name.slice('plugin_r_'.length)}` !== facts.owner_role_name
  ) {
    violations.push('owner_role_name: not derived from the runtime role suffix')
  }
  compareValue('control_plane_row_present', facts.control_plane_row_present, true, violations)
  compareValue('bound_storage_schema', facts.bound_storage_schema, schemaName, violations)
  compareValue('bound_storage_role', facts.bound_storage_role, roleName, violations)
  const tenantCheck =
    typeof facts.bound_tenant_id === 'string' && CANONICAL_UUID.test(facts.bound_tenant_id)
      ? expectedTenantCheckDefinition(facts.bound_tenant_id)
      : null
  if (tenantCheck === null) {
    violations.push(
      `bound_tenant_id: expected a canonical UUID, observed ${canonical(facts.bound_tenant_id ?? null)}`
    )
  }

  const runtimeRole = /** @type {Record<string, unknown> | undefined} */ (facts.runtime_role)
  const ownerRole = /** @type {Record<string, unknown> | undefined} */ (facts.owner_role)
  if (
    facts.schema_exists === false &&
    runtimeRole?.exists === false &&
    ownerRole?.exists === false
  ) {
    return { ok: false, status: 'not_provisioned', populated: false, violations }
  }

  const relations = requireList('relations', facts.relations, violations)
  if (facts.schema_exists !== true) {
    violations.push(`schema_exists: expected true, observed ${canonical(facts.schema_exists)}`)
  } else {
    compareValue('schema_owner', facts.schema_owner, ownerRoleName, violations)
    compareEntries(
      'schema_acl',
      facts.schema_acl,
      [
        { grantee: ownerRoleName, grantor: ownerRoleName, privilege: 'CREATE', grantable: false },
        { grantee: ownerRoleName, grantor: ownerRoleName, privilege: 'USAGE', grantable: false },
        { grantee: roleName, grantor: ownerRoleName, privilege: 'USAGE', grantable: false },
      ],
      violations
    )
    for (const object of requireList('schema_objects', facts.schema_objects, violations)) {
      const entry = /** @type {Record<string, unknown>} */ (object ?? {})
      const allowedKinds = ALLOWED_SCHEMA_OBJECTS[/** @type {string} */ (entry.catalog)]
      if (!allowedKinds || !allowedKinds.includes(/** @type {string} */ (entry.kind))) {
        violations.push(`schema_objects: object kind is not allowed ${canonical(object)}`)
      }
    }
    for (const relation of relations) {
      compareRelation(relation, { roleName, ownerRoleName, tenantCheck }, violations)
    }
    compareEntries('external_references', facts.external_references, [], violations)
    compareEntries('external_dependents', facts.external_dependents, [], violations)
  }
  compareEntries('default_acl', facts.default_acl, [], violations)

  compareRole(
    'runtime_role',
    runtimeRole,
    {
      createSchemas: [],
      dependencyTypes: ['a', 'r'],
      requiredDependency: { catalog: 'pg_namespace', deptype: 'a' },
    },
    violations
  )
  compareRole(
    'owner_role',
    ownerRole,
    {
      createSchemas: [schemaName],
      dependencyTypes: ['o'],
      requiredDependency: { catalog: 'pg_namespace', deptype: 'o' },
    },
    violations
  )

  const ok = violations.length === 0
  return { ok, status: ok ? 'ok' : 'violation', populated: relations.length > 0, violations }
}
