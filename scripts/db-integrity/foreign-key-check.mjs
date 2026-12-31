#!/usr/bin/env node
// Direct foreign-key integrity inventory, per recovery specification section 14.
//
// This exists because a restore rehearsal reported "11 foreign key failures"
// while its own per-table breakdown named only 10. That gap was not a rounding
// error - it was a partition child. PostgreSQL reports a violation against the
// leaf partition that holds the offending row, while the failing statement
// names the partitioned parent, so `ALTER TABLE public.audit_activity` failed
// with a violation on `audit_activity_y2026m05`. Any tally that groups by the
// statement's table, or that matches table names with [a-z_]+, silently drops
// it.
//
// So this tool never counts by statement text. It enumerates pg_constraint
// directly, resolves every child through pg_partition_root, and reports both
// the leaf and the root. PostgreSQL's internal partition clones remain in the
// catalog inventory but are not treated as independent logical constraints.
//
// Every statement here is read-only. It is designed to be safe against the live
// cluster - that is the point, since restore stderr alone cannot distinguish a
// real orphan from a restore visibility artifact.

import { createRequire } from 'node:module'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const require = createRequire(import.meta.url)
const { Client } = require('pg')

const DEFAULT_STATEMENT_TIMEOUT_MS = 120_000
export const INTEGRITY_REPORT_SCHEMA = 'sara.db-integrity-foreign-keys.v3'
// The exact Supabase PostgreSQL 17.6 image makes `supabase_admin` the direct
// full-visibility authority; its `postgres` login is deliberately not a
// superuser. No other privileged role is accepted implicitly.
export const INTEGRITY_VISIBILITY_ROLES = Object.freeze(['supabase_admin'])

const VISIBILITY_ATTESTATION_KEYS = Object.freeze([
  'role_name',
  'session_role_name',
  'role_is_superuser',
  'role_bypass_rls',
  'row_security',
  'transaction_read_only',
])

// Classification outcomes, per specification section 14.1.
export const CLASSIFICATIONS = Object.freeze({
  LIVE_ORPHAN: 'live-orphan',
  UNVALIDATED_CONSTRAINT: 'unvalidated-constraint',
  ENFORCEMENT_DISABLED: 'enforcement-disabled',
  CLEAN: 'clean',
  NOT_MEASURED: 'not-measured',
})

/**
 * Enumerate every foreign key with the metadata needed to interpret a
 * violation: match type (NULL semantics), validation state, local vs inherited,
 * partition lineage, and whether its enforcement triggers are actually enabled.
 */
