import test from 'node:test'
import assert from 'node:assert/strict'

import {
  classifyRestoreStderr,
  summarize,
  CATEGORIES,
  DISPOSITIONS,
} from './restore-error-classify.mjs'

// Verbatim shapes from the 2026-07-29 rehearsal artifact
// (/srv/sara/backups/infra/db_backups/forward-apply-20260729/pg_restore.err).
// Held inline because the artifact lives outside the repository and is
// scheduled for offsite handoff and local deletion.

const PARTITION_VIOLATION = `pg_restore: error: could not execute query: ERROR:  insert or update on table "audit_activity_y2026m05" violates foreign key constraint "audit_activity_tenant_id_fkey"
DETAIL:  Key (tenant_id)=(ad326419-4941-469f-af96-45c6e5623bfd) is not present in table "tenant".
Command was: ALTER TABLE public.audit_activity
    ADD CONSTRAINT audit_activity_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;`

const ORDINARY_VIOLATION = `pg_restore: error: could not execute query: ERROR:  insert or update on table "hats" violates foreign key constraint "hats_tenant_id_fkey"
DETAIL:  Key (tenant_id)=(d1d5db77-80fd-4997-9562-4f7a6f461bce) is not present in table "tenant".
Command was: ALTER TABLE public.hats
    ADD CONSTRAINT hats_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE;`

const RELATION_MISSING = `pg_restore: error: could not execute query: ERROR:  relation "public.hat_prototype_embedding" does not exist`

const RELATION_DUPLICATE_PLATFORM = `pg_restore: error: could not execute query: ERROR:  relation "auth.users" already exists`

const RELATION_DUPLICATE_APPLICATION = `pg_restore: error: could not execute query: ERROR:  relation "public.tenant" already exists`

test('a partition child violation is attributed to the leaf, not the statement table', () => {
  // This is the finding that was lost in the hand-tally: PostgreSQL names the
  // leaf partition, the ALTER TABLE names the partitioned parent.
  const [finding] = classifyRestoreStderr(PARTITION_VIOLATION)
  assert.equal(finding.category, CATEGORIES.FOREIGN_KEY_VIOLATION)
  assert.equal(finding.object, 'audit_activity_y2026m05')
  assert.equal(finding.statement_table, 'public.audit_activity')
  assert.equal(finding.object_differs_from_statement_table, true)
  assert.equal(finding.constraint, 'audit_activity_tenant_id_fkey')
  assert.equal(finding.disposition, DISPOSITIONS.DATA_INTEGRITY_DEFECT)
})

test('a digit-bearing table name survives extraction', () => {
  // A [a-z_]+ character class truncates this at "audit_activity_y", which is
  // precisely how the eleventh violation went missing.
  const [finding] = classifyRestoreStderr(PARTITION_VIOLATION)
  assert.match(finding.object, /\d/u, 'the extracted name must retain its digits')
  assert.equal(finding.object, 'audit_activity_y2026m05')
})

test('a non-partition violation reports leaf and statement table as the same table', () => {
  const [finding] = classifyRestoreStderr(ORDINARY_VIOLATION)
  assert.equal(finding.object, 'hats')
  assert.equal(finding.statement_table, 'public.hats')
  assert.equal(finding.object_differs_from_statement_table, false)
})

test('"does not exist" is never confused with "already exists"', () => {
  // The incident note recorded 52 "relation already exists ... benign".
  // The artifact contains zero of those; they are all "does not exist".
  const [missing] = classifyRestoreStderr(RELATION_MISSING)
  assert.equal(missing.category, CATEGORIES.RELATION_MISSING)
  assert.equal(missing.disposition, DISPOSITIONS.RESTORE_ORDER_DEFECT)

  const [duplicate] = classifyRestoreStderr(RELATION_DUPLICATE_PLATFORM)
  assert.equal(duplicate.category, CATEGORIES.RELATION_DUPLICATE)
  assert.notEqual(missing.category, duplicate.category)
})

test('a missing relation is a restore-order defect, not benign noise', () => {
  const [finding] = classifyRestoreStderr(RELATION_MISSING)
  assert.notEqual(finding.disposition, DISPOSITIONS.PLATFORM_EXPECTED)
  assert.equal(summarize([finding]).unresolved_count, 1)
})

test('duplicates are benign only when platform-owned', () => {
  const [platform] = classifyRestoreStderr(RELATION_DUPLICATE_PLATFORM)
  assert.equal(platform.disposition, DISPOSITIONS.PLATFORM_EXPECTED)

  const [application] = classifyRestoreStderr(RELATION_DUPLICATE_APPLICATION)
  assert.equal(application.disposition, DISPOSITIONS.APPLICATION_DUPLICATE)
  // An application duplicate means the restore target was not clean, so it
  // still fails the evidence gate.
  assert.equal(summarize([application]).unresolved_count, 1)
})

test('the foreign-key reconciliation surfaces partition children', () => {
  const findings = classifyRestoreStderr(`${PARTITION_VIOLATION}\n${ORDINARY_VIOLATION}`)
  const summary = summarize(findings)
  assert.equal(summary.constraint_failure_count, 2)
  assert.equal(summary.foreign_key_reconciliation.partition_children.length, 1)
  assert.equal(
    summary.foreign_key_reconciliation.partition_children[0].leaf,
    'audit_activity_y2026m05'
  )
  assert.equal(
    summary.foreign_key_reconciliation.partition_children[0].statement_table,
    'public.audit_activity'
  )
})

test('permission failures are separated by object kind', () => {
  const findings = classifyRestoreStderr(
    `pg_restore: error: could not execute query: ERROR:  permission denied to create extension "pg_net"
pg_restore: error: could not execute query: ERROR:  permission denied to create event trigger "issue_pg_net_access"`
  )
  const summary = summarize(findings)
  assert.equal(summary.extension_failure_count, 1)
  assert.equal(summary.event_trigger_failure_count, 1)
  for (const finding of findings) {
    assert.equal(finding.disposition, DISPOSITIONS.PRIVILEGE_DEFECT)
  }
})

test('an unrecognised error is unclassified rather than assumed benign', () => {
  const [finding] = classifyRestoreStderr(
    'pg_restore: error: could not execute query: ERROR:  something nobody anticipated'
  )
  assert.equal(finding.category, CATEGORIES.UNCLASSIFIED)
  assert.equal(finding.disposition, DISPOSITIONS.UNKNOWN)
  assert.equal(summarize([finding]).unresolved_count, 1, 'unknown must never resolve to benign')
})

test('a clean stderr produces zero unresolved findings', () => {
  assert.equal(summarize(classifyRestoreStderr('')).unresolved_count, 0)
  assert.equal(
    summarize(classifyRestoreStderr('pg_restore: processing item 1 TABLE tenant')).total_findings,
    0
  )
})

test('DETAIL is captured so an orphan key is traceable', () => {
  const [finding] = classifyRestoreStderr(PARTITION_VIOLATION)
  assert.match(finding.detail, /ad326419-4941-469f-af96-45c6e5623bfd/u)
  assert.match(finding.detail, /is not present in table "tenant"/u)
})
