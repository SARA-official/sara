import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import test from 'node:test'

import {
  IDENTITY_REPAIR_FENCE_REGISTRY_ROOT,
  LEGACY_IDENTITY_REPAIR_FENCE_REGISTRY_ROOT,
  IDENTITY_REPAIR_IMPLEMENTATION_MODULE_PATH,
  IDENTITY_REPAIR_MUTATION_SURFACE_SCHEMA,
  IDENTITY_REPAIR_SCHEMA,
  IDENTITY_REPAIR_SNAPSHOT_FORMAT,
  buildDeleteRowSql,
  buildFindingCheckSqlForIsolatedTest,
  buildRootLockSql,
  buildSelectRowSql,
  buildSnapshotFindingCheckSqlForIsolatedTest,
  canonicalIdentityRepairEvidenceFile,
  canonicalIdentityRepairEvidencePath,
  canonicalIdentityRepairEvidencePathForIsolatedTest,
  canonicalJson,
  assertRepairImplementationBinding,
  executeIdentityBoundRepair,
  executeIdentityBoundRepairForIsolatedTest,
  identityRepairFenceKey,
  reconcileIdentityBoundRepairForIsolatedTest,
  inspectIdentityRepairSourceAuthorityForIsolatedTest,
  openRepairBundle,
  reconcileIdentityBoundRepair,
  repairRowIdentitySha256,
  restoreIdentityBoundSnapshot,
  validateRepairManifest,
  writeAllEvidenceBytesForTest,
} from './identity-bound-repair.mjs'

const ISOLATED_TEST_URL =
  'postgresql://supabase_admin:test@127.0.0.1:25432/sara_test_identity_repair_unit'
const PRODUCTION_SHAPED_URL = 'postgresql://supabase_admin:test@127.0.0.1:54322/sara'
const TEST_IMPLEMENTATION = Object.freeze({
  git_commit_sha: '1'.repeat(40),
  module_path: IDENTITY_REPAIR_IMPLEMENTATION_MODULE_PATH,
  module_sha256: '2'.repeat(64),
})

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function row(overrides = {}) {
  const value = {
    identity_sha256: '',
    leaf: { schema: 'repair_test', table: 'child_y2026m05', oid: '2001' },
    root: { schema: 'repair_test', table: 'child', oid: '2000' },
    primary_key: [{ column: 'id', type_oid: '2950', value_text: randomUUID() }],
    row_sha256: sha256('{"id":"fixture"}'),
    snapshot_file: 'child_y2026m05.ndjson',
    snapshot_line: 1,
    finding_ids: ['finding-a'],
    ...overrides,
  }
  value.identity_sha256 = repairRowIdentitySha256(value)
  return value
}

function finding(overrides = {}) {
  return {
    id: 'finding-a',
    constraint_oid: '3001',
    constraint_name: 'child_parent_fkey',
    child_table_oid: '2001',
    parent_legacy_inheritance: false,
    parent: {
      schema: 'repair_test',
      table: 'parent',
      oid: '1001',
      root: { schema: 'repair_test', table: 'parent', oid: '1001' },
    },
    child_columns: ['parent_id'],
    parent_columns: ['id'],
    confmatchtype: 's',
    ...overrides,
  }
}

function manifest(overrides = {}) {
  const repairRow = row()
  const value = {
    schema: IDENTITY_REPAIR_SCHEMA,
    repair_id: randomUUID(),
    created_at: new Date().toISOString(),
    journal_file: '',
    implementation: { ...TEST_IMPLEMENTATION },
    target: {
      system_identifier: '123456789',
      database_oid: '16384',
      database_name: 'sara_test_repair',
      server_version_num: '170006',
      role_name: 'supabase_admin',
    },
    snapshot: {
      format: IDENTITY_REPAIR_SNAPSHOT_FORMAT,
      files: [
        {
          relative_path: repairRow.snapshot_file,
          sha256: sha256('placeholder'),
          byte_length: 11,
          row_count: 1,
        },
      ],
    },
    mutation_surface: {
      schema: IDENTITY_REPAIR_MUTATION_SURFACE_SCHEMA,
      relations: [
        { ...repairRow.root, relation_kind: 'p' },
        { ...repairRow.leaf, relation_kind: 'r' },
      ],
      restore_columns: [
        {
          relation_oid: repairRow.root.oid,
          attribute_number: 1,
          column_name: 'id',
          type_oid: '2950',
          type_schema: 'pg_catalog',
          type_name: 'uuid',
          type_kind: 'b',
          generated_kind: '',
          identity_kind: '',
        },
        {
          relation_oid: repairRow.leaf.oid,
          attribute_number: 1,
          column_name: 'id',
          type_oid: '2950',
          type_schema: 'pg_catalog',
          type_name: 'uuid',
          type_kind: 'b',
          generated_kind: '',
          identity_kind: '',
        },
      ],
      restore_unsafe_evaluators: [],
      non_internal_triggers: [],
      rewrite_rules: [],
      referencing_foreign_keys: [],
    },
    findings: [finding()],
    rows: [repairRow],
    ...overrides,
  }
  value.journal_file = canonicalIdentityRepairEvidenceFile(value)
  return value
}

function bundleFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'sara-identity-repair-'))
  chmodSync(directory, 0o700)
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const value = manifest()
  const snapshotRecord = {
    identity_sha256: value.rows[0].identity_sha256,
    row_sha256: value.rows[0].row_sha256,
    row_json: '{"id":"fixture"}',
  }
  const snapshotBytes = `${JSON.stringify(snapshotRecord)}\n`
  value.snapshot.files[0].sha256 = sha256(snapshotBytes)
  value.snapshot.files[0].byte_length = Buffer.byteLength(snapshotBytes)
  const snapshotPath = join(directory, value.snapshot.files[0].relative_path)
  writeFileSync(snapshotPath, snapshotBytes, { mode: 0o600 })
  chmodSync(snapshotPath, 0o600)
  const manifestPath = join(directory, 'repair-manifest.json')
  const manifestBytes = `${JSON.stringify(value, null, 2)}\n`
  writeFileSync(manifestPath, manifestBytes, { mode: 0o600 })
  chmodSync(manifestPath, 0o600)
  return {
    directory,
    manifest: value,
    manifestPath,
    manifestSha256: sha256(manifestBytes),
    snapshotPath,
  }
}

function git(rootPath, arguments_) {
  return execFileSync('git', arguments_, {
    cwd: rootPath,
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim()
}

function committedRepairRepository(t) {
  const rootPath = mkdtempSync(join(tmpdir(), 'sara-identity-repair-source-'))
  t.after(() => rmSync(rootPath, { recursive: true, force: true }))
  const modulePath = join(rootPath, IDENTITY_REPAIR_IMPLEMENTATION_MODULE_PATH)
  mkdirSync(dirname(modulePath), { recursive: true })
  copyFileSync(join(process.cwd(), IDENTITY_REPAIR_IMPLEMENTATION_MODULE_PATH), modulePath)
  git(rootPath, ['init'])
  git(rootPath, ['add', IDENTITY_REPAIR_IMPLEMENTATION_MODULE_PATH])
  git(rootPath, [
    '-c',
    'user.name=SARA Test',
    '-c',
    'user.email=sara-test@example.invalid',
    'commit',
    '-m',
    'reviewed repair executor',
  ])
  return { rootPath, modulePath }
}

test('manifest binds the exact physical identity and whole-row snapshot', () => {
  const value = manifest()
  assert.equal(validateRepairManifest(value), value)
  assert.deepEqual(value.implementation, TEST_IMPLEMENTATION)
  assert.deepEqual(
    assertRepairImplementationBinding(value, TEST_IMPLEMENTATION),
    TEST_IMPLEMENTATION
  )
  assert.equal(
    value.rows[0].identity_sha256,
    sha256(
      canonicalJson({
        leaf_table_oid: value.rows[0].leaf.oid,
        root_table_oid: value.rows[0].root.oid,
        primary_key: value.rows[0].primary_key,
      })
    )
  )
})

test('manifest implementation binding rejects another commit, module, or module digest', () => {
  for (const implementation of [
    { ...TEST_IMPLEMENTATION, git_commit_sha: '3'.repeat(40) },
    { ...TEST_IMPLEMENTATION, module_path: 'scripts/db-integrity/foreign-key-check.mjs' },
    { ...TEST_IMPLEMENTATION, module_sha256: '4'.repeat(64) },
  ]) {
    const value = manifest({ implementation })
    if (implementation.module_path !== IDENTITY_REPAIR_IMPLEMENTATION_MODULE_PATH) {
      assert.throws(() => validateRepairManifest(value), /frozen executor module/u)
    } else {
      validateRepairManifest(value)
      assert.throws(
        () => assertRepairImplementationBinding(value, TEST_IMPLEMENTATION),
        (error) => error.code === 'REPAIR_IMPLEMENTATION_MISMATCH'
      )
    }
  }
})

test('source authority rejects dirty bytes and a clean foreign module root', (t) => {
  const first = committedRepairRepository(t)
  const second = committedRepairRepository(t)
  const authority = inspectIdentityRepairSourceAuthorityForIsolatedTest({
    url: ISOLATED_TEST_URL,
    rootPath: first.rootPath,
    executingModulePath: first.modulePath,
  })
  assert.equal(authority.git_commit_sha, git(first.rootPath, ['rev-parse', 'HEAD']))
  assert.equal(authority.module_path, IDENTITY_REPAIR_IMPLEMENTATION_MODULE_PATH)
  assert.equal(authority.module_sha256, sha256(readFileSync(first.modulePath)))

  const reviewedBytes = readFileSync(first.modulePath)
  writeFileSync(first.modulePath, Buffer.concat([reviewedBytes, Buffer.from('\n// dirty\n')]))
  assert.throws(
    () =>
      inspectIdentityRepairSourceAuthorityForIsolatedTest({
        url: ISOLATED_TEST_URL,
        rootPath: first.rootPath,
        executingModulePath: first.modulePath,
      }),
    (error) => error.code === 'REPAIR_SOURCE_DIRTY'
  )
  writeFileSync(first.modulePath, reviewedBytes)
  const untrackedPath = join(first.rootPath, 'untracked-executor.mjs')
  writeFileSync(untrackedPath, 'export const dirty = true\n')
  assert.throws(
    () =>
      inspectIdentityRepairSourceAuthorityForIsolatedTest({
        url: ISOLATED_TEST_URL,
        rootPath: first.rootPath,
        executingModulePath: first.modulePath,
      }),
    (error) => error.code === 'REPAIR_SOURCE_DIRTY'
  )
  rmSync(untrackedPath)

  assert.throws(
    () =>
      inspectIdentityRepairSourceAuthorityForIsolatedTest({
        url: ISOLATED_TEST_URL,
        rootPath: first.rootPath,
        executingModulePath: second.modulePath,
      }),
    (error) =>
      error.code === 'REPAIR_IMPLEMENTATION_MISMATCH' &&
      /differs from the checkout containing/u.test(error.message)
  )
})

test('isolated mutation binds the manifest to its explicit test authority before client use', async (t) => {
  const fixture = bundleFixture(t)
  const testFenceRegistryRoot = mkdtempSync(join(tmpdir(), 'sara-identity-repair-authority-fence-'))
  chmodSync(testFenceRegistryRoot, 0o700)
  t.after(() => rmSync(testFenceRegistryRoot, { recursive: true, force: true }))
  let clientFactoryRan = false
  const evidenceOutPath = canonicalIdentityRepairEvidencePathForIsolatedTest({
    manifest: fixture.manifest,
    url: ISOLATED_TEST_URL,
    testFenceRegistryRoot,
  })

  await assert.rejects(
    () =>
      executeIdentityBoundRepairForIsolatedTest({
        url: ISOLATED_TEST_URL,
        manifestPath: fixture.manifestPath,
        manifestSha256: fixture.manifestSha256,
        snapshotRoot: fixture.directory,
        evidenceOutPath,
        confirm: true,
        testFenceRegistryRoot,
        testImplementationAuthority: {
          ...TEST_IMPLEMENTATION,
          git_commit_sha: '3'.repeat(40),
        },
        clientFactory() {
          clientFactoryRan = true
          throw new Error('client factory must not run')
        },
      }),
    (error) => error.code === 'REPAIR_IMPLEMENTATION_MISMATCH'
  )
  assert.equal(clientFactoryRan, false)
})

test('evidence writes loop until every byte is written and reject stalled writes', () => {
  const expected = Buffer.from('short writes must not truncate the durable repair fence')
  const observed = Buffer.alloc(expected.length)
  const offsets = []
  const written = writeAllEvidenceBytesForTest(
    expected,
    (_descriptor, bytes, offset, remaining) => {
      const chunkLength = Math.min(3, remaining)
      offsets.push(offset)
      bytes.copy(observed, offset, offset, offset + chunkLength)
      return chunkLength
    }
  )
  assert.equal(written, expected.length)
  assert.deepEqual(observed, expected)
  assert.deepEqual(
    offsets,
    Array.from({ length: Math.ceil(expected.length / 3) }, (_, i) => i * 3)
  )

  assert.throws(
    () => writeAllEvidenceBytesForTest(expected, () => 0),
    (error) => error.code === 'REPAIR_EVIDENCE_WRITE_FAILED'
  )
})

test('isolated mutation requires a pre-existing owner-only fence registry before client use', async (t) => {
  const fixture = bundleFixture(t)
  const temporaryParent = mkdtempSync(join(tmpdir(), 'sara-identity-repair-missing-fence-'))
  chmodSync(temporaryParent, 0o700)
  t.after(() => rmSync(temporaryParent, { recursive: true, force: true }))
  const missingRegistryRoot = join(temporaryParent, 'registry')
  let clientFactoryRan = false

  await assert.rejects(
    () =>
      executeIdentityBoundRepairForIsolatedTest({
        url: ISOLATED_TEST_URL,
        manifestPath: fixture.manifestPath,
        manifestSha256: fixture.manifestSha256,
        snapshotRoot: fixture.directory,
        evidenceOutPath: join(
          missingRegistryRoot,
          canonicalIdentityRepairEvidenceFile(fixture.manifest)
        ),
        confirm: true,
        testFenceRegistryRoot: missingRegistryRoot,
        testImplementationAuthority: TEST_IMPLEMENTATION,
        clientFactory() {
          clientFactoryRan = true
          throw new Error('client factory must not run')
        },
      }),
    (error) =>
      error.code === 'INVALID_REPAIR_CONFIGURATION' &&
      /pre-existing owner-only real directory/u.test(error.message)
  )
  assert.equal(clientFactoryRan, false)
})

test('changed primary key, sibling partition, and changed row digest cannot reuse approval', () => {
  const value = manifest()
  const originalIdentity = value.rows[0].identity_sha256

  const changedKey = structuredClone(value)
  changedKey.rows[0].primary_key[0].value_text = randomUUID()
  assert.throws(() => validateRepairManifest(changedKey), /identity digest/u)

  const sibling = structuredClone(value)
  sibling.rows[0].leaf.table = 'child_y2026m06'
  sibling.rows[0].leaf.oid = '2002'
  sibling.findings[0].child_table_oid = '2002'
  assert.throws(() => validateRepairManifest(sibling), /identity digest/u)

  const changedDigest = structuredClone(value)
  changedDigest.rows[0].row_sha256 = sha256('changed')
  assert.equal(
    changedDigest.rows[0].identity_sha256,
    originalIdentity,
    'row digest and physical identity are independent bindings'
  )
  assert.notEqual(changedDigest.rows[0].row_sha256, value.rows[0].row_sha256)
})

test('manifest refuses every unbounded INSERT or DELETE mutation surface', () => {
  const trigger = manifest()
  trigger.mutation_surface.non_internal_triggers.push({
    trigger_oid: '4001',
    trigger_name: 'side_effect',
    relation_oid: trigger.rows[0].leaf.oid,
    enabled: 'O',
    trigger_type: 9,
  })
  assert.throws(
    () => validateRepairManifest(trigger),
    /no enabled non-internal INSERT\/DELETE trigger or rule/u
  )

  const rewrite = manifest()
  rewrite.mutation_surface.rewrite_rules.push({
    rule_oid: '4002',
    rule_name: 'side_effect',
    relation_oid: rewrite.rows[0].leaf.oid,
    event_type: '4',
    enabled: 'O',
  })
  assert.throws(
    () => validateRepairManifest(rewrite),
    /no enabled non-internal INSERT\/DELETE trigger or rule/u
  )

  for (const deleteAction of ['c', 'n', 'd']) {
    const foreignKey = manifest()
    foreignKey.mutation_surface.referencing_foreign_keys.push({
      constraint_oid: '4003',
      constraint_name: 'side_effect_fkey',
      child_table_oid: '5001',
      parent_table_oid: foreignKey.rows[0].leaf.oid,
      delete_action: deleteAction,
    })
    assert.throws(
      () => validateRepairManifest(foreignKey),
      /refuses CASCADE, SET NULL, and SET DEFAULT/u
    )
  }

  const evaluator = manifest()
  evaluator.mutation_surface.restore_unsafe_evaluators.push({
    category: 'check_constraint',
    relation_oid: evaluator.rows[0].leaf.oid,
    object_oid: '4004',
    object_name: 'side_effect_check',
    detail: 'true',
  })
  assert.throws(
    () => validateRepairManifest(evaluator),
    /no CHECK\/domain\/generated\/expression\/exclusion\/custom evaluation path/u
  )

  for (const unsafeColumn of [
    { type_schema: 'repair_test', type_oid: '5000' },
    { type_kind: 'd', type_oid: '5001' },
    { generated_kind: 's' },
  ]) {
    const unsafeRestore = manifest()
    Object.assign(unsafeRestore.mutation_surface.restore_columns[1], unsafeColumn)
    assert.throws(
      () => validateRepairManifest(unsafeRestore),
      /only core non-domain types and no generated expression/u
    )
  }
})

test('overlapping findings share one staged row and duplicate physical rows are refused', () => {
  const value = manifest()
  value.findings.push(
    finding({
      id: 'finding-b',
      constraint_oid: '3002',
      constraint_name: 'child_tenant_fkey',
      child_columns: ['tenant_id'],
      parent_columns: ['id'],
    })
  )
  value.rows[0].finding_ids = ['finding-a', 'finding-b']
  assert.equal(validateRepairManifest(value), value)

  const duplicate = structuredClone(value.rows[0])
  duplicate.snapshot_line = 2
  value.rows.push(duplicate)
  value.snapshot.files[0].row_count = 2
  assert.throws(() => validateRepairManifest(value), /repeats a physical row/u)
})

test('root locks are deduplicated and deletion SQL is leaf- and stage-bound', () => {
  const first = row()
  const second = row({
    leaf: { schema: 'repair_test', table: 'child_y2026m06', oid: '2002' },
    snapshot_file: 'child_y2026m06.ndjson',
  })
  second.identity_sha256 = repairRowIdentitySha256(second)
  const locks = buildRootLockSql({ rows: [first, second], findings: [finding()] })
  assert.deepEqual(locks, [
    'LOCK TABLE "repair_test"."parent" IN ACCESS EXCLUSIVE MODE',
    'LOCK TABLE "repair_test"."child" IN ACCESS EXCLUSIVE MODE',
  ])
  assert.deepEqual(
    buildRootLockSql({ rows: [first, second], findings: [finding()] }, { mode: 'SHARE' }),
    [
      'LOCK TABLE "repair_test"."parent" IN SHARE MODE',
      'LOCK TABLE "repair_test"."child" IN SHARE MODE',
    ]
  )

  const selected = buildSelectRowSql(first)
  assert.match(selected.text, /FROM ONLY "repair_test"\."child_y2026m05"/u)
  assert.match(selected.text, /candidate\.tableoid = 2001::oid/u)
  assert.match(selected.text, /FOR UPDATE/u)

  const deletion = buildDeleteRowSql(first)
  assert.match(deletion.text, /DELETE FROM ONLY "repair_test"\."child_y2026m05"/u)
  assert.match(deletion.text, /pg_temp\.sara_identity_repair_stage/u)
  assert.match(deletion.text, /RETURNING candidate\.tableoid/u)
  assert.deepEqual(deletion.values, [first.identity_sha256, first.primary_key[0].value_text])
})

test('repair rechecks legacy-inheritance findings with exact FK parent scope', () => {
  const repairRow = row()
  const legacyFinding = finding({ parent_legacy_inheritance: true })
  assert.match(
    buildFindingCheckSqlForIsolatedTest(repairRow, legacyFinding).text,
    /FROM ONLY "repair_test"\."parent" AS parent/u
  )
  assert.match(
    buildSnapshotFindingCheckSqlForIsolatedTest(repairRow, legacyFinding, {
      row_json: '{"id":"fixture"}',
    }).text,
    /FROM ONLY "repair_test"\."parent" AS parent/u
  )
  assert.doesNotMatch(
    buildFindingCheckSqlForIsolatedTest(repairRow, finding()).text,
    /FROM ONLY "repair_test"\."parent" AS parent/u
  )
})

test('a referenced parent leaf locks its reviewed partition root, not only the leaf name', () => {
  const repairRow = row()
  const parentLeafFinding = finding({
    parent: {
      schema: 'repair_test',
      table: 'parent_y2026m05',
      oid: '1002',
      root: { schema: 'repair_test', table: 'parent', oid: '1000' },
    },
  })
  assert.deepEqual(buildRootLockSql({ rows: [repairRow], findings: [parentLeafFinding] }), [
    'LOCK TABLE "repair_test"."parent" IN ACCESS EXCLUSIVE MODE',
    'LOCK TABLE "repair_test"."child" IN ACCESS EXCLUSIVE MODE',
  ])
  const value = manifest({ findings: [parentLeafFinding], rows: [repairRow] })
  value.journal_file = canonicalIdentityRepairEvidenceFile(value)
  assert.throws(() => validateRepairManifest(value), /parent-partition implementation clone/u)
})

test('manifest and every snapshot checksum are revalidated from owner-only open files', (t) => {
  const fixture = bundleFixture(t)
  const bundle = openRepairBundle({
    manifestPath: fixture.manifestPath,
    manifestSha256: fixture.manifestSha256,
    snapshotRoot: fixture.directory,
  })
  try {
    assert.equal(bundle.snapshotRows.size, 1)
    bundle.revalidate()
  } finally {
    bundle.close()
  }

  const bytes = readFileSync(fixture.snapshotPath, 'utf8')
  writeFileSync(fixture.snapshotPath, bytes.replace('fixture', 'tampered'), { mode: 0o600 })
  chmodSync(fixture.snapshotPath, 0o600)
  assert.throws(
    () =>
      openRepairBundle({
        manifestPath: fixture.manifestPath,
        manifestSha256: fixture.manifestSha256,
        snapshotRoot: fixture.directory,
      }),
    /checksum/u
  )
})

test('same-count substitution cannot be represented by changing only a reviewed count', () => {
  const value = manifest()
  assert.equal(Object.hasOwn(value, 'expected_row_count'), false)
  assert.equal(Object.hasOwn(value.snapshot, 'expected_deleted_count'), false)
  assert.equal(value.rows.length, 1)
  assert.ok(value.rows[0].identity_sha256)
  assert.ok(value.rows[0].row_sha256)
})

test('the canonical fence cannot be changed by reauthoring repair identity or journal name', () => {
  const first = manifest()
  const reauthored = structuredClone(first)
  reauthored.repair_id = randomUUID()
  reauthored.created_at = new Date(Date.now() + 1_000).toISOString()

  assert.equal(identityRepairFenceKey(reauthored), identityRepairFenceKey(first))
  assert.equal(
    canonicalIdentityRepairEvidenceFile(reauthored),
    canonicalIdentityRepairEvidenceFile(first)
  )

  reauthored.journal_file = 'caller-selected-evidence.json'
  assert.throws(
    () => validateRepairManifest(reauthored),
    /canonical target-and-identity-set fence/u
  )
})

test('copying and reauthoring a bundle under a new root cannot relocate its fence', (t) => {
  const first = bundleFixture(t)
  const relocatedRoot = mkdtempSync(join(tmpdir(), 'sara-identity-repair-relocated-'))
  const testFenceRegistryRoot = mkdtempSync(join(tmpdir(), 'sara-identity-repair-fence-unit-'))
  chmodSync(relocatedRoot, 0o700)
  chmodSync(testFenceRegistryRoot, 0o700)
  t.after(() => rmSync(relocatedRoot, { recursive: true, force: true }))
  t.after(() => rmSync(testFenceRegistryRoot, { recursive: true, force: true }))

  const reauthored = structuredClone(first.manifest)
  reauthored.repair_id = randomUUID()
  reauthored.created_at = new Date(Date.now() + 1_000).toISOString()
  reauthored.journal_file = canonicalIdentityRepairEvidenceFile(reauthored)
  const relocatedSnapshotPath = join(relocatedRoot, reauthored.snapshot.files[0].relative_path)
  copyFileSync(first.snapshotPath, relocatedSnapshotPath)
  chmodSync(relocatedSnapshotPath, 0o600)
  const relocatedManifestBytes = `${JSON.stringify(reauthored, null, 2)}\n`
  const relocatedManifestPath = join(relocatedRoot, 'repair-manifest.json')
  writeFileSync(relocatedManifestPath, relocatedManifestBytes, { mode: 0o600 })
  chmodSync(relocatedManifestPath, 0o600)

  const relocatedBundle = openRepairBundle({
    manifestPath: relocatedManifestPath,
    manifestSha256: sha256(relocatedManifestBytes),
    snapshotRoot: relocatedRoot,
  })
  relocatedBundle.close()

  const originalFence = canonicalIdentityRepairEvidencePathForIsolatedTest({
    manifest: first.manifest,
    url: ISOLATED_TEST_URL,
    testFenceRegistryRoot,
  })
  const relocatedFence = canonicalIdentityRepairEvidencePathForIsolatedTest({
    manifest: reauthored,
    url: ISOLATED_TEST_URL,
    testFenceRegistryRoot,
  })
  assert.equal(relocatedFence, originalFence)
  assert.equal(dirname(relocatedFence), testFenceRegistryRoot)
  assert.ok(!relocatedFence.startsWith(`${resolve(first.directory)}${sep}`))
  assert.ok(!relocatedFence.startsWith(`${resolve(relocatedRoot)}${sep}`))
  assert.equal(
    IDENTITY_REPAIR_FENCE_REGISTRY_ROOT,
    '/srv/sara/backups/infra/db-restore/db-integrity/identity-repair-fences'
  )
  assert.equal(
    LEGACY_IDENTITY_REPAIR_FENCE_REGISTRY_ROOT,
    '/srv/sara/tmp_sara/db-integrity/identity-repair-fences'
  )
  assert.equal(
    canonicalIdentityRepairEvidencePath(first.manifest),
    join(IDENTITY_REPAIR_FENCE_REGISTRY_ROOT, first.manifest.journal_file)
  )
})

test('legacy identity-repair fences block new mutation and unresolved legacy reconciliation fails closed', async (t) => {
  const fixture = bundleFixture(t)
  const destinationRoot = mkdtempSync(join(tmpdir(), 'sara-identity-repair-new-fence-'))
  const legacyRoot = mkdtempSync(join(tmpdir(), 'sara-identity-repair-old-fence-'))
  chmodSync(destinationRoot, 0o700)
  chmodSync(legacyRoot, 0o700)
  t.after(() => rmSync(destinationRoot, { recursive: true, force: true }))
  t.after(() => rmSync(legacyRoot, { recursive: true, force: true }))
  const legacyPath = join(
    legacyRoot,
    canonicalIdentityRepairEvidenceFile(fixture.manifest, 'delete')
  )
  writeFileSync(legacyPath, 'retained legacy fence\n', { mode: 0o600 })
  let clientFactoryRan = false
  const mutationOptions = {
    url: ISOLATED_TEST_URL,
    manifestPath: fixture.manifestPath,
    manifestSha256: fixture.manifestSha256,
    snapshotRoot: fixture.directory,
    evidenceOutPath: join(
      destinationRoot,
      canonicalIdentityRepairEvidenceFile(fixture.manifest, 'delete')
    ),
    confirm: true,
    testFenceRegistryRoot: destinationRoot,
    testLegacyFenceRegistryRoot: legacyRoot,
    testImplementationAuthority: TEST_IMPLEMENTATION,
    clientFactory() {
      clientFactoryRan = true
      throw new Error('database client must not run when a legacy fence exists')
    },
  }

  await assert.rejects(
    () => executeIdentityBoundRepairForIsolatedTest(mutationOptions),
    (error) => error.code === 'REPAIR_EVIDENCE_EXISTS'
  )
  assert.equal(clientFactoryRan, false)

  const target = fixture.manifest.target
  const rows = fixture.manifest.rows
    .map((entry) => ({
      identity_sha256: entry.identity_sha256,
      row_sha256: entry.row_sha256,
    }))
    .sort((left, right) => left.identity_sha256.localeCompare(right.identity_sha256))
  const identityDigests = rows.map((entry) => entry.identity_sha256).sort()
  const rowDigests = rows.map((entry) => entry.row_sha256).sort()
  const evidence = {
    schema: 'sara.db-integrity-identity-repair-evidence.v3',
    status: 'prepared',
    repair_id: fixture.manifest.repair_id,
    operation: 'delete',
    recorded_at: new Date().toISOString(),
    manifest_sha256: fixture.manifestSha256,
    fence_key: identityRepairFenceKey(fixture.manifest),
    target: {
      system_identifier: target.system_identifier,
      database_oid: target.database_oid,
      database_name: target.database_name,
      server_version_num: target.server_version_num,
      role_name: target.role_name,
    },
    rows,
    row_count: rows.length,
    identity_set_sha256: sha256(canonicalJson(identityDigests)),
    row_digest_set_sha256: sha256(canonicalJson(rowDigests)),
    finding_ids: [...new Set(fixture.manifest.rows.flatMap((entry) => entry.finding_ids))].sort(),
  }
  writeFileSync(legacyPath, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 })
  clientFactoryRan = false
  await assert.rejects(
    () =>
      reconcileIdentityBoundRepairForIsolatedTest({
        ...mutationOptions,
        evidenceOutPath: join(
          destinationRoot,
          canonicalIdentityRepairEvidenceFile(fixture.manifest, 'delete')
        ),
      }),
    (error) => error.code === 'LEGACY_REPAIR_EVIDENCE_UNRESOLVED'
  )
  assert.equal(clientFactoryRan, false)
  assert.equal(readFileSync(legacyPath, 'utf8'), `${JSON.stringify(evidence, null, 2)}\n`)
})

function productionCallOptions(overrides = {}) {
  return {
    rootPath: process.cwd(),
    url: PRODUCTION_SHAPED_URL,
    manifestPath: '/does-not-exist/repair-manifest.json',
    manifestSha256: 'a'.repeat(64),
    snapshotRoot: '/does-not-exist/snapshot',
    evidenceOutPath: '/does-not-exist/evidence.json',
    confirm: true,
    ...overrides,
  }
}

test('the retired process registry override is rejected before artifact or database access', async () => {
  const previous = process.env.SARA_IDENTITY_REPAIR_FENCE_REGISTRY_ROOT
  process.env.SARA_IDENTITY_REPAIR_FENCE_REGISTRY_ROOT =
    '/tmp/sara-identity-repair-fence-retired-override'
  try {
    await assert.rejects(
      () => executeIdentityBoundRepair(productionCallOptions()),
      (error) => error.code === 'INVALID_REPAIR_CONFIGURATION'
    )
  } finally {
    if (previous === undefined) {
      delete process.env.SARA_IDENTITY_REPAIR_FENCE_REGISTRY_ROOT
    } else {
      process.env.SARA_IDENTITY_REPAIR_FENCE_REGISTRY_ROOT = previous
    }
  }
})

test('the CLI cannot revive the retired registry override on a production-shaped target', () => {
  const cli = spawnSync(
    process.execPath,
    [
      join(process.cwd(), 'scripts/db-integrity/identity-bound-repair.mjs'),
      'repair',
      '--root',
      process.cwd(),
      '--url',
      PRODUCTION_SHAPED_URL,
      '--manifest',
      '/does-not-exist/repair-manifest.json',
      '--manifest-sha256',
      'a'.repeat(64),
      '--snapshot-root',
      '/does-not-exist/snapshot',
      '--evidence-out',
      '/tmp/caller-selected-repair-fence.json',
      '--confirm',
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        SARA_IDENTITY_REPAIR_FENCE_REGISTRY_ROOT:
          '/tmp/sara-identity-repair-fresh-production-bypass',
      },
    }
  )
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /INVALID_REPAIR_CONFIGURATION/u)
  assert.doesNotMatch(cli.stderr, /ENOENT|does-not-exist/u)
})

