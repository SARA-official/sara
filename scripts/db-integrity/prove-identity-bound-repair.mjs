#!/usr/bin/env node
// Isolated, destructive proof for the identity-bound FK repair boundary.
//
// Run only through:
//   pnpm test-db run --mode schema-v1 --timeout 1200 -- \
//     node scripts/db-integrity/prove-identity-bound-repair.mjs

import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

import {
  IDENTITY_REPAIR_IMPLEMENTATION_MODULE_PATH,
  IDENTITY_REPAIR_SCHEMA,
  IDENTITY_REPAIR_SNAPSHOT_FORMAT,
  canonicalIdentityRepairEvidenceFile,
  canonicalIdentityRepairEvidencePathForIsolatedTest,
  executeIdentityBoundRepairForIsolatedTest,
  measureIdentityRepairMutationSurface,
  reconcileIdentityBoundRepairForIsolatedTest,
  repairRowIdentitySha256,
  restoreIdentityBoundSnapshotForIsolatedTest,
} from './identity-bound-repair.mjs'

const require = createRequire(import.meta.url)
const { Client } = require('pg')

const PROOF_SCHEMA = 'sara_identity_repair_proof'
const LIVE_POSTGRES_PORT = '54322'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const proofEvidencePaths = new Set()
let proofTargetUrl = ''
let proofFenceRegistryRoot = ''
const ISOLATED_TEST_IMPLEMENTATION = Object.freeze({
  git_commit_sha: '1'.repeat(40),
  module_path: IDENTITY_REPAIR_IMPLEMENTATION_MODULE_PATH,
  module_sha256: '2'.repeat(64),
})

const FIXTURE_SQL = `
DROP SCHEMA IF EXISTS ${PROOF_SCHEMA} CASCADE;
CREATE SCHEMA ${PROOF_SCHEMA};

CREATE TABLE ${PROOF_SCHEMA}.parent (
  id UUID PRIMARY KEY
);
CREATE TABLE ${PROOF_SCHEMA}.tenant (
  id UUID PRIMARY KEY
);

CREATE TABLE ${PROOF_SCHEMA}.partitioned_child (
  id UUID NOT NULL,
  occurred_on DATE NOT NULL,
  parent_id UUID NOT NULL,
  tenant_id UUID NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (id, occurred_on),
  CONSTRAINT partitioned_child_parent_fkey
    FOREIGN KEY (parent_id) REFERENCES ${PROOF_SCHEMA}.parent(id),
  CONSTRAINT partitioned_child_tenant_fkey
    FOREIGN KEY (tenant_id) REFERENCES ${PROOF_SCHEMA}.tenant(id)
) PARTITION BY RANGE (occurred_on);

CREATE TABLE ${PROOF_SCHEMA}.partitioned_child_y2026m05
  PARTITION OF ${PROOF_SCHEMA}.partitioned_child
  FOR VALUES FROM ('2026-05-01') TO ('2026-06-01');
CREATE TABLE ${PROOF_SCHEMA}.partitioned_child_y2026m06
  PARTITION OF ${PROOF_SCHEMA}.partitioned_child
  FOR VALUES FROM ('2026-06-01') TO ('2026-07-01');

CREATE TABLE ${PROOF_SCHEMA}.ordinary_child (
  id UUID PRIMARY KEY,
  parent_id UUID NOT NULL,
  payload TEXT NOT NULL,
  CONSTRAINT ordinary_child_parent_fkey
    FOREIGN KEY (parent_id) REFERENCES ${PROOF_SCHEMA}.parent(id)
);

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
  payload TEXT NOT NULL,
  FOREIGN KEY (parent_id, parent_occurred_on)
    REFERENCES ${PROOF_SCHEMA}.partitioned_parent(id, occurred_on)
);
INSERT INTO ${PROOF_SCHEMA}.partitioned_parent (id, occurred_on)
VALUES ('70000000-0000-4000-8000-000000000001', '2026-05-10');
INSERT INTO ${PROOF_SCHEMA}.partition_parent_child
  (id, parent_id, parent_occurred_on, payload)
VALUES (
  '71000000-0000-4000-8000-000000000001',
  '70000000-0000-4000-8000-000000000001',
  '2026-05-10',
  'valid-through-may-parent'
);

SET session_replication_role = 'replica';
INSERT INTO ${PROOF_SCHEMA}.partitioned_child
  (id, occurred_on, parent_id, tenant_id, payload)
VALUES
  ('10000000-0000-4000-8000-000000000001', '2026-05-10',
   '90000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000001',
   'reviewed-may'),
  ('10000000-0000-4000-8000-000000000002', '2026-06-10',
   '90000000-0000-4000-8000-000000000002', '80000000-0000-4000-8000-000000000002',
   'unreviewed-sibling');

INSERT INTO ${PROOF_SCHEMA}.ordinary_child (id, parent_id, payload)
VALUES
  ('20000000-0000-4000-8000-000000000001', '90000000-0000-4000-8000-000000000011',
   'same-count-original'),
  ('20000000-0000-4000-8000-000000000002', '90000000-0000-4000-8000-000000000012',
   'digest-original'),
  ('20000000-0000-4000-8000-000000000003', '90000000-0000-4000-8000-000000000013',
   'concurrency-original'),
  ('20000000-0000-4000-8000-000000000004', '90000000-0000-4000-8000-000000000014',
   'checksum-original'),
  ('20000000-0000-4000-8000-000000000005', '90000000-0000-4000-8000-000000000015',
   'rollback-one'),
  ('20000000-0000-4000-8000-000000000006', '90000000-0000-4000-8000-000000000016',
   'rollback-two'),
  ('20000000-0000-4000-8000-000000000007', '90000000-0000-4000-8000-000000000017',
   'parent-wins'),
  ('20000000-0000-4000-8000-000000000008', '90000000-0000-4000-8000-000000000018',
   'commit-ack-loss'),
  ('20000000-0000-4000-8000-000000000009', '90000000-0000-4000-8000-000000000019',
   'commit-not-sent'),
  ('20000000-0000-4000-8000-000000000010', '90000000-0000-4000-8000-000000000020',
   'restore-commit-ack-loss'),
  ('20000000-0000-4000-8000-000000000011', '90000000-0000-4000-8000-000000000021',
   'restore-commit-not-sent'),
  ('20000000-0000-4000-8000-000000000012', '90000000-0000-4000-8000-000000000022',
   'reconcile-blocked-commit'),
  ('20000000-0000-4000-8000-000000000013', '90000000-0000-4000-8000-000000000023',
   'reconcile-blocked-rollback'),
  ('20000000-0000-4000-8000-000000000014', '90000000-0000-4000-8000-000000000024',
   'cascade-refusal'),
  ('20000000-0000-4000-8000-000000000015', '90000000-0000-4000-8000-000000000025',
   'set-null-refusal'),
  ('20000000-0000-4000-8000-000000000016', '90000000-0000-4000-8000-000000000026',
   'set-default-refusal'),
  ('20000000-0000-4000-8000-000000000017', '90000000-0000-4000-8000-000000000027',
   'before-delete-trigger-refusal'),
  ('20000000-0000-4000-8000-000000000018', '90000000-0000-4000-8000-000000000028',
   'after-delete-trigger-refusal'),
  ('20000000-0000-4000-8000-000000000019', '90000000-0000-4000-8000-000000000029',
   'delete-rule-refusal'),
  ('20000000-0000-4000-8000-000000000020', '90000000-0000-4000-8000-000000000030',
   'insert-trigger-refusal'),
  ('20000000-0000-4000-8000-000000000021', '90000000-0000-4000-8000-000000000031',
   'insert-rule-refusal');
RESET session_replication_role;
`

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function quoteIdentifier(identifier) {
  return `"${String(identifier).replaceAll('"', '""')}"`
}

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
}

async function targetContract(client) {
  const result = await client.query(`
SELECT (SELECT system_identifier FROM pg_catalog.pg_control_system()) AS system_identifier,
       (SELECT oid::text FROM pg_catalog.pg_database WHERE datname = current_database()) AS database_oid,
       current_database() AS database_name,
       current_setting('server_version_num') AS server_version_num,
       current_user AS role_name
`)
  return {
    system_identifier: String(result.rows[0].system_identifier),
    database_oid: String(result.rows[0].database_oid),
    database_name: result.rows[0].database_name,
    server_version_num: result.rows[0].server_version_num,
    role_name: result.rows[0].role_name,
  }
}