export const CONSTRAINT_INVENTORY_SQL = `
SELECT
  con.oid::bigint                       AS constraint_oid,
  con.conparentid::bigint               AS constraint_parent_oid,
  con.conname                           AS constraint_name,
  con.convalidated                      AS convalidated,
  con.conislocal                        AS conislocal,
  con.coninhcount                       AS coninhcount,
  con.condeferrable                     AS condeferrable,
  con.confmatchtype                     AS confmatchtype,
  con.confupdtype                       AS confupdtype,
  con.confdeltype                       AS confdeltype,
  child_ns.nspname                      AS child_schema,
  child.relname                         AS child_table,
  child.relkind                         AS child_relkind,
  child_root_ns.nspname                 AS child_root_schema,
  child_root.relname                    AS child_root_table,
  (child.oid <> child_root.oid)         AS child_is_partition,
  child.relrowsecurity                  AS child_rls_enabled,
  child.relforcerowsecurity             AS child_rls_forced,
  parent_ns.nspname                     AS parent_schema,
  parent.relname                        AS parent_table,
  (parent.oid <> parent_root.oid)        AS parent_is_partition,
  (parent.relkind = 'r' AND parent.relhassubclass)
                                         AS parent_legacy_inheritance,
  parent.relrowsecurity                 AS parent_rls_enabled,
  parent.relforcerowsecurity            AS parent_rls_forced,
  -- ::text, not bare attname. attname has the name type, and node-postgres has no
  -- array parser registered for name[] (OID 1003), so the driver hands back the
  -- literal string '{tenant_id}' instead of an array. Every downstream .map()
  -- then throws, the error is swallowed as a measurement failure, and the
  -- constraint is reported unmeasured. text[] (OID 1009) parses correctly.
  (
    SELECT array_agg(att.attname::text ORDER BY position)
    FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, position)
    JOIN pg_catalog.pg_attribute att
      ON att.attrelid = con.conrelid AND att.attnum = k.attnum
  )                                     AS child_columns,
  (
    SELECT array_agg(att.attname::text ORDER BY position)
    FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, position)
    JOIN pg_catalog.pg_attribute att
      ON att.attrelid = con.confrelid AND att.attnum = k.attnum
  )                                     AS parent_columns,
  trigger_inventory.required_trigger_arms,
  trigger_inventory.present_trigger_arms,
  trigger_inventory.missing_trigger_arms,
  trigger_inventory.unexpected_trigger_count,
  trigger_inventory.trigger_inventory_complete,
  trigger_inventory.disabled_trigger_count,
  trigger_inventory.total_trigger_count
FROM pg_catalog.pg_constraint con
JOIN pg_catalog.pg_class child          ON child.oid = con.conrelid
JOIN pg_catalog.pg_namespace child_ns   ON child_ns.oid = child.relnamespace
JOIN pg_catalog.pg_class parent         ON parent.oid = con.confrelid
JOIN pg_catalog.pg_namespace parent_ns  ON parent_ns.oid = parent.relnamespace
-- COALESCE, not a bare pg_partition_root: the function returns NULL for a
-- relation that is neither a partition nor partitioned, so joining on it
-- directly silently drops every ordinary table. Measured on PostgreSQL 17.6 on
-- 2026-07-29: a schema with one ordinary foreign key returned one constraint
-- without the COALESCE and zero with the bare join. A checker that reports no
-- constraints reports no orphans, which is the worst possible way for an
-- integrity tool to fail.
JOIN pg_catalog.pg_class child_root
  ON child_root.oid = COALESCE(pg_catalog.pg_partition_root(child.oid), child.oid)
JOIN pg_catalog.pg_namespace child_root_ns ON child_root_ns.oid = child_root.relnamespace
JOIN pg_catalog.pg_class parent_root
  ON parent_root.oid = COALESCE(pg_catalog.pg_partition_root(parent.oid), parent.oid)
LEFT JOIN pg_catalog.pg_constraint parent_constraint
  ON parent_constraint.oid = con.conparentid
LEFT JOIN LATERAL (
  WITH required(arm, relation_oid, function_name, trigger_type, required_here) AS (
    VALUES
      (
        'child_insert_check'::text,
        con.conrelid,
        'RI_FKey_check_ins'::text,
        5::smallint,
        con.conparentid = 0 OR con.conrelid <> parent_constraint.conrelid
      ),
      (
        'child_update_check'::text,
        con.conrelid,
        'RI_FKey_check_upd'::text,
        17::smallint,
        con.conparentid = 0 OR con.conrelid <> parent_constraint.conrelid
      ),
      (
        'parent_delete_action'::text,
        con.confrelid,
        CASE con.confdeltype
          WHEN 'a' THEN 'RI_FKey_noaction_del'
          WHEN 'r' THEN 'RI_FKey_restrict_del'
          WHEN 'c' THEN 'RI_FKey_cascade_del'
          WHEN 'n' THEN 'RI_FKey_setnull_del'
          WHEN 'd' THEN 'RI_FKey_setdefault_del'
        END::text,
        9::smallint,
        con.conparentid = 0 OR con.confrelid <> parent_constraint.confrelid
      ),
      (
        'parent_update_action'::text,
        con.confrelid,
        CASE con.confupdtype
          WHEN 'a' THEN 'RI_FKey_noaction_upd'
          WHEN 'r' THEN 'RI_FKey_restrict_upd'
          WHEN 'c' THEN 'RI_FKey_cascade_upd'
          WHEN 'n' THEN 'RI_FKey_setnull_upd'
          WHEN 'd' THEN 'RI_FKey_setdefault_upd'
        END::text,
        17::smallint,
        con.conparentid = 0 OR con.confrelid <> parent_constraint.confrelid
      )
  ),
  expected AS (
    SELECT arm, relation_oid, function_name, trigger_type
    FROM required
    WHERE required_here
  ),
  actual AS (
    SELECT trg.oid,
           trg.tgrelid,
           trg.tgconstrrelid,
           trigger_function.proname::text AS function_name,
           trigger_function_ns.nspname::text AS function_schema,
           trg.tgtype,
           trg.tgenabled,
           trg.tgisinternal,
           trg.tgparentid,
           parent_trigger.tgconstraint AS parent_constraint_oid,
           parent_function.proname::text AS parent_function_name
    FROM pg_catalog.pg_trigger trg
    JOIN pg_catalog.pg_proc trigger_function ON trigger_function.oid = trg.tgfoid
    JOIN pg_catalog.pg_namespace trigger_function_ns
      ON trigger_function_ns.oid = trigger_function.pronamespace
    LEFT JOIN pg_catalog.pg_trigger parent_trigger ON parent_trigger.oid = trg.tgparentid
    LEFT JOIN pg_catalog.pg_proc parent_function ON parent_function.oid = parent_trigger.tgfoid
    WHERE trg.tgconstraint = con.oid
  ),
  matched AS (
    SELECT expected.arm, count(actual.oid)::int AS match_count
    FROM expected
    LEFT JOIN actual
      ON actual.tgrelid = expected.relation_oid
     AND actual.tgconstrrelid = CASE
       WHEN expected.arm LIKE 'child_%' THEN con.confrelid
       ELSE con.conrelid
     END
     AND actual.function_name = expected.function_name
     AND actual.function_schema = 'pg_catalog'
     AND actual.tgtype = expected.trigger_type
     AND actual.tgisinternal
     AND (
       (
         con.conparentid = 0
         AND actual.tgparentid = 0
       )
       OR (
         con.conparentid <> 0
         AND actual.parent_constraint_oid = con.conparentid
         AND actual.parent_function_name = expected.function_name
       )
     )
    GROUP BY expected.arm
  )
  SELECT
    ARRAY(SELECT arm FROM expected ORDER BY arm) AS required_trigger_arms,
    ARRAY(
      SELECT arm
      FROM matched
      WHERE match_count > 0
      ORDER BY arm
    ) AS present_trigger_arms,
    ARRAY(
      SELECT arm
      FROM matched
      WHERE match_count = 0
      ORDER BY arm
    ) AS missing_trigger_arms,
    (
      (SELECT count(*)::int FROM actual)
      - (SELECT count(*)::int FROM matched WHERE match_count > 0)
    ) AS unexpected_trigger_count,
    (
      (SELECT count(*) FROM expected) > 0
      AND NOT EXISTS (SELECT 1 FROM matched WHERE match_count <> 1)
      AND (SELECT count(*) FROM actual) = (SELECT count(*) FROM expected)
      AND NOT EXISTS (
        SELECT 1
        FROM actual
        WHERE tgenabled NOT IN ('O', 'A')
      )
    ) AS trigger_inventory_complete,
    (
      SELECT count(*)::int
      FROM actual
      WHERE tgenabled NOT IN ('O', 'A')
    ) AS disabled_trigger_count,
    (SELECT count(*)::int FROM actual) AS total_trigger_count
) trigger_inventory ON TRUE
WHERE con.contype = 'f'
  AND child_ns.nspname = ANY($1::text[])
ORDER BY child_ns.nspname, child.relname, con.conname
`

