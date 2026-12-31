#!/usr/bin/env node
// pg_restore stderr classifier, per recovery specification sections 12.3 and 13.1.
//
// The incident's restore rehearsal produced 512 stderr lines that were
// categorised by hand, and the hand-categorisation was wrong twice:
//
//   * "relation already exists x52 - benign" - the artifact contains zero
//     occurrences of "already exists". The 52 are "relation ... does not
//     exist", which is the opposite condition and is not benign in the same
//     way: it means the object was missing when a dependent statement ran.
//   * "11 foreign key failures" against a named breakdown totalling 10 - the
//     missing one was reported against a leaf partition
//     (audit_activity_y2026m05) while its statement named the partitioned
//     parent (public.audit_activity).
//
// Both mistakes have the same shape: a human reading a large log and matching
// on what they expected to see. So this classifies mechanically, extracts the
// object name from the ERROR line rather than the statement, and refuses to
// call anything benign that it could not positively identify.

import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

// Schemas owned by the Supabase platform image rather than this application.
// A collision inside one of these is expected during a logical restore into a
// freshly bootstrapped cluster; a collision in `public` is not.
const PLATFORM_SCHEMAS = new Set([
  'auth',
  'storage',
  'vault',
  'extensions',
  'graphql',
  'graphql_public',
  'realtime',
  'supabase_functions',
  'supabase_migrations',
  'pgbouncer',
  '_analytics',
  '_realtime',
  'net',
  'cron',
  'pgsodium',
  'pgsodium_masks',
])

export const CATEGORIES = Object.freeze({
  FOREIGN_KEY_VIOLATION: 'foreign-key-violation',
  RELATION_MISSING: 'relation-missing',
  RELATION_DUPLICATE: 'relation-duplicate',
  EXTENSION_MISSING: 'extension-missing',
  EXTENSION_PERMISSION: 'extension-permission-denied',
  EVENT_TRIGGER_PERMISSION: 'event-trigger-permission-denied',
  TYPE_MISSING: 'type-missing',
  PERMISSION_DENIED: 'permission-denied',
  CONSTRAINT_MISSING: 'constraint-missing',
  CONCURRENT_UPDATE: 'tuple-concurrently-updated',
  // Sections 12.3 and 13.1 require a restore to fail on role/ownership and
  // ACL/RLS outcomes specifically, not merely on "some error happened". A
  // restore that lands every row but reassigns nothing is structurally
  // complete and operationally wrong, and the generic permission-denied rule
  // below would have absorbed most of these.
  ROLE_MISSING: 'role-missing',
  OWNERSHIP_FAILURE: 'ownership-failure',
  POLICY_MISSING: 'policy-missing',
  RLS_FAILURE: 'row-level-security-failure',
  SCHEMA_MISSING: 'schema-missing',
  FUNCTION_MISSING: 'function-missing',
  EVENT_TRIGGER_MISSING: 'event-trigger-missing',
  UNCLASSIFIED: 'unclassified',
})

// Collision dispositions, specification section 13.1.
export const DISPOSITIONS = Object.freeze({
  PLATFORM_EXPECTED: 'platform-owned-expected-object',
  APPLICATION_DUPLICATE: 'application-owned-unexpected-duplicate',
  RESTORE_ORDER_DEFECT: 'restore-order-defect',
  DATA_INTEGRITY_DEFECT: 'data-integrity-defect',
  PRIVILEGE_DEFECT: 'privilege-defect',
  ROLE_DEFECT: 'role-or-ownership-defect',
  SECURITY_POLICY_DEFECT: 'acl-or-rls-defect',
  UNKNOWN: 'unknown',
})