async function relationContract(client, table) {
  const result = await client.query(
    `
SELECT leaf.oid::text AS leaf_oid,
       COALESCE(pg_catalog.pg_partition_root(leaf.oid), leaf.oid)::oid::text AS root_oid,
       root.relname AS root_table,
       (
         SELECT pg_catalog.jsonb_agg(
           pg_catalog.jsonb_build_object(
             'column', attribute.attname::text,
             'type_oid', attribute.atttypid::text
           )
           ORDER BY position.ordinality
         )
         FROM pg_catalog.pg_index idx
         JOIN LATERAL unnest(idx.indkey)
           WITH ORDINALITY AS position(attnum, ordinality) ON TRUE
         JOIN pg_catalog.pg_attribute attribute
           ON attribute.attrelid = idx.indrelid AND attribute.attnum = position.attnum
         WHERE idx.indrelid = leaf.oid AND idx.indisprimary AND idx.indisvalid
       ) AS primary_key
FROM pg_catalog.pg_class leaf
JOIN pg_catalog.pg_namespace namespace ON namespace.oid = leaf.relnamespace
JOIN pg_catalog.pg_class root
  ON root.oid = COALESCE(pg_catalog.pg_partition_root(leaf.oid), leaf.oid)
WHERE namespace.nspname = $1 AND leaf.relname = $2
`,
    [PROOF_SCHEMA, table]
  )
  assert.equal(result.rows.length, 1)
  return result.rows[0]
}

async function findingContracts(client, leafOid) {
  const result = await client.query(
    `
SELECT con.oid::text AS constraint_oid,
       con.conname AS constraint_name,
       con.conrelid::text AS child_table_oid,
       con.confrelid::text AS parent_oid,
       parent_namespace.nspname AS parent_schema,
       parent.relname AS parent_table,
       parent_root.oid::text AS parent_root_oid,
       parent_root_namespace.nspname AS parent_root_schema,
       parent_root.relname AS parent_root_table,
       (parent.relkind = 'r' AND parent.relhassubclass) AS parent_legacy_inheritance,
       con.confmatchtype,
       (
         SELECT pg_catalog.array_agg(attribute.attname::text ORDER BY position.ordinality)
         FROM unnest(con.conkey)
           WITH ORDINALITY AS position(attnum, ordinality)
         JOIN pg_catalog.pg_attribute attribute
           ON attribute.attrelid = con.conrelid AND attribute.attnum = position.attnum
       ) AS child_columns,
       (
         SELECT pg_catalog.array_agg(attribute.attname::text ORDER BY position.ordinality)
         FROM unnest(con.confkey)
           WITH ORDINALITY AS position(attnum, ordinality)
         JOIN pg_catalog.pg_attribute attribute
           ON attribute.attrelid = con.confrelid AND attribute.attnum = position.attnum
       ) AS parent_columns
FROM pg_catalog.pg_constraint con
JOIN pg_catalog.pg_class parent ON parent.oid = con.confrelid
JOIN pg_catalog.pg_namespace parent_namespace ON parent_namespace.oid = parent.relnamespace
JOIN pg_catalog.pg_class parent_root
  ON parent_root.oid = COALESCE(pg_catalog.pg_partition_root(parent.oid), parent.oid)
JOIN pg_catalog.pg_namespace parent_root_namespace
  ON parent_root_namespace.oid = parent_root.relnamespace
WHERE con.conrelid = $1::oid AND con.contype = 'f'
ORDER BY con.oid
`,
    [leafOid]
  )
  return result.rows.map((row) => ({
    id: `finding-${row.constraint_oid}`,
    constraint_oid: row.constraint_oid,
    constraint_name: row.constraint_name,
    child_table_oid: row.child_table_oid,
    parent_legacy_inheritance: row.parent_legacy_inheritance,
    parent: {
      schema: row.parent_schema,
      table: row.parent_table,
      oid: row.parent_oid,
      root: {
        schema: row.parent_root_schema,
        table: row.parent_root_table,
        oid: row.parent_root_oid,
      },
    },
    child_columns: row.child_columns,
    parent_columns: row.parent_columns,
    confmatchtype: row.confmatchtype,
  }))
}

async function createBundle({ client, directory, label, table, keys }) {
  const relation = await relationContract(client, table)
  const findings = await findingContracts(client, relation.leaf_oid)
  assert.ok(findings.length > 0)
  const rows = []
  const snapshotRecords = []
  for (const keyValues of keys) {
    const primaryKey = relation.primary_key.map((key) => {
      const value = keyValues[key.column]
      assert.notEqual(value, undefined)
      return { ...key, value_text: String(value) }
    })
    const conditions = primaryKey
      .map((key, index) => `candidate.${quoteIdentifier(key.column)}::text = $${index + 1}`)
      .join(' AND ')
    const selected = await client.query(
      `
SELECT candidate.tableoid::text AS leaf_oid,
       COALESCE(pg_catalog.pg_partition_root(candidate.tableoid), candidate.tableoid)::oid::text AS root_oid,
       pg_catalog.row_to_json(candidate)::text AS row_json
FROM ONLY ${PROOF_SCHEMA}.${quoteIdentifier(table)} candidate
WHERE ${conditions}
`,
      primaryKey.map((key) => key.value_text)
    )
    assert.equal(selected.rows.length, 1)
    const row = {
      identity_sha256: '',
      leaf: { schema: PROOF_SCHEMA, table, oid: selected.rows[0].leaf_oid },
      root: { schema: PROOF_SCHEMA, table: relation.root_table, oid: selected.rows[0].root_oid },
      primary_key: primaryKey,
      row_sha256: sha256(selected.rows[0].row_json),
      snapshot_file: `${label}.ndjson`,
      snapshot_line: rows.length + 1,
      finding_ids: findings.map((finding) => finding.id).sort(),
    }
    row.identity_sha256 = repairRowIdentitySha256(row)
    rows.push(row)
    snapshotRecords.push({
      identity_sha256: row.identity_sha256,
      row_sha256: row.row_sha256,
      row_json: selected.rows[0].row_json,
    })
  }
  const snapshotBytes = `${snapshotRecords.map((record) => JSON.stringify(record)).join('\n')}\n`
  const snapshotPath = join(directory, `${label}.ndjson`)
  writeFileSync(snapshotPath, snapshotBytes, { mode: 0o600 })
  chmodSync(snapshotPath, 0o600)
  const manifest = {
    schema: IDENTITY_REPAIR_SCHEMA,
    repair_id: randomUUID(),
    created_at: new Date().toISOString(),
    journal_file: '',
    implementation: { ...ISOLATED_TEST_IMPLEMENTATION },
    target: await targetContract(client),
    snapshot: {
      format: IDENTITY_REPAIR_SNAPSHOT_FORMAT,
      files: [
        {
          relative_path: `${label}.ndjson`,
          sha256: sha256(snapshotBytes),
          byte_length: Buffer.byteLength(snapshotBytes),
          row_count: rows.length,
        },
      ],
    },
    mutation_surface: await measureIdentityRepairMutationSurface(client, rows),
    findings,
    rows,
  }
  manifest.journal_file = canonicalIdentityRepairEvidenceFile(manifest, 'delete')
  const manifestBytes = `${JSON.stringify(manifest, null, 2)}\n`
  const manifestPath = join(directory, `${label}-manifest.json`)
  writeFileSync(manifestPath, manifestBytes, { mode: 0o600 })
  chmodSync(manifestPath, 0o600)
  const evidenceOutPath = canonicalIdentityRepairEvidencePathForIsolatedTest({
    manifest,
    operation: 'delete',
    url: proofTargetUrl,
    testFenceRegistryRoot: proofFenceRegistryRoot,
  })
  const restoreEvidenceOutPath = canonicalIdentityRepairEvidencePathForIsolatedTest({
    manifest,
    operation: 'restore',
    url: proofTargetUrl,
    testFenceRegistryRoot: proofFenceRegistryRoot,
  })
  for (const evidencePath of [evidenceOutPath, restoreEvidenceOutPath]) {
    assert.equal(existsSync(evidencePath), false, `proof fence already exists: ${evidencePath}`)
    proofEvidencePaths.add(evidencePath)
  }
  return {
    manifest,
    manifestPath,
    manifestSha256: sha256(manifestBytes),
    snapshotPath,
    snapshotRoot: directory,
    evidenceOutPath,
    restoreEvidenceOutPath,
  }
}

async function count(client, table, predicate = 'TRUE') {
  const result = await client.query(
    `SELECT count(*)::int AS count FROM ${PROOF_SCHEMA}.${quoteIdentifier(table)} WHERE ${predicate}`
  )
  return result.rows[0].count
}

async function assertDeleteMutationSurfaceRefused({ admin, url, bundle, table, predicate }) {
  await assert.rejects(
    () =>
      executeIdentityBoundRepairForIsolatedTest({
        url,
        manifestPath: bundle.manifestPath,
        manifestSha256: bundle.manifestSha256,
        snapshotRoot: bundle.snapshotRoot,
        evidenceOutPath: bundle.evidenceOutPath,
        confirm: true,
        testFenceRegistryRoot: proofFenceRegistryRoot,
        testImplementationAuthority: ISOLATED_TEST_IMPLEMENTATION,
      }),
    (error) => error.code === 'REPAIR_MUTATION_SURFACE_DRIFT'
  )
  assert.equal(await count(admin, table, predicate), 1)
  assert.equal(existsSync(bundle.evidenceOutPath), false)
}

