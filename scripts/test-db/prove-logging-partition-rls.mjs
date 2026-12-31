// Live-catalog verification for the log partition children that the captured
// production schema created without child RLS.
//
// PostgreSQL evaluates the row-level security of the relation *named in the
// query*. A partition child does not inherit its parent's policies, so a query
// that names `audit_activity_y2026m08` directly is filtered by that child's own
// policies — and a child with RLS disabled and no policies returns every
// tenant's rows. Six such children exist in the captured schema
// (`audit_activity`, `audit_revisions` and `interaction_debug`, months 2026-08
// and 2026-09).
//
// `database/baseline/sql/20-security-bootstrap.sql` repairs this in three
// places: the tenant-relation force-RLS sweep, an explicit list of the six
// current children with fail-closed policies, and a replacement
// `create_monthly_partition` that hardens every future child of all four log
// tables. Until now the only assertions were regexes over that SQL text, which
// cannot distinguish "the statement is written" from "the statement took
// effect". This file asserts the applied catalog and the observable read
// behaviour instead.
//
// Run it against the canonical baseline fixture, which is the only place both
// halves are present at once:
//
//   pnpm test-db:prove-logging-partition-rls
//
// That mode applies the baseline components in manifest order, and the
// `application-schema` component *is* the captured production dump
// (`scripts/test-db/schema/public-schema.sql`, manifest order 10) — so the six
// unguarded children exist before `20-security-bootstrap.sql` (order 20) runs
// over them. `--mode shared-forward` is deliberately not that fixture: it
// restores the same dump but then applies only the `reference-seeds` component
// (`scripts/test-db/shared-forward-fixture.mjs`, `applyComponents(client,
// [referenceSeed])`), so it reproduces the *un-repaired* production state and
// every assertion below fails there by design.
//
// Every write happens on a throwaway `CREATE DATABASE ... TEMPLATE` clone of the
// fixture, never on the fixture itself and structurally never on a live cluster.

import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'

import { LIVE_POSTGRES_PORT } from '../db-forward-shared/constants.mjs'

const require = createRequire(import.meta.url)
const { Client } = require('pg')

// Baseline mode exports only the administrator URL — there is no governed
// executor in that fixture — so the gate is the administrator URL alone. The
// isolation guard below is unchanged and still applies to every connection.
const ADMIN_URL = process.env.SARA_TEST_ADMIN_DATABASE_URL ?? ''
const ENABLED = ADMIN_URL !== ''
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])

/** The children the captured schema shipped without RLS, hard-coded in the bootstrap. */
const CURRENT_LOG_CHILDREN = Object.freeze([
  'audit_activity_y2026m08',
  'audit_activity_y2026m09',
  'audit_revisions_y2026m08',
  'audit_revisions_y2026m09',
  'interaction_debug_y2026m08',
  'interaction_debug_y2026m09',
])

/**
 * The three parents the superseded repair migration did *not* cover: its body is
 * guarded by `IF target_table = 'interaction_event' THEN`. Creating a future
 * child for each of these is the regression probe for a return to that shape.
 */
const UNCOVERED_LOG_PARENTS = Object.freeze([
  'audit_activity',
  'audit_revisions',
  'interaction_debug',
])

/** Far enough out that no captured or fixture-created child can already exist. */
const FUTURE_PARTITION_MONTH = '2099-01-01'
const FUTURE_PARTITION_SUFFIX = '_y2099m01'

