import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const testDirectory = dirname(fileURLToPath(import.meta.url))
const baselineRoot = join(testDirectory, '..')

function read(relativePath) {
  return readFileSync(join(baselineRoot, relativePath), 'utf8')
}

function descriptor(relativePath) {
  const parsed = JSON.parse(read(relativePath))
  const allowedKeys = [
    'data_policy',
    'files',
    'id',
    'kind',
    'order',
    'provenance',
    'requires',
    'schema',
  ]
  assert.deepEqual(Object.keys(parsed).sort(), allowedKeys)
  assert.equal(parsed.schema, 'sara.db-baseline.component.v1')
  assert.match(parsed.id, /^[a-z][a-z0-9-]{1,63}$/)
  assert.ok(Array.isArray(parsed.files) && parsed.files.length > 0)
  assert.ok(parsed.files.every((path) => !path.startsWith('/') && !path.includes('..')))
  return parsed
}

const platformDescriptor = descriptor('components/00-platform-prerequisites.component.json')
const securityDescriptor = descriptor('components/20-security-bootstrap.component.json')
const platformSql = read('sql/00-platform-prerequisites.sql')
const securitySql = read('sql/20-security-bootstrap.sql')
const securityExecutableSql = securitySql.replace(/--[^\n]*/g, '')

test('component descriptors preserve the frozen order, policy, and dependency boundary', () => {
  assert.deepEqual(
    {
      id: platformDescriptor.id,
      kind: platformDescriptor.kind,
      order: platformDescriptor.order,
      dataPolicy: platformDescriptor.data_policy,
      requires: platformDescriptor.requires,
      files: platformDescriptor.files,
    },
    {
      id: 'platform-prerequisites',
      kind: 'platform-prerequisites',
      order: 0,
      dataPolicy: 'ddl-only',
      requires: [],
      files: ['database/baseline/sql/00-platform-prerequisites.sql'],
    }
  )
  assert.deepEqual(
    {
      id: securityDescriptor.id,
      kind: securityDescriptor.kind,
      order: securityDescriptor.order,
      dataPolicy: securityDescriptor.data_policy,
      requires: securityDescriptor.requires,
      files: securityDescriptor.files,
    },
    {
      id: 'security-bootstrap',
      kind: 'security-bootstrap',
      order: 20,
      dataPolicy: 'ddl-only',
      requires: ['application-schema'],
      files: ['database/baseline/sql/20-security-bootstrap.sql'],
    }
  )

  assert.equal(platformDescriptor.provenance.length, 2)
  assert.equal(securityDescriptor.provenance.length, 2)
})

test('platform prerequisites are verification-only and enforce the fresh isolated boundary', () => {
  assert.match(platformSql, /to_regnamespace\('public'\) IS NOT NULL/)
  assert.match(platformSql, /fresh-isolated lifecycle/)
  for (const expected of [
    "'auth'",
    "'extensions'",
    "'storage'",
    "'auth.identities'",
    "'auth.users'",
    "'storage.buckets'",
    "'storage.objects'",
    "'auth.jwt()'",
    "'auth.role()'",
    "'auth.uid()'",
    "'anon'",
    "'authenticated'",
    "'service_role'",
    "'supabase_admin'",
    "'supabase_auth_admin'",
    "'btree_gist'",
    "'pgcrypto'",
    "'unaccent'",
    "'uuid-ossp'",
    "'vector'",
  ]) {
    assert.ok(platformSql.includes(expected), `missing prerequisite assertion for ${expected}`)
  }

  assert.match(platformSql, /pg_available_extensions/)
  assert.match(platformSql, /pg_extension/)
  assert.match(platformSql, /install_schema\.nspname = 'extensions'/)
  assert.doesNotMatch(platformSql, /\bCREATE\s+(?:EXTENSION|ROLE|SCHEMA|TABLE)\b/i)
  assert.doesNotMatch(platformSql, /\bALTER\s+(?:EXTENSION|SCHEMA)\b/i)
  assert.doesNotMatch(platformSql, /\b(?:INSERT|UPDATE|DELETE|TRUNCATE)\b/i)
})