async function waitForApplicationLock(client, applicationName) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const result = await client.query(
      `
SELECT count(*)::int AS count
FROM pg_catalog.pg_stat_activity
WHERE application_name = $1
  AND wait_event_type = 'Lock'
`,
      [applicationName]
    )
    if (result.rows[0].count > 0) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`${applicationName} did not reach the expected relation-lock wait`)
}

function controlledCommitClient(outcome) {
  let signalCommitReached
  let releaseCommit
  const commitReached = new Promise((resolve) => {
    signalCommitReached = resolve
  })
  const released = new Promise((resolve) => {
    releaseCommit = resolve
  })
  return {
    commitReached,
    releaseCommit,
    clientFactory(configuration) {
      const real = new Client(configuration)
      return {
        connect: () => real.connect(),
        async query(...arguments_) {
          const text =
            typeof arguments_[0] === 'string' ? arguments_[0] : String(arguments_[0]?.text ?? '')
          if (text.trim().toUpperCase() === 'COMMIT') {
            signalCommitReached()
            await released
            if (outcome === 'commit') await real.query(...arguments_)
            throw new Error(
              outcome === 'commit'
                ? 'simulated acknowledgement loss after delayed server COMMIT'
                : 'simulated connection loss before delayed COMMIT reached server'
            )
          }
          return real.query(...arguments_)
        },
        end: () => real.end(),
      }
    },
  }
}

