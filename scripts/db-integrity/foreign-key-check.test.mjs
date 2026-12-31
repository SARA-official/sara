import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildOrphanCountSql,
  buildOrphanSampleSql,
  classifyConstraint,
  reconcileCounts,
  shouldMeasureConstraint,
  CLASSIFICATIONS,
  CONSTRAINT_INVENTORY_SQL,
  INTEGRITY_REPORT_SCHEMA,
  INTEGRITY_VISIBILITY_ROLES,
  initializeConstraintRecord,
  integrityExitCode,
  validateIntegrityVisibilityAttestation,
} from './foreign-key-check.mjs'

function constraint(overrides = {}) {
  return {
    constraint_parent_oid: '0',
    constraint_name: 'hats_tenant_id_fkey',
    child_schema: 'public',
    child_table: 'hats',
    child_relkind: 'r',
    child_root_schema: 'public',
    child_root_table: 'hats',
    child_is_partition: false,
    child_rls_enabled: false,
    child_rls_forced: false,
    parent_schema: 'public',
    parent_table: 'tenant',
    parent_is_partition: false,
    parent_legacy_inheritance: false,
    child_columns: ['tenant_id'],
    parent_columns: ['id'],
    confmatchtype: 's',
    convalidated: true,
    required_trigger_arms: [
      'child_insert_check',
      'child_update_check',
      'parent_delete_action',
      'parent_update_action',
    ],
    present_trigger_arms: [
      'child_insert_check',
      'child_update_check',
      'parent_delete_action',
      'parent_update_action',
    ],
    missing_trigger_arms: [],
    unexpected_trigger_count: 0,
    trigger_inventory_complete: true,
    disabled_trigger_count: 0,
    total_trigger_count: 4,
    orphan_count: 0,
    ...overrides,
  }
}

test('the orphan query is an anti-join against the declared parent columns', () => {
  const sql = buildOrphanCountSql(constraint())
  assert.match(sql, /FROM "public"\."hats" AS child/u)
  assert.match(sql, /NOT EXISTS/u)
  assert.match(sql, /"public"\."tenant" AS parent/u)
  assert.match(sql, /parent\."id" = child\."tenant_id"/u)
})

test('a legacy-inheritance parent is measured with PostgreSQL FK ONLY semantics', () => {
  const legacy = constraint({ parent_legacy_inheritance: true })
  const countSql = buildOrphanCountSql(legacy)
  const sampleSql = buildOrphanSampleSql(legacy)
  assert.match(countSql, /FROM ONLY "public"\."tenant" AS parent/u)
  assert.match(sampleSql, /FROM ONLY "public"\."tenant" AS parent/u)
  assert.doesNotMatch(buildOrphanCountSql(constraint()), /FROM ONLY/u)
})

test('MATCH SIMPLE exempts a row when any referencing column is NULL', () => {
  const sql = buildOrphanCountSql(
    constraint({ confmatchtype: 's', child_columns: ['a', 'b'], parent_columns: ['x', 'y'] })
  )
  assert.match(sql, /child\."a" IS NOT NULL AND child\."b" IS NOT NULL/u)
})

test('MATCH FULL exempts a row only when all referencing columns are NULL', () => {
  const sql = buildOrphanCountSql(
    constraint({ confmatchtype: 'f', child_columns: ['a', 'b'], parent_columns: ['x', 'y'] })
  )
  assert.match(sql, /child\."a" IS NOT NULL OR child\."b" IS NOT NULL/u)
})

test('identifiers are quoted, so a partition name with digits is addressable', () => {
  const sql = buildOrphanCountSql(
    constraint({ child_table: 'audit_activity_y2026m05', child_is_partition: true })
  )
  assert.match(sql, /"public"\."audit_activity_y2026m05"/u)
})

test('the sample query is bounded and selects only key columns', () => {
  const sql = buildOrphanSampleSql(constraint(), 5)
  assert.match(sql, /LIMIT 5/u)
  assert.match(sql, /child\."tenant_id"::text/u)
  // No SELECT *: a sample must not pull payload columns out of the database.
  assert.doesNotMatch(sql, /SELECT \*/u)
})

test('partition implementation clones are not measured as independent foreign keys', () => {
  assert.equal(
    shouldMeasureConstraint(constraint({ child_relkind: 'p' })),
    false,
    'a partitioned child root would duplicate its leaf measurements'
  )
  assert.equal(
    shouldMeasureConstraint(constraint({ parent_is_partition: true })),
    false,
    'one parent leaf cannot satisfy every row referencing the partitioned parent'
  )
  assert.equal(
    shouldMeasureConstraint(
      constraint({
        child_table: 'audit_activity_y2026m05',
        child_is_partition: true,
        parent_is_partition: false,
      })
    ),
    true,
    'a child leaf targeting the logical parent remains independently measurable'
  )
})