const RULES = [
  {
    category: CATEGORIES.FOREIGN_KEY_VIOLATION,
    // Deliberately [^"]+ and not [a-z_]+ : partition children carry digits, and
    // a character-class that omits them is what lost audit_activity_y2026m05.
    pattern: /insert or update on table "([^"]+)" violates foreign key constraint "([^"]+)"/iu,
    disposition: DISPOSITIONS.DATA_INTEGRITY_DEFECT,
    capture: (match) => ({ object: match[1], constraint: match[2] }),
  },
  {
    category: CATEGORIES.RELATION_DUPLICATE,
    pattern: /relation "([^"]+)" already exists/iu,
    capture: (match) => ({ object: match[1] }),
  },
  // Ordered before RELATION_MISSING on purpose. PostgreSQL phrases the missing
  // constraint as `constraint "X" of relation "Y" does not exist`, so a
  // relation-first rule matches it and reports a missing table that is in fact
  // present. That is the same shape of mistake as the incident's "52 already
  // exists": a pattern that fires on what the reader expected to see.
  {
    category: CATEGORIES.CONSTRAINT_MISSING,
    pattern: /constraint "([^"]+)" (?:of relation "([^"]+)" )?does not exist/iu,
    disposition: DISPOSITIONS.RESTORE_ORDER_DEFECT,
    capture: (match) => ({ constraint: match[1], object: match[2] ?? null }),
  },
  {
    category: CATEGORIES.RELATION_MISSING,
    pattern: /relation "([^"]+)" does not exist/iu,
    disposition: DISPOSITIONS.RESTORE_ORDER_DEFECT,
    capture: (match) => ({ object: match[1] }),
  },
  {
    category: CATEGORIES.TYPE_MISSING,
    pattern: /type "([^"]+)" does not exist/iu,
    disposition: DISPOSITIONS.RESTORE_ORDER_DEFECT,
    capture: (match) => ({ object: match[1] }),
  },
  {
    category: CATEGORIES.EXTENSION_MISSING,
    pattern: /extension "([^"]+)" does not exist/iu,
    disposition: DISPOSITIONS.RESTORE_ORDER_DEFECT,
    capture: (match) => ({ object: match[1] }),
  },
  {
    category: CATEGORIES.EXTENSION_PERMISSION,
    pattern: /permission denied to create extension "?([^"\s]+)"?/iu,
    disposition: DISPOSITIONS.PRIVILEGE_DEFECT,
    capture: (match) => ({ object: match[1] }),
  },
  // Role and ownership. Ordered before the generic permission rule below, which
  // would otherwise swallow "must be owner of ..." as an undifferentiated
  // privilege problem.
  {
    category: CATEGORIES.ROLE_MISSING,
    pattern: /role "([^"]+)" does not exist/iu,
    disposition: DISPOSITIONS.ROLE_DEFECT,
    capture: (match) => ({ object: match[1] }),
  },
  {
    category: CATEGORIES.OWNERSHIP_FAILURE,
    pattern: /must be (?:able to SET ROLE "([^"]+)"|owner of (?:\w+ )?"?([^"\s]+)"?)/iu,
    disposition: DISPOSITIONS.ROLE_DEFECT,
    capture: (match) => ({ object: match[1] ?? match[2] ?? null }),
  },
  {
    category: CATEGORIES.POLICY_MISSING,
    pattern: /policy "([^"]+)" for table "([^"]+)" does not exist/iu,
    disposition: DISPOSITIONS.SECURITY_POLICY_DEFECT,
    capture: (match) => ({ object: match[2], constraint: match[1] }),
  },
  {
    category: CATEGORIES.RLS_FAILURE,
    pattern:
      /(?:new row violates row-level security policy|row-level security policy for table "([^"]+)")/iu,
    disposition: DISPOSITIONS.SECURITY_POLICY_DEFECT,
    capture: (match) => ({ object: match[1] ?? null }),
  },
  {
    category: CATEGORIES.SCHEMA_MISSING,
    pattern: /schema "([^"]+)" does not exist/iu,
    disposition: DISPOSITIONS.RESTORE_ORDER_DEFECT,
    capture: (match) => ({ object: match[1] }),
  },
  {
    category: CATEGORIES.FUNCTION_MISSING,
    pattern: /function ([^\s]+\([^)]*\)) does not exist/iu,
    disposition: DISPOSITIONS.RESTORE_ORDER_DEFECT,
    capture: (match) => ({ object: match[1] }),
  },
  {
    category: CATEGORIES.EVENT_TRIGGER_MISSING,
    pattern: /event trigger "([^"]+)" does not exist/iu,
    disposition: DISPOSITIONS.RESTORE_ORDER_DEFECT,
    capture: (match) => ({ object: match[1] }),
  },
  {
    category: CATEGORIES.EVENT_TRIGGER_PERMISSION,
    pattern: /permission denied to create event trigger/iu,
    disposition: DISPOSITIONS.PRIVILEGE_DEFECT,
    capture: () => ({}),
  },
  {
    category: CATEGORIES.CONCURRENT_UPDATE,
    pattern: /tuple concurrently updated/iu,
    disposition: DISPOSITIONS.UNKNOWN,
    capture: () => ({}),
  },
  {
    category: CATEGORIES.PERMISSION_DENIED,
    pattern: /permission denied (?:for|to) ([^\n]+)/iu,
    disposition: DISPOSITIONS.PRIVILEGE_DEFECT,
    capture: (match) => ({ object: match[1].trim() }),
  },
]