/**
 * PostgreSQL expands a logical FK involving partitions into internal catalog
 * constraints. Two expansion shapes must not be anti-joined independently:
 *
 *   - a constraint on a partitioned child root duplicates the per-leaf checks;
 *   - a constraint targeting one parent leaf is one implementation arm of an
 *     FK to the partitioned parent, not a promise that every child row exists
 *     in that one leaf.
 *
 * The complete catalog inventory is still reported. Only independent ordinary
 * constraints and child-leaf constraints targeting the logical parent root
 * receive row-level measurement. This preserves exact inventory counts while
 * avoiding duplicate and mutually exclusive partition-clone findings.
 */
export function shouldMeasureConstraint(constraint) {
  return constraint.child_relkind !== 'p' && constraint.parent_is_partition !== true
}

function quoteIdentifier(identifier) {
  return `"${String(identifier).replaceAll('"', '""')}"`
}

function qualify(schema, table) {
  return `${quoteIdentifier(schema)}.${quoteIdentifier(table)}`
}

function parentRelation(constraint) {
  const qualified = qualify(constraint.parent_schema, constraint.parent_table)
  return constraint.parent_legacy_inheritance === true ? `ONLY ${qualified}` : qualified
}

/**
 * Build the anti-join that counts rows in the child with no matching parent.
 *
 * NULL handling follows the constraint's own declared match type, because
 * getting this wrong is one of the ways a count can be inflated:
 *   MATCH SIMPLE (s) - a row is exempt if ANY referencing column is NULL
 *   MATCH FULL   (f) - a row is exempt only if ALL are NULL
 *   MATCH PARTIAL(p) - not implemented by PostgreSQL; treated as FULL
 */
