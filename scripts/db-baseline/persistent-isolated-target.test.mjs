import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

import { canonicalJson, sha256 } from './lib.mjs'
import {
  PERSISTENT_DEMO_DATABASE,
  PERSISTENT_DEMO_HOST,
  PERSISTENT_DEMO_PORT,
  assertPersistentDemoApplyBinding,
  buildPersistentDemoPreflight,
  parsePersistentDemoDockerObservation,
  validatePersistentDemoDatabaseUrl,
  validatePersistentDemoPreflight,
} from './persistent-isolated-target.mjs'
import {
  ARCHIVE_ONLY_REFUSAL,
  buildCanonicalForwardCommand,
  buildCanonicalForwardSequence,
  buildPersistentDemoResult,
} from './provision-demo-v2.mjs'

const PASSWORD = 'not-written-to-evidence'
const URL = `postgresql://postgres:${PASSWORD}@${PERSISTENT_DEMO_HOST}:${PERSISTENT_DEMO_PORT}/${PERSISTENT_DEMO_DATABASE}`
const IMAGE = `public.ecr.aws/supabase/postgres@sha256:${'a'.repeat(64)}`
const CONTAINER_ID = 'b'.repeat(64)
const IMAGE_ID = `sha256:${'c'.repeat(64)}`
const LABELS = Object.freeze({
  'com.docker.compose.project': 'sara-demo',
  'com.docker.compose.service': 'db',
  'com.docker.compose.version': '2.39.2',
})

test('direct Database-v2 Demo provisioning is permanently archive-only', () => {
  const result = spawnSync(
    process.execPath,
    ['scripts/db-baseline/provision-demo-v2.mjs', 'plan'],
    {
      encoding: 'utf8',
      timeout: 10_000,
    }
  )
  assert.equal(result.status, 78)
  assert.match(result.stderr, new RegExp(ARCHIVE_ONLY_REFUSAL, 'u'))
  assert.equal(result.stdout, '')
})

function dockerObservation(overrides = {}) {
  return parsePersistentDemoDockerObservation({
    databaseUrl: URL,
    expectedImageDigest: IMAGE,
    inspection: {
      Id: CONTAINER_ID,
      Name: '/sara-demo-db-1',
      Image: IMAGE_ID,
      Running: true,
      Labels: LABELS,
      Ports: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '55322' }] },
      ...overrides,
    },
    imageInspection: { Id: IMAGE_ID, RepoDigests: [IMAGE] },
  })
}

function contract() {
  return Object.freeze({
    contract_sha256: 'd'.repeat(64),
    baseline_manifest_sha256: 'e'.repeat(64),
    image_digest: IMAGE,
    server_version_num: '170006',
  })
}

function identity(overrides = {}) {
  return Object.freeze({
    system_identifier: '7612345678901234567',
    database_oid: '16384',
    database_name: 'postgres',
    role_name: 'postgres',
    server_version_num: '170006',
    fresh_sara_database: true,
    ...overrides,
  })
}

test('persistent Demo URL admits only the exact 55322 postgres admin target', () => {
  assert.deepEqual(validatePersistentDemoDatabaseUrl(URL), {
    host: '127.0.0.1',
    port: 55_322,
    database: 'postgres',
    role: 'postgres',
  })
  assert.throws(
    () => validatePersistentDemoDatabaseUrl(URL.replace(':55322/', ':54322/')),
    /protected shared database target 127\.0\.0\.1:54322/u
  )
  assert.throws(
    () => validatePersistentDemoDatabaseUrl(URL.replace('127.0.0.1', 'localhost')),
    /exact persistent isolated target/u
  )
  assert.throws(
    () => validatePersistentDemoDatabaseUrl(URL.replace('/postgres', '/sara_demo')),
    /exact persistent isolated target/u
  )
})

