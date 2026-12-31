import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  SNAPSHOT_METADATA_SCHEMA,
  assessRepositorySnapshot,
  assessSnapshotStaleness,
} from './snapshot-staleness.mjs'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const snapshot = Buffer.from('frozen schema')
const snapshotSha256 = createHash('sha256').update(snapshot).digest('hex')
const baselineSha256 = 'b'.repeat(64)
const migrationIds = ['20260724000000_first', '20260724010000_second', '20260724020000_third']

function fixture(head = null) {
  return {
    metadata: {
      schema: SNAPSHOT_METADATA_SCHEMA,
      snapshot_path: 'scripts/test-db/schema/public-schema.sql',
      snapshot_sha256: snapshotSha256,
      baseline_manifest_sha256: baselineSha256,
      forward_migration_head: head,
    },
    baselineManifest: {
      sha256: baselineSha256,
      components: [
        {
          id: 'application-schema',
          files: [
            {
              path: 'scripts/test-db/schema/public-schema.sql',
              sha256: snapshotSha256,
            },
          ],
        },
      ],
    },
    forwardManifest: {
      migrations: migrationIds.map((id) => ({ id })),
    },
    snapshot,
  }
}

test('reports every forward migration when the snapshot is at the baseline', () => {
  const result = assessSnapshotStaleness(fixture())
  assert.equal(result.behind, 3)
  assert.equal(result.current, false)
  assert.match(result.message, /^snapshot is 3 migrations behind database\/forward\/manifest\.json/)
})

test('counts migrations after a recorded forward head', () => {
  const result = assessSnapshotStaleness(fixture(migrationIds[1]))
  assert.equal(result.behind, 1)
  assert.equal(result.snapshotHead, migrationIds[1])
})

test('accepts a snapshot at the validated manifest head', () => {
  const result = assessSnapshotStaleness(fixture(migrationIds[2]))
  assert.equal(result.behind, 0)
  assert.equal(result.current, true)
})

test('rejects a snapshot head absent from the manifest', () => {
  assert.throws(
    () => assessSnapshotStaleness(fixture('20260724030000_missing')),
    /is absent from database\/forward\/manifest\.json/
  )
})

test('rejects snapshot bytes that do not match their provenance', () => {
  const input = fixture()
  input.snapshot = Buffer.from('different schema')
  assert.throws(
    () => assessSnapshotStaleness(input),
    /snapshot SQL checksum does not match snapshot metadata/
  )
})

test('the repository snapshot fails loudly with the dynamic migration count', () => {
  const result = assessRepositorySnapshot({ rootPath: repositoryRoot })
  assert.equal(result.behind, result.migrationCount)
  assert.ok(result.behind > 0)

  const invocation = spawnSync(
    process.execPath,
    ['scripts/test-db/snapshot-staleness.mjs', '--root', repositoryRoot],
    { cwd: repositoryRoot, encoding: 'utf8' }
  )
  assert.equal(invocation.status, 1)
  assert.match(invocation.stderr, new RegExp(`snapshot is ${result.behind} migrations behind`))
})

test('the archived snapshot guard is not part of the active Schema V1 lifecycle', () => {
  const script = readFileSync(resolve(repositoryRoot, 'scripts/test-db/sara-test-db'), 'utf8')
  const reset = script.indexOf('reset() (')
  const bootstrap = script.indexOf('bootstrap() (')
  const runCommand = script.indexOf('run_command() (')
  const status = script.indexOf('status() {', runCommand)
  assert.doesNotMatch(script.slice(reset, bootstrap), /assert_clone_snapshot_current/u)
  assert.doesNotMatch(script.slice(bootstrap, runCommand), /assert_clone_snapshot_current/u)
  assert.doesNotMatch(script.slice(runCommand, status), /assert_clone_snapshot_current/u)
  assert.match(script.slice(reset, bootstrap), /assert_schema_v1_prerequisites/u)
  assert.match(script.slice(bootstrap, runCommand), /assert_schema_v1_prerequisites/u)
})