export function buildOrphanCountSql(constraint) {
  const child = qualify(constraint.child_schema, constraint.child_table)
  const parent = parentRelation(constraint)
  const childColumns = constraint.child_columns.map(quoteIdentifier)
  const parentColumns = constraint.parent_columns.map(quoteIdentifier)

  const nullExemption =
    constraint.confmatchtype === 's'
      ? childColumns.map((column) => `child.${column} IS NOT NULL`).join(' AND ')
      : childColumns.map((column) => `child.${column} IS NOT NULL`).join(' OR ')

  const join = childColumns
    .map((column, index) => `parent.${parentColumns[index]} = child.${column}`)
    .join(' AND ')

  return `
    SELECT count(*)::bigint AS orphan_count
    FROM ${child} AS child
    WHERE (${nullExemption})
      AND NOT EXISTS (
        SELECT 1 FROM ${parent} AS parent WHERE ${join}
      )
  `
}

/** A bounded sample of offending keys, for provenance work. No payload columns. */
export function buildOrphanSampleSql(constraint, limit = 5) {
  const child = qualify(constraint.child_schema, constraint.child_table)
  const parent = parentRelation(constraint)
  const childColumns = constraint.child_columns.map(quoteIdentifier)
  const parentColumns = constraint.parent_columns.map(quoteIdentifier)

  const nullExemption =
    constraint.confmatchtype === 's'
      ? childColumns.map((column) => `child.${column} IS NOT NULL`).join(' AND ')
      : childColumns.map((column) => `child.${column} IS NOT NULL`).join(' OR ')

  const join = childColumns
    .map((column, index) => `parent.${parentColumns[index]} = child.${column}`)
    .join(' AND ')

  const selected = childColumns.map((column) => `child.${column}::text`).join(", '|', ")

  return `
    SELECT concat_ws('|', ${selected}) AS orphan_key
    FROM ${child} AS child
    WHERE (${nullExemption})
      AND NOT EXISTS (
        SELECT 1 FROM ${parent} AS parent WHERE ${join}
      )
    LIMIT ${Number(limit)}
  `
}

/**
 * Classify one measured constraint into the outcomes section 14.1 requires.
 * Enforcement problems outrank orphan counts: a constraint whose triggers are
 * disabled is untrustworthy regardless of what it currently counts.
 */
export function classifyConstraint(record) {
  if (record.trigger_inventory_complete !== true) {
    return CLASSIFICATIONS.ENFORCEMENT_DISABLED
  }
  if (record.orphan_count === null) return CLASSIFICATIONS.NOT_MEASURED
  if (!record.convalidated) return CLASSIFICATIONS.UNVALIDATED_CONSTRAINT
  if (record.orphan_count > 0) return CLASSIFICATIONS.LIVE_ORPHAN
  return CLASSIFICATIONS.CLEAN
}

export function integrityExitCode(totals) {
  return totals.constraints_with_orphans > 0 ||
    totals.constraints_unmeasured > 0 ||
    totals.enforcement_disabled_constraints > 0
    ? 1
    : 0
}

/**
 * Prove that an integrity report was measured through the one reviewed,
 * full-visibility authority.
 *
 * `SET row_security = off` is deliberately part of the attestation. PostgreSQL
 * then raises an error instead of silently applying an RLS policy when the
 * current role cannot bypass it. Requiring both the exact role and its catalog
 * capabilities prevents a caller from manufacturing the same role name in a
 * different cluster contract or using an arbitrary privileged login.
 */