test('production rejects a clean foreign repository before artifact or database access', async (t) => {
  const foreign = committedRepairRepository(t)
  await assert.rejects(
    () =>
      executeIdentityBoundRepair(
        productionCallOptions({
          rootPath: foreign.rootPath,
        })
      ),
    (error) =>
      error.code === 'REPAIR_IMPLEMENTATION_MISMATCH' &&
      /executing identity-repair module/u.test(error.message) &&
      !/ENOENT|does-not-exist|ECONN/u.test(error.message)
  )

  const cli = spawnSync(
    process.execPath,
    [
      join(process.cwd(), IDENTITY_REPAIR_IMPLEMENTATION_MODULE_PATH),
      'repair',
      '--root',
      foreign.rootPath,
      '--url',
      PRODUCTION_SHAPED_URL,
      '--manifest',
      '/does-not-exist/repair-manifest.json',
      '--manifest-sha256',
      'a'.repeat(64),
      '--snapshot-root',
      '/does-not-exist/snapshot',
      '--evidence-out',
      '/does-not-exist/evidence.json',
      '--confirm',
    ],
    { encoding: 'utf8' }
  )
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /REPAIR_IMPLEMENTATION_MISMATCH/u)
  assert.match(cli.stderr, /executing identity-repair module/u)
  assert.doesNotMatch(cli.stderr, /ENOENT|does-not-exist|ECONN/u)
})