test('the v3 constraint record preserves parent topology used by measurement', () => {
  const ordinary = initializeConstraintRecord(constraint({ constraint_oid: '123' }))
  assert.equal(ordinary.parent_is_partition, false)
  assert.ok(Object.hasOwn(ordinary, 'parent_is_partition'))
  assert.equal(ordinary.parent_legacy_inheritance, false)
  assert.ok(Object.hasOwn(ordinary, 'parent_legacy_inheritance'))

  const parentClone = initializeConstraintRecord(
    constraint({ constraint_oid: '124', parent_is_partition: true })
  )
  assert.equal(parentClone.parent_is_partition, true)
  assert.equal(shouldMeasureConstraint(parentClone), false)

  const legacyParent = initializeConstraintRecord(
    constraint({ constraint_oid: '125', parent_legacy_inheritance: true })
  )
  assert.equal(legacyParent.parent_legacy_inheritance, true)
  assert.equal(shouldMeasureConstraint(legacyParent), true)
})

test('an unmeasured constraint is never classified clean', () => {
  assert.equal(
    classifyConstraint(constraint({ orphan_count: null, measurement_error: '57014' })),
    CLASSIFICATIONS.NOT_MEASURED
  )
})

test('disabled enforcement outranks a zero orphan count', () => {
  // A constraint whose triggers are off may read as clean while not being
  // enforced at all, so enforcement state is checked first.
  assert.equal(
    classifyConstraint(
      constraint({
        orphan_count: 0,
        disabled_trigger_count: 1,
        trigger_inventory_complete: false,
      })
    ),
    CLASSIFICATIONS.ENFORCEMENT_DISABLED
  )
})

test('a missing RI trigger arm is enforcement-disabled even when no existing trigger is disabled', () => {
  assert.equal(
    classifyConstraint(
      constraint({
        orphan_count: 0,
        present_trigger_arms: [
          'child_update_check',
          'parent_delete_action',
          'parent_update_action',
        ],
        missing_trigger_arms: ['child_insert_check'],
        total_trigger_count: 3,
        disabled_trigger_count: 0,
        trigger_inventory_complete: false,
      })
    ),
    CLASSIFICATIONS.ENFORCEMENT_DISABLED
  )
})

test('disabled enforcement is a failing operational exit even with zero orphans', () => {
  assert.equal(
    integrityExitCode({
      constraints_with_orphans: 0,
      constraints_unmeasured: 0,
      enforcement_disabled_constraints: 1,
    }),
    1
  )
  assert.equal(
    integrityExitCode({
      constraints_with_orphans: 0,
      constraints_unmeasured: 0,
      enforcement_disabled_constraints: 0,
    }),
    0
  )
})

test('an unvalidated constraint is distinguished from a clean one', () => {
  assert.equal(
    classifyConstraint(constraint({ orphan_count: 0, convalidated: false })),
    CLASSIFICATIONS.UNVALIDATED_CONSTRAINT
  )
})

test('orphans on a validated, enforced constraint are real live orphans', () => {
  assert.equal(classifyConstraint(constraint({ orphan_count: 3 })), CLASSIFICATIONS.LIVE_ORPHAN)
})

test('a clean constraint classifies clean', () => {
  assert.equal(classifyConstraint(constraint()), CLASSIFICATIONS.CLEAN)
})

test('reconciliation preserves a violating leaf and its partition root', () => {
  // Five ordinary tables plus one partition child of a sixth root. The leaf
  // and root table tallies are equal, while the exact child remains named.
  const records = [
    constraint({
      child_table: 'uconnector_record_field_index',
      child_root_table: 'uconnector_record_field_index',
      orphan_count: 4,
    }),
    constraint({
      child_table: 'timeline_event',
      child_root_table: 'timeline_event',
      orphan_count: 2,
    }),
    constraint({ child_table: 'action_log', child_root_table: 'action_log', orphan_count: 2 }),
    constraint({
      child_table: 'user_preferences',
      child_root_table: 'user_preferences',
      orphan_count: 1,
    }),
    constraint({ child_table: 'hats', child_root_table: 'hats', orphan_count: 1 }),
    constraint({
      child_table: 'audit_activity_y2026m05',
      child_root_table: 'audit_activity',
      child_is_partition: true,
      orphan_count: 1,
    }),
  ]
  const reconciliation = reconcileCounts(records)
  assert.equal(reconciliation.violating_constraint_count, 6)
  assert.equal(reconciliation.distinct_leaf_tables, 6)
  assert.equal(reconciliation.distinct_root_tables, 6)
  assert.equal(reconciliation.leaf_minus_root, 0)
  assert.deepEqual(reconciliation.partition_children_involved, ['public.audit_activity_y2026m05'])
  // Total orphan rows is 11, matching the restore headline.
  assert.equal(
    records.reduce((sum, record) => sum + record.orphan_count, 0),
    11
  )
})

test('constraints without orphans are excluded from reconciliation', () => {
  const reconciliation = reconcileCounts([constraint({ orphan_count: 0 })])
  assert.equal(reconciliation.violating_constraint_count, 0)
  assert.equal(reconciliation.distinct_leaf_tables, 0)
})