export function validateIntegrityVisibilityAttestation(
  report,
  { expectedRole = null, approvedRoles = INTEGRITY_VISIBILITY_ROLES } = {}
) {
  if (report?.schema !== INTEGRITY_REPORT_SCHEMA) {
    throw new Error(`integrity report must use ${INTEGRITY_REPORT_SCHEMA}`)
  }
  const target = report?.target
  const attestation = target?.visibility
  if (!attestation || typeof attestation !== 'object' || Array.isArray(attestation)) {
    throw new Error('integrity report visibility attestation is missing')
  }
  if (
    JSON.stringify(Object.keys(attestation).sort()) !==
    JSON.stringify([...VISIBILITY_ATTESTATION_KEYS].sort())
  ) {
    throw new Error('integrity report visibility attestation fields do not match the contract')
  }
  const attestedRole = target.role_name
  const requiredRole = expectedRole ?? attestedRole
  if (
    !Array.isArray(approvedRoles) ||
    !approvedRoles.includes(requiredRole) ||
    target.role_name !== requiredRole ||
    attestation.role_name !== requiredRole ||
    attestation.session_role_name !== requiredRole
  ) {
    throw new Error(
      `integrity report must be measured directly as an exact reviewed role (${approvedRoles.join(', ')})`
    )
  }
  if (attestation.role_is_superuser !== true || attestation.role_bypass_rls !== true) {
    throw new Error('integrity report role does not have the reviewed full-visibility capabilities')
  }
  if (attestation.row_security !== 'off' || attestation.transaction_read_only !== 'on') {
    throw new Error(
      'integrity report was not measured with fail-closed RLS in a read-only transaction'
    )
  }
  return attestation
}

/**
 * Reconcile violating leaf tables against their partition roots.
 *
 * A positive leaf-minus-root value means multiple violating leaves share a
 * root. A single violating leaf maps one-to-one to its root and therefore has a
 * zero difference; the partition_children_involved field still preserves its
 * exact identity.
 */
export function reconcileCounts(records) {
  const violating = records.filter((record) => (record.orphan_count ?? 0) > 0)
  const leafTables = new Set(
    violating.map((record) => `${record.child_schema}.${record.child_table}`)
  )
  const rootTables = new Set(
    violating.map((record) => `${record.child_root_schema}.${record.child_root_table}`)
  )
  const partitionOnly = [...leafTables].filter((leaf) => {
    const record = violating.find((entry) => `${entry.child_schema}.${entry.child_table}` === leaf)
    return record?.child_is_partition
  })
  return {
    violating_constraint_count: violating.length,
    distinct_leaf_tables: leafTables.size,
    distinct_root_tables: rootTables.size,
    partition_children_involved: partitionOnly,
    // Multiple violating leaves may collapse to one root in a root-level view.
    leaf_minus_root: leafTables.size - rootTables.size,
  }
}

export function initializeConstraintRecord(constraint) {
  return {
    constraint_oid: String(constraint.constraint_oid),
    constraint_parent_oid: String(constraint.constraint_parent_oid),
    constraint_name: constraint.constraint_name,
    child_schema: constraint.child_schema,
    child_table: constraint.child_table,
    child_relkind: constraint.child_relkind,
    child_is_partition: constraint.child_is_partition,
    child_root_schema: constraint.child_root_schema,
    child_root_table: constraint.child_root_table,
    child_rls_enabled: constraint.child_rls_enabled,
    child_rls_forced: constraint.child_rls_forced,
    parent_schema: constraint.parent_schema,
    parent_table: constraint.parent_table,
    parent_is_partition: constraint.parent_is_partition,
    parent_legacy_inheritance: constraint.parent_legacy_inheritance,
    child_columns: constraint.child_columns,
    parent_columns: constraint.parent_columns,
    confmatchtype: constraint.confmatchtype,
    convalidated: constraint.convalidated,
    conislocal: constraint.conislocal,
    coninhcount: constraint.coninhcount,
    parent_rls_enabled: constraint.parent_rls_enabled,
    parent_rls_forced: constraint.parent_rls_forced,
    required_trigger_arms: constraint.required_trigger_arms,
    present_trigger_arms: constraint.present_trigger_arms,
    missing_trigger_arms: constraint.missing_trigger_arms,
    unexpected_trigger_count: constraint.unexpected_trigger_count,
    trigger_inventory_complete: constraint.trigger_inventory_complete,
    disabled_trigger_count: constraint.disabled_trigger_count,
    total_trigger_count: constraint.total_trigger_count,
    orphan_count: null,
    orphan_sample: [],
    measurement_error: null,
  }
}