function schemaOf(objectName) {
  if (!objectName) return null
  const parts = String(objectName).split('.')
  return parts.length > 1 ? parts[0] : null
}

/**
 * A duplicate is only benign when the object belongs to the platform. An
 * application-owned duplicate in `public` means the restore target was not
 * clean, which changes what the restore actually proved.
 */
function dispositionForDuplicate(objectName, statementSchema) {
  const schema = schemaOf(objectName) ?? statementSchema
  if (schema && PLATFORM_SCHEMAS.has(schema)) return DISPOSITIONS.PLATFORM_EXPECTED
  return DISPOSITIONS.APPLICATION_DUPLICATE
}

/**
 * Parse a pg_restore stderr stream into classified findings.
 *
 * Each finding keeps both the object named by the ERROR and the table named by
 * the failing statement, because for partitioned tables they differ - and that
 * difference is exactly what a per-table tally loses.
 */
export function classifyRestoreStderr(text) {
  const lines = String(text).split('\n')
  const findings = []

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (!/\bERROR\b|\bwarning\b/iu.test(line)) continue

    // Look ahead for the DETAIL and the failing command, which pg_restore emits
    // on following lines.
    const window = lines.slice(index, index + 6).join('\n')
    const detail = window.match(/DETAIL:\s*(.+)/u)?.[1]?.trim() ?? null
    const command = window.match(/Command was:\s*([\s\S]*?)(?:\n\S|$)/u)?.[1]?.trim() ?? null
    const statementTable =
      command?.match(/ALTER TABLE(?:\s+ONLY)?\s+([^\s]+)/iu)?.[1]?.replace(/;$/u, '') ?? null

    let finding = null
    for (const rule of RULES) {
      const match = line.match(rule.pattern)
      if (!match) continue
      const captured = rule.capture(match)
      const disposition =
        rule.category === CATEGORIES.RELATION_DUPLICATE
          ? dispositionForDuplicate(captured.object, schemaOf(statementTable))
          : rule.disposition
      finding = {
        line_number: index + 1,
        category: rule.category,
        disposition,
        is_warning: /\bwarning\b/iu.test(line) && !/\bERROR\b/u.test(line),
        object: captured.object ?? null,
        constraint: captured.constraint ?? null,
        // The table named by the statement. For a partitioned table this is the
        // ROOT, while `object` above is the LEAF that actually holds the row.
        statement_table: statementTable,
        object_differs_from_statement_table: Boolean(
          captured.object && statementTable && !statementTable.endsWith(captured.object)
        ),
        detail,
      }
      break
    }

    if (!finding) {
      finding = {
        line_number: index + 1,
        category: CATEGORIES.UNCLASSIFIED,
        disposition: DISPOSITIONS.UNKNOWN,
        is_warning: /\bwarning\b/iu.test(line) && !/\bERROR\b/u.test(line),
        object: null,
        constraint: null,
        statement_table: statementTable,
        object_differs_from_statement_table: false,
        detail,
      }
    }
    findings.push(finding)
  }

  return findings
}