function isolatedUrl(raw, label) {
  const parsed = new URL(raw)
  const database = decodeURIComponent(parsed.pathname.replace(/^\//u, ''))
  assert.ok(LOOPBACK_HOSTS.has(parsed.hostname), `${label} must use loopback`)
  assert.notEqual(parsed.port || '5432', LIVE_POSTGRES_PORT, `${label} must not use the live port`)
  assert.match(database, /^sara_test_[a-z0-9_]+$/u, `${label} must name an isolated database`)
  return { parsed, database }
}

function quoteIdentifier(identifier) {
  assert.match(identifier, /^[a-z_][a-z0-9_]*$/u)
  return `"${identifier}"`
}

async function connect(url, applicationName) {
  const client = new Client({
    connectionString: url,
    application_name: applicationName,
    connectionTimeoutMillis: 10_000,
    query_timeout: 120_000,
  })
  await client.connect()
  return client
}

/** Catalog-measured RLS state, ownership and runtime privileges, one row per relation. */
async function measureRelations(client, relations) {
  const measured = await client.query(
    `SELECT class_record.relname AS relation,
            class_record.relrowsecurity AS rls_enabled,
            class_record.relforcerowsecurity AS rls_forced,
            owner_record.rolname AS owner_name,
            -- text[], not name[]: node-postgres has no parser registered for the
            -- name[] OID and would hand back the raw array literal as a string.
            COALESCE(
              (
                SELECT array_agg(policy_record.polname::text ORDER BY policy_record.polname)
                FROM pg_catalog.pg_policy policy_record
                WHERE policy_record.polrelid = class_record.oid
              ),
              ARRAY[]::text[]
            ) AS policy_names,
            pg_catalog.has_table_privilege('sara_app', class_record.oid, 'SELECT') AS app_select,
            pg_catalog.has_table_privilege('sara_app', class_record.oid, 'INSERT') AS app_insert,
            pg_catalog.has_table_privilege('sara_app', class_record.oid, 'UPDATE') AS app_update,
            pg_catalog.has_table_privilege('sara_app', class_record.oid, 'DELETE') AS app_delete
     FROM pg_catalog.pg_class class_record
     JOIN pg_catalog.pg_namespace namespace_record
       ON namespace_record.oid = class_record.relnamespace
     JOIN pg_catalog.pg_roles owner_record ON owner_record.oid = class_record.relowner
     WHERE namespace_record.nspname = 'public'
       AND class_record.relname = ANY($1::text[])
     ORDER BY class_record.relname`,
    [relations]
  )
  assert.deepEqual(
    measured.rows.map((row) => row.relation),
    [...relations].sort(),
    'every expected partition child must exist'
  )
  return measured.rows
}

/** Policy shape per relation: command, grantee roles, and the tenant predicate. */
async function measurePolicies(client, relations) {
  const measured = await client.query(
    `SELECT class_record.relname AS relation,
            policy_record.polname AS policy_name,
            policy_record.polcmd AS command,
            (
              SELECT array_agg(role_record.rolname::text ORDER BY role_record.rolname)
              FROM pg_catalog.pg_roles role_record
              WHERE role_record.oid = ANY(policy_record.polroles)
            ) AS roles,
            pg_catalog.pg_get_expr(policy_record.polqual, policy_record.polrelid) AS using_expr,
            pg_catalog.pg_get_expr(
              policy_record.polwithcheck,
              policy_record.polrelid
            ) AS check_expr
     FROM pg_catalog.pg_class class_record
     JOIN pg_catalog.pg_namespace namespace_record
       ON namespace_record.oid = class_record.relnamespace
     JOIN pg_catalog.pg_policy policy_record ON policy_record.polrelid = class_record.oid
     WHERE namespace_record.nspname = 'public'
       AND class_record.relname = ANY($1::text[])
     ORDER BY class_record.relname, policy_record.polname`,
    [relations]
  )
  return measured.rows
}

function assertHardenedChild(row, policies, expectations) {
  const { relation } = row
  assert.equal(row.rls_enabled, true, `${relation} must have RLS enabled`)
  assert.equal(row.rls_forced, true, `${relation} must have RLS forced`)
  assert.deepEqual(
    row.policy_names,
    [`${relation}_tenant_insert`, `${relation}_tenant_select`],
    `${relation} must carry exactly the two fail-closed tenant policies`
  )
  assert.deepEqual(
    {
      select: row.app_select,
      insert: row.app_insert,
      update: row.app_update,
      delete: row.app_delete,
    },
    { select: true, insert: true, update: false, delete: false },
    `${relation} must be append-only for the runtime role`
  )
  if (expectations?.owner !== undefined) {
    assert.equal(
      row.owner_name,
      expectations.owner,
      `${relation} must be owned by the migration admin`
    )
  }

  const relationPolicies = policies.filter((policy) => policy.relation === relation)
  const selectPolicy = relationPolicies.find(
    (policy) => policy.policy_name === `${relation}_tenant_select`
  )
  const insertPolicy = relationPolicies.find(
    (policy) => policy.policy_name === `${relation}_tenant_insert`
  )
  assert.equal(selectPolicy?.command, 'r', `${relation} select policy must be FOR SELECT`)
  assert.deepEqual(
    selectPolicy?.roles,
    ['sara_app'],
    `${relation} select policy must target sara_app`
  )
  assert.match(
    selectPolicy?.using_expr ?? '',
    /app_can_access_tenant\(tenant_id\)/u,
    `${relation} select policy must scope by tenant`
  )
  assert.equal(insertPolicy?.command, 'a', `${relation} insert policy must be FOR INSERT`)
  assert.deepEqual(
    insertPolicy?.roles,
    ['sara_app'],
    `${relation} insert policy must target sara_app`
  )
  assert.match(
    insertPolicy?.check_expr ?? '',
    /app_can_access_tenant\(tenant_id\)/u,
    `${relation} insert policy must scope by tenant`
  )
}

/** Runs one read as sara_app under a bound tenant GUC and rolls the transaction back. */
async function readAsRuntimeRole(client, { tenantId, sql, parameters = [] }) {
  await client.query('BEGIN')
  try {
    await client.query('SET LOCAL ROLE sara_app')
    if (tenantId === null) {
      await client.query(`SELECT set_config('app.tenant_id', '', TRUE)`)
    } else {
      await client.query(`SELECT set_config('app.tenant_id', $1, TRUE)`, [tenantId])
    }
    const result = await client.query(sql, parameters)
    return result.rows
  } finally {
    await client.query('ROLLBACK').catch(() => {})
  }
}

// Measured at 21.5s wall for this test, clone included, on a host already at
// load average 29 over 6 CPUs. 120s is that measurement with ~5x headroom; the
// package.json harness deadline sits above it so a hang still prints TAP
// diagnostics instead of being killed silently from outside.
test(
  'the security bootstrap closes the log partition child RLS gap in the applied catalog',
  { skip: !ENABLED, timeout: 120_000 },
  async (t) => {
    const adminSource = isolatedUrl(ADMIN_URL, 'admin URL')

    const suffix = `${process.pid}_${randomUUID().replaceAll('-', '').slice(0, 10)}`
    const database = `sara_test_logging_partition_rls_${suffix}`
    const maintenanceUrl = new URL(ADMIN_URL)
    maintenanceUrl.pathname = '/postgres'
    const adminUrl = new URL(ADMIN_URL)
    adminUrl.pathname = `/${database}`
    const maintenance = await connect(
      maintenanceUrl.toString(),
      'sara-logging-partition-rls-maintenance'
    )
    let admin = null

    try {
      await maintenance.query(
        `CREATE DATABASE ${quoteIdentifier(database)} TEMPLATE ${quoteIdentifier(adminSource.database)}`
      )
      admin = await connect(adminUrl.toString(), 'sara-logging-partition-rls-admin')

      // A sara_app that could bypass RLS would make every read probe below
      // vacuously green, so the probe role's own attributes are measured first.
      const runtimeRole = await admin.query(
        `SELECT rolbypassrls, rolsuper FROM pg_catalog.pg_roles WHERE rolname = 'sara_app'`
      )
      assert.deepEqual(runtimeRole.rows[0], { rolbypassrls: false, rolsuper: false })

      await t.test('the six current log children are RLS-forced and policy-covered', async () => {
        const measured = await measureRelations(admin, CURRENT_LOG_CHILDREN)
        const policies = await measurePolicies(admin, CURRENT_LOG_CHILDREN)
        for (const row of measured) {
          // Ownership of the captured children is whatever the dump restored;
          // the bootstrap repairs their security, not their owner. Only children
          // the creator function makes are owner-asserted (subtest below).
          assertHardenedChild(row, policies)
        }
      })

      await t.test(
        'create_monthly_partition hardens future children of every log parent',
        async () => {
          const futureChildren = UNCOVERED_LOG_PARENTS.map(
            (parent) => `${parent}${FUTURE_PARTITION_SUFFIX}`
          )
          const preexisting = await admin.query(
            `SELECT relname FROM pg_catalog.pg_class class_record
           JOIN pg_catalog.pg_namespace namespace_record
             ON namespace_record.oid = class_record.relnamespace
           WHERE namespace_record.nspname = 'public' AND relname = ANY($1::text[])`,
            [futureChildren]
          )
          assert.equal(
            preexisting.rowCount,
            0,
            'future children must not exist before the creator runs'
          )

          for (const parent of UNCOVERED_LOG_PARENTS) {
            await admin.query('SELECT public.create_monthly_partition($1, $2::date)', [
              parent,
              FUTURE_PARTITION_MONTH,
            ])
          }

          const measured = await measureRelations(admin, futureChildren)
          const policies = await measurePolicies(admin, futureChildren)
          for (const row of measured) {
            assertHardenedChild(row, policies, { owner: 'sara_migration_admin' })
          }

          const attached = await admin.query(
            `SELECT child.relname AS child, parent.relname AS parent
           FROM pg_catalog.pg_inherits inherit_record
           JOIN pg_catalog.pg_class child ON child.oid = inherit_record.inhrelid
           JOIN pg_catalog.pg_class parent ON parent.oid = inherit_record.inhparent
           WHERE child.relname = ANY($1::text[])
           ORDER BY child.relname`,
            [futureChildren]
          )
          assert.deepEqual(
            attached.rows,
            UNCOVERED_LOG_PARENTS.map((parent) => ({
              child: `${parent}${FUTURE_PARTITION_SUFFIX}`,
              parent,
            })).sort((left, right) => left.child.localeCompare(right.child)),
            'each hardened child must be attached to its own parent'
          )
        }
      )

      await t.test(
        'a runtime session reads no foreign-tenant rows by direct child name',
        async () => {
          const tenants = await admin.query(
            'SELECT id::text AS id FROM public.tenant ORDER BY id LIMIT 2'
          )
          assert.equal(tenants.rowCount, 2)
          const [readerTenant, foreignTenant] = tenants.rows.map((row) => row.id)

          // Seed both tenants into the August children directly, as the superuser,
          // so the probe distinguishes "RLS filtered the foreign rows" from "the
          // child happened to be empty". Rows land in the child's own range.
          const seededAt = '2026-08-15T12:00:00+00'
          await admin.query(
            `INSERT INTO public.audit_activity_y2026m08
             (id, tenant_id, trace_id, actor_type, actor_id, source, action, entity_type,
              entity_id, created_at)
           SELECT gen_random_uuid(), seed.tenant_id::uuid, gen_random_uuid(), 'system',
                  gen_random_uuid(), 'sara_logging_partition_rls_probe', 'create', 'probe',
                  seed.ordinal::text, $3::timestamptz
           FROM (
             SELECT $1::text AS tenant_id, generate_series(1, 3) AS ordinal
             UNION ALL
             SELECT $2::text AS tenant_id, generate_series(1, 2) AS ordinal
           ) seed`,
            [readerTenant, foreignTenant, seededAt]
          )
          await admin.query(
            `INSERT INTO public.audit_revisions_y2026m08
             (id, tenant_id, activity_id, activity_created_at, table_name, record_pk, op, patch,
              created_at)
           SELECT gen_random_uuid(), activity.tenant_id, activity.id, activity.created_at,
                  'probe', activity.entity_id, 'I', '{"probe": true}'::jsonb, $1::timestamptz
           FROM public.audit_activity_y2026m08 activity
           WHERE activity.source = 'sara_logging_partition_rls_probe'`,
            [seededAt]
          )
          await admin.query(
            `WITH seeded_session AS (
             INSERT INTO public.interaction_session (id, tenant_id, user_id, channel)
             SELECT gen_random_uuid(), tenant.tenant_id::uuid, gen_random_uuid(),
                    'sara_logging_partition_rls_probe'
             FROM (SELECT $1::text AS tenant_id UNION ALL SELECT $2::text) tenant
             RETURNING id, tenant_id
           )
           INSERT INTO public.interaction_debug_y2026m08
             (id, tenant_id, trace_id, session_id, actor_type, actor_id, debug_type,
              debug_payload, created_at)
           SELECT gen_random_uuid(), seeded_session.tenant_id, gen_random_uuid(),
                  seeded_session.id, 'system', gen_random_uuid(),
                  'sara_logging_partition_rls_probe', 'probe', $3::timestamptz
           FROM seeded_session`,
            [readerTenant, foreignTenant, seededAt]
          )

          const seededChildren = [
            'audit_activity_y2026m08',
            'audit_revisions_y2026m08',
            'interaction_debug_y2026m08',
          ]

          for (const child of seededChildren) {
            const groundTruth = await admin.query(
              `SELECT count(*) FILTER (WHERE tenant_id = $1::uuid)::int AS reader_rows,
                    count(*) FILTER (WHERE tenant_id = $2::uuid)::int AS foreign_rows
             FROM public.${child}`,
              [readerTenant, foreignTenant]
            )
            const { reader_rows: readerRows, foreign_rows: foreignRows } = groundTruth.rows[0]
            assert.ok(readerRows > 0, `${child} must hold rows for the reading tenant`)
            assert.ok(foreignRows > 0, `${child} must hold rows for the foreign tenant`)

            // The leak the live measurement found: naming the child directly
            // returned every tenant's rows because the child carried no RLS.
            const direct = await readAsRuntimeRole(admin, {
              tenantId: readerTenant,
              sql: `SELECT count(*)::int AS visible,
                         count(*) FILTER (WHERE tenant_id <> $1::uuid)::int AS foreign_visible
                  FROM public.${child}`,
              parameters: [readerTenant],
            })
            assert.deepEqual(
              direct[0],
              { visible: readerRows, foreign_visible: 0 },
              `${child} must expose only the bound tenant's rows when named directly`
            )

            // Reading through the parent must agree; a divergence here would mean
            // the parent and the child disagree about tenant scope.
            const parent = child.replace(/_y\d{4}m\d{2}$/u, '')
            const viaParent = await readAsRuntimeRole(admin, {
              tenantId: readerTenant,
              sql: `SELECT count(*) FILTER (WHERE tenant_id <> $1::uuid)::int AS foreign_visible
                  FROM public.${parent}`,
              parameters: [readerTenant],
            })
            assert.equal(
              viaParent[0].foreign_visible,
              0,
              `${parent} must expose only the bound tenant's rows`
            )

            // No tenant GUC is not an escape hatch either.
            const unbound = await readAsRuntimeRole(admin, {
              tenantId: null,
              sql: `SELECT count(*)::int AS visible FROM public.${child}`,
            })
            assert.equal(
              unbound[0].visible,
              0,
              `${child} must return nothing without a bound tenant`
            )
          }

          // The INSERT policy is the other half of the child contract: a runtime
          // session must not be able to write a row it could not read back.
          let crossTenantInsertCode = null
          await admin.query('BEGIN')
          try {
            await admin.query('SET LOCAL ROLE sara_app')
            await admin.query(`SELECT set_config('app.tenant_id', $1, TRUE)`, [readerTenant])
            await admin.query(
              `INSERT INTO public.audit_activity_y2026m08
               (tenant_id, trace_id, actor_type, actor_id, source, action, entity_type, entity_id,
                created_at)
             VALUES ($1::uuid, gen_random_uuid(), 'system', gen_random_uuid(),
                     'sara_logging_partition_rls_probe', 'create', 'probe', 'cross-tenant',
                     $2::timestamptz)`,
              [foreignTenant, seededAt]
            )
          } catch (error) {
            crossTenantInsertCode = error?.code ?? null
          } finally {
            await admin.query('ROLLBACK').catch(() => {})
          }
          assert.equal(crossTenantInsertCode, '42501')
        }
      )
    } finally {
      if (admin) await admin.end().catch(() => {})
      await maintenance
        .query(`DROP DATABASE IF EXISTS ${quoteIdentifier(database)} WITH (FORCE)`)
        .catch(() => {})
      await maintenance.end().catch(() => {})
    }
  }
)
