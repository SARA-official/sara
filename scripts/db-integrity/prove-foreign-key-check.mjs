#!/usr/bin/env node
// End-to-end proof of the foreign-key integrity checker, specification 14.
//
//   pnpm test-db run --mode schema-v1 --timeout 900 \
//     -- node scripts/db-integrity/prove-foreign-key-check.mjs
//
// The checker's unit tests prove its SQL generation and classification. They
// cannot prove the thing that actually went wrong on 2026-07-29, which was a
// counting method meeting a real partitioned table: a restore reported eleven
// foreign-key violations while its own per-table breakdown named ten, and the
// eleventh was a leaf partition (audit_activity_y2026m05) reported under its
// partitioned parent's name.
//
// So this builds that situation deliberately, in its own schema, on the
// isolated test database, and asserts three things a unit test cannot:
//
//   1. the checker finds an orphan in an ordinary table;
//   2. it finds an orphan in a PARTITION CHILD, and names the leaf;
//   3. leaf and root reconciliation preserves the physical child without
//      double-counting the partitioned root;
//   4. internal constraints targeting individual PARENT partitions do not turn
//      a valid logical FK into one false orphan per sibling partition.
//
// It also proves the two states that must outrank an orphan count: a NOT VALID
// constraint, and a constraint whose enforcement triggers are disabled. A
// checker that reports those as clean is worse than no checker.
//
// Nothing here runs against production: the target is asserted isolated, and
// the proof schema is dropped afterwards.

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

import { CLASSIFICATIONS, inventory } from './foreign-key-check.mjs'

const require = createRequire(import.meta.url)
const { Client } = require('pg')

const PROOF_SCHEMA = 'sara_fk_proof'
const EXIT_PROOF_SCHEMA = 'sara_fk_missing_arm_exit_proof'
const LIVE_POSTGRES_PORT = '54322'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const ROOT_TRIGGER_ARMS = Object.freeze([
  'child_insert_check',
  'child_update_check',
  'parent_delete_action',
  'parent_update_action',
])
const CHILD_TRIGGER_ARMS = Object.freeze(['child_insert_check', 'child_update_check'])
const PARENT_TRIGGER_ARMS = Object.freeze(['parent_delete_action', 'parent_update_action'])