test('role topology retains the compatibility login without embedding a secret', () => {
  assert.match(
    securitySql,
    /CREATE ROLE sara_migration_admin[\s\S]*?NOLOGIN[\s\S]*?NOBYPASSRLS[\s\S]*?NOCREATEROLE/
  )
  assert.match(
    securitySql,
    /(?:CREATE|ALTER) ROLE sara_app[\s\S]*?LOGIN[\s\S]*?NOSUPERUSER[\s\S]*?NOBYPASSRLS[\s\S]*?NOCREATEDB[\s\S]*?NOCREATEROLE[\s\S]*?NOREPLICATION/
  )
  assert.match(securitySql, /GRANT sara_migration_admin TO %I WITH ADMIN OPTION/)
  assert.match(securitySql, /sara_app reaches privileged role/)
  assert.match(securitySql, /externally managed verifier/)
  assert.doesNotMatch(securityExecutableSql, /\bPASSWORD\b\s+(?:'|")/i)
  assert.doesNotMatch(securityExecutableSql, /ALTER ROLE sara_app[\s\S]{0,200}\bPASSWORD\b/i)
  assert.doesNotMatch(securityExecutableSql, /GRANT\s+(?:postgres|service_role|supabase_admin)/i)
})

test('SARA ownership and schema defaults are controlled and platform ownership is untouched', () => {
  assert.match(securitySql, /ALTER SCHEMA public OWNER TO sara_migration_admin/)
  assert.match(
    securitySql,
    /class_record\.relkind <> 'S'[\s\S]*ownership_dependency\.deptype IN \('a', 'i'\)/
  )
  assert.match(securitySql, /ALTER TABLE public\.%I OWNER TO sara_migration_admin/)
  assert.match(securitySql, /ALTER SEQUENCE public\.%I OWNER TO sara_migration_admin/)
  assert.match(securitySql, /ALTER VIEW public\.%I OWNER TO sara_migration_admin/)
  assert.match(securitySql, /ALTER FUNCTION %s OWNER TO sara_migration_admin/)
  assert.match(
    securitySql,
    /ALTER DEFAULT PRIVILEGES FOR ROLE sara_migration_admin IN SCHEMA public/
  )
  assert.match(
    securitySql,
    /REVOKE CREATE ON SCHEMA public FROM PUBLIC, anon, authenticated, sara_app/
  )
  assert.match(
    securitySql,
    /REVOKE CREATE ON SCHEMA extensions FROM PUBLIC, anon, authenticated, sara_app/
  )
  assert.doesNotMatch(securitySql, /ALTER (?:SCHEMA|TABLE|FUNCTION)[^;]*(?:auth|storage)\./i)
  assert.doesNotMatch(securitySql, /OWNER TO sara_app/i)
})

test('security bootstrap contains no broad runtime grants or browser-role grants', () => {
  assert.doesNotMatch(
    securityExecutableSql,
    /GRANT\s+[^;]+\s+ON\s+ALL\s+(?:TABLES|SEQUENCES|FUNCTIONS)/i
  )
  assert.doesNotMatch(securityExecutableSql, /GRANT\s+ALL(?:\s+PRIVILEGES)?\b/i)
  assert.doesNotMatch(
    securityExecutableSql,
    /GRANT\s+[^;]+\s+TO\s+(?:PUBLIC|anon|authenticated)\b/i
  )
  assert.doesNotMatch(securityExecutableSql, /GRANT[^;]*pageinspect/i)
  assert.match(
    securitySql,
    /REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public[\s\S]*FROM PUBLIC, anon, authenticated, sara_app/
  )
  assert.match(
    securitySql,
    /REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA extensions[\s\S]*FROM PUBLIC, anon, authenticated, sara_app/
  )
  assert.match(securitySql, /catalog-derived allowlist/)
  assert.match(securitySql, /procedure_record\.proname = ANY\(allowed_names\)/)
})

test('required extensions are schema-pinned and diagnostics execution stays denied', () => {
  for (const [extension, schema] of [
    ['btree_gist', 'extensions'],
    ['pgcrypto', 'extensions'],
    ['unaccent', 'public'],
    ['uuid-ossp', 'extensions'],
    ['vector', 'public'],
  ]) {
    assert.ok(
      securitySql.includes(`('${extension}', '${schema}')`),
      `missing ${extension} placement assertion`
    )
  }
  assert.match(securitySql, /extensions\.digest\(bytea,text\)/)
  assert.match(securitySql, /extensions\.uuid_generate_v4\(\)/)
  assert.match(securitySql, /public\.unaccent\(text\)/)
  assert.match(securitySql, /extension_record\.extname = 'pageinspect'/)
  assert.match(securitySql, /pageinspect is executable by an application\/browser role/)
})

test('all tenant relations are forced through RLS and known current child gaps are closed', () => {
  assert.match(securitySql, /attribute_record\.attname = 'tenant_id'/)
  assert.match(securitySql, /ALTER TABLE public\.%I ENABLE ROW LEVEL SECURITY/)
  assert.match(securitySql, /ALTER TABLE public\.%I FORCE ROW LEVEL SECURITY/)

  for (const child of [
    'audit_activity_y2026m08',
    'audit_activity_y2026m09',
    'audit_revisions_y2026m08',
    'audit_revisions_y2026m09',
    'interaction_debug_y2026m08',
    'interaction_debug_y2026m09',
  ]) {
    assert.ok(securitySql.includes(`'${child}'`), `missing hardening for ${child}`)
  }

  assert.match(
    securitySql,
    /CREATE POLICY %I ON public\.%I FOR SELECT TO sara_app USING \(public\.app_can_access_tenant\(tenant_id\)\)/
  )
  assert.match(
    securitySql,
    /CREATE POLICY %I ON public\.%I FOR INSERT TO sara_app WITH CHECK \(public\.app_can_access_tenant\(tenant_id\)\)/
  )
  assert.match(securitySql, /policy-free relation remains deny-all/)
  assert.match(securitySql, /tenant relation public\.% lacks ENABLE\/FORCE RLS/)
})

test('future log partitions are hardened in the creator transaction', () => {
  const functionStart = securitySql.indexOf(
    'CREATE OR REPLACE FUNCTION public.create_monthly_partition'
  )
  const functionEnd = securitySql.indexOf('$create_monthly_partition$;', functionStart + 1)
  assert.notEqual(functionStart, -1)
  assert.notEqual(functionEnd, -1)
  const functionBody = securitySql.slice(functionStart, functionEnd)

  for (const invariant of [
    'OWNER TO sara_migration_admin',
    'ENABLE ROW LEVEL SECURITY',
    'FORCE ROW LEVEL SECURITY',
    'REVOKE ALL PRIVILEGES',
    'FOR SELECT TO sara_app',
    'FOR INSERT TO sara_app',
    'GRANT SELECT, INSERT',
  ]) {
    assert.ok(functionBody.includes(invariant), `partition creator misses ${invariant}`)
  }

  // The superseded repair migration
  // (apps/core/src/migrations/20260804_logging_partition_security_repair_v1.ts)
  // wrapped its whole hardening body in `IF target_table = 'interaction_event'
  // THEN`, which is why the audit_activity, audit_revisions and
  // interaction_debug children were created unguarded. Every invariant above
  // would still be present in the text of such a creator, so the absence of a
  // narrowing guard is asserted directly rather than inferred.
  assert.doesNotMatch(
    functionBody,
    /IF\s+target_table\s*(?:=|IN\s*\()/iu,
    'partition creator must not narrow its hardening to a subset of the log tables'
  )
  for (const logTable of [
    'audit_activity',
    'audit_revisions',
    'interaction_event',
    'interaction_debug',
  ]) {
    assert.ok(functionBody.includes(`'${logTable}'`), `partition creator must accept ${logTable}`)
  }

  assert.match(securitySql, /SECURITY DEFINER[\s\S]*?SET search_path = pg_catalog, public/)
  assert.match(
    securitySql,
    /ALTER FUNCTION public\.create_monthly_partition\(text, date\)[\s\S]*OWNER TO sara_migration_admin/
  )
})

test('views, functions, sequences, and restricted ledgers retain deny-first invariants', () => {
  assert.match(securitySql, /security_invoker=true/)
  assert.match(securitySql, /GRANT SELECT ON TABLE public\.%I TO sara_app/)
  assert.match(securitySql, /GRANT USAGE, SELECT ON SEQUENCE public\.%I TO sara_app/)
  assert.match(securitySql, /REVOKE UPDATE ON SEQUENCE public\.%I FROM sara_app/)
  assert.match(securitySql, /REVOKE UPDATE, DELETE ON TABLE public\.%I FROM sara_app/)
  assert.match(securitySql, /REVOKE INSERT ON TABLE public\.%I FROM sara_app/)
  assert.match(securitySql, /unsafe SECURITY DEFINER function/)

  for (const ledger of ['sara_database_baseline', 'sara_schema_migration']) {
    assert.ok(securitySql.includes(`'${ledger}'`), `missing post-component-40 check for ${ledger}`)
  }
  assert.match(securitySql, /require_ledger boolean DEFAULT false/)
  assert.match(securitySql, /require_ledger THEN/)
  assert.match(securitySql, /ledger table is not runtime-immutable/)
  assert.match(securitySql, /sara_assert_security_contract_v1\(false\)/)
  assert.doesNotMatch(securitySql, /GRANT[^;]*sara_assert_security_contract_v1[^;]*sara_app/i)
})
