#!/usr/bin/env node

// Proves that a FRESH Schema V1 database ends up with the same `public` ownership shape as the
// live shared database, which was transferred from `postgres` to `sara_migration_admin` on
// 2026-09-16.
//
// The proof asserts BOTH poles, because either one alone passes for the wrong reason:
//
//   * If it only asserted "nothing is owned by postgres", a build that transferred the SECURITY
//     DEFINER functions and the relations `verify.sql` pins would pass — and then fail
//     `verify.sql` in the registered phase of the next migration.
//   * If it only asserted "the exclusions are still postgres-owned", a build where the transfer
//     never ran at all would pass — which is exactly the defect this proof exists to catch.
//
// It reads the catalog directly rather than importing the transfer's own scope query, so a bug in
// that query cannot make this proof agree with it.

import assert from 'node:assert/strict'

import pg from 'pg'

const SOURCE_OWNER = 'postgres'
// The transfer must leave exactly this many SECURITY DEFINER routines with the source owner.
const EXPECTED_SECURITY_DEFINER_RETAINED = 24
const TARGET_OWNER = 'sara_migration_admin'

// Mirrors the VALUES list in database/schema-v1/verify.sql that pins these three to `postgres`
// (`contact` is a sara_migration_admin-owned table since the 2026-10-05 baseline).
const VERIFY_PINNED_RELATIONS = [
  'contact_email_import_candidate',
  'evidence_research_event',
  'runtime_instance_heartbeat',
]

const databaseUrl = process.env.TEST_DATABASE_URL
assert.ok(databaseUrl, 'TEST_DATABASE_URL is required')

const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000 })
await client.connect()
try {
  // ---------------------------------------------------------------------------------------------
  // Pole 1 — the transfer happened.
  // ---------------------------------------------------------------------------------------------
  // Everything in `public` that is not extension-owned, not a SECURITY DEFINER routine, and not one
  // of the pinned relations must have left the source owner.
  const stranded = await client.query(
    `
    SELECT format('%I.%I', n.nspname, c.relname) AS identifier, 'relation' AS object_class
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relowner = $1::regrole
      AND c.relkind IN ('r', 'p', 'S', 'v', 'm')
      AND c.relname <> ALL ($2::text[])
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e'
      )
    UNION ALL
    SELECT format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)),
           'routine'
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proowner = $1::regrole
      AND NOT p.prosecdef
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
      )
    UNION ALL
    SELECT format('%I.%I', n.nspname, t.typname), 'type'
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public'
      AND t.typowner = $1::regrole
      AND t.typtype IN ('e', 'd', 'c', 'r')
      AND (t.typrelid = 0 OR (SELECT c.relkind FROM pg_class c WHERE c.oid = t.typrelid) = 'c')
      AND NOT EXISTS (SELECT 1 FROM pg_type e WHERE e.oid = t.typelem AND e.typarray = t.oid)
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e'
      )
    ORDER BY 2, 1
    `,
    [SOURCE_OWNER, VERIFY_PINNED_RELATIONS]
  )
  assert.equal(
    stranded.rowCount,
    0,
    `a fresh database still has ${stranded.rowCount} transferable public object(s) owned by ` +
      `${SOURCE_OWNER}; live owns these as ${TARGET_OWNER}: ` +
      stranded.rows
        .slice(0, 20)
        .map((row) => `${row.object_class} ${row.identifier}`)
        .join(', ')
  )

  // A database with nothing to transfer would also report zero stranded objects. Require positive
  // evidence that the target owner actually holds the transferred estate.
  const transferred = await client.query(
    `SELECT count(*)::int AS relations FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relowner = $1::regrole
       AND c.relkind IN ('r', 'p', 'S', 'v', 'm')`,
    [TARGET_OWNER]
  )
  assert.ok(
    transferred.rows[0].relations > 100,
    `expected the bulk of public to be owned by ${TARGET_OWNER}, found ` +
      `${transferred.rows[0].relations} relation(s) — the transfer did not run`
  )

  // ---------------------------------------------------------------------------------------------
  // Pole 2 — the exclusions did NOT move.
  // ---------------------------------------------------------------------------------------------
  // (a) SECURITY DEFINER routines execute as their owner, so moving them is a privilege change.
  // Not every SECURITY DEFINER routine in `public` starts out owned by the source owner — the
  // pinned baseline also creates them under sara_migration_admin, supabase_admin and
  // sara_rls_definer, and those were never in the transfer's scope. The invariant that matters is
  // the size of the set the transfer must leave alone. Measured on a fresh database built from
  // baseline package 548603db: exactly 24. That number is a property of a manifest-pinned payload,
  // so it can only change through an epoch rebind — if this assertion fails, either the transfer
  // swept routines it must not touch, or the baseline changed without one.
  const securityDefiner = await client.query(
    `SELECT count(*)::int AS retained
     FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.prosecdef
       AND p.proowner = $1::regrole
       AND NOT EXISTS (
         SELECT 1 FROM pg_depend d
         WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
       )`,
    [SOURCE_OWNER]
  )
  assert.equal(
    securityDefiner.rows[0].retained,
    EXPECTED_SECURITY_DEFINER_RETAINED,
    `${securityDefiner.rows[0].retained} SECURITY DEFINER routine(s) in public are owned by ` +
      `${SOURCE_OWNER}, expected ${EXPECTED_SECURITY_DEFINER_RETAINED}. Such a routine executes as ` +
      'its owner, so moving one is a privilege change, not a relabelling.'
  )

  // (b) The relations database/schema-v1/verify.sql pins to the source owner by name.
  const pinned = await client.query(
    `SELECT expected.relation_name,
            pg_catalog.pg_get_userbyid(c.relowner) AS owner_name
     FROM unnest($1::text[]) AS expected(relation_name)
     LEFT JOIN pg_class c ON c.oid = pg_catalog.to_regclass('public.' || expected.relation_name)
     ORDER BY expected.relation_name`,
    [VERIFY_PINNED_RELATIONS]
  )
  assert.equal(
    pinned.rowCount,
    VERIFY_PINNED_RELATIONS.length,
    'every relation verify.sql pins must exist on a fresh database'
  )
  for (const row of pinned.rows) {
    assert.equal(
      row.owner_name,
      SOURCE_OWNER,
      `public.${row.relation_name} is owned by ${row.owner_name}, but database/schema-v1/verify.sql ` +
        `asserts ${SOURCE_OWNER} in the registered phase of every migration`
    )
  }

  process.stdout.write(
    `[baseline-ownership] PASS — ${transferred.rows[0].relations} relation(s) owned by ` +
      `${TARGET_OWNER}; 0 transferable object(s) left with ${SOURCE_OWNER}; ` +
      `${securityDefiner.rows[0].retained} SECURITY DEFINER routine(s) and ` +
      `${VERIFY_PINNED_RELATIONS.length} pinned relation(s) retained by ${SOURCE_OWNER}.\n`
  )
} finally {
  await client.end()
}