// Orphans are inserted with replication-role session semantics so the foreign
// key is not enforced at insert time. That is how a restore produces them: rows
// arrive before their parents, or without them.
const FIXTURE_SQL = `
DROP SCHEMA IF EXISTS ${PROOF_SCHEMA} CASCADE;
DROP SCHEMA IF EXISTS ${EXIT_PROOF_SCHEMA} CASCADE;
CREATE SCHEMA ${PROOF_SCHEMA};
CREATE SCHEMA ${EXIT_PROOF_SCHEMA};

CREATE TABLE ${EXIT_PROOF_SCHEMA}.parent (id UUID PRIMARY KEY);
CREATE TABLE ${EXIT_PROOF_SCHEMA}.child (
  id UUID PRIMARY KEY,
  parent_id UUID NOT NULL REFERENCES ${EXIT_PROOF_SCHEMA}.parent(id)
);
CREATE TABLE ${EXIT_PROOF_SCHEMA}.zero_trigger_child (
  id UUID PRIMARY KEY,
  parent_id UUID NOT NULL REFERENCES ${EXIT_PROOF_SCHEMA}.parent(id)
);

-- Delete exactly one internal RI arm from the isolated catalog. PostgreSQL
-- will not expose this state through normal DDL, but a damaged restore/catalog
-- can contain it. The checker must not confuse "zero disabled triggers" with
-- "all four enforcement arms exist".
SET allow_system_table_mods = on;
DELETE FROM pg_catalog.pg_trigger
WHERE oid = (
  SELECT trg.oid
  FROM pg_catalog.pg_trigger trg
  JOIN pg_catalog.pg_constraint con
    ON con.oid = trg.tgconstraint
  JOIN pg_catalog.pg_class child ON child.oid = con.conrelid
  JOIN pg_catalog.pg_namespace namespace ON namespace.oid = child.relnamespace
  JOIN pg_catalog.pg_proc proc ON proc.oid = trg.tgfoid
  WHERE namespace.nspname = '${EXIT_PROOF_SCHEMA}'
    AND child.relname = 'child'
    AND proc.proname = 'RI_FKey_check_ins'
);
SET allow_system_table_mods = off;

-- Also prove the total-zero shape. Counting only disabled triggers reports zero
-- in both damaged states, so neither may be accepted as enforced.
SET allow_system_table_mods = on;
DELETE FROM pg_catalog.pg_trigger
WHERE tgconstraint = (
  SELECT con.oid
  FROM pg_catalog.pg_constraint con
  JOIN pg_catalog.pg_class child ON child.oid = con.conrelid
  JOIN pg_catalog.pg_namespace namespace ON namespace.oid = child.relnamespace
  WHERE namespace.nspname = '${EXIT_PROOF_SCHEMA}'
    AND child.relname = 'zero_trigger_child'
    AND con.contype = 'f'
);
SET allow_system_table_mods = off;

CREATE TABLE ${PROOF_SCHEMA}.parent (
  id UUID PRIMARY KEY
);

CREATE TABLE ${PROOF_SCHEMA}.ordinary_child (
  id UUID PRIMARY KEY,
  parent_id UUID NOT NULL REFERENCES ${PROOF_SCHEMA}.parent(id)
);

-- The partitioned case. PostgreSQL attaches the enforcement constraint to each
-- leaf, so a violation is reported against the leaf while an ALTER TABLE names
-- the root. This is the exact shape of audit_activity_y2026m05.
CREATE TABLE ${PROOF_SCHEMA}.partitioned_child (
  id UUID NOT NULL,
  occurred_on DATE NOT NULL,
  parent_id UUID NOT NULL REFERENCES ${PROOF_SCHEMA}.parent(id),
  PRIMARY KEY (id, occurred_on)
) PARTITION BY RANGE (occurred_on);

CREATE TABLE ${PROOF_SCHEMA}.partitioned_child_y2026m05
  PARTITION OF ${PROOF_SCHEMA}.partitioned_child
  FOR VALUES FROM ('2026-05-01') TO ('2026-06-01');

CREATE TABLE ${PROOF_SCHEMA}.partitioned_child_y2026m06
  PARTITION OF ${PROOF_SCHEMA}.partitioned_child
  FOR VALUES FROM ('2026-06-01') TO ('2026-07-01');

-- The inverse partition shape. PostgreSQL creates internal constraints from
-- the ordinary child to each parent leaf. A child row can match exactly one
-- leaf, so measuring those catalog clones independently produces false
-- positives for every sibling partition it does not belong to.
CREATE TABLE ${PROOF_SCHEMA}.partitioned_parent (
  id UUID NOT NULL,
  occurred_on DATE NOT NULL,
  PRIMARY KEY (id, occurred_on)
) PARTITION BY RANGE (occurred_on);

CREATE TABLE ${PROOF_SCHEMA}.partitioned_parent_y2026m05
  PARTITION OF ${PROOF_SCHEMA}.partitioned_parent
  FOR VALUES FROM ('2026-05-01') TO ('2026-06-01');

CREATE TABLE ${PROOF_SCHEMA}.partitioned_parent_y2026m06
  PARTITION OF ${PROOF_SCHEMA}.partitioned_parent
  FOR VALUES FROM ('2026-06-01') TO ('2026-07-01');

CREATE TABLE ${PROOF_SCHEMA}.partition_parent_child (
  id UUID PRIMARY KEY,
  parent_id UUID NOT NULL,
  parent_occurred_on DATE NOT NULL,
  FOREIGN KEY (parent_id, parent_occurred_on)
    REFERENCES ${PROOF_SCHEMA}.partitioned_parent(id, occurred_on)
);

-- Legacy inheritance has different reference semantics from declarative
-- partitioning: a foreign key to the parent can match rows in ONLY the parent,
-- never rows that exist solely in an inheritance child. A plain SELECT from
-- the parent would include descendants and falsely certify this orphan clean.
CREATE TABLE ${PROOF_SCHEMA}.legacy_parent (
  id UUID PRIMARY KEY
);
CREATE TABLE ${PROOF_SCHEMA}.legacy_parent_descendant ()
  INHERITS (${PROOF_SCHEMA}.legacy_parent);
CREATE TABLE ${PROOF_SCHEMA}.legacy_reference (
  id UUID PRIMARY KEY,
  parent_id UUID NOT NULL REFERENCES ${PROOF_SCHEMA}.legacy_parent(id)
);
INSERT INTO ${PROOF_SCHEMA}.legacy_parent_descendant (id)
VALUES ('81818181-8181-4181-8181-818181818181');

-- A constraint that was never validated. An unvalidated constraint is a
-- promise nobody checked, so it must not read as clean even at zero orphans.
CREATE TABLE ${PROOF_SCHEMA}.unvalidated_child (
  id UUID PRIMARY KEY,
  parent_id UUID NOT NULL
);
ALTER TABLE ${PROOF_SCHEMA}.unvalidated_child
  ADD CONSTRAINT unvalidated_child_parent_fkey
  FOREIGN KEY (parent_id) REFERENCES ${PROOF_SCHEMA}.parent(id) NOT VALID;

-- A constraint whose enforcement triggers are switched off. Enforcement being
-- disabled outranks any count the checker could take.
CREATE TABLE ${PROOF_SCHEMA}.disabled_child (
  id UUID PRIMARY KEY,
  parent_id UUID NOT NULL REFERENCES ${PROOF_SCHEMA}.parent(id)
);
ALTER TABLE ${PROOF_SCHEMA}.disabled_child DISABLE TRIGGER ALL;

-- A clean table, so a checker that simply reports everything as broken fails.
CREATE TABLE ${PROOF_SCHEMA}.clean_child (
  id UUID PRIMARY KEY,
  parent_id UUID NOT NULL REFERENCES ${PROOF_SCHEMA}.parent(id)
);

-- A real orphan hidden from a deliberately restricted role by forced RLS.
-- The approved administration authority must see it, while the restricted
-- role must be unable to manufacture a clean integrity report.
CREATE TABLE ${PROOF_SCHEMA}.hidden_child (
  id UUID PRIMARY KEY,
  parent_id UUID NOT NULL REFERENCES ${PROOF_SCHEMA}.parent(id)
);
ALTER TABLE ${PROOF_SCHEMA}.hidden_child ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${PROOF_SCHEMA}.hidden_child FORCE ROW LEVEL SECURITY;
CREATE POLICY hidden_child_none ON ${PROOF_SCHEMA}.hidden_child
  FOR SELECT TO PUBLIC USING (false);

INSERT INTO ${PROOF_SCHEMA}.parent (id)
VALUES ('11111111-1111-4111-8111-111111111111');

INSERT INTO ${PROOF_SCHEMA}.clean_child (id, parent_id)
VALUES ('22222222-2222-4222-8222-222222222222', '11111111-1111-4111-8111-111111111111');

INSERT INTO ${PROOF_SCHEMA}.partitioned_parent (id, occurred_on)
VALUES ('88888888-8888-4888-8888-888888888888', '2026-05-10');

INSERT INTO ${PROOF_SCHEMA}.partition_parent_child (id, parent_id, parent_occurred_on)
VALUES (
  '89898989-8989-4989-8989-898989898989',
  '88888888-8888-4888-8888-888888888888',
  '2026-05-10'
);

SET session_replication_role = 'replica';

INSERT INTO ${PROOF_SCHEMA}.ordinary_child (id, parent_id)
VALUES ('33333333-3333-4333-8333-333333333333', '99999999-9999-4999-8999-999999999999');

-- Two orphans, both inside the SAME leaf partition, so that a naive per-row
-- headline and a per-constraint headline differ too.
INSERT INTO ${PROOF_SCHEMA}.partitioned_child (id, occurred_on, parent_id)
VALUES
  ('44444444-4444-4444-8444-444444444444', '2026-05-10', '99999999-9999-4999-8999-999999999999'),
  ('55555555-5555-4555-8555-555555555555', '2026-05-20', '99999999-9999-4999-8999-999999999999');

INSERT INTO ${PROOF_SCHEMA}.unvalidated_child (id, parent_id)
VALUES ('66666666-6666-4666-8666-666666666666', '99999999-9999-4999-8999-999999999999');

INSERT INTO ${PROOF_SCHEMA}.disabled_child (id, parent_id)
VALUES ('77777777-7777-4777-8777-777777777777', '99999999-9999-4999-8999-999999999999');

INSERT INTO ${PROOF_SCHEMA}.hidden_child (id, parent_id)
VALUES ('79797979-7979-4979-8979-797979797979', '99999999-9999-4999-8999-999999999999');

INSERT INTO ${PROOF_SCHEMA}.legacy_reference (id, parent_id)
VALUES ('82828282-8282-4282-8282-828282828282', '81818181-8181-4181-8181-818181818181');

RESET session_replication_role;
`