// Regression: the inventory join must survive a non-partitioned table.
//
// pg_partition_root() returns NULL unless the relation is part of a partition
// tree, so `JOIN pg_class root ON root.oid = pg_partition_root(child.oid)`
// drops every ordinary table. Measured against PostgreSQL 17.6: a schema with
// one ordinary foreign key produced one row with COALESCE and zero without.
// scripts/db-integrity/prove-foreign-key-check.mjs proves this end to end; this
// pins the shape so a later edit cannot quietly reintroduce it.
test('constraint inventory resolves partition root without dropping ordinary tables', () => {
  assert.match(
    CONSTRAINT_INVENTORY_SQL,
    /COALESCE\(pg_catalog\.pg_partition_root\(child\.oid\), child\.oid\)/u
  )
  assert.doesNotMatch(
    CONSTRAINT_INVENTORY_SQL,
    /ON child_root\.oid = pg_catalog\.pg_partition_root\(child\.oid\)\s/u
  )
  assert.match(
    CONSTRAINT_INVENTORY_SQL,
    /COALESCE\(pg_catalog\.pg_partition_root\(parent\.oid\), parent\.oid\)/u
  )
  assert.match(CONSTRAINT_INVENTORY_SQL, /child\.relrowsecurity\s+AS child_rls_enabled/u)
  assert.match(CONSTRAINT_INVENTORY_SQL, /child\.relforcerowsecurity\s+AS child_rls_forced/u)
})

test('constraint inventory attests the exact required RI trigger arms, not only disabled triggers', () => {
  assert.match(CONSTRAINT_INVENTORY_SQL, /con\.conparentid::bigint/u)
  assert.match(CONSTRAINT_INVENTORY_SQL, /'child_insert_check'::text/u)
  assert.match(CONSTRAINT_INVENTORY_SQL, /'child_update_check'::text/u)
  assert.match(CONSTRAINT_INVENTORY_SQL, /'parent_delete_action'::text/u)
  assert.match(CONSTRAINT_INVENTORY_SQL, /'parent_update_action'::text/u)
  assert.match(CONSTRAINT_INVENTORY_SQL, /'RI_FKey_check_ins'::text/u)
  assert.match(CONSTRAINT_INVENTORY_SQL, /'RI_FKey_check_upd'::text/u)
  assert.match(CONSTRAINT_INVENTORY_SQL, /actual\.tgconstrrelid = CASE/u)
  assert.match(CONSTRAINT_INVENTORY_SQL, /actual\.function_schema = 'pg_catalog'/u)
  assert.match(CONSTRAINT_INVENTORY_SQL, /actual\.parent_constraint_oid = con\.conparentid/u)
  assert.match(CONSTRAINT_INVENTORY_SQL, /trigger_inventory_complete/u)
  assert.match(CONSTRAINT_INVENTORY_SQL, /WHERE match_count = 0/u)
})

function visibilityReport(overrides = {}, role = 'supabase_admin') {
  return {
    schema: INTEGRITY_REPORT_SCHEMA,
    target: {
      role_name: role,
      visibility: {
        role_name: role,
        session_role_name: role,
        role_is_superuser: true,
        role_bypass_rls: true,
        row_security: 'off',
        transaction_read_only: 'on',
        ...overrides,
      },
    },
  }
}

test('visibility attestation pins the exact reviewed direct login and fail-closed RLS mode', () => {
  assert.deepEqual(INTEGRITY_VISIBILITY_ROLES, ['supabase_admin'])
  assert.deepEqual(
    validateIntegrityVisibilityAttestation(visibilityReport()),
    visibilityReport().target.visibility
  )
  assert.throws(
    () =>
      validateIntegrityVisibilityAttestation(visibilityReport({}, 'postgres'), {
        expectedRole: 'postgres',
      }),
    /exact reviewed role/u
  )
})

test('legacy reports and missing visibility attestations fail closed', () => {
  assert.throws(
    () =>
      validateIntegrityVisibilityAttestation({
        schema: 'sara.db-integrity-foreign-keys.v1',
        target: { role_name: 'supabase_admin' },
      }),
    /must use/u
  )
  assert.throws(
    () =>
      validateIntegrityVisibilityAttestation({
        schema: INTEGRITY_REPORT_SCHEMA,
        target: { role_name: 'supabase_admin' },
      }),
    /attestation is missing/u
  )
})

test('filtered, set-role, and arbitrarily privileged inventory authorities are refused', () => {
  assert.throws(
    () => validateIntegrityVisibilityAttestation(visibilityReport({ role_bypass_rls: false })),
    /full-visibility/u
  )
  assert.throws(
    () =>
      validateIntegrityVisibilityAttestation(visibilityReport({ session_role_name: 'postgres' })),
    /directly as/u
  )
  const arbitrary = visibilityReport({
    role_name: 'arbitrary_admin',
    session_role_name: 'arbitrary_admin',
  })
  arbitrary.target.role_name = 'arbitrary_admin'
  assert.throws(() => validateIntegrityVisibilityAttestation(arbitrary), /directly as/u)
  assert.throws(
    () => validateIntegrityVisibilityAttestation(visibilityReport({ row_security: 'on' })),
    /fail-closed RLS/u
  )
})