/** Roll findings up into the counts backup evidence v2 requires. */
export function summarize(findings) {
  const byCategory = {}
  const byDisposition = {}
  for (const finding of findings) {
    byCategory[finding.category] = (byCategory[finding.category] ?? 0) + 1
    byDisposition[finding.disposition] = (byDisposition[finding.disposition] ?? 0) + 1
  }

  const foreignKey = findings.filter((f) => f.category === CATEGORIES.FOREIGN_KEY_VIOLATION)
  // Both tallies, side by side. Their difference is the partition effect.
  const byErrorObject = new Set(foreignKey.map((f) => f.object).filter(Boolean))
  const byStatementTable = new Set(
    foreignKey.map((f) => f.statement_table ?? f.object).filter(Boolean)
  )

  return {
    total_findings: findings.length,
    error_count: findings.filter((f) => !f.is_warning).length,
    warning_count: findings.filter((f) => f.is_warning).length,
    constraint_failure_count: foreignKey.length,
    extension_failure_count: findings.filter(
      (f) =>
        f.category === CATEGORIES.EXTENSION_MISSING ||
        f.category === CATEGORIES.EXTENSION_PERMISSION
    ).length,
    event_trigger_failure_count: findings.filter(
      (f) =>
        f.category === CATEGORIES.EVENT_TRIGGER_PERMISSION ||
        f.category === CATEGORIES.EVENT_TRIGGER_MISSING
    ).length,
    role_failure_count: findings.filter(
      (f) => f.category === CATEGORIES.ROLE_MISSING || f.category === CATEGORIES.OWNERSHIP_FAILURE
    ).length,
    acl_or_rls_failure_count: findings.filter(
      (f) =>
        f.category === CATEGORIES.POLICY_MISSING ||
        f.category === CATEGORIES.RLS_FAILURE ||
        f.category === CATEGORIES.PERMISSION_DENIED
    ).length,
    restore_order_failure_count: findings.filter(
      (f) => f.disposition === DISPOSITIONS.RESTORE_ORDER_DEFECT
    ).length,
    missing_relation_count: findings.filter((f) => f.category === CATEGORIES.RELATION_MISSING)
      .length,
    missing_constraint_count: findings.filter((f) => f.category === CATEGORIES.CONSTRAINT_MISSING)
      .length,
    unclassified_count: findings.filter((f) => f.category === CATEGORIES.UNCLASSIFIED).length,
    by_category: byCategory,
    by_disposition: byDisposition,
    foreign_key_reconciliation: {
      violation_count: foreignKey.length,
      distinct_error_objects: byErrorObject.size,
      distinct_statement_tables: byStatementTable.size,
      // Non-zero means a per-statement-table breakdown under-counts the headline.
      leaf_minus_root: byErrorObject.size - byStatementTable.size,
      partition_children: foreignKey
        .filter((f) => f.object_differs_from_statement_table)
        .map((f) => ({
          leaf: f.object,
          statement_table: f.statement_table,
          constraint: f.constraint,
        })),
    },
    // Specification section 12.3: any unresolved error fails the evidence.
    // Only a platform-owned duplicate is ever resolved-benign.
    unresolved_count: findings.filter((f) => f.disposition !== DISPOSITIONS.PLATFORM_EXPECTED)
      .length,
  }
}

function main() {
  const path = process.argv[2]
  if (!path) {
    process.stderr.write('usage: restore-error-classify.mjs <pg_restore.err> [--json <path>]\n')
    process.exitCode = 2
    return
  }
  const findings = classifyRestoreStderr(readFileSync(path, 'utf8'))
  const summary = summarize(findings)

  process.stdout.write(
    `findings ${summary.total_findings} (errors ${summary.error_count}, warnings ${summary.warning_count})\n\n`
  )
  for (const [category, count] of Object.entries(summary.by_category).sort((a, b) => b[1] - a[1])) {
    process.stdout.write(`  ${String(count).padStart(4)}  ${category}\n`)
  }
  process.stdout.write('\ndisposition:\n')
  for (const [disposition, count] of Object.entries(summary.by_disposition).sort(
    (a, b) => b[1] - a[1]
  )) {
    process.stdout.write(`  ${String(count).padStart(4)}  ${disposition}\n`)
  }

  const reconciliation = summary.foreign_key_reconciliation
  process.stdout.write(
    `\nforeign keys: ${reconciliation.violation_count} violations across ` +
      `${reconciliation.distinct_error_objects} error objects and ` +
      `${reconciliation.distinct_statement_tables} statement tables (difference ${reconciliation.leaf_minus_root})\n`
  )
  for (const child of reconciliation.partition_children) {
    process.stdout.write(
      `  leaf ${child.leaf} reported under statement table ${child.statement_table} (${child.constraint})\n`
    )
  }
  process.stdout.write(`\nunresolved (evidence-failing): ${summary.unresolved_count}\n`)

  const jsonIndex = process.argv.indexOf('--json')
  if (jsonIndex !== -1 && process.argv[jsonIndex + 1]) {
    mkdirSync(dirname(process.argv[jsonIndex + 1]), { recursive: true, mode: 0o700 })
    writeFileSync(
      process.argv[jsonIndex + 1],
      `${JSON.stringify({ schema: 'sara.db-restore-classification.v1', summary, findings }, null, 2)}\n`,
      { mode: 0o600 }
    )
  }
  process.exitCode = summary.unresolved_count > 0 ? 1 : 0
}

if (process.argv[1]?.endsWith('restore-error-classify.mjs')) main()