test('persistent Demo Docker proof requires exact Compose labels, image and loopback binding', () => {
  const observed = dockerObservation()
  assert.equal(observed.compose_project, 'sara-demo')
  assert.equal(observed.compose_service, 'db')
  assert.equal(observed.image_digest, IMAGE)
  assert.equal(observed.labels_sha256, sha256(canonicalJson(LABELS)))

  assert.throws(
    () => dockerObservation({ Labels: { ...LABELS, 'com.docker.compose.project': 'sara-dev' } }),
    /Compose project\/service labels/u
  )
  assert.throws(
    () =>
      dockerObservation({
        Ports: { '5432/tcp': [{ HostIp: '0.0.0.0', HostPort: '55322' }] },
      }),
    /exact loopback port 55322/u
  )
})

test('apply is exhaustively rebound to its same-run fresh preflight', () => {
  const docker = dockerObservation()
  const databaseIdentity = identity()
  const preflight = buildPersistentDemoPreflight({
    runId: '7828c40a-6ef7-46cf-80f0-3fe3c4b062e5',
    createdAt: '2026-08-24T16:45:00.000Z',
    gitCommitSha: 'f'.repeat(40),
    contract: contract(),
    docker,
    identity: databaseIdentity,
  })
  assert.equal(validatePersistentDemoPreflight(structuredClone(preflight)).sha256, preflight.sha256)
  assert.equal(JSON.stringify(preflight).includes(PASSWORD), false)
  assert.equal(
    assertPersistentDemoApplyBinding({
      preflight,
      runId: preflight.run_id,
      confirmSystemIdentifier: databaseIdentity.system_identifier,
      gitCommitSha: preflight.git_commit_sha,
      docker,
      identity: databaseIdentity,
    }).target.system_identifier,
    databaseIdentity.system_identifier
  )

  assert.throws(
    () =>
      assertPersistentDemoApplyBinding({
        preflight,
        runId: '6aa525e6-92d1-4aad-9271-a87beb6b85a7',
        confirmSystemIdentifier: databaseIdentity.system_identifier,
        gitCommitSha: preflight.git_commit_sha,
        docker,
        identity: databaseIdentity,
      }),
    /same-run preflight/u
  )
  assert.throws(
    () =>
      assertPersistentDemoApplyBinding({
        preflight,
        runId: preflight.run_id,
        confirmSystemIdentifier: databaseIdentity.system_identifier,
        gitCommitSha: preflight.git_commit_sha,
        docker,
        identity: identity({ system_identifier: '7699999999999999999' }),
      }),
    /between preflight and apply/u
  )
})

test('preflight digest rejects field changes', () => {
  const preflight = buildPersistentDemoPreflight({
    runId: '7828c40a-6ef7-46cf-80f0-3fe3c4b062e5',
    createdAt: '2026-08-24T16:45:00.000Z',
    gitCommitSha: 'f'.repeat(40),
    contract: contract(),
    docker: dockerObservation(),
    identity: identity(),
  })
  const changed = structuredClone(preflight)
  changed.target.port = 54_322
  assert.throws(() => validatePersistentDemoPreflight(changed), /invalid or changed/u)
})

test('provisioner delegates every v2 action to the sole canonical CLI without secret arguments', () => {
  const docker = dockerObservation()
  const databaseIdentity = identity()
  const preflight = buildPersistentDemoPreflight({
    runId: '7828c40a-6ef7-46cf-80f0-3fe3c4b062e5',
    createdAt: '2026-08-24T16:45:00.000Z',
    gitCommitSha: 'f'.repeat(40),
    contract: contract(),
    docker,
    identity: databaseIdentity,
  })
  const binding = assertPersistentDemoApplyBinding({
    preflight,
    runId: preflight.run_id,
    confirmSystemIdentifier: databaseIdentity.system_identifier,
    gitCommitSha: preflight.git_commit_sha,
    docker,
    identity: databaseIdentity,
  })
  const provision = buildCanonicalForwardCommand({
    mode: 'provision',
    binding,
    role: 'postgres',
  })
  assert.deepEqual(provision.slice(0, 2), ['scripts/db-forward-shared/cli.mjs', 'provision'])
  assert.ok(provision.includes('database/forward/manifest.v2.json'))
  assert.equal(provision.join(' ').includes(PASSWORD), false)

  const sequence = buildCanonicalForwardSequence({
    binding,
    adminRole: 'postgres',
    planPath: '/evidence/plan.json',
    backupEvidencePath: '/evidence/backup.json',
    backupRoot: '/evidence/backup',
    integrityReportPath: '/evidence/integrity.json',
    pendingMigrationIds: ['20260807000000_add_user_preferences_ui_locale'],
  })
  assert.deepEqual(
    sequence.map((command) => command[1]),
    ['plan', 'preflight', 'stage-locale-transition', 'apply', 'verify']
  )
  assert.ok(sequence.every((command) => command[0] === 'scripts/db-forward-shared/cli.mjs'))
})