test('a temporary registry is refused for a production-shaped target before hooks can run', async (t) => {
  const testFenceRegistryRoot = mkdtempSync(
    join(tmpdir(), 'sara-identity-repair-fence-unsafe-target-')
  )
  chmodSync(testFenceRegistryRoot, 0o700)
  t.after(() => rmSync(testFenceRegistryRoot, { recursive: true, force: true }))
  let hookRan = false
  const { rootPath: _rootPath, ...unsafeTestOptions } = productionCallOptions({
    testFenceRegistryRoot,
    beforeDelete: () => {
      hookRan = true
    },
  })

  await assert.rejects(
    () => executeIdentityBoundRepairForIsolatedTest(unsafeTestOptions),
    (error) => error.code === 'UNSAFE_TEST_REPAIR_TARGET'
  )
  assert.equal(hookRan, false)
})

test('production repair APIs reject executable hooks and client factories before use', async () => {
  const cases = [
    {
      run: executeIdentityBoundRepair,
      property: 'beforeDelete',
    },
    {
      run: executeIdentityBoundRepair,
      property: 'afterCommitBeforeVerify',
    },
    {
      run: executeIdentityBoundRepair,
      property: 'clientFactory',
    },
    {
      run: executeIdentityBoundRepair,
      property: 'verificationClientFactory',
    },
    {
      run: executeIdentityBoundRepair,
      property: 'implementationAuthority',
    },
    {
      run: executeIdentityBoundRepair,
      property: 'executingModulePath',
    },
    {
      run: restoreIdentityBoundSnapshot,
      property: 'afterCommitBeforeVerify',
    },
    {
      run: restoreIdentityBoundSnapshot,
      property: 'clientFactory',
    },
    {
      run: reconcileIdentityBoundRepair,
      property: 'clientFactory',
    },
  ]

  for (const { run, property } of cases) {
    let executableRan = false
    await assert.rejects(
      () =>
        run(
          productionCallOptions({
            [property]: () => {
              executableRan = true
            },
          })
        ),
      (error) => error.code === 'INVALID_REPAIR_OPTIONS'
    )
    assert.equal(executableRan, false, `${property} unexpectedly executed`)
  }
})