async function main() {
  const url = process.env.SARA_TEST_ADMIN_DATABASE_URL ?? process.env.TEST_DATABASE_URL ?? ''
  if (!url) throw new Error('SARA_TEST_ADMIN_DATABASE_URL is required')
  assertIsolated(url)
  const directory = mkdtempSync(join(tmpdir(), 'sara-identity-repair-proof-'))
  const testFenceRegistryRoot = mkdtempSync(join(tmpdir(), 'sara-identity-repair-fence-proof-'))
  chmodSync(directory, 0o700)
  chmodSync(testFenceRegistryRoot, 0o700)
  proofTargetUrl = url
  proofFenceRegistryRoot = testFenceRegistryRoot
  const commonTestOptions = (options) => ({
    url: options.url,
    manifestPath: options.manifestPath,
    manifestSha256: options.manifestSha256,
    snapshotRoot: options.snapshotRoot,
    evidenceOutPath: options.evidenceOutPath,
    confirm: options.confirm,
    lockTimeoutMs: options.lockTimeoutMs,
  })
  const executeIdentityBoundRepair = (options) =>
    executeIdentityBoundRepairForIsolatedTest({
      ...commonTestOptions(options),
      beforeDelete: options.beforeDelete,
      afterCommitBeforeVerify: options.afterCommitBeforeVerify,
      clientFactory: options.clientFactory,
      verificationClientFactory: options.verificationClientFactory,
      testFenceRegistryRoot,
      testImplementationAuthority: ISOLATED_TEST_IMPLEMENTATION,
    })
  const restoreIdentityBoundSnapshot = (options) =>
    restoreIdentityBoundSnapshotForIsolatedTest({
      ...commonTestOptions(options),
      afterCommitBeforeVerify: options.afterCommitBeforeVerify,
      clientFactory: options.clientFactory,
      verificationClientFactory: options.verificationClientFactory,
      testFenceRegistryRoot,
      testImplementationAuthority: ISOLATED_TEST_IMPLEMENTATION,
    })
  const reconcileIdentityBoundRepair = (options) =>
    reconcileIdentityBoundRepairForIsolatedTest({
      url: options.url,
      manifestPath: options.manifestPath,
      manifestSha256: options.manifestSha256,
      snapshotRoot: options.snapshotRoot,
      evidenceOutPath: options.evidenceOutPath,
      confirm: options.confirm,
      testFenceRegistryRoot,
      testImplementationAuthority: ISOLATED_TEST_IMPLEMENTATION,
    })
  const admin = new Client({
    connectionString: url,
    application_name: 'sara-identity-repair-proof',
  })
  await admin.connect()
  const checks = []
  const pass = (id, detail) => {
    checks.push({ id, detail })
    process.stdout.write(`PASS ${id.padEnd(42)} ${detail}\n`)
  }
  try {
    await admin.query(FIXTURE_SQL)

    // Partition leaf + overlapping FKs. Only the exact reviewed May row may be
    // deleted; the equally orphaned sibling in June is out of scope.
    const partitionBundle = await createBundle({
      client: admin,
      directory,
      label: 'partition-reviewed',
      table: 'partitioned_child_y2026m05',
      keys: [{ id: '10000000-0000-4000-8000-000000000001', occurred_on: '2026-05-10' }],
    })
    assert.equal(partitionBundle.manifest.rows[0].finding_ids.length, 2)
    await executeIdentityBoundRepair({
      url,
      ...partitionBundle,
      confirm: true,
    })
    assert.equal(await count(admin, 'partitioned_child_y2026m05'), 0)
    assert.equal(await count(admin, 'partitioned_child_y2026m06'), 1)
    assert.equal(
      JSON.parse(readFileSync(partitionBundle.evidenceOutPath, 'utf8')).status,
      'committed_verified'
    )
    pass(
      'partition-and-overlap-exact-delete',
      'one reviewed leaf row deleted once; sibling retained'
    )

    await restoreIdentityBoundSnapshot({
      url,
      ...partitionBundle,
      confirm: true,
      evidenceOutPath: partitionBundle.restoreEvidenceOutPath,
    })
    assert.equal(await count(admin, 'partitioned_child_y2026m05'), 1)
    assert.equal(await count(admin, 'partitioned_child_y2026m06'), 1)
    pass(
      'snapshot-restores-original-relation',
      'complete row restored to constrained partition leaf'
    )

    // PostgreSQL expands an FK to a partitioned parent into one implementation
    // constraint per parent leaf. The valid child below resolves through May;
    // testing it only against the June clone would falsely call it an orphan.
    const parentCloneBundle = await createBundle({
      client: admin,
      directory,
      label: 'parent-clone',
      table: 'partition_parent_child',
      keys: [{ id: '71000000-0000-4000-8000-000000000001' }],
    })
    const wrongParentClone = parentCloneBundle.manifest.findings.find(
      (finding) => finding.parent.table === 'partitioned_parent_y2026m06'
    )
    assert.ok(wrongParentClone, 'fixture did not expose the June parent implementation clone')
    parentCloneBundle.manifest.findings = [wrongParentClone]
    parentCloneBundle.manifest.rows[0].finding_ids = [wrongParentClone.id]
    const parentCloneManifestBytes = `${JSON.stringify(parentCloneBundle.manifest, null, 2)}\n`
    writeFileSync(parentCloneBundle.manifestPath, parentCloneManifestBytes, { mode: 0o600 })
    chmodSync(parentCloneBundle.manifestPath, 0o600)
    await assert.rejects(
      () =>
        executeIdentityBoundRepair({
          url,
          ...parentCloneBundle,
          manifestSha256: sha256(parentCloneManifestBytes),
          confirm: true,
        }),
      (error) =>
        error.code === 'INVALID_REPAIR_MANIFEST' &&
        /parent-partition implementation clone/u.test(error.message)
    )
    assert.equal(await count(admin, 'partition_parent_child'), 1)
    pass(
      'parent-partition-clone-refused',
      'valid child retained; repair accepts only the logical parent root'
    )

    // Same-count substitution: replace the reviewed key with another orphan.
    const sameCountBundle = await createBundle({
      client: admin,
      directory,
      label: 'same-count',
      table: 'ordinary_child',
      keys: [{ id: '20000000-0000-4000-8000-000000000001' }],
    })
    await admin.query(`
BEGIN;
SET LOCAL session_replication_role = 'replica';
DELETE FROM ${PROOF_SCHEMA}.ordinary_child
WHERE id = '20000000-0000-4000-8000-000000000001';
INSERT INTO ${PROOF_SCHEMA}.ordinary_child (id, parent_id, payload)
VALUES ('20000000-0000-4000-8000-000000000099',
        '90000000-0000-4000-8000-000000000099',
        'same-count-substitute');
COMMIT;
`)
    await assert.rejects(
      () => executeIdentityBoundRepair({ url, ...sameCountBundle, confirm: true }),
      (error) => error.code === 'REPAIR_ROW_DRIFT'
    )
    assert.equal(
      await count(admin, 'ordinary_child', `id = '20000000-0000-4000-8000-000000000099'`),
      1
    )
    pass('same-count-substitution-refused', 'new orphan cannot replace reviewed physical identity')

    // Same key, changed payload: the complete-row digest blocks deletion.
    const digestBundle = await createBundle({
      client: admin,
      directory,
      label: 'changed-digest',
      table: 'ordinary_child',
      keys: [{ id: '20000000-0000-4000-8000-000000000002' }],
    })
    await admin.query(`
UPDATE ${PROOF_SCHEMA}.ordinary_child
SET payload = 'digest-changed'
WHERE id = '20000000-0000-4000-8000-000000000002'
`)
    await assert.rejects(
      () => executeIdentityBoundRepair({ url, ...digestBundle, confirm: true }),
      (error) => error.code === 'REPAIR_ROW_DRIFT'
    )
    assert.equal(
      await count(
        admin,
        'ordinary_child',
        `id = '20000000-0000-4000-8000-000000000002' AND payload = 'digest-changed'`
      ),
      1
    )
    pass('changed-row-digest-refused', 'same primary key with changed payload retained')

    // The root ACCESS EXCLUSIVE lock is acquired before measurement. A
    // concurrent parent insert times out and cannot turn the reviewed orphan
    // into a valid row after its measurement.
    const concurrencyBundle = await createBundle({
      client: admin,
      directory,
      label: 'concurrency',
      table: 'ordinary_child',
      keys: [{ id: '20000000-0000-4000-8000-000000000003' }],
    })
    let contenderCode = null
    await executeIdentityBoundRepair({
      url,
      ...concurrencyBundle,
      confirm: true,
      beforeDelete: async () => {
        const preparedEvidence = JSON.parse(readFileSync(concurrencyBundle.evidenceOutPath, 'utf8'))
        assert.equal(preparedEvidence.status, 'prepared')
        assert.deepEqual(preparedEvidence.rows, [
          {
            identity_sha256: concurrencyBundle.manifest.rows[0].identity_sha256,
            row_sha256: concurrencyBundle.manifest.rows[0].row_sha256,
          },
        ])
        const contender = new Client({
          connectionString: url,
          application_name: 'sara-identity-repair-contender',
        })
        await contender.connect()
        try {
          await contender.query(`SET lock_timeout = '200ms'`)
          await contender.query(`
INSERT INTO ${PROOF_SCHEMA}.parent (id)
VALUES ('90000000-0000-4000-8000-000000000013')
`)
        } catch (error) {
          contenderCode = error.code
        } finally {
          await contender.end().catch(() => {})
        }
      },
    })
    assert.equal(contenderCode, '55P03')
    assert.equal(
      await count(admin, 'ordinary_child', `id = '20000000-0000-4000-8000-000000000003'`),
      0
    )
    pass('concurrent-substitution-blocked', 'writer timed out behind pre-measurement root lock')

    await admin.query(`
INSERT INTO ${PROOF_SCHEMA}.parent (id)
VALUES ('90000000-0000-4000-8000-000000000013')
`)
    await assert.rejects(
      () =>
        restoreIdentityBoundSnapshot({
          url,
          ...concurrencyBundle,
          confirm: true,
          evidenceOutPath: concurrencyBundle.restoreEvidenceOutPath,
        }),
      (error) => error.code === 'SNAPSHOT_RESTORE_FINDING_DRIFT'
    )
    assert.equal(
      await count(admin, 'ordinary_child', `id = '20000000-0000-4000-8000-000000000003'`),
      0
    )
    pass(
      'restore-parent-drift-refused',
      'parent root locked and snapshot finding remeasured before restore'
    )

    // If the parent insert owns its relation lock first, repair waits. Once the
    // insert commits, repair remeasures under its newly acquired parent/root
    // lock, sees that the row is no longer orphaned, and refuses deletion.
    const parentWinsBundle = await createBundle({
      client: admin,
      directory,
      label: 'parent-wins',
      table: 'ordinary_child',
      keys: [{ id: '20000000-0000-4000-8000-000000000007' }],
    })
    const parentWriter = new Client({
      connectionString: url,
      application_name: 'sara-identity-repair-parent-writer',
    })
    await parentWriter.connect()
    await parentWriter.query('BEGIN')
    await parentWriter.query(`
INSERT INTO ${PROOF_SCHEMA}.parent (id)
VALUES ('90000000-0000-4000-8000-000000000017')
`)
    const parentWinsOutcome = executeIdentityBoundRepair({
      url,
      ...parentWinsBundle,
      confirm: true,
    }).then(
      (value) => ({ value, error: null }),
      (error) => ({ value: null, error })
    )
    await waitForApplicationLock(admin, 'sara-db-integrity-identity-repair')
    await parentWriter.query('COMMIT')
    await parentWriter.end()
    const parentWinsResult = await parentWinsOutcome
    assert.equal(parentWinsResult.error?.code, 'REPAIR_FINDING_DRIFT')
    assert.equal(
      await count(admin, 'ordinary_child', `id = '20000000-0000-4000-8000-000000000007'`),
      1
    )
    pass(
      'parent-wins-remeasurement-refuses-delete',
      'repair waited, observed committed parent, and retained now-valid child'
    )

    // DELETE RETURNING alone cannot see cascades, SET actions, rules, or
    // trigger-driven mutations. The reviewed manifest freezes the complete
    // target ancestry and inbound FK surface; the root locks keep that catalog
    // stable through COMMIT.
    await admin.query(`
CREATE TABLE ${PROOF_SCHEMA}.side_effect_audit (
  source TEXT NOT NULL,
  target_id UUID NOT NULL
);
CREATE FUNCTION ${PROOF_SCHEMA}.record_repair_side_effect()
RETURNS trigger
LANGUAGE plpgsql
AS $identity_repair_side_effect$
BEGIN
  INSERT INTO ${PROOF_SCHEMA}.side_effect_audit (source, target_id)
  VALUES (TG_ARGV[0], CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END);
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END
$identity_repair_side_effect$;
`)

    const cascadeBundle = await createBundle({
      client: admin,
      directory,
      label: 'cascade-refusal',
      table: 'ordinary_child',
      keys: [{ id: '20000000-0000-4000-8000-000000000014' }],
    })
    await admin.query(`
CREATE TABLE ${PROOF_SCHEMA}.cascade_dependent (
  id UUID PRIMARY KEY,
  target_id UUID NOT NULL
    REFERENCES ${PROOF_SCHEMA}.ordinary_child(id) ON DELETE CASCADE
);
INSERT INTO ${PROOF_SCHEMA}.cascade_dependent (id, target_id)
VALUES (
  '30000000-0000-4000-8000-000000000014',
  '20000000-0000-4000-8000-000000000014'
);
`)
    await assertDeleteMutationSurfaceRefused({
      admin,
      url,
      bundle: cascadeBundle,
      table: 'ordinary_child',
      predicate: `id = '20000000-0000-4000-8000-000000000014'`,
    })
    assert.equal(await count(admin, 'cascade_dependent'), 1)
    await admin.query(`DROP TABLE ${PROOF_SCHEMA}.cascade_dependent`)
    pass('delete-cascade-refused', 'CASCADE dependent and exact target both retained')

    const setNullBundle = await createBundle({
      client: admin,
      directory,
      label: 'set-null-refusal',
      table: 'ordinary_child',
      keys: [{ id: '20000000-0000-4000-8000-000000000015' }],
    })
    await admin.query(`
CREATE TABLE ${PROOF_SCHEMA}.set_null_dependent (
  id UUID PRIMARY KEY,
  target_id UUID
    REFERENCES ${PROOF_SCHEMA}.ordinary_child(id) ON DELETE SET NULL
);
INSERT INTO ${PROOF_SCHEMA}.set_null_dependent (id, target_id)
VALUES (
  '30000000-0000-4000-8000-000000000015',
  '20000000-0000-4000-8000-000000000015'
);
`)
    await assertDeleteMutationSurfaceRefused({
      admin,
      url,
      bundle: setNullBundle,
      table: 'ordinary_child',
      predicate: `id = '20000000-0000-4000-8000-000000000015'`,
    })
    assert.equal(
      await count(
        admin,
        'set_null_dependent',
        `target_id = '20000000-0000-4000-8000-000000000015'`
      ),
      1
    )
    await admin.query(`DROP TABLE ${PROOF_SCHEMA}.set_null_dependent`)
    pass('delete-set-null-refused', 'SET NULL dependent was not mutated')

    const setDefaultBundle = await createBundle({
      client: admin,
      directory,
      label: 'set-default-refusal',
      table: 'ordinary_child',
      keys: [{ id: '20000000-0000-4000-8000-000000000016' }],
    })
    await admin.query(`
CREATE TABLE ${PROOF_SCHEMA}.set_default_dependent (
  id UUID PRIMARY KEY,
  target_id UUID DEFAULT NULL
    REFERENCES ${PROOF_SCHEMA}.ordinary_child(id) ON DELETE SET DEFAULT
);
INSERT INTO ${PROOF_SCHEMA}.set_default_dependent (id, target_id)
VALUES (
  '30000000-0000-4000-8000-000000000016',
  '20000000-0000-4000-8000-000000000016'
);
`)
    await assertDeleteMutationSurfaceRefused({
      admin,
      url,
      bundle: setDefaultBundle,
      table: 'ordinary_child',
      predicate: `id = '20000000-0000-4000-8000-000000000016'`,
    })
    assert.equal(
      await count(
        admin,
        'set_default_dependent',
        `target_id = '20000000-0000-4000-8000-000000000016'`
      ),
      1
    )
    await admin.query(`DROP TABLE ${PROOF_SCHEMA}.set_default_dependent`)
    pass('delete-set-default-refused', 'SET DEFAULT dependent was not mutated')

    for (const timing of ['BEFORE', 'AFTER']) {
      const suffix = timing.toLowerCase()
      const id = timing === 'BEFORE' ? '017' : '018'
      const triggerBundle = await createBundle({
        client: admin,
        directory,
        label: `${suffix}-delete-trigger-refusal`,
        table: 'ordinary_child',
        keys: [{ id: `20000000-0000-4000-8000-000000000${id}` }],
      })
      await admin.query(`
CREATE TRIGGER ${suffix}_delete_side_effect
${timing} DELETE ON ${PROOF_SCHEMA}.ordinary_child
FOR EACH ROW
EXECUTE FUNCTION ${PROOF_SCHEMA}.record_repair_side_effect('${suffix}-delete');
`)
      await assertDeleteMutationSurfaceRefused({
        admin,
        url,
        bundle: triggerBundle,
        table: 'ordinary_child',
        predicate: `id = '20000000-0000-4000-8000-000000000${id}'`,
      })
      assert.equal(await count(admin, 'side_effect_audit'), 0)
      await admin.query(`
DROP TRIGGER ${suffix}_delete_side_effect ON ${PROOF_SCHEMA}.ordinary_child
`)
      pass(
        `${suffix}-delete-trigger-refused`,
        `${timing} DELETE trigger could not mutate an unreviewed table`
      )
    }

    const deleteRuleBundle = await createBundle({
      client: admin,
      directory,
      label: 'delete-rule-refusal',
      table: 'ordinary_child',
      keys: [{ id: '20000000-0000-4000-8000-000000000019' }],
    })
    await admin.query(`
CREATE RULE delete_side_effect_rule AS
ON DELETE TO ${PROOF_SCHEMA}.ordinary_child
DO ALSO
  INSERT INTO ${PROOF_SCHEMA}.side_effect_audit (source, target_id)
  VALUES ('delete-rule', OLD.id);
`)
    await assertDeleteMutationSurfaceRefused({
      admin,
      url,
      bundle: deleteRuleBundle,
      table: 'ordinary_child',
      predicate: `id = '20000000-0000-4000-8000-000000000019'`,
    })
    assert.equal(await count(admin, 'side_effect_audit'), 0)
    await admin.query(`DROP RULE delete_side_effect_rule ON ${PROOF_SCHEMA}.ordinary_child`)
    pass('delete-rewrite-rule-refused', 'DELETE rule could not mutate an unreviewed table')

    await admin.query(`
SET session_replication_role = 'replica';
INSERT INTO ${PROOF_SCHEMA}.partitioned_child
  (id, occurred_on, parent_id, tenant_id, payload)
VALUES (
  '10000000-0000-4000-8000-000000000003',
  '2026-05-11',
  '90000000-0000-4000-8000-000000000003',
  '80000000-0000-4000-8000-000000000003',
  'partition-root-trigger-refusal'
);
RESET session_replication_role;
`)
    const partitionTriggerBundle = await createBundle({
      client: admin,
      directory,
      label: 'partition-root-trigger-refusal',
      table: 'partitioned_child_y2026m05',
      keys: [
        {
          id: '10000000-0000-4000-8000-000000000003',
          occurred_on: '2026-05-11',
        },
      ],
    })
    await admin.query(`
CREATE TRIGGER partition_root_delete_side_effect
BEFORE DELETE ON ${PROOF_SCHEMA}.partitioned_child
FOR EACH ROW
EXECUTE FUNCTION ${PROOF_SCHEMA}.record_repair_side_effect('partition-root-delete');
`)
    await assertDeleteMutationSurfaceRefused({
      admin,
      url,
      bundle: partitionTriggerBundle,
      table: 'partitioned_child_y2026m05',
      predicate: `id = '10000000-0000-4000-8000-000000000003'
        AND occurred_on = '2026-05-11'`,
    })
    assert.equal(await count(admin, 'side_effect_audit'), 0)
    await admin.query(`
DROP TRIGGER partition_root_delete_side_effect ON ${PROOF_SCHEMA}.partitioned_child
`)
    pass(
      'partition-root-delete-trigger-refused',
      'ancestor trigger and its partition clone were detected before DELETE'
    )

    const insertTriggerBundle = await createBundle({
      client: admin,
      directory,
      label: 'insert-trigger-refusal',
      table: 'ordinary_child',
      keys: [{ id: '20000000-0000-4000-8000-000000000020' }],
    })
    await executeIdentityBoundRepair({ url, ...insertTriggerBundle, confirm: true })
    await admin.query(`
CREATE TRIGGER insert_side_effect
BEFORE INSERT ON ${PROOF_SCHEMA}.ordinary_child
FOR EACH ROW
EXECUTE FUNCTION ${PROOF_SCHEMA}.record_repair_side_effect('insert-trigger');
`)
    await assert.rejects(
      () =>
        restoreIdentityBoundSnapshot({
          url,
          ...insertTriggerBundle,
          evidenceOutPath: insertTriggerBundle.restoreEvidenceOutPath,
          confirm: true,
        }),
      (error) => error.code === 'REPAIR_MUTATION_SURFACE_DRIFT'
    )
    assert.equal(
      await count(admin, 'ordinary_child', `id = '20000000-0000-4000-8000-000000000020'`),
      0
    )
    assert.equal(await count(admin, 'side_effect_audit'), 0)
    assert.equal(existsSync(insertTriggerBundle.restoreEvidenceOutPath), false)
    await admin.query(`DROP TRIGGER insert_side_effect ON ${PROOF_SCHEMA}.ordinary_child`)
    pass('restore-insert-trigger-refused', 'INSERT trigger could not mutate during restore')

    const insertRuleBundle = await createBundle({
      client: admin,
      directory,
      label: 'insert-rule-refusal',
      table: 'ordinary_child',
      keys: [{ id: '20000000-0000-4000-8000-000000000021' }],
    })
    await executeIdentityBoundRepair({ url, ...insertRuleBundle, confirm: true })
    await admin.query(`
CREATE RULE insert_side_effect_rule AS
ON INSERT TO ${PROOF_SCHEMA}.ordinary_child
DO ALSO
  INSERT INTO ${PROOF_SCHEMA}.side_effect_audit (source, target_id)
  VALUES ('insert-rule', NEW.id);
`)
    await assert.rejects(
      () =>
        restoreIdentityBoundSnapshot({
          url,
          ...insertRuleBundle,
          evidenceOutPath: insertRuleBundle.restoreEvidenceOutPath,
          confirm: true,
        }),
      (error) => error.code === 'REPAIR_MUTATION_SURFACE_DRIFT'
    )
    assert.equal(
      await count(admin, 'ordinary_child', `id = '20000000-0000-4000-8000-000000000021'`),
      0
    )
    assert.equal(await count(admin, 'side_effect_audit'), 0)
    assert.equal(existsSync(insertRuleBundle.restoreEvidenceOutPath), false)
    await admin.query(`DROP RULE insert_side_effect_rule ON ${PROOF_SCHEMA}.ordinary_child`)
    pass('restore-insert-rule-refused', 'INSERT rule could not mutate during restore')

    // Restore writes every reviewed non-generated leaf column explicitly. A
    // default therefore cannot execute, while any schema surface that can
    // evaluate user-controlled code is frozen at bundle creation and must
    // remain absent through the locked restore.
    await admin.query(`
CREATE FUNCTION ${PROOF_SCHEMA}.record_repair_check_side_effect(candidate UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
VOLATILE
AS $identity_repair_check_side_effect$
BEGIN
  INSERT INTO ${PROOF_SCHEMA}.side_effect_audit (source, target_id)
  VALUES ('restore-check', candidate);
  RETURN TRUE;
END
$identity_repair_check_side_effect$;
ALTER TABLE ${PROOF_SCHEMA}.ordinary_child
  ADD CONSTRAINT restore_side_effect_check
  CHECK (${PROOF_SCHEMA}.record_repair_check_side_effect(id)) NOT VALID;
`)
    await assert.rejects(
      () =>
        restoreIdentityBoundSnapshot({
          url,
          ...insertRuleBundle,
          evidenceOutPath: insertRuleBundle.restoreEvidenceOutPath,
          confirm: true,
        }),
      (error) => error.code === 'REPAIR_MUTATION_SURFACE_DRIFT'
    )
    assert.equal(
      await count(admin, 'ordinary_child', `id = '20000000-0000-4000-8000-000000000021'`),
      0
    )
    assert.equal(await count(admin, 'side_effect_audit'), 0)
    assert.equal(existsSync(insertRuleBundle.restoreEvidenceOutPath), false)
    await admin.query(`
ALTER TABLE ${PROOF_SCHEMA}.ordinary_child
  DROP CONSTRAINT restore_side_effect_check;
DROP FUNCTION ${PROOF_SCHEMA}.record_repair_check_side_effect(UUID);
`)
    pass('restore-check-evaluator-refused', 'CHECK function was detected before INSERT')

    await admin.query(`
CREATE INDEX restore_expression_index
ON ${PROOF_SCHEMA}.ordinary_child ((pg_catalog.lower(payload)));
`)
    await assert.rejects(
      () =>
        restoreIdentityBoundSnapshot({
          url,
          ...insertRuleBundle,
          evidenceOutPath: insertRuleBundle.restoreEvidenceOutPath,
          confirm: true,
        }),
      (error) => error.code === 'REPAIR_MUTATION_SURFACE_DRIFT'
    )
    assert.equal(
      await count(admin, 'ordinary_child', `id = '20000000-0000-4000-8000-000000000021'`),
      0
    )
    assert.equal(existsSync(insertRuleBundle.restoreEvidenceOutPath), false)
    await admin.query(`DROP INDEX ${PROOF_SCHEMA}.restore_expression_index`)
    pass('restore-expression-index-refused', 'expression index was detected before INSERT')

    await admin.query(`
ALTER TABLE ${PROOF_SCHEMA}.ordinary_child
  ADD CONSTRAINT restore_exclusion_constraint
  EXCLUDE USING gist (id WITH =);
`)
    await assert.rejects(
      () =>
        restoreIdentityBoundSnapshot({
          url,
          ...insertRuleBundle,
          evidenceOutPath: insertRuleBundle.restoreEvidenceOutPath,
          confirm: true,
        }),
      (error) => error.code === 'REPAIR_MUTATION_SURFACE_DRIFT'
    )
    assert.equal(
      await count(admin, 'ordinary_child', `id = '20000000-0000-4000-8000-000000000021'`),
      0
    )
    assert.equal(existsSync(insertRuleBundle.restoreEvidenceOutPath), false)
    await admin.query(`
ALTER TABLE ${PROOF_SCHEMA}.ordinary_child
  DROP CONSTRAINT restore_exclusion_constraint
`)
    pass('restore-exclusion-refused', 'exclusion evaluator was detected before INSERT')

    await admin.query(`
CREATE DOMAIN ${PROOF_SCHEMA}.repair_probe_domain AS TEXT
  CHECK (VALUE <> '');
CREATE TABLE ${PROOF_SCHEMA}.repair_evaluator_probe (
  id UUID NOT NULL,
  occurred_on DATE NOT NULL,
  payload ${PROOF_SCHEMA}.repair_probe_domain NOT NULL,
  generated_payload TEXT
    GENERATED ALWAYS AS (pg_catalog.lower(payload::TEXT)) STORED,
  CHECK (pg_catalog.length(payload::TEXT) > 0)
) PARTITION BY RANGE ((pg_catalog.date_trunc('month', occurred_on::TIMESTAMP)));
CREATE TABLE ${PROOF_SCHEMA}.repair_evaluator_probe_may
  PARTITION OF ${PROOF_SCHEMA}.repair_evaluator_probe
  FOR VALUES FROM ('2026-05-01') TO ('2026-06-01');
CREATE INDEX repair_evaluator_probe_expression_index
  ON ${PROOF_SCHEMA}.repair_evaluator_probe_may ((pg_catalog.lower(payload::TEXT)));
ALTER TABLE ${PROOF_SCHEMA}.repair_evaluator_probe_may
  ADD CONSTRAINT repair_evaluator_probe_exclusion
  EXCLUDE USING gist (id WITH =);
`)
    const evaluatorProbe = await admin.query(
      `
SELECT relation.oid::text AS oid
FROM pg_catalog.pg_class relation
JOIN pg_catalog.pg_namespace namespace
  ON namespace.oid = relation.relnamespace
WHERE namespace.nspname = $1
  AND relation.relname = 'repair_evaluator_probe_may'
`,
      [PROOF_SCHEMA]
    )
    assert.equal(evaluatorProbe.rows.length, 1)
    const measuredEvaluators = await measureIdentityRepairMutationSurface(admin, [
      { leaf: { oid: evaluatorProbe.rows[0].oid } },
    ])
    const evaluatorCategories = new Set(
      measuredEvaluators.restore_unsafe_evaluators.map((entry) => entry.category)
    )
    for (const category of [
      'generated_column',
      'non_core_or_domain_column',
      'check_constraint',
      'expression_or_partial_index',
      'exclusion_constraint',
      'expression_partition_key',
      'non_core_index_operator_class',
    ]) {
      assert.equal(
        evaluatorCategories.has(category),
        true,
        `real catalog probe omitted ${category}`
      )
    }
    await admin.query(`
DROP TABLE ${PROOF_SCHEMA}.repair_evaluator_probe CASCADE;
DROP DOMAIN ${PROOF_SCHEMA}.repair_probe_domain;
`)
    pass(
      'restore-evaluator-catalog-complete',
      'domain, generated, CHECK, expression, exclusion, partition, and custom opclass paths measured'
    )

    await admin.query(`
CREATE FUNCTION ${PROOF_SCHEMA}.record_repair_default_side_effect()
RETURNS TEXT
LANGUAGE plpgsql
VOLATILE
AS $identity_repair_default_side_effect$
BEGIN
  INSERT INTO ${PROOF_SCHEMA}.side_effect_audit (source, target_id)
  VALUES ('restore-default', '40000000-0000-4000-8000-000000000001');
  RETURN 'defaulted';
END
$identity_repair_default_side_effect$;
CREATE TABLE ${PROOF_SCHEMA}.default_child (
  id UUID PRIMARY KEY,
  parent_id UUID NOT NULL,
  payload TEXT NOT NULL
    DEFAULT ${PROOF_SCHEMA}.record_repair_default_side_effect(),
  CONSTRAINT default_child_parent_fkey
    FOREIGN KEY (parent_id) REFERENCES ${PROOF_SCHEMA}.parent(id)
);
SET session_replication_role = 'replica';
INSERT INTO ${PROOF_SCHEMA}.default_child (id, parent_id)
VALUES (
  '40000000-0000-4000-8000-000000000001',
  '90000000-0000-4000-8000-000000000041'
);
RESET session_replication_role;
TRUNCATE ${PROOF_SCHEMA}.side_effect_audit;
`)
    const defaultBundle = await createBundle({
      client: admin,
      directory,
      label: 'restore-explicit-columns',
      table: 'default_child',
      keys: [{ id: '40000000-0000-4000-8000-000000000001' }],
    })
    assert.equal(defaultBundle.manifest.mutation_surface.restore_unsafe_evaluators.length, 0)
    await executeIdentityBoundRepair({ url, ...defaultBundle, confirm: true })
    await restoreIdentityBoundSnapshot({
      url,
      ...defaultBundle,
      evidenceOutPath: defaultBundle.restoreEvidenceOutPath,
      confirm: true,
    })
    assert.equal(
      await count(admin, 'default_child', `id = '40000000-0000-4000-8000-000000000001'`),
      1
    )
    assert.equal(await count(admin, 'side_effect_audit'), 0)
    pass(
      'restore-explicit-columns-skip-default',
      'manifest-bound complete column list restored the row without invoking its default'
    )

    // Snapshot tamper is refused before the database can be mutated.
    const checksumBundle = await createBundle({
      client: admin,
      directory,
      label: 'checksum',
      table: 'ordinary_child',
      keys: [{ id: '20000000-0000-4000-8000-000000000004' }],
    })
    const originalChecksumSnapshot = readFileSync(checksumBundle.snapshotPath, 'utf8')
    writeFileSync(
      checksumBundle.snapshotPath,
      originalChecksumSnapshot.replace('checksum-original', 'checksum-tampered'),
      { mode: 0o600 }
    )
    chmodSync(checksumBundle.snapshotPath, 0o600)
    await assert.rejects(
      () => executeIdentityBoundRepair({ url, ...checksumBundle, confirm: true }),
      (error) => error.code === 'SNAPSHOT_CHECKSUM_MISMATCH'
    )
    assert.equal(
      await count(admin, 'ordinary_child', `id = '20000000-0000-4000-8000-000000000004'`),
      1
    )
    pass('snapshot-checksum-tamper-refused', 'tampered bundle caused no deletion')

    // Tamper after preflight and after the artifact descriptors are open. Both
    // rows are deleted transiently, final revalidation fails, and the whole
    // transaction rolls back.
    const rollbackBundle = await createBundle({
      client: admin,
      directory,
      label: 'rollback',
      table: 'ordinary_child',
      keys: [
        { id: '20000000-0000-4000-8000-000000000005' },
        { id: '20000000-0000-4000-8000-000000000006' },
      ],
    })
    await assert.rejects(
      () =>
        executeIdentityBoundRepair({
          url,
          ...rollbackBundle,
          confirm: true,
          beforeDelete: async () => {
            const original = readFileSync(rollbackBundle.snapshotPath, 'utf8')
            const changed = original.replace('rollback-one', 'rollback-xxx')
            assert.equal(Buffer.byteLength(changed), Buffer.byteLength(original))
            writeFileSync(rollbackBundle.snapshotPath, changed, { mode: 0o600 })
            chmodSync(rollbackBundle.snapshotPath, 0o600)
          },
        }),
      (error) => error.code === 'REPAIR_ARTIFACT_CHANGED'
    )
    assert.equal(
      await count(
        admin,
        'ordinary_child',
        `id IN ('20000000-0000-4000-8000-000000000005',
                '20000000-0000-4000-8000-000000000006')`
      ),
      2
    )
    pass('post-delete-failure-rolls-back-all', 'complete RETURNING set was not committed')

    // The server commits, but the client loses the acknowledgement. The exact
    // DELETE RETURNING set was fsynced before COMMIT, remains commit_unknown,
    // and the same journal path fences any automatic replay.
    const commitUnknownBundle = await createBundle({
      client: admin,
      directory,
      label: 'commit-unknown',
      table: 'ordinary_child',
      keys: [{ id: '20000000-0000-4000-8000-000000000008' }],
    })
    const commitAckLossFactory = (configuration) => {
      const real = new Client(configuration)
      return {
        connect: () => real.connect(),
        async query(...arguments_) {
          const text =
            typeof arguments_[0] === 'string' ? arguments_[0] : String(arguments_[0]?.text ?? '')
          if (text.trim().toUpperCase() === 'COMMIT') {
            const beforeCommit = JSON.parse(
              readFileSync(commitUnknownBundle.evidenceOutPath, 'utf8')
            )
            assert.equal(beforeCommit.status, 'commit_unknown')
            assert.deepEqual(beforeCommit.rows, [
              {
                identity_sha256: commitUnknownBundle.manifest.rows[0].identity_sha256,
                row_sha256: commitUnknownBundle.manifest.rows[0].row_sha256,
              },
            ])
            await real.query(...arguments_)
            throw new Error('simulated connection loss after server COMMIT')
          }
          return real.query(...arguments_)
        },
        end: () => real.end(),
      }
    }
    await assert.rejects(
      () =>
        executeIdentityBoundRepair({
          url,
          ...commitUnknownBundle,
          confirm: true,
          clientFactory: commitAckLossFactory,
          verificationClientFactory: (configuration) => new Client(configuration),
        }),
      (error) => error.code === 'REPAIR_COMMIT_UNKNOWN'
    )
    const commitUnknownEvidence = JSON.parse(
      readFileSync(commitUnknownBundle.evidenceOutPath, 'utf8')
    )
    assert.equal(commitUnknownEvidence.status, 'commit_unknown')
    assert.deepEqual(commitUnknownEvidence.rows, [
      {
        identity_sha256: commitUnknownBundle.manifest.rows[0].identity_sha256,
        row_sha256: commitUnknownBundle.manifest.rows[0].row_sha256,
      },
    ])
    assert.equal(
      await count(admin, 'ordinary_child', `id = '20000000-0000-4000-8000-000000000008'`),
      0
    )
    await assert.rejects(
      () =>
        executeIdentityBoundRepair({
          url,
          ...commitUnknownBundle,
          confirm: true,
        }),
      (error) => error.code === 'REPAIR_EVIDENCE_EXISTS'
    )
    const reconciledCommitted = await reconcileIdentityBoundRepair({
      url,
      ...commitUnknownBundle,
      confirm: true,
    })
    assert.equal(reconciledCommitted.status, 'committed_verified')
    pass(
      'commit-unknown-journal-fences-replay',
      'exact set durable; replay fenced; fresh read-only reconciliation finalized commit'
    )

    // If connection loss occurs before COMMIT reaches PostgreSQL, the same
    // commit_unknown journal reconciles to NOT_APPLIED, never to committed.
    const notAppliedBundle = await createBundle({
      client: admin,
      directory,
      label: 'not-applied',
      table: 'ordinary_child',
      keys: [{ id: '20000000-0000-4000-8000-000000000009' }],
    })
    const commitNotSentFactory = (configuration) => {
      const real = new Client(configuration)
      return {
        connect: () => real.connect(),
        query(...arguments_) {
          const text =
            typeof arguments_[0] === 'string' ? arguments_[0] : String(arguments_[0]?.text ?? '')
          if (text.trim().toUpperCase() === 'COMMIT') {
            return Promise.reject(
              new Error('simulated connection loss before COMMIT reached server')
            )
          }
          return real.query(...arguments_)
        },
        end: () => real.end(),
      }
    }
    await assert.rejects(
      () =>
        executeIdentityBoundRepair({
          url,
          ...notAppliedBundle,
          confirm: true,
          clientFactory: commitNotSentFactory,
          verificationClientFactory: (configuration) => new Client(configuration),
        }),
      (error) => error.code === 'REPAIR_COMMIT_UNKNOWN'
    )
    assert.equal(
      await count(admin, 'ordinary_child', `id = '20000000-0000-4000-8000-000000000009'`),
      1
    )
    const relocatedRoot = mkdtempSync(join(tmpdir(), 'sara-identity-repair-relocated-proof-'))
    chmodSync(relocatedRoot, 0o700)
    try {
      const reauthoredManifest = structuredClone(notAppliedBundle.manifest)
      reauthoredManifest.repair_id = randomUUID()
      reauthoredManifest.created_at = new Date(Date.now() + 1_000).toISOString()
      reauthoredManifest.journal_file = canonicalIdentityRepairEvidenceFile(
        reauthoredManifest,
        'delete'
      )
      const relocatedSnapshotPath = join(
        relocatedRoot,
        reauthoredManifest.snapshot.files[0].relative_path
      )
      copyFileSync(notAppliedBundle.snapshotPath, relocatedSnapshotPath)
      chmodSync(relocatedSnapshotPath, 0o600)
      const reauthoredManifestBytes = `${JSON.stringify(reauthoredManifest, null, 2)}\n`
      const reauthoredManifestPath = join(relocatedRoot, 'not-applied-reauthorized-manifest.json')
      writeFileSync(reauthoredManifestPath, reauthoredManifestBytes, { mode: 0o600 })
      chmodSync(reauthoredManifestPath, 0o600)
      assert.equal(
        canonicalIdentityRepairEvidencePathForIsolatedTest({
          manifest: reauthoredManifest,
          operation: 'delete',
          url,
          testFenceRegistryRoot,
        }),
        notAppliedBundle.evidenceOutPath
      )
      await assert.rejects(
        () =>
          executeIdentityBoundRepair({
            url,
            manifestPath: reauthoredManifestPath,
            manifestSha256: sha256(reauthoredManifestBytes),
            snapshotRoot: relocatedRoot,
            evidenceOutPath: notAppliedBundle.evidenceOutPath,
            confirm: true,
          }),
        (error) => error.code === 'REPAIR_EVIDENCE_EXISTS'
      )
    } finally {
      rmSync(relocatedRoot, { recursive: true, force: true })
    }
    const reconciledNotApplied = await reconcileIdentityBoundRepair({
      url,
      ...notAppliedBundle,
      confirm: true,
    })
    assert.equal(reconciledNotApplied.status, 'not_applied_verified')
    pass(
      'commit-not-sent-reconciles-not-applied',
      'copied bundle under fresh root/UUID could not bypass fixed registry fence'
    )

    // Reconciliation starts while the original mutation still owns every
    // ACCESS EXCLUSIVE relation lock. It must wait, then classify only after
    // the original backend either commits or disconnects and rolls back.
    const blockedCommitBundle = await createBundle({
      client: admin,
      directory,
      label: 'reconcile-blocked-commit',
      table: 'ordinary_child',
      keys: [{ id: '20000000-0000-4000-8000-000000000012' }],
    })
    const delayedCommit = controlledCommitClient('commit')
    const delayedCommitRepair = executeIdentityBoundRepair({
      url,
      ...blockedCommitBundle,
      confirm: true,
      clientFactory: delayedCommit.clientFactory,
      verificationClientFactory: (configuration) => new Client(configuration),
    }).then(
      (value) => ({ value, error: null }),
      (error) => ({ value: null, error })
    )
    await delayedCommit.commitReached
    let commitReconciliationSettled = false
    const blockedCommitReconciliation = reconcileIdentityBoundRepair({
      url,
      ...blockedCommitBundle,
      confirm: true,
    }).then(
      (value) => {
        commitReconciliationSettled = true
        return { value, error: null }
      },
      (error) => {
        commitReconciliationSettled = true
        return { value: null, error }
      }
    )
    try {
      await waitForApplicationLock(admin, 'sara-db-integrity-identity-repair-postcommit')
      assert.equal(commitReconciliationSettled, false)
      await assert.rejects(
        () =>
          executeIdentityBoundRepair({
            url,
            ...blockedCommitBundle,
            confirm: true,
          }),
        (error) => error.code === 'REPAIR_EVIDENCE_EXISTS'
      )
    } finally {
      delayedCommit.releaseCommit()
    }
    const [blockedCommitRepairResult, blockedCommitReconciliationResult] = await Promise.all([
      delayedCommitRepair,
      blockedCommitReconciliation,
    ])
    assert.equal(blockedCommitRepairResult.error?.code, 'REPAIR_COMMIT_UNKNOWN')
    assert.equal(blockedCommitReconciliationResult.error, null)
    assert.equal(blockedCommitReconciliationResult.value.status, 'committed_verified')
    assert.equal(
      await count(admin, 'ordinary_child', `id = '20000000-0000-4000-8000-000000000012'`),
      0
    )
    pass(
      'reconcile-waits-for-blocked-commit',
      'read-only SHARE locks waited; late commit classified only as committed'
    )

    const blockedRollbackBundle = await createBundle({
      client: admin,
      directory,
      label: 'reconcile-blocked-rollback',
      table: 'ordinary_child',
      keys: [{ id: '20000000-0000-4000-8000-000000000013' }],
    })
    const delayedRollback = controlledCommitClient('rollback')
    const delayedRollbackRepair = executeIdentityBoundRepair({
      url,
      ...blockedRollbackBundle,
      confirm: true,
      clientFactory: delayedRollback.clientFactory,
      verificationClientFactory: (configuration) => new Client(configuration),
    }).then(
      (value) => ({ value, error: null }),
      (error) => ({ value: null, error })
    )
    await delayedRollback.commitReached
    let rollbackReconciliationSettled = false
    const blockedRollbackReconciliation = reconcileIdentityBoundRepair({
      url,
      ...blockedRollbackBundle,
      confirm: true,
    }).then(
      (value) => {
        rollbackReconciliationSettled = true
        return { value, error: null }
      },
      (error) => {
        rollbackReconciliationSettled = true
        return { value: null, error }
      }
    )
    try {
      await waitForApplicationLock(admin, 'sara-db-integrity-identity-repair-postcommit')
      assert.equal(rollbackReconciliationSettled, false)
      await assert.rejects(
        () =>
          executeIdentityBoundRepair({
            url,
            ...blockedRollbackBundle,
            confirm: true,
          }),
        (error) => error.code === 'REPAIR_EVIDENCE_EXISTS'
      )
    } finally {
      delayedRollback.releaseCommit()
    }
    const [blockedRollbackRepairResult, blockedRollbackReconciliationResult] = await Promise.all([
      delayedRollbackRepair,
      blockedRollbackReconciliation,
    ])
    assert.equal(blockedRollbackRepairResult.error?.code, 'REPAIR_COMMIT_UNKNOWN')
    assert.equal(blockedRollbackReconciliationResult.error, null)
    assert.equal(blockedRollbackReconciliationResult.value.status, 'not_applied_verified')
    assert.equal(
      await count(admin, 'ordinary_child', `id = '20000000-0000-4000-8000-000000000013'`),
      1
    )
    pass(
      'reconcile-waits-for-blocked-rollback',
      'read-only SHARE locks waited; disconnected mutation classified only as not applied'
    )

    // Restore has the same durable unknown-commit boundary as deletion. First,
    // prove server COMMIT plus lost acknowledgement is fenced and reconciles
    // from a fresh exact-row read.
    const restoreCommitUnknownBundle = await createBundle({
      client: admin,
      directory,
      label: 'restore-commit-unknown',
      table: 'ordinary_child',
      keys: [{ id: '20000000-0000-4000-8000-000000000010' }],
    })
    await executeIdentityBoundRepair({
      url,
      ...restoreCommitUnknownBundle,
      confirm: true,
    })
    const restoreCommitAckLossFactory = (configuration) => {
      const real = new Client(configuration)
      return {
        connect: () => real.connect(),
        async query(...arguments_) {
          const text =
            typeof arguments_[0] === 'string' ? arguments_[0] : String(arguments_[0]?.text ?? '')
          if (text.trim().toUpperCase() === 'COMMIT') {
            const beforeCommit = JSON.parse(
              readFileSync(restoreCommitUnknownBundle.restoreEvidenceOutPath, 'utf8')
            )
            assert.equal(beforeCommit.operation, 'restore')
            assert.equal(beforeCommit.status, 'commit_unknown')
            await real.query(...arguments_)
            throw new Error('simulated restore connection loss after server COMMIT')
          }
          return real.query(...arguments_)
        },
        end: () => real.end(),
      }
    }
    await assert.rejects(
      () =>
        restoreIdentityBoundSnapshot({
          url,
          ...restoreCommitUnknownBundle,
          evidenceOutPath: restoreCommitUnknownBundle.restoreEvidenceOutPath,
          confirm: true,
          clientFactory: restoreCommitAckLossFactory,
          verificationClientFactory: (configuration) => new Client(configuration),
        }),
      (error) => error.code === 'RESTORE_COMMIT_UNKNOWN'
    )
    assert.equal(
      await count(admin, 'ordinary_child', `id = '20000000-0000-4000-8000-000000000010'`),
      1
    )
    await assert.rejects(
      () =>
        restoreIdentityBoundSnapshot({
          url,
          ...restoreCommitUnknownBundle,
          evidenceOutPath: restoreCommitUnknownBundle.restoreEvidenceOutPath,
          confirm: true,
        }),
      (error) => error.code === 'REPAIR_EVIDENCE_EXISTS'
    )
    const reconciledRestoreCommitted = await reconcileIdentityBoundRepair({
      url,
      ...restoreCommitUnknownBundle,
      evidenceOutPath: restoreCommitUnknownBundle.restoreEvidenceOutPath,
      confirm: true,
    })
    assert.equal(reconciledRestoreCommitted.operation, 'restore')
    assert.equal(reconciledRestoreCommitted.status, 'committed_verified')
    pass(
      'restore-commit-unknown-fences-replay',
      'restore exact set durable; replay fenced; fresh verification finalized commit'
    )

    // Then prove loss before COMMIT reaches PostgreSQL leaves every row absent
    // and reconciles to NOT_APPLIED without an automatic restore retry.
    const restoreNotAppliedBundle = await createBundle({
      client: admin,
      directory,
      label: 'restore-not-applied',
      table: 'ordinary_child',
      keys: [{ id: '20000000-0000-4000-8000-000000000011' }],
    })
    await executeIdentityBoundRepair({
      url,
      ...restoreNotAppliedBundle,
      confirm: true,
    })
    const restoreCommitNotSentFactory = (configuration) => {
      const real = new Client(configuration)
      return {
        connect: () => real.connect(),
        query(...arguments_) {
          const text =
            typeof arguments_[0] === 'string' ? arguments_[0] : String(arguments_[0]?.text ?? '')
          if (text.trim().toUpperCase() === 'COMMIT') {
            return Promise.reject(
              new Error('simulated restore connection loss before COMMIT reached server')
            )
          }
          return real.query(...arguments_)
        },
        end: () => real.end(),
      }
    }
    await assert.rejects(
      () =>
        restoreIdentityBoundSnapshot({
          url,
          ...restoreNotAppliedBundle,
          evidenceOutPath: restoreNotAppliedBundle.restoreEvidenceOutPath,
          confirm: true,
          clientFactory: restoreCommitNotSentFactory,
          verificationClientFactory: (configuration) => new Client(configuration),
        }),
      (error) => error.code === 'RESTORE_COMMIT_UNKNOWN'
    )
    assert.equal(
      await count(admin, 'ordinary_child', `id = '20000000-0000-4000-8000-000000000011'`),
      0
    )
    const reconciledRestoreNotApplied = await reconcileIdentityBoundRepair({
      url,
      ...restoreNotAppliedBundle,
      evidenceOutPath: restoreNotAppliedBundle.restoreEvidenceOutPath,
      confirm: true,
    })
    assert.equal(reconciledRestoreNotApplied.operation, 'restore')
    assert.equal(reconciledRestoreNotApplied.status, 'not_applied_verified')
    pass(
      'restore-commit-not-sent-not-applied',
      'absent exact set proved restore did not apply; journal remained non-replayable'
    )

    process.stdout.write(
      `\n${JSON.stringify(
        {
          schema: 'sara.db-integrity-identity-repair-proof.v1',
          passed: true,
          checks,
        },
        null,
        2
      )}\n`
    )
  } finally {
    await admin.query(`DROP SCHEMA IF EXISTS ${PROOF_SCHEMA} CASCADE`).catch(() => {})
    await admin.end().catch(() => {})
    for (const evidencePath of proofEvidencePaths) {
      rmSync(evidencePath, { force: true })
    }
    rmSync(directory, { recursive: true, force: true })
    rmSync(testFenceRegistryRoot, { recursive: true, force: true })
  }
}

main().catch((error) => {
  process.stderr.write(`[identity-bound-repair-proof] FAILED: ${error.stack ?? error.message}\n`)
  process.exitCode = 1
})