async function measure(client, constraint, { sample, statementTimeoutMs }) {
  const record = initializeConstraintRecord(constraint)

  if (!shouldMeasureConstraint(constraint)) {
    record.orphan_count = 0
    record.classification = classifyConstraint(record)
    return record
  }

  try {
    await client.query(`SET LOCAL statement_timeout = ${Number(statementTimeoutMs)}`)
    const counted = await client.query(buildOrphanCountSql(constraint))
    record.orphan_count = Number(counted.rows[0].orphan_count)
    if (record.orphan_count > 0 && sample) {
      const sampled = await client.query(buildOrphanSampleSql(constraint))
      record.orphan_sample = sampled.rows.map((row) => row.orphan_key)
    }
  } catch (error) {
    // A timeout or permission failure is recorded, never silently zeroed - an
    // unmeasured constraint reported as clean is how corruption stays hidden.
    //
    // The message is kept alongside the SQLSTATE because a client-side fault
    // carries no SQLSTATE at all, and recording those as the bare string
    // 'unknown' is how a driver-level array-parsing bug looked like a database
    // permission problem for an afternoon.
    record.measurement_error =
      typeof error?.code === 'string'
        ? error.code
        : `client:${error instanceof Error ? error.message : String(error)}`
  }

  record.classification = classifyConstraint(record)
  return record
}

function parseArguments(argv) {
  const options = {
    url: process.env.SARA_INTEGRITY_DATABASE_URL ?? process.env.TEST_DATABASE_URL ?? '',
    json: '',
    schemas: ['public'],
    sample: true,
    statementTimeoutMs: DEFAULT_STATEMENT_TIMEOUT_MS,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    if (flag === '--json') options.json = argv[++index]
    else if (flag === '--url') options.url = argv[++index]
    else if (flag === '--schema') options.schemas = argv[++index].split(',')
    else if (flag === '--timeout-ms') options.statementTimeoutMs = Number(argv[++index])
    else if (flag === '--no-sample') options.sample = false
    else throw new Error(`unknown flag ${flag}`)
  }
  if (!options.url) {
    throw new Error('no target: pass --url or set SARA_INTEGRITY_DATABASE_URL / TEST_DATABASE_URL')
  }
  return options
}