test('result envelope preserves non-empty snake_case CLI apply IDs and refuses camelCase drift', () => {
  const preflight = buildPersistentDemoPreflight({
    runId: '7828c40a-6ef7-46cf-80f0-3fe3c4b062e5',
    createdAt: '2026-08-24T16:45:00.000Z',
    gitCommitSha: 'f'.repeat(40),
    contract: contract(),
    docker: dockerObservation(),
    identity: identity(),
  })
  const prepared = {
    prepared_at: '2026-08-24T16:50:00.000Z',
    baseline_manifest_sha256: 'e'.repeat(64),
    baseline_contract_sha256: 'd'.repeat(64),
    applied_components: ['platform-prerequisites'],
    applied_files: [{ path: 'baseline.sql', sha256: '1'.repeat(64) }],
    pre_v2_migrations: [{ id: '20260724000000_atomic_unit_source_processing_v1' }],
    adoption_evidence_sha256: '2'.repeat(64),
  }
  const result = buildPersistentDemoResult({
    runId: preflight.run_id,
    completedAt: '2026-08-24T17:00:00.000Z',
    gitCommitSha: preflight.git_commit_sha,
    preflight,
    prepared,
    pendingMigrationIds: ['20260729000000_asset_document_parent_candidate_index_match_v1'],
    applyResult: {
      mode: 'apply',
      applied_ids: ['first', 'second'],
      applied_this_run_ids: ['second'],
      pending_ids: [],
    },
    verifyResult: { mode: 'verify', applied_ids: ['first', 'second'], pending_ids: [] },
    backupEvidenceSha256: '3'.repeat(64),
  })
  assert.deepEqual(result.applied_v2_migration_ids, ['second'])
  assert.equal(result.applied_v2_migration_count, 1)
  assert.equal(result.final_v2_migration_count, 2)

  assert.throws(
    () =>
      buildPersistentDemoResult({
        runId: preflight.run_id,
        completedAt: '2026-08-24T17:00:00.000Z',
        gitCommitSha: preflight.git_commit_sha,
        preflight,
        prepared,
        pendingMigrationIds: ['second'],
        applyResult: {
          mode: 'apply',
          applied_ids: ['first', 'second'],
          applied_this_run_ids: ['second'],
          pending_ids: [],
        },
        verifyResult: { mode: 'verify', applied_ids: ['first'], pending_ids: [] },
        backupEvidenceSha256: '3'.repeat(64),
      }),
    /unexpected shape/u
  )

  assert.throws(
    () =>
      buildPersistentDemoResult({
        runId: preflight.run_id,
        completedAt: '2026-08-24T17:00:00.000Z',
        gitCommitSha: preflight.git_commit_sha,
        preflight,
        prepared,
        pendingMigrationIds: [],
        applyResult: { appliedIds: ['silently-lost'], appliedThisRunIds: ['silently-lost'] },
        verifyResult: { mode: 'verify' },
        backupEvidenceSha256: '3'.repeat(64),
      }),
    /unexpected shape/u
  )
})
