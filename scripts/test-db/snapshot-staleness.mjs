#!/usr/bin/env node

import { readFileSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { sha256, verifyManifestFiles } from '../db-baseline/lib.mjs'
import { validateForwardManifest } from '../db-baseline/runner.mjs'

export const SNAPSHOT_METADATA_SCHEMA = 'sara.test-db-schema-snapshot.v1'
export const SNAPSHOT_METADATA_PATH = 'scripts/test-db/schema/public-schema.metadata.json'
export const BASELINE_MANIFEST_PATH = 'database/baseline/manifest.json'
export const FORWARD_MANIFEST_PATH = 'database/forward/manifest.json'

const SHA256_PATTERN = /^[a-f0-9]{64}$/
const MIGRATION_ID_PATTERN = /^[0-9]{14}_[a-z0-9][a-z0-9_]*$/

function fail(message) {
  throw new Error(message)
}

function exactKeys(value, expectedKeys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${label} must be an object`)
  }
  const actual = Object.keys(value).sort()
  const expected = [...expectedKeys].sort()
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    fail(`${label} must contain exactly: ${expected.join(', ')}`)
  }
}

function readJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    fail(`${label} is not valid JSON: ${error.message}`)
  }
}

function resolveContainedPath(rootPath, relativePath, label) {
  if (typeof relativePath !== 'string' || relativePath.length === 0) {
    fail(`${label} must be a non-empty repository-relative path`)
  }
  const absolutePath = resolve(rootPath, relativePath)
  const fromRoot = relative(resolve(rootPath), absolutePath)
  if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || fromRoot === '') {
    fail(`${label} must resolve to a file below the repository root`)
  }
  return absolutePath
}

function validateMetadata(metadata) {
  exactKeys(
    metadata,
    [
      'schema',
      'snapshot_path',
      'snapshot_sha256',
      'baseline_manifest_sha256',
      'forward_migration_head',
    ],
    'snapshot metadata'
  )
  if (metadata.schema !== SNAPSHOT_METADATA_SCHEMA) {
    fail(`snapshot metadata must use ${SNAPSHOT_METADATA_SCHEMA}`)
  }
  if (!SHA256_PATTERN.test(metadata.snapshot_sha256)) {
    fail('snapshot metadata snapshot_sha256 must be a lowercase SHA-256 digest')
  }
  if (!SHA256_PATTERN.test(metadata.baseline_manifest_sha256)) {
    fail('snapshot metadata baseline_manifest_sha256 must be a lowercase SHA-256 digest')
  }
  if (
    metadata.forward_migration_head !== null &&
    !MIGRATION_ID_PATTERN.test(metadata.forward_migration_head)
  ) {
    fail('snapshot metadata forward_migration_head must be null or an immutable migration ID')
  }
  return metadata
}

export function assessSnapshotStaleness({ metadata, baselineManifest, forwardManifest, snapshot }) {
  validateMetadata(metadata)
  if (metadata.baseline_manifest_sha256 !== baselineManifest.sha256) {
    fail('snapshot metadata baseline checksum does not match the validated baseline manifest')
  }

  const applicationSchema = baselineManifest.components.filter(
    (component) => component.id === 'application-schema'
  )
  if (applicationSchema.length !== 1 || applicationSchema[0].files.length !== 1) {
    fail('baseline manifest must contain exactly one application-schema snapshot file')
  }
  if (metadata.snapshot_path !== applicationSchema[0].files[0].path) {
    fail('snapshot metadata path does not match the baseline application-schema artifact')
  }
  if (sha256(snapshot) !== metadata.snapshot_sha256) {
    fail('snapshot SQL checksum does not match snapshot metadata')
  }
  if (metadata.snapshot_sha256 !== applicationSchema[0].files[0].sha256) {
    fail('snapshot metadata checksum does not match the baseline application-schema artifact')
  }

  let appliedCount = 0
  if (metadata.forward_migration_head !== null) {
    const headIndex = forwardManifest.migrations.findIndex(
      (migration) => migration.id === metadata.forward_migration_head
    )
    if (headIndex === -1) {
      fail(
        `snapshot forward head ${metadata.forward_migration_head} is absent from ${FORWARD_MANIFEST_PATH}`
      )
    }
    appliedCount = headIndex + 1
  }

  const migrationCount = forwardManifest.migrations.length
  const behind = migrationCount - appliedCount
  const expectedHead = forwardManifest.migrations.at(-1)?.id ?? null
  const snapshotHead = metadata.forward_migration_head ?? 'baseline'
  return {
    behind,
    migrationCount,
    snapshotHead,
    expectedHead,
    current: behind === 0,
    message:
      behind === 0
        ? 'schema snapshot matches the complete forward manifest'
        : `snapshot is ${behind} migrations behind ${FORWARD_MANIFEST_PATH} ` +
          `(snapshot head: ${snapshotHead}; expected head: ${expectedHead}). ` +
          'Use --mode baseline or refresh the snapshot and metadata.',
  }
}

export function assessRepositorySnapshot({ rootPath }) {
  const root = resolve(rootPath)
  const metadata = validateMetadata(
    readJson(resolve(root, SNAPSHOT_METADATA_PATH), 'snapshot metadata')
  )
  const baselineManifest = verifyManifestFiles({
    rootPath: root,
    manifest: readJson(resolve(root, BASELINE_MANIFEST_PATH), 'baseline manifest'),
  })
  const forwardManifest = validateForwardManifest({
    rootPath: root,
    manifest: readJson(resolve(root, FORWARD_MANIFEST_PATH), 'forward manifest'),
    baselineManifestSha256: baselineManifest.sha256,
  })
  const snapshotPath = resolveContainedPath(root, metadata.snapshot_path, 'snapshot metadata path')
  const snapshot = readFileSync(snapshotPath)
  return assessSnapshotStaleness({ metadata, baselineManifest, forwardManifest, snapshot })
}

function parseRootArgument(argv) {
  if (argv.length === 0) {
    return resolve(dirname(fileURLToPath(import.meta.url)), '../..')
  }
  if (argv.length === 2 && argv[0] === '--root' && argv[1]) return resolve(argv[1])
  fail('usage: snapshot-staleness.mjs [--root <repository-root>]')
}

function main() {
  try {
    const result = assessRepositorySnapshot({ rootPath: parseRootArgument(process.argv.slice(2)) })
    if (!result.current) fail(result.message)
    process.stdout.write(`[sara-test-db] ${result.message}\n`)
  } catch (error) {
    process.stderr.write(`[sara-test-db] ERROR: ${error.message}\n`)
    process.exitCode = 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