function assertIsolated(url) {
  const parsed = new URL(url)
  const hostname = parsed.hostname.replace(/^\[|\]$/gu, '')
  if (!LOOPBACK_HOSTS.has(hostname)) throw new Error('refusing a non-loopback target')
  if ((parsed.port || '5432') === LIVE_POSTGRES_PORT) {
    throw new Error(`refusing the live PostgreSQL port ${LIVE_POSTGRES_PORT}`)
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\//u, ''))
  if (!/^sara_test_/u.test(database)) {
    throw new Error(`refusing a database name that is not visibly isolated: ${database}`)
  }
  return database
}

function quoteIdentifier(identifier) {
  return `"${String(identifier).replaceAll('"', '""')}"`
}

/** Strip everything that could carry data out of a report meant for CI. */
export function sanitizeReport(report) {
  return {
    ...report,
    target: {
      database_name: report.target.database_name,
      role_name: report.target.role_name,
      server_version: report.target.server_version,
      schemas: report.target.schemas,
      visibility: report.target.visibility,
      // system_identifier deliberately dropped: it identifies a cluster.
    },
    constraints: report.constraints.map((record) => {
      const { orphan_sample: _orphanSample, ...rest } = record
      return { ...rest, orphan_sample_withheld: true }
    }),
  }
}

async function main() {
  const url =
    process.env.SARA_TEST_ADMIN_DATABASE_URL ??
    process.env.SARA_INTEGRITY_DATABASE_URL ??
    process.env.TEST_DATABASE_URL ??
    ''
  if (!url) throw new Error('SARA_TEST_ADMIN_DATABASE_URL is required')
  assertIsolated(url)

  const checks = []
  const pass = (id, detail) => {
    checks.push({ id, detail })
    process.stdout.write(`PASS ${id.padEnd(44)} ${detail}\n`)
  }

  const setup = new Client({ connectionString: url, application_name: 'sara-fk-proof-setup' })
  const limitedRole = `sara_fk_limited_${randomUUID().replaceAll('-', '')}`
  const limitedPassword = randomUUID()
  const limitedUrl = new URL(url)
  limitedUrl.username = limitedRole
  limitedUrl.password = limitedPassword
  await setup.connect()
  try {
    await setup.query(FIXTURE_SQL)
    await setup.query(
      `CREATE ROLE ${quoteIdentifier(limitedRole)}
         LOGIN PASSWORD '${limitedPassword}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`
    )
    await setup.query(`GRANT USAGE ON SCHEMA ${PROOF_SCHEMA} TO ${quoteIdentifier(limitedRole)}`)
    await setup.query(
      `GRANT SELECT ON ALL TABLES IN SCHEMA ${PROOF_SCHEMA} TO ${quoteIdentifier(limitedRole)}`
    )
  } finally {
    await setup.end().catch(() => {})
  }

  try {
    const report = await inventory({
      url,
      schemas: [PROOF_SCHEMA],
      sample: true,
      statementTimeoutMs: 60_000,
    })

    // Indexed by table, never by constraint name: a partitioned table and every
    // one of its leaves carry the SAME constraint name, so a name-keyed map
    // silently keeps one row and discards the rest. That is the same collapsing
    // mistake as the incident's per-table tally, one layer up.
    const byTable = (table) => report.constraints.filter((record) => record.child_table === table)
    const oneFor = (table) => {
      const found = byTable(table)
      assert.equal(
        found.length,
        1,
        `expected exactly one constraint on ${table}, got ${found.length}`
      )
      return found[0]
    }

    // 1. Ordinary orphan.
    const ordinary = oneFor('ordinary_child')
    assert.ok(ordinary, 'the checker did not examine ordinary_child')
    assert.equal(ordinary.orphan_count, 1)
    assert.equal(ordinary.classification, CLASSIFICATIONS.LIVE_ORPHAN)
    assert.equal(ordinary.child_is_partition, false)
    assert.equal(ordinary.parent_is_partition, false)
    assert.equal(ordinary.constraint_parent_oid, '0')
    assert.deepEqual(ordinary.required_trigger_arms, ROOT_TRIGGER_ARMS)
    assert.deepEqual(ordinary.present_trigger_arms, ROOT_TRIGGER_ARMS)
    assert.deepEqual(ordinary.missing_trigger_arms, [])
    assert.equal(ordinary.unexpected_trigger_count, 0)
    assert.equal(ordinary.trigger_inventory_complete, true)
    assert.equal(ordinary.total_trigger_count, 4)
    pass('ordinary-orphan-detected', `${ordinary.child_table} ${ordinary.orphan_count} orphan`)

    // 2. Partition child orphan, named by LEAF and resolved to ROOT.
    const leaf = oneFor('partitioned_child_y2026m05')
    assert.ok(leaf, 'the checker did not examine the leaf partition')
    assert.equal(leaf.child_is_partition, true)
    assert.equal(leaf.parent_is_partition, false)
    assert.equal(leaf.child_root_table, 'partitioned_child')
    assert.equal(leaf.orphan_count, 2)
    assert.equal(leaf.classification, CLASSIFICATIONS.LIVE_ORPHAN)
    assert.equal(leaf.orphan_sample.length, 2)
    assert.notEqual(leaf.constraint_parent_oid, '0')
    assert.deepEqual(leaf.required_trigger_arms, CHILD_TRIGGER_ARMS)
    assert.deepEqual(leaf.present_trigger_arms, CHILD_TRIGGER_ARMS)
    assert.deepEqual(leaf.missing_trigger_arms, [])
    assert.equal(leaf.unexpected_trigger_count, 0)
    assert.equal(leaf.trigger_inventory_complete, true)
    assert.equal(leaf.total_trigger_count, 2)
    pass(
      'partition-child-orphan-detected',
      `${leaf.child_table} (of ${leaf.child_root_table}) ${leaf.orphan_count} orphans`
    )

    // The empty sibling partition must be measured and clean, not skipped.
    const emptyLeaf = oneFor('partitioned_child_y2026m06')
    assert.ok(emptyLeaf, 'the checker skipped the empty partition')
    assert.equal(emptyLeaf.orphan_count, 0)
    assert.equal(emptyLeaf.classification, CLASSIFICATIONS.CLEAN)
    pass('empty-partition-measured-not-skipped', 'partitioned_child_y2026m06 measured, 0 orphans')

    // 3. The reconciliation names the physical leaf without also reporting the
    // partitioned root as another violation.
    const reconciliation = report.reconciliation
    assert.equal(reconciliation.leaf_minus_root, 0)
    assert.ok(
      reconciliation.partition_children_involved.includes(
        `${PROOF_SCHEMA}.partitioned_child_y2026m05`
      ),
      'the partition child was not named in the reconciliation'
    )
    pass(
      'partition-leaf-root-reconciled',
      `${PROOF_SCHEMA}.partitioned_child_y2026m05 mapped once to partitioned_child`
    )

    // 4. Unvalidated constraint outranks a zero count.
    const unvalidated = oneFor('unvalidated_child')
    assert.ok(unvalidated, 'the checker did not examine the NOT VALID constraint')
    assert.equal(unvalidated.convalidated, false)
    assert.equal(unvalidated.classification, CLASSIFICATIONS.UNVALIDATED_CONSTRAINT)
    pass('unvalidated-constraint-classified', `${unvalidated.constraint_name} not validated`)

    // 5. Disabled enforcement outranks everything.
    const disabled = oneFor('disabled_child')
    assert.ok(disabled, 'the checker did not examine the disabled-trigger table')
    assert.ok(disabled.disabled_trigger_count > 0)
    assert.equal(disabled.trigger_inventory_complete, false)
    assert.equal(disabled.classification, CLASSIFICATIONS.ENFORCEMENT_DISABLED)
    pass(
      'disabled-enforcement-outranks-count',
      `${disabled.child_table} ${disabled.disabled_trigger_count} disabled trigger(s)`
    )

    const missingReport = await inventory({
      url,
      schemas: [EXIT_PROOF_SCHEMA],
      sample: false,
      statementTimeoutMs: 60_000,
    })
    assert.equal(missingReport.constraints.length, 2)
    const missing = missingReport.constraints.find((record) => record.child_table === 'child')
    assert.ok(missing)
    assert.equal(missing.orphan_count, 0)
    assert.equal(missing.disabled_trigger_count, 0)
    assert.equal(missing.total_trigger_count, 3)
    assert.deepEqual(missing.required_trigger_arms, ROOT_TRIGGER_ARMS)
    assert.deepEqual(missing.present_trigger_arms, [
      'child_update_check',
      'parent_delete_action',
      'parent_update_action',
    ])
    assert.deepEqual(missing.missing_trigger_arms, ['child_insert_check'])
    assert.equal(missing.unexpected_trigger_count, 0)
    assert.equal(missing.trigger_inventory_complete, false)
    assert.equal(missing.classification, CLASSIFICATIONS.ENFORCEMENT_DISABLED)
    const zero = missingReport.constraints.find(
      (record) => record.child_table === 'zero_trigger_child'
    )
    assert.ok(zero)
    assert.equal(zero.orphan_count, 0)
    assert.equal(zero.disabled_trigger_count, 0)
    assert.equal(zero.total_trigger_count, 0)
    assert.deepEqual(zero.required_trigger_arms, ROOT_TRIGGER_ARMS)
    assert.deepEqual(zero.present_trigger_arms, [])
    assert.deepEqual(zero.missing_trigger_arms, ROOT_TRIGGER_ARMS)
    assert.equal(zero.unexpected_trigger_count, 0)
    assert.equal(zero.trigger_inventory_complete, false)
    assert.equal(zero.classification, CLASSIFICATIONS.ENFORCEMENT_DISABLED)
    assert.equal(missingReport.totals.constraints_with_orphans, 0)
    assert.equal(missingReport.totals.enforcement_disabled_constraints, 2)
    pass(
      'missing-trigger-arm-fails-closed',
      'one absent arm and a zero-trigger constraint both classified as disabled enforcement'
    )

    const cli = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('./foreign-key-check.mjs', import.meta.url)),
        '--url',
        url,
        '--schema',
        EXIT_PROOF_SCHEMA,
        '--no-sample',
      ],
      { encoding: 'utf8' }
    )
    assert.equal(cli.status, 1, `missing-trigger-arm CLI unexpectedly passed: ${cli.stderr}`)
    assert.match(cli.stdout, /constraints with orphans 0, orphan rows 0/u)
    assert.match(cli.stdout, /enforcement disabled 2/u)
    pass(
      'missing-trigger-arm-cli-fails',
      'zero-orphan inventory exited nonzero for one missing arm and total-zero enforcement'
    )

    // 6. A clean table stays clean.
    const clean = oneFor('clean_child')
    assert.ok(clean, 'the checker did not examine clean_child')
    assert.equal(clean.orphan_count, 0)
    assert.equal(clean.classification, CLASSIFICATIONS.CLEAN)
    pass('clean-table-stays-clean', 'clean_child 0 orphans')

    // 7. Forced RLS can make the orphan table look empty to an ordinary
    // reader. The checker must reject that authority rather than certifying
    // the filtered zero.
    const limited = new Client({
      connectionString: limitedUrl.toString(),
      application_name: 'sara-fk-proof-limited',
    })
    await limited.connect()
    try {
      const filtered = await limited.query(
        `SELECT count(*)::int AS count FROM ${PROOF_SCHEMA}.hidden_child`
      )
      assert.equal(filtered.rows[0].count, 0)
    } finally {
      await limited.end().catch(() => {})
    }
    await assert.rejects(
      () =>
        inventory({
          url: limitedUrl.toString(),
          schemas: [PROOF_SCHEMA],
          sample: false,
          statementTimeoutMs: 60_000,
        }),
      /exact reviewed role/u
    )
    const hidden = oneFor('hidden_child')
    assert.equal(hidden.orphan_count, 1)
    assert.equal(hidden.child_rls_enabled, true)
    assert.equal(hidden.child_rls_forced, true)
    pass(
      'forced-rls-hidden-orphan-fails-closed',
      'filtered role refused; approved role found orphan'
    )

    // 8. Parent-partition implementation clones cannot become false findings.
    const partitionParentConstraints = byTable('partition_parent_child')
    assert.ok(
      partitionParentConstraints.length > 1,
      'fixture did not expose PostgreSQL parent-partition constraint clones'
    )
    assert.ok(
      partitionParentConstraints.every(
        (record) => record.orphan_count === 0 && record.classification === CLASSIFICATIONS.CLEAN
      ),
      'a valid logical FK was misclassified against an individual parent partition'
    )
    const logicalParentConstraint = partitionParentConstraints.find(
      (record) => record.constraint_parent_oid === '0'
    )
    assert.ok(logicalParentConstraint, 'logical parent-partition constraint was not inventoried')
    assert.equal(logicalParentConstraint.parent_is_partition, false)
    assert.deepEqual(logicalParentConstraint.required_trigger_arms, ROOT_TRIGGER_ARMS)
    assert.deepEqual(logicalParentConstraint.present_trigger_arms, ROOT_TRIGGER_ARMS)
    assert.equal(logicalParentConstraint.trigger_inventory_complete, true)
    const parentLeafConstraints = partitionParentConstraints.filter(
      (record) => record.constraint_parent_oid !== '0'
    )
    assert.ok(parentLeafConstraints.length > 0)
    assert.ok(
      parentLeafConstraints.every(
        (record) =>
          JSON.stringify(record.required_trigger_arms) === JSON.stringify(PARENT_TRIGGER_ARMS) &&
          JSON.stringify(record.present_trigger_arms) === JSON.stringify(PARENT_TRIGGER_ARMS) &&
          record.missing_trigger_arms.length === 0 &&
          record.unexpected_trigger_count === 0 &&
          record.trigger_inventory_complete === true &&
          record.total_trigger_count === 2 &&
          record.parent_is_partition === true
      ),
      'parent-partition implementation clones did not expose their exact two action arms'
    )
    pass(
      'parent-partition-clones-suppressed',
      `${partitionParentConstraints.length} catalog constraints, 0 logical orphans`
    )

    // 9. A row present only in a legacy inheritance child does not satisfy an
    // FK to the inheritance parent.
    const legacy = oneFor('legacy_reference')
    assert.equal(legacy.parent_legacy_inheritance, true)
    assert.equal(legacy.orphan_count, 1)
    assert.equal(legacy.classification, CLASSIFICATIONS.LIVE_ORPHAN)
    pass('legacy-inheritance-parent-only', 'descendant-only key remains an exact orphan')

    // 10. Nothing unmeasured. An unknown is not a pass.
    assert.equal(report.totals.constraints_unmeasured, 0)
    pass('no-unmeasured-constraint', `${report.totals.constraints_examined} constraints examined`)

    // 11. The sanitized report carries no orphan keys.
    const sanitized = sanitizeReport(report)
    const serialized = JSON.stringify(sanitized)
    assert.ok(!serialized.includes('99999999-9999-4999-8999-999999999999'))
    assert.ok(!serialized.includes('system_identifier'))
    pass('sanitized-report-withholds-keys', 'no orphan key or cluster identifier in evidence')

    process.stdout.write(
      `\n${JSON.stringify({ schema: 'sara.db-integrity-foreign-keys-proof.v1', passed: true, checks, reconciliation }, null, 2)}\n`
    )
  } finally {
    const teardown = new Client({
      connectionString: url,
      application_name: 'sara-fk-proof-teardown',
    })
    await teardown.connect()
    await teardown.query(`DROP SCHEMA IF EXISTS ${PROOF_SCHEMA} CASCADE`).catch(() => {})
    await teardown.query(`DROP SCHEMA IF EXISTS ${EXIT_PROOF_SCHEMA} CASCADE`).catch(() => {})
    await teardown.query(`DROP ROLE IF EXISTS ${quoteIdentifier(limitedRole)}`).catch(() => {})
    await teardown.end().catch(() => {})
  }
}

main().catch((error) => {
  process.stderr.write(`[db-integrity-proof] FAILED: ${error.message}\n`)
  process.exitCode = 1
})