export async function inventory({ url, schemas, sample, statementTimeoutMs }) {
  const client = new Client({
    connectionString: url,
    application_name: 'sara-db-integrity-foreign-keys',
    connectionTimeoutMillis: 10_000,
  })
  await client.connect()
  try {
    // A read-only transaction is belt and braces: nothing here writes, and now
    // nothing here can write even by mistake.
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    // A non-bypass role must error on an RLS-protected relation rather than
    // returning a filtered subset that can look clean. The capability
    // attestation below additionally refuses such a role before measurement.
    await client.query('SET LOCAL row_security = off')
    const target = await client.query(`
      SELECT current_database() AS database_name,
             (SELECT oid::text FROM pg_catalog.pg_database WHERE datname = current_database())
                                AS database_oid,
             current_user       AS role_name,
             session_user       AS session_role_name,
             role.rolsuper      AS role_is_superuser,
             role.rolbypassrls  AS role_bypass_rls,
             current_setting('row_security') AS row_security,
             current_setting('transaction_read_only') AS transaction_read_only,
             current_setting('server_version') AS server_version,
             current_setting('server_version_num') AS server_version_num,
             (SELECT system_identifier FROM pg_control_system()) AS system_identifier
      FROM pg_catalog.pg_roles role
      WHERE role.rolname = current_user
    `)
    const visibility = {
      role_name: target.rows[0]?.role_name,
      session_role_name: target.rows[0]?.session_role_name,
      role_is_superuser: target.rows[0]?.role_is_superuser,
      role_bypass_rls: target.rows[0]?.role_bypass_rls,
      row_security: target.rows[0]?.row_security,
      transaction_read_only: target.rows[0]?.transaction_read_only,
    }
    validateIntegrityVisibilityAttestation({
      schema: INTEGRITY_REPORT_SCHEMA,
      target: { role_name: target.rows[0]?.role_name, visibility },
    })
    const constraints = await client.query(CONSTRAINT_INVENTORY_SQL, [schemas])

    const records = []
    for (const constraint of constraints.rows) {
      records.push(await measure(client, constraint, { sample, statementTimeoutMs }))
    }
    await client.query('COMMIT')

    const violating = records.filter((record) => (record.orphan_count ?? 0) > 0)
    const unmeasured = records.filter((record) => record.orphan_count === null)

    return {
      schema: INTEGRITY_REPORT_SCHEMA,
      generated_at: new Date().toISOString(),
      target: {
        database_name: target.rows[0].database_name,
        database_oid: String(target.rows[0].database_oid),
        role_name: target.rows[0].role_name,
        server_version: target.rows[0].server_version,
        server_version_num: target.rows[0].server_version_num,
        system_identifier: String(target.rows[0].system_identifier),
        schemas,
        visibility,
      },
      totals: {
        constraints_examined: records.length,
        constraints_measured: records.length - unmeasured.length,
        constraints_unmeasured: unmeasured.length,
        constraints_with_orphans: violating.length,
        total_orphan_rows: violating.reduce((sum, record) => sum + record.orphan_count, 0),
        unvalidated_constraints: records.filter((record) => !record.convalidated).length,
        enforcement_disabled_constraints: records.filter(
          (record) => record.trigger_inventory_complete !== true
        ).length,
      },
      reconciliation: reconcileCounts(records),
      constraints: records,
    }
  } finally {
    await client.end().catch(() => {})
  }
}

async function main() {
  const options = parseArguments(process.argv.slice(2))
  const report = await inventory(options)

  const { totals, reconciliation } = report
  process.stdout.write(
    `database ${report.target.database_name} as ${report.target.role_name}\n` +
      `constraints examined ${totals.constraints_examined}, measured ${totals.constraints_measured}` +
      `${totals.constraints_unmeasured > 0 ? `, UNMEASURED ${totals.constraints_unmeasured}` : ''}\n` +
      `constraints with orphans ${totals.constraints_with_orphans}, orphan rows ${totals.total_orphan_rows}\n` +
      `unvalidated ${totals.unvalidated_constraints}, enforcement disabled ${totals.enforcement_disabled_constraints}\n`
  )
  if (reconciliation.leaf_minus_root !== 0) {
    process.stdout.write(
      `\nreconciliation: ${reconciliation.distinct_leaf_tables} leaf tables vs ` +
        `${reconciliation.distinct_root_tables} root tables (difference ${reconciliation.leaf_minus_root}).\n` +
        `partition children involved: ${reconciliation.partition_children_involved.join(', ') || 'none'}\n` +
        `multiple violating leaves collapse to fewer tables in a per-root breakdown.\n`
    )
  }
  for (const record of report.constraints.filter((entry) => (entry.orphan_count ?? 0) > 0)) {
    process.stdout.write(
      `\n  ${record.child_schema}.${record.child_table}` +
        `${record.child_is_partition ? ` (partition of ${record.child_root_table})` : ''}` +
        ` ${record.constraint_name}: ${record.orphan_count} orphan(s) [${record.classification}]\n`
    )
  }

  if (options.json) {
    mkdirSync(dirname(options.json), { recursive: true, mode: 0o700 })
    writeFileSync(options.json, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 })
    process.stdout.write(`\nreport: ${options.json}\n`)
  }

  // Unknown integrity and disabled enforcement are failures, never a clean
  // operational exit merely because the current anti-join count is zero.
  process.exitCode = integrityExitCode(totals)
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/^.*\//u, ''))) {
  main().catch((error) => {
    process.stderr.write(`[db-integrity] ${error.message}\n`)
    process.exitCode = 1
  })
}
