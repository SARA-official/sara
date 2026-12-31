#!/usr/bin/env node
// Identity-bound foreign-key repair and restore.
//
// This is intentionally not an orphan-predicate cleanup script. A broad
// `DELETE ... WHERE NOT EXISTS (...)` plus a reviewed row count permits
// same-count substitution between snapshot and deletion. This implementation
// consumes an independently hash-pinned, owner-only bundle that names every
// physical leaf/root OID, primary-key value, complete-row digest and reviewed
// FK finding. It locks every root before remeasurement, stages those exact
// identities, and compares the complete DELETE RETURNING set before COMMIT.

import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { INTEGRITY_VISIBILITY_ROLES } from './foreign-key-check.mjs'

const require = createRequire(import.meta.url)
const { Client } = require('pg')

export const IDENTITY_REPAIR_SCHEMA = 'sara.db-integrity-identity-repair.v3'
export const IDENTITY_REPAIR_SNAPSHOT_FORMAT = 'row-json-ndjson.v1'
export const IDENTITY_REPAIR_EVIDENCE_SCHEMA = 'sara.db-integrity-identity-repair-evidence.v3'
export const IDENTITY_REPAIR_MUTATION_SURFACE_SCHEMA =
  'sara.db-integrity-identity-repair-mutation-surface.v1'
export const IDENTITY_REPAIR_IMPLEMENTATION_MODULE_PATH =
  'scripts/db-integrity/identity-bound-repair.mjs'
export const IDENTITY_REPAIR_EVIDENCE_STATES = Object.freeze({
  PREPARED: 'prepared',
  COMMIT_UNKNOWN: 'commit_unknown',
  COMMITTED_VERIFIED: 'committed_verified',
  NOT_APPLIED_VERIFIED: 'not_applied_verified',
  ROLLED_BACK: 'rolled_back',
})

// One fixed operator-owned registry fences every production bundle location.
// Production has no environment, manifest, CLI, or API override for this path.
export const IDENTITY_REPAIR_FENCE_REGISTRY_ROOT =
  '/srv/sara/backups/infra/db-restore/db-integrity/identity-repair-fences'
export const LEGACY_IDENTITY_REPAIR_FENCE_REGISTRY_ROOT =
  '/srv/sara/tmp_sara/db-integrity/identity-repair-fences'

const SHA256_PATTERN = /^[0-9a-f]{64}$/u
const OID_PATTERN = /^[1-9][0-9]*$/u
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const SNAPSHOT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\.ndjson$/u
const MAX_MANIFEST_BYTES = 32 * 1024 * 1024
const MAX_SNAPSHOT_FILE_BYTES = 2 * 1024 * 1024 * 1024
const MAX_EVIDENCE_BYTES = 16 * 1024 * 1024
const RETIRED_FENCE_REGISTRY_ENV = 'SARA_IDENTITY_REPAIR_FENCE_REGISTRY_ROOT'
const ISOLATED_TEST_DATABASE_PORT = '25432'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const COMMIT_PATTERN = /^[0-9a-f]{40}$/u
const EXECUTING_MODULE_PATH = realpathSync(fileURLToPath(import.meta.url))

export class IdentityRepairError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'IdentityRepairError'
    this.code = code
  }
}

function fail(code, message) {
  throw new IdentityRepairError(code, message)
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function runGit(repositoryRoot, arguments_, { encoding = 'utf8' } = {}) {
  return spawnSync(
    'git',
    ['-c', `safe.directory=${repositoryRoot}`, '-C', repositoryRoot, ...arguments_],
    {
      encoding,
      maxBuffer: 32 * 1024 * 1024,
    }
  )
}

/**
 * Resolve the exact committed bytes containing an identity-repair module.
 *
 * Production always supplies EXECUTING_MODULE_PATH. The explicit module path is
 * exposed only through the isolated-test wrapper below, so regressions can
 * construct dirty and foreign repositories without granting production callers
 * an authority override.
 */
function inspectIdentityRepairSourceAuthority(rootPath, executingModulePath) {
  let requestedRoot
  let modulePath
  let moduleRootCandidate
  try {
    requestedRoot = realpathSync(resolve(rootPath))
    modulePath = realpathSync(resolve(executingModulePath))
    moduleRootCandidate = realpathSync(resolve(dirname(modulePath), '../..'))
  } catch {
    fail(
      'REPAIR_IMPLEMENTATION_MISMATCH',
      'identity-repair repository root or executing module cannot be canonicalized'
    )
  }

  const rootResult = runGit(moduleRootCandidate, ['rev-parse', '--show-toplevel'])
  let executingRepositoryRoot
  try {
    if (rootResult.status !== 0) throw new Error('git root unavailable')
    executingRepositoryRoot = realpathSync(String(rootResult.stdout ?? '').trim())
  } catch {
    fail(
      'REPAIR_IMPLEMENTATION_MISMATCH',
      'could not resolve the Git repository containing the executing identity-repair module'
    )
  }
  if (requestedRoot !== executingRepositoryRoot) {
    fail(
      'REPAIR_IMPLEMENTATION_MISMATCH',
      'authoritative repair root differs from the checkout containing the executing identity-repair module'
    )
  }

  const moduleRelativePath = relative(requestedRoot, modulePath).split(sep).join('/')
  if (moduleRelativePath !== IDENTITY_REPAIR_IMPLEMENTATION_MODULE_PATH) {
    fail(
      'REPAIR_IMPLEMENTATION_MISMATCH',
      'executing identity-repair module is not at its frozen repository path'
    )
  }

  const status = runGit(requestedRoot, ['status', '--porcelain=v1', '--untracked-files=all', '--'])
  if (status.status !== 0 || String(status.stdout ?? '').trim() !== '') {
    fail(
      'REPAIR_SOURCE_DIRTY',
      'production identity repair requires a clean worktree so every executing byte belongs to its Git commit'
    )
  }

  const commitResult = runGit(requestedRoot, ['rev-parse', 'HEAD'])
  const gitCommitSha = String(commitResult.stdout ?? '').trim()
  if (commitResult.status !== 0 || !COMMIT_PATTERN.test(gitCommitSha)) {
    fail(
      'REPAIR_IMPLEMENTATION_MISMATCH',
      'could not resolve an exact Git commit for identity repair'
    )
  }
  const tracked = runGit(requestedRoot, [
    'ls-files',
    '--error-unmatch',
    '--',
    IDENTITY_REPAIR_IMPLEMENTATION_MODULE_PATH,
  ])
  if (tracked.status !== 0) {
    fail(
      'REPAIR_IMPLEMENTATION_MISMATCH',
      'executing identity-repair module is not tracked by the authoritative commit'
    )
  }
  const committedModule = runGit(
    requestedRoot,
    ['show', `${gitCommitSha}:${IDENTITY_REPAIR_IMPLEMENTATION_MODULE_PATH}`],
    { encoding: null }
  )
  if (committedModule.status !== 0 || !Buffer.isBuffer(committedModule.stdout)) {
    fail(
      'REPAIR_IMPLEMENTATION_MISMATCH',
      'could not read identity-repair module bytes from the authoritative commit'
    )
  }
  const currentModuleSha256 = sha256(readFileSync(modulePath))
  const committedModuleSha256 = sha256(committedModule.stdout)
  if (currentModuleSha256 !== committedModuleSha256) {
    fail(
      'REPAIR_SOURCE_DIRTY',
      'executing identity-repair module bytes differ from the authoritative commit'
    )
  }
  return {
    git_commit_sha: gitCommitSha,
    module_path: IDENTITY_REPAIR_IMPLEMENTATION_MODULE_PATH,
    module_sha256: currentModuleSha256,
  }
}

export function inspectIdentityRepairSourceAuthorityForIsolatedTest({
  url,
  rootPath,
  executingModulePath,
}) {
  assertVisiblyIsolatedTestTarget(url)
  return inspectIdentityRepairSourceAuthority(rootPath, executingModulePath)
}

export function assertRepairImplementationBinding(manifest, observedAuthority) {
  if (
    !observedAuthority ||
    canonicalJson(manifest?.implementation) !== canonicalJson(observedAuthority)
  ) {
    fail(
      'REPAIR_IMPLEMENTATION_MISMATCH',
      'repair manifest was reviewed for different repository or module bytes'
    )
  }
  return observedAuthority
}

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`)
    .join(',')}}`
}

export function canonicalJson(value) {
  return canonicalize(value)
}

function exactKeys(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('INVALID_REPAIR_MANIFEST', `${label} must be an object`)
  }
  if (canonicalJson(Object.keys(value).sort()) !== canonicalJson([...keys].sort())) {
    fail('INVALID_REPAIR_MANIFEST', `${label} fields do not match the frozen contract`)
  }
  return value
}

function string(value, label) {
  if (typeof value !== 'string' || value === '') {
    fail('INVALID_REPAIR_MANIFEST', `${label} must be a non-empty string`)
  }
  return value
}

function positiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) {
    fail('INVALID_REPAIR_MANIFEST', `${label} must be a positive integer`)
  }
  return value
}

function oid(value, label) {
  const normalized = String(value)
  if (!OID_PATTERN.test(normalized)) {
    fail('INVALID_REPAIR_MANIFEST', `${label} must be a positive PostgreSQL OID`)
  }
  return normalized
}

function digest(value, label) {
  if (typeof value !== 'string' || !SHA256_PATTERN.test(value)) {
    fail('INVALID_REPAIR_MANIFEST', `${label} must be a lowercase SHA-256`)
  }
  return value
}

function uniqueStrings(values, label, { sorted = false } = {}) {
  if (
    !Array.isArray(values) ||
    values.length === 0 ||
    values.some((value) => typeof value !== 'string' || value === '') ||
    new Set(values).size !== values.length ||
    (sorted && canonicalJson(values) !== canonicalJson([...values].sort()))
  ) {
    fail('INVALID_REPAIR_MANIFEST', `${label} must be a sorted non-empty unique string array`)
  }
  return values
}

function quoteIdentifier(identifier) {
  return `"${String(identifier).replaceAll('"', '""')}"`
}

function qualify(schema, table) {
  return `${quoteIdentifier(schema)}.${quoteIdentifier(table)}`
}

function identityProjection(row) {
  return {
    leaf_table_oid: row.leaf.oid,
    root_table_oid: row.root.oid,
    primary_key: row.primary_key,
  }
}

export function repairRowIdentitySha256(row) {
  return sha256(canonicalJson(identityProjection(row)))
}

function repairFenceProjection(manifest) {
  return {
    schema: 'sara.db-integrity-identity-repair-fence.v1',
    target: {
      system_identifier: manifest.target.system_identifier,
      database_oid: manifest.target.database_oid,
      database_name: manifest.target.database_name,
    },
    identity_sha256: manifest.rows
      .map((row) => row.identity_sha256)
      .sort((left, right) => left.localeCompare(right)),
  }
}

/**
 * The durable fence deliberately excludes repair_id, journal_file, row payload
 * digests, and the bundle location. Re-authoring the same physical repair under
 * a fresh UUID or approval therefore resolves to the same target+identity key.
 */
export function identityRepairFenceKey(manifest) {
  return sha256(canonicalJson(repairFenceProjection(manifest)))
}

export function canonicalIdentityRepairEvidenceFile(manifest, operation = 'delete') {
  if (!['delete', 'restore'].includes(operation)) {
    fail('INVALID_REPAIR_OPERATION', `unsupported repair evidence operation ${operation}`)
  }
  return `identity-repair-${identityRepairFenceKey(manifest)}-${operation}-evidence.json`
}

function normalizedFenceRegistryRoot(registryRoot) {
  if (!isAbsolute(registryRoot) || resolve(registryRoot) !== registryRoot) {
    fail(
      'INVALID_REPAIR_CONFIGURATION',
      'identity-repair fence registry must be one normalized absolute operator-owned path'
    )
  }
  return registryRoot
}

function preExistingFenceRegistryRoot(registryRoot) {
  const normalized = normalizedFenceRegistryRoot(registryRoot)
  let canonical
  try {
    canonical = realpathSync(normalized)
    assertSecureDirectory(
      normalized,
      typeof process.getuid === 'function' ? process.getuid() : 0,
      'identity-repair fence registry'
    )
  } catch (error) {
    if (error instanceof IdentityRepairError) throw error
    fail(
      'INVALID_REPAIR_CONFIGURATION',
      'identity-repair fence registry must be a pre-existing owner-only real directory'
    )
  }
  if (canonical !== normalized) {
    fail(
      'INVALID_REPAIR_CONFIGURATION',
      'identity-repair fence registry must be a canonical real directory'
    )
  }
  return normalized
}

function ensureFenceRegistryRoot(registryRoot) {
  const normalized = normalizedFenceRegistryRoot(registryRoot)
  if (normalized !== IDENTITY_REPAIR_FENCE_REGISTRY_ROOT) {
    return preExistingFenceRegistryRoot(normalized)
  }
  const parent = dirname(normalized)
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const expectedUid = typeof process.getuid === 'function' ? process.getuid() : 0
  assertSecureDirectory(parent, expectedUid, 'identity-repair fence registry parent')
  const parentStats = lstatSync(parent)
  if ((parentStats.mode & 0o777) !== 0o700) {
    fail(
      'INVALID_REPAIR_CONFIGURATION',
      'identity-repair fence registry parent must have mode 0700'
    )
  }
  try {
    mkdirSync(normalized, { mode: 0o700 })
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
  }
  const rootStats = lstatSync(normalized)
  assertSecureDirectory(normalized, expectedUid, 'identity-repair fence registry')
  if ((rootStats.mode & 0o777) !== 0o700) {
    fail('INVALID_REPAIR_CONFIGURATION', 'identity-repair fence registry must have mode 0700')
  }
  return preExistingFenceRegistryRoot(normalized)
}

function evidencePathAtRegistry(manifest, operation, registryRoot) {
  return join(
    normalizedFenceRegistryRoot(registryRoot),
    canonicalIdentityRepairEvidenceFile(manifest, operation)
  )
}

export function canonicalIdentityRepairEvidencePath(manifest, operation = 'delete') {
  return evidencePathAtRegistry(manifest, operation, IDENTITY_REPAIR_FENCE_REGISTRY_ROOT)
}

function evidencePathForRead(manifest, operation, registryRoot, legacyRegistryRoot) {
  const preferredPath = evidencePathAtRegistry(manifest, operation, registryRoot)
  try {
    lstatSync(preferredPath)
    return Object.freeze({ path: preferredPath, legacy: false, exists: true })
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  if (legacyRegistryRoot === null) {
    return Object.freeze({ path: preferredPath, legacy: false, exists: false })
  }
  const legacyPath = evidencePathAtRegistry(manifest, operation, legacyRegistryRoot)
  try {
    lstatSync(legacyPath)
    preExistingFenceRegistryRoot(legacyRegistryRoot)
    return Object.freeze({ path: legacyPath, legacy: true, exists: true })
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  return Object.freeze({ path: preferredPath, legacy: false, exists: false })
}

function assertNoRetiredRegistryEnvironmentOverride() {
  if (Object.hasOwn(process.env, RETIRED_FENCE_REGISTRY_ENV)) {
    fail(
      'INVALID_REPAIR_CONFIGURATION',
      `${RETIRED_FENCE_REGISTRY_ENV} is not a production or test repair boundary`
    )
  }
}

function assertVisiblyIsolatedTestTarget(url) {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    fail('UNSAFE_TEST_REPAIR_TARGET', 'isolated repair test target URL is invalid')
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/gu, '')
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//u, ''))
  if (
    !['postgres:', 'postgresql:'].includes(parsed.protocol) ||
    !LOOPBACK_HOSTS.has(hostname) ||
    parsed.port !== ISOLATED_TEST_DATABASE_PORT ||
    !/^sara_test_[A-Za-z0-9_]+$/u.test(databaseName)
  ) {
    fail(
      'UNSAFE_TEST_REPAIR_TARGET',
      'test-only repair APIs require loopback port 25432 and a sara_test_* database'
    )
  }
}

function isolatedTestFenceRegistryRoot(url, registryRoot) {
  assertNoRetiredRegistryEnvironmentOverride()
  assertVisiblyIsolatedTestTarget(url)
  const normalized = normalizedFenceRegistryRoot(registryRoot)
  const temporaryRoot = resolve(tmpdir())
  if (
    normalized === temporaryRoot ||
    !normalized.startsWith(`${temporaryRoot}${sep}`) ||
    normalized === IDENTITY_REPAIR_FENCE_REGISTRY_ROOT
  ) {
    fail(
      'INVALID_REPAIR_CONFIGURATION',
      'isolated repair test registry must be a dedicated directory below the OS temporary root'
    )
  }
  return preExistingFenceRegistryRoot(normalized)
}

function isolatedTestLegacyFenceRegistryRoot(url, primaryRoot, legacyRoot) {
  if (legacyRoot === undefined) return null
  const normalized = isolatedTestFenceRegistryRoot(url, legacyRoot)
  if (normalized === primaryRoot) {
    fail(
      'INVALID_REPAIR_CONFIGURATION',
      'isolated legacy fence registry must be distinct from the destination registry'
    )
  }
  return normalized
}

function isolatedTestImplementationAuthority(url, authority) {
  assertVisiblyIsolatedTestTarget(url)
  if (
    !authority ||
    typeof authority !== 'object' ||
    Array.isArray(authority) ||
    canonicalJson(Object.keys(authority).sort()) !==
      canonicalJson(['git_commit_sha', 'module_path', 'module_sha256'].sort()) ||
    !COMMIT_PATTERN.test(String(authority.git_commit_sha)) ||
    authority.module_path !== IDENTITY_REPAIR_IMPLEMENTATION_MODULE_PATH ||
    !SHA256_PATTERN.test(String(authority.module_sha256))
  ) {
    fail(
      'INVALID_REPAIR_CONFIGURATION',
      'isolated repair test authority must be one exact module/revision binding'
    )
  }
  return { ...authority }
}

export function canonicalIdentityRepairEvidencePathForIsolatedTest({
  manifest,
  operation = 'delete',
  url,
  testFenceRegistryRoot,
}) {
  return evidencePathAtRegistry(
    manifest,
    operation,
    isolatedTestFenceRegistryRoot(url, testFenceRegistryRoot)
  )
}

/**
 * Validate the immutable manifest without touching the database.
 *
 * A row may carry multiple finding IDs, which is how overlapping foreign keys
 * are represented without deleting the same physical row twice.
 */
export function validateRepairManifest(manifest) {
  exactKeys(
    manifest,
    [
      'schema',
      'repair_id',
      'created_at',
      'implementation',
      'target',
      'journal_file',
      'snapshot',
      'mutation_surface',
      'findings',
      'rows',
    ],
    'repair manifest'
  )
  if (manifest.schema !== IDENTITY_REPAIR_SCHEMA) {
    fail('INVALID_REPAIR_MANIFEST', 'repair manifest schema is unsupported')
  }
  if (!UUID_PATTERN.test(String(manifest.repair_id))) {
    fail('INVALID_REPAIR_MANIFEST', 'repair manifest repair_id must be a UUID')
  }
  if (!Number.isFinite(Date.parse(String(manifest.created_at)))) {
    fail('INVALID_REPAIR_MANIFEST', 'repair manifest created_at is invalid')
  }
  exactKeys(
    manifest.implementation,
    ['git_commit_sha', 'module_path', 'module_sha256'],
    'repair implementation'
  )
  if (!COMMIT_PATTERN.test(String(manifest.implementation.git_commit_sha))) {
    fail(
      'INVALID_REPAIR_MANIFEST',
      'repair implementation git_commit_sha must be an exact Git commit'
    )
  }
  if (manifest.implementation.module_path !== IDENTITY_REPAIR_IMPLEMENTATION_MODULE_PATH) {
    fail(
      'INVALID_REPAIR_MANIFEST',
      'repair implementation module_path differs from the frozen executor module'
    )
  }
  digest(manifest.implementation.module_sha256, 'repair implementation module_sha256')
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]*-evidence\.json$/u.test(manifest.journal_file) ||
    basename(manifest.journal_file) !== manifest.journal_file
  ) {
    fail(
      'INVALID_REPAIR_MANIFEST',
      'repair manifest journal_file must be one flat evidence filename'
    )
  }

  exactKeys(
    manifest.target,
    ['system_identifier', 'database_oid', 'database_name', 'server_version_num', 'role_name'],
    'repair target'
  )
  string(manifest.target.system_identifier, 'repair target system_identifier')
  oid(manifest.target.database_oid, 'repair target database_oid')
  string(manifest.target.database_name, 'repair target database_name')
  string(manifest.target.server_version_num, 'repair target server_version_num')
  if (!INTEGRITY_VISIBILITY_ROLES.includes(manifest.target.role_name)) {
    fail('INVALID_REPAIR_MANIFEST', 'repair target role is not an exact reviewed authority')
  }

  exactKeys(manifest.snapshot, ['format', 'files'], 'repair snapshot')
  if (manifest.snapshot.format !== IDENTITY_REPAIR_SNAPSHOT_FORMAT) {
    fail('INVALID_REPAIR_MANIFEST', 'repair snapshot format is unsupported')
  }
  if (!Array.isArray(manifest.snapshot.files) || manifest.snapshot.files.length === 0) {
    fail('INVALID_REPAIR_MANIFEST', 'repair snapshot must name at least one file')
  }
  const snapshotFiles = new Set()
  for (const file of manifest.snapshot.files) {
    exactKeys(file, ['relative_path', 'sha256', 'byte_length', 'row_count'], 'snapshot file')
    if (
      !SNAPSHOT_NAME_PATTERN.test(file.relative_path) ||
      basename(file.relative_path) !== file.relative_path
    ) {
      fail('INVALID_REPAIR_MANIFEST', 'snapshot relative_path must be one flat NDJSON filename')
    }
    if (snapshotFiles.has(file.relative_path)) {
      fail('INVALID_REPAIR_MANIFEST', 'repair snapshot contains a duplicate file')
    }
    snapshotFiles.add(file.relative_path)
    digest(file.sha256, 'snapshot file sha256')
    positiveInteger(file.byte_length, 'snapshot file byte_length')
    positiveInteger(file.row_count, 'snapshot file row_count')
  }

  if (!Array.isArray(manifest.findings) || manifest.findings.length === 0) {
    fail('INVALID_REPAIR_MANIFEST', 'repair manifest must contain reviewed findings')
  }
  const findingById = new Map()
  const relationByOid = new Map()
  const registerRelation = (relation, label) => {
    exactKeys(relation, ['schema', 'table', 'oid'], label)
    string(relation.schema, `${label} schema`)
    string(relation.table, `${label} table`)
    oid(relation.oid, `${label} oid`)
    const identity = canonicalJson(relation)
    const previous = relationByOid.get(relation.oid)
    if (previous && previous !== identity) {
      fail('INVALID_REPAIR_MANIFEST', `relation OID ${relation.oid} has conflicting identities`)
    }
    relationByOid.set(relation.oid, identity)
  }
  for (const finding of manifest.findings) {
    exactKeys(
      finding,
      [
        'id',
        'constraint_oid',
        'constraint_name',
        'child_table_oid',
        'parent',
        'parent_legacy_inheritance',
        'child_columns',
        'parent_columns',
        'confmatchtype',
      ],
      'repair finding'
    )
    string(finding.id, 'repair finding id')
    if (findingById.has(finding.id)) {
      fail('INVALID_REPAIR_MANIFEST', 'repair manifest contains a duplicate finding id')
    }
    findingById.set(finding.id, finding)
    oid(finding.constraint_oid, 'repair finding constraint_oid')
    string(finding.constraint_name, 'repair finding constraint_name')
    oid(finding.child_table_oid, 'repair finding child_table_oid')
    if (typeof finding.parent_legacy_inheritance !== 'boolean') {
      fail('INVALID_REPAIR_MANIFEST', 'repair finding parent_legacy_inheritance is not boolean')
    }
    exactKeys(finding.parent, ['schema', 'table', 'oid', 'root'], 'repair finding parent')
    registerRelation(
      {
        schema: finding.parent.schema,
        table: finding.parent.table,
        oid: finding.parent.oid,
      },
      'repair finding parent'
    )
    registerRelation(finding.parent.root, 'repair finding parent root')
    if (
      finding.parent.oid !== finding.parent.root.oid ||
      finding.parent.schema !== finding.parent.root.schema ||
      finding.parent.table !== finding.parent.root.table
    ) {
      fail(
        'INVALID_REPAIR_MANIFEST',
        'repair finding may reference only the logical parent root, never a parent-partition implementation clone'
      )
    }
    uniqueStrings(finding.child_columns, 'repair finding child_columns')
    uniqueStrings(finding.parent_columns, 'repair finding parent_columns')
    if (
      finding.child_columns.length !== finding.parent_columns.length ||
      !['s', 'f', 'p'].includes(finding.confmatchtype)
    ) {
      fail('INVALID_REPAIR_MANIFEST', 'repair finding column or match contract is invalid')
    }
  }

  if (!Array.isArray(manifest.rows) || manifest.rows.length === 0) {
    fail('INVALID_REPAIR_MANIFEST', 'repair manifest must contain at least one row')
  }
  const identities = new Set()
  const snapshotLocations = new Set()
  const snapshotReferenceCounts = new Map()
  for (const row of manifest.rows) {
    exactKeys(
      row,
      [
        'identity_sha256',
        'leaf',
        'root',
        'primary_key',
        'row_sha256',
        'snapshot_file',
        'snapshot_line',
        'finding_ids',
      ],
      'repair row'
    )
    registerRelation(row.leaf, 'repair row leaf')
    registerRelation(row.root, 'repair row root')
    if (!Array.isArray(row.primary_key) || row.primary_key.length === 0) {
      fail('INVALID_REPAIR_MANIFEST', 'repair row must name its complete primary key')
    }
    const primaryKeyColumns = new Set()
    for (const key of row.primary_key) {
      exactKeys(key, ['column', 'type_oid', 'value_text'], 'repair row primary key')
      string(key.column, 'repair row primary-key column')
      oid(key.type_oid, 'repair row primary-key type_oid')
      if (typeof key.value_text !== 'string') {
        fail('INVALID_REPAIR_MANIFEST', 'repair row primary-key value_text must be a string')
      }
      if (primaryKeyColumns.has(key.column)) {
        fail('INVALID_REPAIR_MANIFEST', 'repair row repeats a primary-key column')
      }
      primaryKeyColumns.add(key.column)
    }
    digest(row.identity_sha256, 'repair row identity_sha256')
    digest(row.row_sha256, 'repair row row_sha256')
    if (row.identity_sha256 !== repairRowIdentitySha256(row)) {
      fail('INVALID_REPAIR_MANIFEST', 'repair row identity digest does not match its physical key')
    }
    if (identities.has(row.identity_sha256)) {
      fail(
        'INVALID_REPAIR_MANIFEST',
        'repair manifest repeats a physical row; overlapping findings must share one row entry'
      )
    }
    identities.add(row.identity_sha256)
    if (!snapshotFiles.has(row.snapshot_file)) {
      fail('INVALID_REPAIR_MANIFEST', 'repair row references an unknown snapshot file')
    }
    positiveInteger(row.snapshot_line, 'repair row snapshot_line')
    const snapshotLocation = `${row.snapshot_file}:${row.snapshot_line}`
    if (snapshotLocations.has(snapshotLocation)) {
      fail('INVALID_REPAIR_MANIFEST', 'repair rows share one snapshot line')
    }
    snapshotLocations.add(snapshotLocation)
    snapshotReferenceCounts.set(
      row.snapshot_file,
      (snapshotReferenceCounts.get(row.snapshot_file) ?? 0) + 1
    )
    uniqueStrings(row.finding_ids, 'repair row finding_ids', { sorted: true })
    for (const findingId of row.finding_ids) {
      const finding = findingById.get(findingId)
      if (!finding) {
        fail('INVALID_REPAIR_MANIFEST', 'repair row references an unknown finding')
      }
      if (finding.child_table_oid !== row.leaf.oid) {
        fail('INVALID_REPAIR_MANIFEST', 'repair row finding belongs to another physical leaf')
      }
    }
  }

  for (const file of manifest.snapshot.files) {
    if ((snapshotReferenceCounts.get(file.relative_path) ?? 0) !== file.row_count) {
      fail('INVALID_REPAIR_MANIFEST', 'snapshot row count does not match manifest row references')
    }
  }

  exactKeys(
    manifest.mutation_surface,
    [
      'schema',
      'relations',
      'restore_columns',
      'restore_unsafe_evaluators',
      'non_internal_triggers',
      'rewrite_rules',
      'referencing_foreign_keys',
    ],
    'repair mutation surface'
  )
  if (manifest.mutation_surface.schema !== IDENTITY_REPAIR_MUTATION_SURFACE_SCHEMA) {
    fail('INVALID_REPAIR_MANIFEST', 'repair mutation-surface schema is unsupported')
  }
  if (
    !Array.isArray(manifest.mutation_surface.non_internal_triggers) ||
    manifest.mutation_surface.non_internal_triggers.length !== 0 ||
    !Array.isArray(manifest.mutation_surface.rewrite_rules) ||
    manifest.mutation_surface.rewrite_rules.length !== 0
  ) {
    fail(
      'INVALID_REPAIR_MANIFEST',
      'reviewed repair surface must contain no enabled non-internal INSERT/DELETE trigger or rule'
    )
  }
  if (
    !Array.isArray(manifest.mutation_surface.relations) ||
    manifest.mutation_surface.relations.length === 0
  ) {
    fail('INVALID_REPAIR_MANIFEST', 'repair mutation surface must name every target ancestor')
  }
  const mutationRelationOids = new Set()
  for (const relation of manifest.mutation_surface.relations) {
    exactKeys(relation, ['schema', 'table', 'oid', 'relation_kind'], 'mutation relation')
    registerRelation(
      { schema: relation.schema, table: relation.table, oid: relation.oid },
      'mutation relation'
    )
    if (!['r', 'p'].includes(relation.relation_kind)) {
      fail(
        'INVALID_REPAIR_MANIFEST',
        'repair mutation surface supports only ordinary and partitioned tables'
      )
    }
    if (mutationRelationOids.has(relation.oid)) {
      fail('INVALID_REPAIR_MANIFEST', 'repair mutation surface repeats a relation')
    }
    mutationRelationOids.add(relation.oid)
  }
  const sortedMutationRelations = [...manifest.mutation_surface.relations].sort((left, right) =>
    BigInt(left.oid) < BigInt(right.oid) ? -1 : BigInt(left.oid) > BigInt(right.oid) ? 1 : 0
  )
  if (
    canonicalJson(sortedMutationRelations) !== canonicalJson(manifest.mutation_surface.relations)
  ) {
    fail('INVALID_REPAIR_MANIFEST', 'repair mutation relations must be sorted by OID')
  }
  for (const row of manifest.rows) {
    if (!mutationRelationOids.has(row.leaf.oid) || !mutationRelationOids.has(row.root.oid)) {
      fail(
        'INVALID_REPAIR_MANIFEST',
        'repair mutation surface omits a reviewed leaf or partition root'
      )
    }
  }

  if (
    !Array.isArray(manifest.mutation_surface.restore_unsafe_evaluators) ||
    manifest.mutation_surface.restore_unsafe_evaluators.length !== 0
  ) {
    fail(
      'INVALID_REPAIR_MANIFEST',
      'reviewed restore surface must contain no CHECK/domain/generated/expression/exclusion/custom evaluation path'
    )
  }
  if (
    !Array.isArray(manifest.mutation_surface.restore_columns) ||
    manifest.mutation_surface.restore_columns.length === 0
  ) {
    fail('INVALID_REPAIR_MANIFEST', 'repair restore surface must bind every target column')
  }
  const restoreColumnIdentities = new Set()
  const leafsWithRestoreColumns = new Set()
  for (const column of manifest.mutation_surface.restore_columns) {
    exactKeys(
      column,
      [
        'relation_oid',
        'attribute_number',
        'column_name',
        'type_oid',
        'type_schema',
        'type_name',
        'type_kind',
        'generated_kind',
        'identity_kind',
      ],
      'repair restore column'
    )
    oid(column.relation_oid, 'repair restore column relation_oid')
    positiveInteger(column.attribute_number, 'repair restore column attribute_number')
    string(column.column_name, 'repair restore column name')
    oid(column.type_oid, 'repair restore column type_oid')
    string(column.type_schema, 'repair restore column type_schema')
    string(column.type_name, 'repair restore column type_name')
    string(column.type_kind, 'repair restore column type_kind')
    if (
      !mutationRelationOids.has(column.relation_oid) ||
      column.type_schema !== 'pg_catalog' ||
      BigInt(column.type_oid) >= 16_384n ||
      column.type_kind === 'd' ||
      column.generated_kind !== '' ||
      !['', 'a', 'd'].includes(column.identity_kind)
    ) {
      fail(
        'INVALID_REPAIR_MANIFEST',
        'repair restore columns must use only core non-domain types and no generated expression'
      )
    }
    const identity = `${column.relation_oid}:${column.attribute_number}`
    if (restoreColumnIdentities.has(identity)) {
      fail('INVALID_REPAIR_MANIFEST', 'repair restore surface repeats a column')
    }
    restoreColumnIdentities.add(identity)
    leafsWithRestoreColumns.add(column.relation_oid)
  }
  const sortedRestoreColumns = [...manifest.mutation_surface.restore_columns].sort(
    (left, right) => {
      const relationOrder =
        BigInt(left.relation_oid) < BigInt(right.relation_oid)
          ? -1
          : BigInt(left.relation_oid) > BigInt(right.relation_oid)
            ? 1
            : 0
      return relationOrder !== 0 ? relationOrder : left.attribute_number - right.attribute_number
    }
  )
  if (
    canonicalJson(sortedRestoreColumns) !== canonicalJson(manifest.mutation_surface.restore_columns)
  ) {
    fail('INVALID_REPAIR_MANIFEST', 'repair restore columns must be relation-and-column sorted')
  }
  for (const row of manifest.rows) {
    if (!leafsWithRestoreColumns.has(row.leaf.oid)) {
      fail('INVALID_REPAIR_MANIFEST', 'repair restore surface omits a target leaf column set')
    }
  }

  if (!Array.isArray(manifest.mutation_surface.referencing_foreign_keys)) {
    fail(
      'INVALID_REPAIR_MANIFEST',
      'repair mutation surface must inventory every referencing foreign key'
    )
  }
  const mutationConstraintOids = new Set()
  for (const constraint of manifest.mutation_surface.referencing_foreign_keys) {
    exactKeys(
      constraint,
      ['constraint_oid', 'constraint_name', 'child_table_oid', 'parent_table_oid', 'delete_action'],
      'mutation-surface referencing foreign key'
    )
    oid(constraint.constraint_oid, 'mutation-surface constraint_oid')
    string(constraint.constraint_name, 'mutation-surface constraint_name')
    oid(constraint.child_table_oid, 'mutation-surface child_table_oid')
    oid(constraint.parent_table_oid, 'mutation-surface parent_table_oid')
    if (!mutationRelationOids.has(constraint.parent_table_oid)) {
      fail(
        'INVALID_REPAIR_MANIFEST',
        'mutation-surface foreign key references a relation outside the target ancestry'
      )
    }
    if (!['a', 'r'].includes(constraint.delete_action)) {
      fail(
        'INVALID_REPAIR_MANIFEST',
        'repair refuses CASCADE, SET NULL, and SET DEFAULT delete actions'
      )
    }
    if (mutationConstraintOids.has(constraint.constraint_oid)) {
      fail('INVALID_REPAIR_MANIFEST', 'repair mutation surface repeats a foreign key')
    }
    mutationConstraintOids.add(constraint.constraint_oid)
  }
  const sortedMutationConstraints = [...manifest.mutation_surface.referencing_foreign_keys].sort(
    (left, right) =>
      BigInt(left.constraint_oid) < BigInt(right.constraint_oid)
        ? -1
        : BigInt(left.constraint_oid) > BigInt(right.constraint_oid)
          ? 1
          : 0
  )
  if (
    canonicalJson(sortedMutationConstraints) !==
    canonicalJson(manifest.mutation_surface.referencing_foreign_keys)
  ) {
    fail('INVALID_REPAIR_MANIFEST', 'repair mutation-surface foreign keys must be OID-sorted')
  }

  if (manifest.journal_file !== canonicalIdentityRepairEvidenceFile(manifest, 'delete')) {
    fail(
      'INVALID_REPAIR_MANIFEST',
      'repair manifest journal_file is not the canonical target-and-identity-set fence'
    )
  }
  return manifest
}

function assertSecureDirectory(path, expectedUid, label) {
  const stats = lstatSync(path)
  if (
    !stats.isDirectory() ||
    stats.isSymbolicLink() ||
    stats.uid !== expectedUid ||
    (stats.mode & 0o077) !== 0
  ) {
    fail('UNSAFE_REPAIR_ARTIFACT', `${label} must be an owner-only real directory`)
  }
}

function openSecureFile(path, { expectedUid, maxBytes, label }) {
  let lexical
  try {
    lexical = lstatSync(path)
  } catch {
    fail('UNSAFE_REPAIR_ARTIFACT', `${label} does not exist`)
  }
  if (lexical.isSymbolicLink()) {
    fail('UNSAFE_REPAIR_ARTIFACT', `${label} may not be a symbolic link`)
  }
  const descriptor = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
  const stats = fstatSync(descriptor)
  if (
    !stats.isFile() ||
    stats.uid !== expectedUid ||
    stats.nlink !== 1 ||
    (stats.mode & 0o777) !== 0o600 ||
    stats.size < 1 ||
    stats.size > maxBytes
  ) {
    closeSync(descriptor)
    fail(
      'UNSAFE_REPAIR_ARTIFACT',
      `${label} must be owner-only, single-link, regular, non-empty, and size-bounded`
    )
  }
  const bytes = readFileSync(descriptor)
  const snapshot = {
    dev: stats.dev,
    ino: stats.ino,
    uid: stats.uid,
    mode: stats.mode,
    nlink: stats.nlink,
    size: stats.size,
    contentSha256: sha256(bytes),
  }
  return {
    descriptor,
    bytes,
    revalidate() {
      const current = fstatSync(descriptor)
      for (const field of ['dev', 'ino', 'uid', 'mode', 'nlink', 'size']) {
        if (current[field] !== snapshot[field]) {
          fail('REPAIR_ARTIFACT_CHANGED', `${label} changed while open`)
        }
      }
      const hash = createHash('sha256')
      const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, snapshot.size))
      let position = 0
      while (position < snapshot.size) {
        const read = readSync(
          descriptor,
          buffer,
          0,
          Math.min(buffer.length, snapshot.size - position),
          position
        )
        if (read < 1) fail('REPAIR_ARTIFACT_CHANGED', `${label} became unreadable while open`)
        hash.update(buffer.subarray(0, read))
        position += read
      }
      if (hash.digest('hex') !== snapshot.contentSha256) {
        fail('REPAIR_ARTIFACT_CHANGED', `${label} contents changed while open`)
      }
    },
    close() {
      closeSync(descriptor)
    },
  }
}

function parseSnapshotFile(file, handle, rowsByLocation) {
  if (handle.bytes.length !== file.byte_length || sha256(handle.bytes) !== file.sha256) {
    fail(
      'SNAPSHOT_CHECKSUM_MISMATCH',
      `snapshot checksum or byte length differs for ${file.relative_path}`
    )
  }
  const text = handle.bytes.toString('utf8')
  if (!text.endsWith('\n')) {
    fail(
      'INVALID_REPAIR_SNAPSHOT',
      `snapshot ${file.relative_path} must end with one record newline`
    )
  }
  const lines = text.slice(0, -1).split('\n')
  if (lines.length !== file.row_count) {
    fail('INVALID_REPAIR_SNAPSHOT', `snapshot ${file.relative_path} row count differs`)
  }
  const parsed = []
  for (let index = 0; index < lines.length; index += 1) {
    let record
    try {
      record = JSON.parse(lines[index])
    } catch {
      fail('INVALID_REPAIR_SNAPSHOT', `snapshot ${file.relative_path} contains invalid JSON`)
    }
    exactKeys(record, ['identity_sha256', 'row_sha256', 'row_json'], 'snapshot row')
    digest(record.identity_sha256, 'snapshot row identity_sha256')
    digest(record.row_sha256, 'snapshot row row_sha256')
    string(record.row_json, 'snapshot row row_json')
    if (sha256(record.row_json) !== record.row_sha256) {
      fail('SNAPSHOT_CHECKSUM_MISMATCH', 'snapshot row payload digest differs')
    }
    const expected = rowsByLocation.get(`${file.relative_path}:${index + 1}`)
    if (
      !expected ||
      expected.identity_sha256 !== record.identity_sha256 ||
      expected.row_sha256 !== record.row_sha256
    ) {
      fail('INVALID_REPAIR_SNAPSHOT', 'snapshot row does not match its manifest identity')
    }
    parsed.push(record)
  }
  return parsed
}

/**
 * Open and retain every artifact descriptor until the transaction finishes.
 * The externally supplied manifest digest is the approval boundary; a
 * self-authored sidecar is not accepted as authorization.
 */
export function openRepairBundle({
  manifestPath,
  manifestSha256,
  snapshotRoot,
  expectedUid = typeof process.getuid === 'function' ? process.getuid() : 0,
}) {
  digest(manifestSha256, 'expected repair manifest sha256')
  assertSecureDirectory(snapshotRoot, expectedUid, 'repair snapshot root')
  const manifestHandle = openSecureFile(resolve(manifestPath), {
    expectedUid,
    maxBytes: MAX_MANIFEST_BYTES,
    label: 'repair manifest',
  })
  const handles = [manifestHandle]
  try {
    if (sha256(manifestHandle.bytes) !== manifestSha256) {
      fail('REPAIR_MANIFEST_DIGEST_MISMATCH', 'repair manifest digest differs from approval')
    }
    let manifest
    try {
      manifest = JSON.parse(manifestHandle.bytes.toString('utf8'))
    } catch {
      fail('INVALID_REPAIR_MANIFEST', 'repair manifest is not valid JSON')
    }
    validateRepairManifest(manifest)
    const rowsByLocation = new Map(
      manifest.rows.map((row) => [`${row.snapshot_file}:${row.snapshot_line}`, row])
    )
    const snapshotRows = new Map()
    for (const file of manifest.snapshot.files) {
      const path = join(snapshotRoot, file.relative_path)
      const handle = openSecureFile(path, {
        expectedUid,
        maxBytes: MAX_SNAPSHOT_FILE_BYTES,
        label: `repair snapshot ${file.relative_path}`,
      })
      handles.push(handle)
      const parsed = parseSnapshotFile(file, handle, rowsByLocation)
      for (const record of parsed) snapshotRows.set(record.identity_sha256, record)
    }
    if (snapshotRows.size !== manifest.rows.length) {
      fail('INVALID_REPAIR_SNAPSHOT', 'repair snapshot identity set is incomplete')
    }
    return {
      manifest,
      manifestSha256,
      snapshotRows,
      revalidate() {
        for (const handle of handles) handle.revalidate()
        if (sha256(manifestHandle.bytes) !== manifestSha256) {
          fail('REPAIR_MANIFEST_DIGEST_MISMATCH', 'repair manifest digest changed')
        }
      },
      close() {
        for (const handle of handles.reverse()) handle.close()
      },
    }
  } catch (error) {
    for (const handle of handles.reverse()) handle.close()
    throw error
  }
}

export function buildRootLockSql(manifest, { mode = 'ACCESS EXCLUSIVE' } = {}) {
  if (!['ACCESS EXCLUSIVE', 'SHARE'].includes(mode)) {
    fail('INVALID_REPAIR_LOCK_MODE', `unsupported identity-repair lock mode ${mode}`)
  }
  // LOCK TABLE without ONLY recursively locks a partition root's descendants.
  // Child and referenced-parent roots share one OID order so two repairs cannot
  // reverse their lock order.
  const roots = new Map()
  for (const row of manifest.rows) roots.set(row.root.oid, row.root)
  for (const finding of manifest.findings) {
    roots.set(finding.parent.root.oid, finding.parent.root)
  }
  return [...roots.values()]
    .sort((left, right) => {
      const oidOrder =
        BigInt(left.oid) < BigInt(right.oid) ? -1 : BigInt(left.oid) > BigInt(right.oid) ? 1 : 0
      if (oidOrder !== 0) return oidOrder
      return `${left.schema}.${left.table}`.localeCompare(`${right.schema}.${right.table}`)
    })
    .map((relation) => `LOCK TABLE ${qualify(relation.schema, relation.table)} IN ${mode} MODE`)
}

const MUTATION_SURFACE_ANCESTRY_SQL = `
WITH RECURSIVE target_leaf(relation_oid) AS (
  SELECT pg_catalog.unnest($1::oid[])
),
target_ancestry(relation_oid) AS (
  SELECT relation_oid
  FROM target_leaf
  UNION
  SELECT inheritance.inhparent
  FROM target_ancestry ancestry
  JOIN pg_catalog.pg_inherits inheritance
    ON inheritance.inhrelid = ancestry.relation_oid
),
mutation_relation(relation_oid) AS (
  SELECT DISTINCT relation_oid
  FROM target_ancestry
)
`

/**
 * Inventory every database object that could make an exact row DELETE/INSERT
 * mutate something else. Apply calls this only after recursively locking every
 * target partition root, so this catalog snapshot cannot change before COMMIT.
 */
export async function measureIdentityRepairMutationSurface(client, rows) {
  const leafOids = [...new Set(rows.map((row) => String(row.leaf.oid)))].sort((left, right) =>
    BigInt(left) < BigInt(right) ? -1 : BigInt(left) > BigInt(right) ? 1 : 0
  )
  if (leafOids.length === 0 || leafOids.some((value) => !OID_PATTERN.test(value))) {
    fail('INVALID_REPAIR_MANIFEST', 'repair mutation surface requires exact target leaf OIDs')
  }

  const relations = await client.query(
    `${MUTATION_SURFACE_ANCESTRY_SQL}
SELECT namespace.nspname AS schema,
       relation.relname AS table,
       relation.oid::text AS oid,
       relation.relkind::text AS relation_kind
FROM mutation_relation surface
JOIN pg_catalog.pg_class relation ON relation.oid = surface.relation_oid
JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
ORDER BY relation.oid
`,
    [leafOids]
  )
  const nonInternalTriggers = await client.query(
    `${MUTATION_SURFACE_ANCESTRY_SQL}
SELECT trigger_record.oid::text AS trigger_oid,
       trigger_record.tgname AS trigger_name,
       trigger_record.tgrelid::text AS relation_oid,
       trigger_record.tgenabled::text AS enabled,
       trigger_record.tgtype::int AS trigger_type
FROM mutation_relation surface
JOIN pg_catalog.pg_trigger trigger_record
  ON trigger_record.tgrelid = surface.relation_oid
WHERE trigger_record.tgisinternal IS FALSE
  AND trigger_record.tgenabled <> 'D'
  AND (trigger_record.tgtype::int & 12) <> 0
ORDER BY trigger_record.oid
`,
    [leafOids]
  )
  const rewriteRules = await client.query(
    `${MUTATION_SURFACE_ANCESTRY_SQL}
SELECT rewrite.oid::text AS rule_oid,
       rewrite.rulename AS rule_name,
       rewrite.ev_class::text AS relation_oid,
       rewrite.ev_type::text AS event_type,
       rewrite.ev_enabled::text AS enabled
FROM mutation_relation surface
JOIN pg_catalog.pg_rewrite rewrite
  ON rewrite.ev_class = surface.relation_oid
WHERE rewrite.ev_enabled <> 'D'
  AND rewrite.ev_type IN ('3', '4')
ORDER BY rewrite.oid
`,
    [leafOids]
  )
  const referencingForeignKeys = await client.query(
    `${MUTATION_SURFACE_ANCESTRY_SQL}
SELECT constraint_record.oid::text AS constraint_oid,
       constraint_record.conname AS constraint_name,
       constraint_record.conrelid::text AS child_table_oid,
       constraint_record.confrelid::text AS parent_table_oid,
       constraint_record.confdeltype::text AS delete_action
FROM mutation_relation surface
JOIN pg_catalog.pg_constraint constraint_record
  ON constraint_record.confrelid = surface.relation_oid
WHERE constraint_record.contype = 'f'
ORDER BY constraint_record.oid
`,
    [leafOids]
  )
  const restoreColumns = await client.query(
    `${MUTATION_SURFACE_ANCESTRY_SQL}
SELECT attribute.attrelid::text AS relation_oid,
       attribute.attnum::int AS attribute_number,
       attribute.attname::text AS column_name,
       type_record.oid::text AS type_oid,
       type_namespace.nspname::text AS type_schema,
       type_record.typname::text AS type_name,
       type_record.typtype::text AS type_kind,
       attribute.attgenerated::text AS generated_kind,
       attribute.attidentity::text AS identity_kind
FROM mutation_relation surface
JOIN pg_catalog.pg_attribute attribute
  ON attribute.attrelid = surface.relation_oid
JOIN pg_catalog.pg_type type_record
  ON type_record.oid = attribute.atttypid
JOIN pg_catalog.pg_namespace type_namespace
  ON type_namespace.oid = type_record.typnamespace
WHERE attribute.attnum > 0
  AND NOT attribute.attisdropped
ORDER BY attribute.attrelid, attribute.attnum
`,
    [leafOids]
  )
  const restoreUnsafeEvaluators = await client.query(
    `${MUTATION_SURFACE_ANCESTRY_SQL},
restore_column AS (
  SELECT attribute.attrelid AS relation_oid,
         attribute.attnum,
         attribute.attname,
         attribute.attgenerated,
         type_record.oid AS type_oid,
         type_record.typtype,
         type_namespace.nspname AS type_schema
  FROM mutation_relation surface
  JOIN pg_catalog.pg_attribute attribute
    ON attribute.attrelid = surface.relation_oid
  JOIN pg_catalog.pg_type type_record
    ON type_record.oid = attribute.atttypid
  JOIN pg_catalog.pg_namespace type_namespace
    ON type_namespace.oid = type_record.typnamespace
  WHERE attribute.attnum > 0
    AND NOT attribute.attisdropped
),
maintained_index AS (
  SELECT index_record.*
  FROM mutation_relation surface
  JOIN pg_catalog.pg_index index_record
    ON index_record.indrelid = surface.relation_oid
  WHERE index_record.indisready
    AND index_record.indislive
),
index_operator_class AS (
  SELECT index_record.indrelid AS relation_oid,
         index_record.indexrelid,
         index_relation.relname AS index_name,
         indexed_opclass.ordinality,
         operator_class.oid AS opclass_oid,
         operator_namespace.nspname AS opclass_schema,
         operator_class.opcname AS opclass_name,
         access_method.oid AS access_method_oid,
         access_method.amname AS access_method_name
  FROM maintained_index index_record
  JOIN pg_catalog.pg_class index_relation
    ON index_relation.oid = index_record.indexrelid
  JOIN LATERAL pg_catalog.unnest(index_record.indclass::oid[])
    WITH ORDINALITY AS indexed_opclass(opclass_oid, ordinality)
    ON indexed_opclass.ordinality <= index_record.indnkeyatts
  JOIN pg_catalog.pg_opclass operator_class
    ON operator_class.oid = indexed_opclass.opclass_oid
  JOIN pg_catalog.pg_namespace operator_namespace
    ON operator_namespace.oid = operator_class.opcnamespace
  JOIN pg_catalog.pg_am access_method
    ON access_method.oid = operator_class.opcmethod
),
partition_operator_class AS (
  SELECT partition_record.partrelid AS relation_oid,
         partitioned_opclass.ordinality,
         operator_class.oid AS opclass_oid,
         operator_namespace.nspname AS opclass_schema,
         operator_class.opcname AS opclass_name,
         access_method.oid AS access_method_oid,
         access_method.amname AS access_method_name
  FROM mutation_relation surface
  JOIN pg_catalog.pg_partitioned_table partition_record
    ON partition_record.partrelid = surface.relation_oid
  JOIN LATERAL pg_catalog.unnest(partition_record.partclass::oid[])
    WITH ORDINALITY AS partitioned_opclass(opclass_oid, ordinality)
    ON partitioned_opclass.ordinality <= partition_record.partnatts
  JOIN pg_catalog.pg_opclass operator_class
    ON operator_class.oid = partitioned_opclass.opclass_oid
  JOIN pg_catalog.pg_namespace operator_namespace
    ON operator_namespace.oid = operator_class.opcnamespace
  JOIN pg_catalog.pg_am access_method
    ON access_method.oid = operator_class.opcmethod
),
unsafe_evaluator AS (
  SELECT 'generated_column'::text AS category,
         column_record.relation_oid::text AS relation_oid,
         column_record.attnum::text AS object_oid,
         column_record.attname::text AS object_name,
         column_record.attgenerated::text AS detail
  FROM restore_column column_record
  WHERE column_record.attgenerated <> ''

  UNION ALL

  SELECT 'non_core_or_domain_column'::text,
         column_record.relation_oid::text,
         column_record.type_oid::text,
         column_record.attname::text,
         pg_catalog.concat_ws(
           ':',
           column_record.type_schema,
           column_record.typtype::text
         )::text
  FROM restore_column column_record
  WHERE column_record.type_schema <> 'pg_catalog'
     OR column_record.type_oid >= 16384::oid
     OR column_record.typtype = 'd'

  UNION ALL

  SELECT 'check_constraint'::text,
         constraint_record.conrelid::text,
         constraint_record.oid::text,
         constraint_record.conname::text,
         constraint_record.convalidated::text
  FROM mutation_relation surface
  JOIN pg_catalog.pg_constraint constraint_record
    ON constraint_record.conrelid = surface.relation_oid
  WHERE constraint_record.contype = 'c'

  UNION ALL

  SELECT 'expression_or_partial_index'::text,
         index_record.indrelid::text,
         index_record.indexrelid::text,
         index_relation.relname::text,
         pg_catalog.concat_ws(
           ':',
           (index_record.indexprs IS NOT NULL)::text,
           (index_record.indpred IS NOT NULL)::text
         )::text
  FROM maintained_index index_record
  JOIN pg_catalog.pg_class index_relation
    ON index_relation.oid = index_record.indexrelid
  WHERE index_record.indexprs IS NOT NULL
     OR index_record.indpred IS NOT NULL

  UNION ALL

  SELECT 'exclusion_constraint'::text,
         constraint_record.conrelid::text,
         constraint_record.oid::text,
         constraint_record.conname::text,
         constraint_record.convalidated::text
  FROM mutation_relation surface
  JOIN pg_catalog.pg_constraint constraint_record
    ON constraint_record.conrelid = surface.relation_oid
  WHERE constraint_record.contype = 'x'

  UNION ALL

  SELECT 'non_core_index_operator_class'::text,
         indexed_opclass.relation_oid::text,
         indexed_opclass.opclass_oid::text,
         indexed_opclass.index_name::text,
         pg_catalog.concat_ws(
           ':',
           indexed_opclass.opclass_schema,
           indexed_opclass.opclass_name,
           indexed_opclass.access_method_name,
           indexed_opclass.ordinality::text
         )::text
  FROM index_operator_class indexed_opclass
  WHERE indexed_opclass.opclass_schema <> 'pg_catalog'
     OR indexed_opclass.opclass_oid >= 16384::oid
     OR indexed_opclass.access_method_oid >= 16384::oid
     OR indexed_opclass.access_method_name NOT IN ('btree', 'hash', 'gist', 'spgist', 'gin', 'brin')

  UNION ALL

  SELECT 'expression_partition_key'::text,
         partition_record.partrelid::text,
         partition_record.partrelid::text,
         relation.relname::text,
         'partition expression'::text
  FROM mutation_relation surface
  JOIN pg_catalog.pg_partitioned_table partition_record
    ON partition_record.partrelid = surface.relation_oid
  JOIN pg_catalog.pg_class relation
    ON relation.oid = partition_record.partrelid
  WHERE partition_record.partexprs IS NOT NULL

  UNION ALL

  SELECT 'non_core_partition_operator_class'::text,
         partitioned_opclass.relation_oid::text,
         partitioned_opclass.opclass_oid::text,
         relation.relname::text,
         pg_catalog.concat_ws(
           ':',
           partitioned_opclass.opclass_schema,
           partitioned_opclass.opclass_name,
           partitioned_opclass.access_method_name,
           partitioned_opclass.ordinality::text
         )::text
  FROM partition_operator_class partitioned_opclass
  JOIN pg_catalog.pg_class relation
    ON relation.oid = partitioned_opclass.relation_oid
  WHERE partitioned_opclass.opclass_schema <> 'pg_catalog'
     OR partitioned_opclass.opclass_oid >= 16384::oid
     OR partitioned_opclass.access_method_oid >= 16384::oid
     OR partitioned_opclass.access_method_name NOT IN ('btree', 'hash')
)
SELECT category,
       relation_oid,
       object_oid,
       object_name,
       detail
FROM unsafe_evaluator
ORDER BY category, relation_oid::oid, object_oid::oid, object_name, detail
`,
    [leafOids]
  )
  return {
    schema: IDENTITY_REPAIR_MUTATION_SURFACE_SCHEMA,
    relations: relations.rows,
    restore_columns: restoreColumns.rows,
    restore_unsafe_evaluators: restoreUnsafeEvaluators.rows,
    non_internal_triggers: nonInternalTriggers.rows,
    rewrite_rules: rewriteRules.rows,
    referencing_foreign_keys: referencingForeignKeys.rows,
  }
}

async function assertIdentityRepairMutationSurface(client, manifest) {
  const observed = await measureIdentityRepairMutationSurface(client, manifest.rows)
  if (canonicalJson(observed) !== canonicalJson(manifest.mutation_surface)) {
    fail(
      'REPAIR_MUTATION_SURFACE_DRIFT',
      'INSERT/DELETE triggers, rules, foreign keys, restore evaluators, columns, or target ancestry differ from the reviewed manifest'
    )
  }
}

function primaryKeyWhere(row, start = 1, alias = 'candidate') {
  const clauses = row.primary_key.map(
    (key, index) => `${alias}.${quoteIdentifier(key.column)}::text = $${start + index}`
  )
  return {
    sql: clauses.join(' AND '),
    values: row.primary_key.map((key) => key.value_text),
  }
}

export function buildSelectRowSql(row, { forUpdate = true } = {}) {
  const where = primaryKeyWhere(row)
  const primaryKeySelect = row.primary_key
    .map((key, index) => `candidate.${quoteIdentifier(key.column)}::text AS pk_${index}`)
    .join(',\n       ')
  return {
    text: `
SELECT candidate.tableoid::oid::text AS leaf_table_oid,
       COALESCE(pg_catalog.pg_partition_root(candidate.tableoid), candidate.tableoid)::oid::text
         AS root_table_oid,
       ${primaryKeySelect},
       pg_catalog.row_to_json(candidate)::text AS row_json
FROM ONLY ${qualify(row.leaf.schema, row.leaf.table)} AS candidate
WHERE candidate.tableoid = ${row.leaf.oid}::oid
  AND ${where.sql}
${forUpdate ? 'FOR UPDATE' : ''}
`,
    values: where.values,
  }
}

export function buildDeleteRowSql(row) {
  const where = primaryKeyWhere(row, 2)
  const primaryKeyReturning = row.primary_key
    .map((key, index) => `candidate.${quoteIdentifier(key.column)}::text AS pk_${index}`)
    .join(',\n          ')
  return {
    text: `
DELETE FROM ONLY ${qualify(row.leaf.schema, row.leaf.table)} AS candidate
WHERE candidate.tableoid = ${row.leaf.oid}::oid
  AND ${where.sql}
  AND EXISTS (
    SELECT 1
    FROM pg_temp.sara_identity_repair_stage stage
    WHERE stage.identity_sha256 = $1
      AND stage.leaf_table_oid = candidate.tableoid
  )
RETURNING candidate.tableoid::oid::text AS leaf_table_oid,
          COALESCE(
            pg_catalog.pg_partition_root(candidate.tableoid),
            candidate.tableoid
          )::oid::text AS root_table_oid,
          ${primaryKeyReturning},
          pg_catalog.row_to_json(candidate)::text AS row_json
`,
    values: [row.identity_sha256, ...where.values],
  }
}

function buildFindingCheckSql(row, finding) {
  const where = primaryKeyWhere(row)
  const childColumns = finding.child_columns.map((column) => quoteIdentifier(column))
  const parentColumns = finding.parent_columns.map((column) => quoteIdentifier(column))
  const nullCondition =
    finding.confmatchtype === 's'
      ? childColumns.map((column) => `candidate.${column} IS NOT NULL`).join(' AND ')
      : childColumns.map((column) => `candidate.${column} IS NOT NULL`).join(' OR ')
  const joinCondition = childColumns
    .map((column, index) => `parent.${parentColumns[index]} = candidate.${column}`)
    .join(' AND ')
  const parentInheritanceScope = finding.parent_legacy_inheritance === true ? 'ONLY ' : ''
  return {
    text: `
SELECT EXISTS (
  SELECT 1
  FROM ONLY ${qualify(row.leaf.schema, row.leaf.table)} AS candidate
  WHERE candidate.tableoid = ${row.leaf.oid}::oid
    AND ${where.sql}
    AND (${nullCondition})
    AND NOT EXISTS (
      SELECT 1
      FROM ${parentInheritanceScope}${qualify(finding.parent.schema, finding.parent.table)} AS parent
      WHERE ${joinCondition}
    )
) AS still_orphan
`,
    values: where.values,
  }
}

function buildSnapshotFindingCheckSql(row, finding, snapshot) {
  const childColumns = finding.child_columns.map((column) => quoteIdentifier(column))
  const parentColumns = finding.parent_columns.map((column) => quoteIdentifier(column))
  const nullCondition =
    finding.confmatchtype === 's'
      ? childColumns.map((column) => `candidate.${column} IS NOT NULL`).join(' AND ')
      : childColumns.map((column) => `candidate.${column} IS NOT NULL`).join(' OR ')
  const joinCondition = childColumns
    .map((column, index) => `parent.${parentColumns[index]} = candidate.${column}`)
    .join(' AND ')
  const parentInheritanceScope = finding.parent_legacy_inheritance === true ? 'ONLY ' : ''
  return {
    text: `
WITH candidate AS (
  SELECT (pg_catalog.json_populate_record(
    NULL::${qualify(row.leaf.schema, row.leaf.table)},
    $1::json
  )).*
)
SELECT (
  (${nullCondition})
  AND NOT EXISTS (
    SELECT 1
    FROM ${parentInheritanceScope}${qualify(finding.parent.schema, finding.parent.table)} AS parent
    WHERE ${joinCondition}
  )
) AS still_orphan
FROM candidate
`,
    values: [snapshot.row_json],
  }
}

export function buildFindingCheckSqlForIsolatedTest(row, finding) {
  return buildFindingCheckSql(row, finding)
}

export function buildSnapshotFindingCheckSqlForIsolatedTest(row, finding, snapshot) {
  return buildSnapshotFindingCheckSql(row, finding, snapshot)
}

function actualRowProjection(row, observed) {
  return {
    leaf_table_oid: String(observed.leaf_table_oid),
    root_table_oid: String(observed.root_table_oid),
    primary_key: row.primary_key.map((key, index) => ({
      column: key.column,
      type_oid: key.type_oid,
      value_text: String(observed[`pk_${index}`]),
    })),
  }
}

function assertObservedRow(row, observed, label) {
  if (!observed) fail('REPAIR_ROW_DRIFT', `${label}: reviewed row is missing`)
  const projection = actualRowProjection(row, observed)
  const identitySha256 = sha256(canonicalJson(projection))
  const rowSha256 = sha256(String(observed.row_json))
  if (
    identitySha256 !== row.identity_sha256 ||
    rowSha256 !== row.row_sha256 ||
    projection.leaf_table_oid !== row.leaf.oid ||
    projection.root_table_oid !== row.root.oid
  ) {
    fail('REPAIR_ROW_DRIFT', `${label}: physical identity or complete-row digest changed`)
  }
  return { identity_sha256: identitySha256, row_sha256: rowSha256 }
}

async function assertTargetAndAuthority(client, target) {
  const observed = await client.query(`
SELECT current_database() AS database_name,
       (SELECT oid::text FROM pg_catalog.pg_database WHERE datname = current_database())
         AS database_oid,
       current_user AS role_name,
       session_user AS session_role_name,
       role.rolsuper AS role_is_superuser,
       role.rolbypassrls AS role_bypass_rls,
       current_setting('row_security') AS row_security,
       current_setting('server_version_num') AS server_version_num,
       (SELECT system_identifier FROM pg_catalog.pg_control_system()) AS system_identifier
FROM pg_catalog.pg_roles role
WHERE role.rolname = current_user
`)
  const row = observed.rows?.[0]
  if (
    !row ||
    String(row.system_identifier) !== target.system_identifier ||
    String(row.database_oid) !== target.database_oid ||
    row.database_name !== target.database_name ||
    String(row.server_version_num) !== target.server_version_num
  ) {
    fail('REPAIR_TARGET_MISMATCH', 'repair manifest describes a different database target')
  }
  if (
    row.role_name !== target.role_name ||
    row.session_role_name !== target.role_name ||
    row.role_is_superuser !== true ||
    row.role_bypass_rls !== true ||
    row.row_security !== 'off' ||
    !INTEGRITY_VISIBILITY_ROLES.includes(target.role_name)
  ) {
    fail(
      'REPAIR_AUTHORITY_MISMATCH',
      'repair did not authenticate directly as the reviewed authority'
    )
  }
}

async function assertRelationAndPrimaryKey(client, row) {
  const result = await client.query(
    `
SELECT leaf.oid::text AS leaf_oid,
       leaf_ns.nspname AS leaf_schema,
       leaf.relname AS leaf_table,
       COALESCE(pg_catalog.pg_partition_root(leaf.oid), leaf.oid)::oid::text AS root_oid,
       root_ns.nspname AS root_schema,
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
         WHERE idx.indrelid = leaf.oid
           AND idx.indisprimary
           AND idx.indisvalid
       ) AS primary_key
FROM pg_catalog.pg_class leaf
JOIN pg_catalog.pg_namespace leaf_ns ON leaf_ns.oid = leaf.relnamespace
JOIN pg_catalog.pg_class root
  ON root.oid = COALESCE(pg_catalog.pg_partition_root(leaf.oid), leaf.oid)
JOIN pg_catalog.pg_namespace root_ns ON root_ns.oid = root.relnamespace
WHERE leaf.oid = $1::oid
`,
    [row.leaf.oid]
  )
  const observed = result.rows?.[0]
  const expectedPrimaryKey = row.primary_key.map(({ column, type_oid }) => ({ column, type_oid }))
  if (
    !observed ||
    observed.leaf_oid !== row.leaf.oid ||
    observed.leaf_schema !== row.leaf.schema ||
    observed.leaf_table !== row.leaf.table ||
    observed.root_oid !== row.root.oid ||
    observed.root_schema !== row.root.schema ||
    observed.root_table !== row.root.table ||
    canonicalJson(observed.primary_key) !== canonicalJson(expectedPrimaryKey)
  ) {
    fail('REPAIR_CATALOG_DRIFT', 'repair relation or primary-key contract changed')
  }
}

async function assertFindingCatalog(client, finding) {
  const result = await client.query(
    `
SELECT con.oid::text AS constraint_oid,
       con.conname AS constraint_name,
       con.conrelid::text AS child_table_oid,
       con.confrelid::text AS parent_table_oid,
       parent_ns.nspname AS parent_schema,
       parent.relname AS parent_table,
       parent_root.oid::text AS parent_root_oid,
       parent_root_ns.nspname AS parent_root_schema,
       parent_root.relname AS parent_root_table,
       (parent.oid <> parent_root.oid) AS parent_is_partition,
       (parent.relkind = 'r' AND parent.relhassubclass) AS parent_legacy_inheritance,
       con.confmatchtype,
       (
         SELECT pg_catalog.array_agg(attribute.attname::text ORDER BY position.ordinality)
         FROM unnest(con.conkey)
           WITH ORDINALITY AS position(attnum, ordinality)
         JOIN pg_catalog.pg_attribute attribute
           ON attribute.attrelid = con.conrelid
          AND attribute.attnum = position.attnum
       ) AS child_columns,
       (
         SELECT pg_catalog.array_agg(attribute.attname::text ORDER BY position.ordinality)
         FROM unnest(con.confkey)
           WITH ORDINALITY AS position(attnum, ordinality)
         JOIN pg_catalog.pg_attribute attribute
           ON attribute.attrelid = con.confrelid
          AND attribute.attnum = position.attnum
       ) AS parent_columns
FROM pg_catalog.pg_constraint con
JOIN pg_catalog.pg_class parent ON parent.oid = con.confrelid
JOIN pg_catalog.pg_namespace parent_ns ON parent_ns.oid = parent.relnamespace
JOIN pg_catalog.pg_class parent_root
  ON parent_root.oid = COALESCE(pg_catalog.pg_partition_root(parent.oid), parent.oid)
JOIN pg_catalog.pg_namespace parent_root_ns ON parent_root_ns.oid = parent_root.relnamespace
WHERE con.oid = $1::oid
  AND con.contype = 'f'
`,
    [finding.constraint_oid]
  )
  const row = result.rows?.[0]
  if (
    !row ||
    row.constraint_oid !== finding.constraint_oid ||
    row.constraint_name !== finding.constraint_name ||
    row.child_table_oid !== finding.child_table_oid ||
    row.parent_table_oid !== finding.parent.oid ||
    row.parent_schema !== finding.parent.schema ||
    row.parent_table !== finding.parent.table ||
    row.parent_root_oid !== finding.parent.root.oid ||
    row.parent_root_schema !== finding.parent.root.schema ||
    row.parent_root_table !== finding.parent.root.table ||
    row.parent_is_partition !== false ||
    row.parent_legacy_inheritance !== finding.parent_legacy_inheritance ||
    row.confmatchtype !== finding.confmatchtype ||
    canonicalJson(row.child_columns) !== canonicalJson(finding.child_columns) ||
    canonicalJson(row.parent_columns) !== canonicalJson(finding.parent_columns)
  ) {
    fail('REPAIR_CATALOG_DRIFT', `reviewed finding ${finding.id} changed`)
  }
}

async function stageRows(client, manifest) {
  await client.query(`
CREATE TEMP TABLE pg_temp.sara_identity_repair_stage (
  identity_sha256 TEXT PRIMARY KEY CHECK (identity_sha256 ~ '^[0-9a-f]{64}$'),
  leaf_table_oid OID NOT NULL,
  root_table_oid OID NOT NULL,
  row_sha256 TEXT NOT NULL CHECK (row_sha256 ~ '^[0-9a-f]{64}$'),
  primary_key JSONB NOT NULL,
  finding_ids JSONB NOT NULL
) ON COMMIT DROP
`)
  for (const row of manifest.rows) {
    await client.query(
      `INSERT INTO pg_temp.sara_identity_repair_stage
         (identity_sha256, leaf_table_oid, root_table_oid, row_sha256, primary_key, finding_ids)
       VALUES ($1, $2::oid, $3::oid, $4, $5::jsonb, $6::jsonb)`,
      [
        row.identity_sha256,
        row.leaf.oid,
        row.root.oid,
        row.row_sha256,
        JSON.stringify(row.primary_key),
        JSON.stringify(row.finding_ids),
      ]
    )
  }
}

async function beginLockedTransaction(client, manifest, lockTimeoutMs) {
  await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE')
  await client.query('SET LOCAL row_security = off')
  await client.query(`SET LOCAL lock_timeout = ${Number(lockTimeoutMs)}`)
  for (const sql of buildRootLockSql(manifest)) await client.query(sql)
  await assertTargetAndAuthority(client, manifest.target)
  for (const row of manifest.rows) await assertRelationAndPrimaryKey(client, row)
  for (const finding of manifest.findings) await assertFindingCatalog(client, finding)
  await assertIdentityRepairMutationSurface(client, manifest)
}

function repairEvidence({ manifest, manifestSha256, operation, rows, status }) {
  const exactRows = rows
    .map((row) => ({
      identity_sha256: row.identity_sha256,
      row_sha256: row.row_sha256,
    }))
    .sort((left, right) => left.identity_sha256.localeCompare(right.identity_sha256))
  return {
    schema: IDENTITY_REPAIR_EVIDENCE_SCHEMA,
    status,
    repair_id: manifest.repair_id,
    operation,
    recorded_at: new Date().toISOString(),
    manifest_sha256: manifestSha256,
    fence_key: identityRepairFenceKey(manifest),
    target: {
      system_identifier: manifest.target.system_identifier,
      database_oid: manifest.target.database_oid,
      database_name: manifest.target.database_name,
      server_version_num: manifest.target.server_version_num,
      role_name: manifest.target.role_name,
    },
    rows: exactRows,
    row_count: exactRows.length,
    identity_set_sha256: sha256(canonicalJson(exactRows.map((row) => row.identity_sha256).sort())),
    row_digest_set_sha256: sha256(canonicalJson(exactRows.map((row) => row.row_sha256).sort())),
    finding_ids: [...new Set(manifest.rows.flatMap((row) => row.finding_ids))].sort(),
  }
}

function assertFenceRegistryIndependent(snapshotRoot, fenceRegistryRoot) {
  const bundleRoot = resolve(snapshotRoot)
  const registryRoot = resolve(fenceRegistryRoot)
  if (
    bundleRoot === registryRoot ||
    bundleRoot.startsWith(`${registryRoot}${sep}`) ||
    registryRoot.startsWith(`${bundleRoot}${sep}`)
  ) {
    fail(
      'INVALID_REPAIR_CONFIGURATION',
      'identity-repair fence registry must be independent of the caller-selected snapshot root'
    )
  }
}

function prepareEvidenceDirectory(path) {
  const directory = dirname(path)
  preExistingFenceRegistryRoot(directory)
  return directory
}

function fsyncDirectory(directory) {
  const directoryDescriptor = openSync(directory, 'r')
  try {
    fsyncSync(directoryDescriptor)
  } finally {
    closeSync(directoryDescriptor)
  }
}

function serializeRepairEvidence(evidence) {
  return Buffer.from(`${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
}

function writeAllBytes(descriptor, bytes, writer = writeSync) {
  let offset = 0
  while (offset < bytes.length) {
    const remaining = bytes.length - offset
    const written = writer(descriptor, bytes, offset, remaining)
    if (!Number.isInteger(written) || written <= 0 || written > remaining) {
      fail(
        'REPAIR_EVIDENCE_WRITE_FAILED',
        'repair evidence write did not make valid forward progress'
      )
    }
    offset += written
  }
  return offset
}

// The production writer is fixed. This exports only the pure loop so a
// deterministic short-write implementation can prove the actual loop used.
export function writeAllEvidenceBytesForTest(bytes, writer) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  return writeAllBytes(-1, buffer, writer)
}

function revalidateDurableEvidence(path, expectedBytes, evidence, manifest, manifestSha256) {
  const handle = openSecureFile(path, {
    expectedUid: typeof process.getuid === 'function' ? process.getuid() : 0,
    maxBytes: MAX_EVIDENCE_BYTES,
    label: 'repair evidence journal',
  })
  try {
    if (!handle.bytes.equals(expectedBytes)) {
      fail(
        'REPAIR_EVIDENCE_DURABILITY_FAILED',
        'durable repair evidence bytes differ from the transition that was written'
      )
    }
    let observed
    try {
      observed = JSON.parse(handle.bytes.toString('utf8'))
    } catch {
      fail(
        'REPAIR_EVIDENCE_DURABILITY_FAILED',
        'durable repair evidence is not complete valid JSON'
      )
    }
    validateRepairEvidenceJournal(observed, manifest, manifestSha256, {
      expectedOperation: evidence.operation,
    })
    if (canonicalJson(observed) !== canonicalJson(evidence)) {
      fail(
        'REPAIR_EVIDENCE_DURABILITY_FAILED',
        'durable repair evidence does not equal the intended transition'
      )
    }
  } finally {
    handle.close()
  }
}

function writeInitialEvidence(path, evidence, manifest, manifestSha256) {
  const directory = prepareEvidenceDirectory(path)
  validateRepairEvidenceJournal(evidence, manifest, manifestSha256, {
    expectedOperation: evidence.operation,
  })
  const bytes = serializeRepairEvidence(evidence)
  let descriptor
  try {
    descriptor = openSync(path, 'wx', 0o600)
  } catch (error) {
    if (error?.code === 'EEXIST') {
      fail(
        'REPAIR_EVIDENCE_EXISTS',
        'repair evidence already exists; unresolved or prior runs may not be replayed'
      )
    }
    throw error
  }
  try {
    writeAllBytes(descriptor, bytes)
    fsyncSync(descriptor)
  } finally {
    closeSync(descriptor)
  }
  fsyncDirectory(directory)
  revalidateDurableEvidence(path, bytes, evidence, manifest, manifestSha256)
}

function writeEvidenceAtomic(path, evidence, manifest, manifestSha256) {
  const directory = prepareEvidenceDirectory(path)
  validateRepairEvidenceJournal(evidence, manifest, manifestSha256, {
    expectedOperation: evidence.operation,
  })
  const bytes = serializeRepairEvidence(evidence)
  const current = lstatSync(path)
  const expectedUid = typeof process.getuid === 'function' ? process.getuid() : current.uid
  if (
    !current.isFile() ||
    current.isSymbolicLink() ||
    current.uid !== expectedUid ||
    current.nlink !== 1 ||
    (current.mode & 0o777) !== 0o600
  ) {
    fail('UNSAFE_REPAIR_ARTIFACT', 'repair evidence journal is no longer owner-only and regular')
  }
  const temporary = `${path}.${randomUUID()}.tmp`
  const descriptor = openSync(temporary, 'wx', 0o600)
  try {
    writeAllBytes(descriptor, bytes)
    fsyncSync(descriptor)
  } catch (error) {
    closeSync(descriptor)
    try {
      unlinkSync(temporary)
    } catch {
      // The original journal remains authoritative; a failed temporary-file
      // cleanup cannot make the transition safe to continue.
    }
    throw error
  }
  closeSync(descriptor)
  renameSync(temporary, path)
  fsyncDirectory(directory)
  revalidateDurableEvidence(path, bytes, evidence, manifest, manifestSha256)
}

async function inspectRepairRowsFresh({
  url,
  manifest,
  clientFactory,
  lockTimeoutMs = 30_000,
  beforeUnlock = null,
}) {
  const verifier = clientFactory({
    connectionString: url,
    application_name: 'sara-db-integrity-identity-repair-postcommit',
    connectionTimeoutMillis: 10_000,
  })
  let transaction = false
  const present = []
  const absent = []
  try {
    await verifier.connect()
    // READ COMMITTED deliberately takes its row snapshot only after every
    // deterministic SHARE lock has been acquired. SHARE conflicts with the
    // mutation path's ACCESS EXCLUSIVE locks and with ordinary table writers,
    // while remaining legal in a read-only transaction.
    await verifier.query('BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY')
    transaction = true
    await verifier.query('SET LOCAL row_security = off')
    await verifier.query(`SET LOCAL lock_timeout = ${Number(lockTimeoutMs)}`)
    for (const sql of buildRootLockSql(manifest, { mode: 'SHARE' })) {
      await verifier.query(sql)
    }
    await assertTargetAndAuthority(verifier, manifest.target)
    for (const row of manifest.rows) await assertRelationAndPrimaryKey(verifier, row)
    for (const finding of manifest.findings) await assertFindingCatalog(verifier, finding)
    for (const row of manifest.rows) {
      const observed = await verifier.query(buildSelectRowSql(row, { forUpdate: false }))
      if (observed.rows.length === 0) {
        absent.push(row.identity_sha256)
      } else if (observed.rows.length === 1) {
        assertObservedRow(row, observed.rows[0], 'fresh repair reconciliation')
        present.push(row.identity_sha256)
      } else {
        fail(
          'REPAIR_POSTCOMMIT_MISMATCH',
          'fresh verification found a non-unique reviewed identity'
        )
      }
    }
    const state = { present, absent }
    const result = beforeUnlock ? await beforeUnlock(state) : state
    await verifier.query('COMMIT')
    transaction = false
    return result
  } finally {
    if (transaction) await verifier.query('ROLLBACK').catch(() => {})
    await verifier.end().catch(() => {})
  }
}

async function verifyDeletedRowsFresh(options) {
  const state = await inspectRepairRowsFresh(options)
  if (state.present.length !== 0 || state.absent.length !== options.manifest.rows.length) {
    fail(
      'REPAIR_POSTCOMMIT_MISMATCH',
      'fresh post-commit verification found a reviewed identity still present'
    )
  }
  return state
}

async function verifyRestoredRowsFresh(options) {
  const state = await inspectRepairRowsFresh(options)
  if (state.present.length !== options.manifest.rows.length || state.absent.length !== 0) {
    fail(
      'SNAPSHOT_RESTORE_POSTCOMMIT_MISMATCH',
      'fresh post-commit verification did not find the complete exact restored identity set'
    )
  }
  return state
}

function validateRepairEvidenceJournal(
  evidence,
  manifest,
  manifestSha256,
  { expectedOperation = null } = {}
) {
  exactKeys(
    evidence,
    [
      'schema',
      'status',
      'repair_id',
      'operation',
      'recorded_at',
      'manifest_sha256',
      'fence_key',
      'target',
      'rows',
      'row_count',
      'identity_set_sha256',
      'row_digest_set_sha256',
      'finding_ids',
    ],
    'repair evidence'
  )
  if (
    evidence.schema !== IDENTITY_REPAIR_EVIDENCE_SCHEMA ||
    !Object.values(IDENTITY_REPAIR_EVIDENCE_STATES).includes(evidence.status) ||
    evidence.repair_id !== manifest.repair_id ||
    !['delete', 'restore'].includes(evidence.operation) ||
    (expectedOperation !== null && evidence.operation !== expectedOperation) ||
    evidence.manifest_sha256 !== manifestSha256 ||
    evidence.fence_key !== identityRepairFenceKey(manifest) ||
    !Number.isFinite(Date.parse(String(evidence.recorded_at)))
  ) {
    fail('INVALID_REPAIR_EVIDENCE', 'repair evidence identity or state is invalid')
  }
  const expected = repairEvidence({
    manifest,
    manifestSha256,
    operation: evidence.operation,
    rows: manifest.rows,
    status: evidence.status,
  })
  for (const field of [
    'target',
    'fence_key',
    'rows',
    'row_count',
    'identity_set_sha256',
    'row_digest_set_sha256',
    'finding_ids',
  ]) {
    if (canonicalJson(evidence[field]) !== canonicalJson(expected[field])) {
      fail('INVALID_REPAIR_EVIDENCE', `repair evidence ${field} is not manifest-bound`)
    }
  }
  return evidence
}

/**
 * Read-only reconciliation for a process that died around COMMIT.
 *
 * This never replays a mutation. A commit_unknown delete may finalize only
 * when every reviewed identity is absent; a commit_unknown restore may finalize
 * only when every exact row is present. The inverse complete state is recorded
 * as NOT_APPLIED. Mixed or drifted state remains commit_unknown.
 */
async function reconcileIdentityBoundRepairAtRegistry({
  url,
  manifestPath,
  manifestSha256,
  snapshotRoot,
  evidenceOutPath,
  confirm = false,
  clientFactory = (configuration) => new Client(configuration),
  fenceRegistryRoot,
  legacyFenceRegistryRoot = fenceRegistryRoot === IDENTITY_REPAIR_FENCE_REGISTRY_ROOT
    ? LEGACY_IDENTITY_REPAIR_FENCE_REGISTRY_ROOT
    : null,
  implementationAuthority = null,
}) {
  if (!confirm) {
    fail('REPAIR_RECONCILE_CONFIRMATION_REQUIRED', 'repair reconciliation requires --confirm')
  }
  if (!url) fail('REPAIR_TARGET_REQUIRED', 'repair reconciliation requires a database URL')
  fenceRegistryRoot = ensureFenceRegistryRoot(fenceRegistryRoot)
  const bundle = openRepairBundle({ manifestPath, manifestSha256, snapshotRoot })
  let evidenceHandle = null
  try {
    if (implementationAuthority) {
      assertRepairImplementationBinding(bundle.manifest, implementationAuthority)
    }
    assertFenceRegistryIndependent(snapshotRoot, fenceRegistryRoot)
    const requestedEvidencePath = resolve(evidenceOutPath)
    const allowedEvidencePaths = new Set([
      evidencePathAtRegistry(bundle.manifest, 'delete', fenceRegistryRoot),
      evidencePathAtRegistry(bundle.manifest, 'restore', fenceRegistryRoot),
    ])
    if (!allowedEvidencePaths.has(requestedEvidencePath)) {
      fail(
        'REPAIR_EVIDENCE_PATH_MISMATCH',
        'repair evidence path must match the canonical target-and-identity-set fence'
      )
    }
    const requestedOperation =
      requestedEvidencePath === evidencePathAtRegistry(bundle.manifest, 'delete', fenceRegistryRoot)
        ? 'delete'
        : 'restore'
    const selectedEvidence = evidencePathForRead(
      bundle.manifest,
      requestedOperation,
      fenceRegistryRoot,
      legacyFenceRegistryRoot
    )
    evidenceHandle = openSecureFile(selectedEvidence.path, {
      expectedUid: typeof process.getuid === 'function' ? process.getuid() : 0,
      maxBytes: MAX_EVIDENCE_BYTES,
      label: 'repair evidence journal',
    })
    let evidence
    try {
      evidence = JSON.parse(evidenceHandle.bytes.toString('utf8'))
    } catch {
      fail('INVALID_REPAIR_EVIDENCE', 'repair evidence journal is not valid JSON')
    }
    validateRepairEvidenceJournal(evidence, bundle.manifest, manifestSha256)
    const preferredEvidencePath = evidencePathAtRegistry(
      bundle.manifest,
      evidence.operation,
      fenceRegistryRoot
    )
    if (requestedEvidencePath !== preferredEvidencePath) {
      fail(
        'REPAIR_EVIDENCE_PATH_MISMATCH',
        'repair evidence operation does not match its canonical fence path'
      )
    }
    if (
      [
        IDENTITY_REPAIR_EVIDENCE_STATES.COMMITTED_VERIFIED,
        IDENTITY_REPAIR_EVIDENCE_STATES.NOT_APPLIED_VERIFIED,
        IDENTITY_REPAIR_EVIDENCE_STATES.ROLLED_BACK,
      ].includes(evidence.status)
    ) {
      return evidence
    }
    if (selectedEvidence.legacy) {
      fail(
        'LEGACY_REPAIR_EVIDENCE_UNRESOLVED',
        'nonterminal legacy identity-repair evidence must be relocated to the new registry before reconciliation'
      )
    }

    return await inspectRepairRowsFresh({
      url,
      manifest: bundle.manifest,
      clientFactory,
      beforeUnlock(observed) {
        let status
        const applied =
          evidence.operation === 'delete'
            ? observed.absent.length === bundle.manifest.rows.length &&
              observed.present.length === 0
            : observed.present.length === bundle.manifest.rows.length &&
              observed.absent.length === 0
        const notApplied =
          evidence.operation === 'delete'
            ? observed.present.length === bundle.manifest.rows.length &&
              observed.absent.length === 0
            : observed.absent.length === bundle.manifest.rows.length &&
              observed.present.length === 0
        if (evidence.status === IDENTITY_REPAIR_EVIDENCE_STATES.COMMIT_UNKNOWN && applied) {
          status = IDENTITY_REPAIR_EVIDENCE_STATES.COMMITTED_VERIFIED
        } else if (notApplied) {
          status = IDENTITY_REPAIR_EVIDENCE_STATES.NOT_APPLIED_VERIFIED
        } else {
          fail(
            'REPAIR_COMMIT_UNKNOWN',
            'repair reconciliation observed mixed or ambiguous row state; journal remains fenced'
          )
        }
        // Finalize while the read-only transaction still holds every SHARE
        // lock, so no writer can change the classification between the fresh
        // row read and the terminal filesystem transition.
        bundle.revalidate()
        evidenceHandle.revalidate()
        evidenceHandle.close()
        evidenceHandle = null
        const finalized = repairEvidence({
          manifest: bundle.manifest,
          manifestSha256,
          operation: evidence.operation,
          rows: bundle.manifest.rows,
          status,
        })
        writeEvidenceAtomic(preferredEvidencePath, finalized, bundle.manifest, manifestSha256)
        return finalized
      },
    })
  } finally {
    evidenceHandle?.close()
    bundle.close()
  }
}

/**
 * Execute the reviewed deletion. `beforeDelete` exists only for deterministic
 * concurrency proof; production callers leave it unset.
 */
async function executeIdentityBoundRepairAtRegistry({
  url,
  manifestPath,
  manifestSha256,
  snapshotRoot,
  confirm = false,
  evidenceOutPath = '',
  lockTimeoutMs = 30_000,
  beforeDelete = null,
  afterCommitBeforeVerify = null,
  clientFactory = (configuration) => new Client(configuration),
  verificationClientFactory = clientFactory,
  fenceRegistryRoot,
  legacyFenceRegistryRoot = fenceRegistryRoot === IDENTITY_REPAIR_FENCE_REGISTRY_ROOT
    ? LEGACY_IDENTITY_REPAIR_FENCE_REGISTRY_ROOT
    : null,
  implementationAuthority = null,
}) {
  if (!confirm) fail('REPAIR_CONFIRMATION_REQUIRED', 'identity-bound repair requires --confirm')
  if (!url) fail('REPAIR_TARGET_REQUIRED', 'identity-bound repair requires a database URL')
  if (!evidenceOutPath) {
    fail(
      'REPAIR_EVIDENCE_REQUIRED',
      'identity-bound repair requires a durable --evidence-out journal'
    )
  }
  fenceRegistryRoot = ensureFenceRegistryRoot(fenceRegistryRoot)
  assertFenceRegistryIndependent(snapshotRoot, fenceRegistryRoot)
  const bundle = openRepairBundle({ manifestPath, manifestSha256, snapshotRoot })
  if (implementationAuthority) {
    try {
      assertRepairImplementationBinding(bundle.manifest, implementationAuthority)
    } catch (error) {
      bundle.close()
      throw error
    }
  }
  const deleteEvidencePath = evidencePathAtRegistry(bundle.manifest, 'delete', fenceRegistryRoot)
  if (resolve(evidenceOutPath) !== deleteEvidencePath) {
    bundle.close()
    fail(
      'REPAIR_EVIDENCE_PATH_MISMATCH',
      'repair evidence path must match the canonical target-and-identity-set fence'
    )
  }
  if (
    evidencePathForRead(bundle.manifest, 'delete', fenceRegistryRoot, legacyFenceRegistryRoot)
      .exists
  ) {
    bundle.close()
    fail(
      'REPAIR_EVIDENCE_EXISTS',
      'repair evidence already exists; unresolved or prior runs may not be replayed'
    )
  }
  const client = clientFactory({
    connectionString: url,
    application_name: 'sara-db-integrity-identity-repair',
    connectionTimeoutMillis: 10_000,
  })
  let transaction = false
  let clientEnded = false
  let journalStatus = null
  let deleted = []
  try {
    await client.connect()
    await beginLockedTransaction(client, bundle.manifest, lockTimeoutMs)
    transaction = true
    await stageRows(client, bundle.manifest)
    const findingById = new Map(bundle.manifest.findings.map((finding) => [finding.id, finding]))

    // The root locks were acquired before the first row or orphan measurement.
    for (const row of bundle.manifest.rows) {
      const selected = await client.query(buildSelectRowSql(row))
      if (selected.rows.length !== 1) {
        fail('REPAIR_ROW_DRIFT', 'reviewed physical row is missing or no longer unique')
      }
      assertObservedRow(row, selected.rows[0], 'pre-delete measurement')
      for (const findingId of row.finding_ids) {
        const finding = findingById.get(findingId)
        const measured = await client.query(buildFindingCheckSql(row, finding))
        if (measured.rows?.[0]?.still_orphan !== true) {
          fail(
            'REPAIR_FINDING_DRIFT',
            `reviewed row no longer has exact finding ${findingId}; refusing deletion`
          )
        }
      }
    }

    bundle.revalidate()
    const expected = bundle.manifest.rows
      .map((row) => ({ identity_sha256: row.identity_sha256, row_sha256: row.row_sha256 }))
      .sort((left, right) => left.identity_sha256.localeCompare(right.identity_sha256))
    writeInitialEvidence(
      deleteEvidencePath,
      repairEvidence({
        manifest: bundle.manifest,
        manifestSha256,
        operation: 'delete',
        rows: expected,
        status: IDENTITY_REPAIR_EVIDENCE_STATES.PREPARED,
      }),
      bundle.manifest,
      manifestSha256
    )
    journalStatus = IDENTITY_REPAIR_EVIDENCE_STATES.PREPARED
    if (beforeDelete) await beforeDelete({ client, manifest: bundle.manifest })

    deleted = []
    for (const row of bundle.manifest.rows) {
      const returned = await client.query(buildDeleteRowSql(row))
      if (returned.rows.length !== 1) {
        fail('REPAIR_DELETE_MISMATCH', 'DELETE did not return exactly one reviewed row')
      }
      deleted.push(assertObservedRow(row, returned.rows[0], 'DELETE RETURNING'))
    }

    deleted.sort((left, right) => left.identity_sha256.localeCompare(right.identity_sha256))
    if (canonicalJson(deleted) !== canonicalJson(expected)) {
      fail('REPAIR_DELETE_MISMATCH', 'complete DELETE RETURNING set differs from the manifest')
    }
    for (const row of bundle.manifest.rows) {
      const remaining = await client.query(buildSelectRowSql(row))
      if (remaining.rows.length !== 0) {
        fail('REPAIR_DELETE_MISMATCH', 'a reviewed row remains after deletion')
      }
    }
    bundle.revalidate()
    writeEvidenceAtomic(
      deleteEvidencePath,
      repairEvidence({
        manifest: bundle.manifest,
        manifestSha256,
        operation: 'delete',
        rows: deleted,
        status: IDENTITY_REPAIR_EVIDENCE_STATES.COMMIT_UNKNOWN,
      }),
      bundle.manifest,
      manifestSha256
    )
    journalStatus = IDENTITY_REPAIR_EVIDENCE_STATES.COMMIT_UNKNOWN
    try {
      await client.query('COMMIT')
    } catch (error) {
      // COMMIT was sent. Its status is unknowable after a transport failure,
      // and issuing ROLLBACK or replaying would be unsafe.
      transaction = false
      throw new IdentityRepairError(
        'REPAIR_COMMIT_UNKNOWN',
        `repair COMMIT acknowledgement failed; reconcile the durable journal read-only: ${error.message}`
      )
    }
    transaction = false
    await client.end()
    clientEnded = true
    if (afterCommitBeforeVerify) {
      await afterCommitBeforeVerify({
        manifest: bundle.manifest,
        evidenceOutPath: deleteEvidencePath,
      })
    }
    await verifyDeletedRowsFresh({
      url,
      manifest: bundle.manifest,
      clientFactory: verificationClientFactory,
    })
    bundle.revalidate()
    const evidence = repairEvidence({
      manifest: bundle.manifest,
      manifestSha256,
      operation: 'delete',
      rows: deleted,
      status: IDENTITY_REPAIR_EVIDENCE_STATES.COMMITTED_VERIFIED,
    })
    writeEvidenceAtomic(deleteEvidencePath, evidence, bundle.manifest, manifestSha256)
    journalStatus = IDENTITY_REPAIR_EVIDENCE_STATES.COMMITTED_VERIFIED
    return evidence
  } catch (error) {
    if (transaction) {
      let rollbackSucceeded = false
      try {
        await client.query('ROLLBACK')
        rollbackSucceeded = true
      } catch {
        // No COMMIT was sent. The open transaction will also be abandoned by
        // end(), but a non-acknowledged rollback keeps prepared evidence fenced.
      }
      transaction = false
      if (rollbackSucceeded && journalStatus === IDENTITY_REPAIR_EVIDENCE_STATES.PREPARED) {
        try {
          writeEvidenceAtomic(
            deleteEvidencePath,
            repairEvidence({
              manifest: bundle.manifest,
              manifestSha256,
              operation: 'delete',
              rows: bundle.manifest.rows,
              status: IDENTITY_REPAIR_EVIDENCE_STATES.ROLLED_BACK,
            }),
            bundle.manifest,
            manifestSha256
          )
          journalStatus = IDENTITY_REPAIR_EVIDENCE_STATES.ROLLED_BACK
        } catch {
          // A prepared journal is deliberately left as a fence if finalization
          // itself fails.
        }
      }
    }
    if (
      journalStatus === IDENTITY_REPAIR_EVIDENCE_STATES.COMMIT_UNKNOWN &&
      error?.code !== 'REPAIR_COMMIT_UNKNOWN'
    ) {
      throw new IdentityRepairError(
        'REPAIR_COMMIT_UNKNOWN',
        `repair may be committed but fresh verification did not complete: ${error.message}`
      )
    }
    throw error
  } finally {
    if (!clientEnded) await client.end().catch(() => {})
    bundle.close()
  }
}

async function insertSnapshotRow(client, row, snapshot, mutationSurface) {
  const insertable = mutationSurface.restore_columns
    .filter((entry) => entry.relation_oid === row.leaf.oid)
    .sort((left, right) => left.attribute_number - right.attribute_number)
    .map((entry) => entry.column_name)
  if (insertable.length === 0) {
    fail('INVALID_REPAIR_MANIFEST', 'snapshot target has no manifest-bound restore columns')
  }
  const names = insertable.map(quoteIdentifier).join(', ')
  const selected = insertable
    .map((column) => `(restored.record).${quoteIdentifier(column)}`)
    .join(', ')
  const result = await client.query(
    `
WITH restored AS (
  SELECT pg_catalog.json_populate_record(
    NULL::${qualify(row.leaf.schema, row.leaf.table)},
    $1::json
  ) AS record
),
inserted AS (
  INSERT INTO ${qualify(row.leaf.schema, row.leaf.table)} (${names})
  OVERRIDING SYSTEM VALUE
  SELECT ${selected}
  FROM restored
  RETURNING *
)
SELECT pg_catalog.row_to_json(inserted)::text AS row_json
FROM inserted
`,
    [snapshot.row_json]
  )
  if (result.rows.length !== 1 || sha256(String(result.rows[0].row_json)) !== row.row_sha256) {
    fail('SNAPSHOT_RESTORE_MISMATCH', 'restored row differs from its complete-row digest')
  }
}

/**
 * Restore the exact rows into their original relations. The reviewed authority
 * temporarily disables enforcement because the bundle intentionally represents
 * pre-repair orphan rows; LOCAL scope restores enforcement at transaction end.
 */
async function restoreIdentityBoundSnapshotAtRegistry({
  url,
  manifestPath,
  manifestSha256,
  snapshotRoot,
  confirm = false,
  evidenceOutPath = '',
  lockTimeoutMs = 30_000,
  afterCommitBeforeVerify = null,
  clientFactory = (configuration) => new Client(configuration),
  verificationClientFactory = clientFactory,
  fenceRegistryRoot,
  legacyFenceRegistryRoot = fenceRegistryRoot === IDENTITY_REPAIR_FENCE_REGISTRY_ROOT
    ? LEGACY_IDENTITY_REPAIR_FENCE_REGISTRY_ROOT
    : null,
  implementationAuthority = null,
}) {
  if (!confirm) fail('RESTORE_CONFIRMATION_REQUIRED', 'identity-bound restore requires --confirm')
  if (!url) fail('REPAIR_TARGET_REQUIRED', 'identity-bound restore requires a database URL')
  if (!evidenceOutPath) {
    fail(
      'RESTORE_EVIDENCE_REQUIRED',
      'identity-bound restore requires a durable --evidence-out journal'
    )
  }
  fenceRegistryRoot = ensureFenceRegistryRoot(fenceRegistryRoot)
  assertFenceRegistryIndependent(snapshotRoot, fenceRegistryRoot)
  const bundle = openRepairBundle({ manifestPath, manifestSha256, snapshotRoot })
  if (implementationAuthority) {
    try {
      assertRepairImplementationBinding(bundle.manifest, implementationAuthority)
    } catch (error) {
      bundle.close()
      throw error
    }
  }
  const restoreEvidencePath = evidencePathAtRegistry(bundle.manifest, 'restore', fenceRegistryRoot)
  if (resolve(evidenceOutPath) !== restoreEvidencePath) {
    bundle.close()
    fail(
      'REPAIR_EVIDENCE_PATH_MISMATCH',
      'restore evidence path must match the canonical target-and-identity-set fence'
    )
  }
  if (
    evidencePathForRead(bundle.manifest, 'restore', fenceRegistryRoot, legacyFenceRegistryRoot)
      .exists
  ) {
    bundle.close()
    fail(
      'REPAIR_EVIDENCE_EXISTS',
      'restore evidence already exists; unresolved or prior runs may not be replayed'
    )
  }
  const client = clientFactory({
    connectionString: url,
    application_name: 'sara-db-integrity-identity-restore',
    connectionTimeoutMillis: 10_000,
  })
  let transaction = false
  let clientEnded = false
  let journalStatus = null
  let restored = []
  try {
    await client.connect()
    await beginLockedTransaction(client, bundle.manifest, lockTimeoutMs)
    transaction = true
    const findingById = new Map(bundle.manifest.findings.map((finding) => [finding.id, finding]))
    for (const row of bundle.manifest.rows) {
      const existing = await client.query(buildSelectRowSql(row))
      if (existing.rows.length !== 0) {
        fail(
          'SNAPSHOT_RESTORE_COLLISION',
          'snapshot identity already exists in its original relation'
        )
      }
      const snapshot = bundle.snapshotRows.get(row.identity_sha256)
      for (const findingId of row.finding_ids) {
        const measured = await client.query(
          buildSnapshotFindingCheckSql(row, findingById.get(findingId), snapshot)
        )
        if (measured.rows?.[0]?.still_orphan !== true) {
          fail(
            'SNAPSHOT_RESTORE_FINDING_DRIFT',
            `snapshot row no longer has exact finding ${findingId}; refusing restore`
          )
        }
      }
    }
    bundle.revalidate()
    const expected = bundle.manifest.rows
      .map((row) => ({ identity_sha256: row.identity_sha256, row_sha256: row.row_sha256 }))
      .sort((left, right) => left.identity_sha256.localeCompare(right.identity_sha256))
    writeInitialEvidence(
      restoreEvidencePath,
      repairEvidence({
        manifest: bundle.manifest,
        manifestSha256,
        operation: 'restore',
        rows: expected,
        status: IDENTITY_REPAIR_EVIDENCE_STATES.PREPARED,
      }),
      bundle.manifest,
      manifestSha256
    )
    journalStatus = IDENTITY_REPAIR_EVIDENCE_STATES.PREPARED
    await client.query(`SET LOCAL session_replication_role = 'replica'`)
    restored = []
    for (const row of bundle.manifest.rows) {
      await insertSnapshotRow(
        client,
        row,
        bundle.snapshotRows.get(row.identity_sha256),
        bundle.manifest.mutation_surface
      )
      const selected = await client.query(buildSelectRowSql(row))
      if (selected.rows.length !== 1) {
        fail('SNAPSHOT_RESTORE_MISMATCH', 'restored identity is absent from its original relation')
      }
      restored.push(assertObservedRow(row, selected.rows[0], 'restored row'))
    }
    restored.sort((left, right) => left.identity_sha256.localeCompare(right.identity_sha256))
    if (canonicalJson(restored) !== canonicalJson(expected)) {
      fail('SNAPSHOT_RESTORE_MISMATCH', 'complete restored identity set differs from the manifest')
    }
    bundle.revalidate()
    writeEvidenceAtomic(
      restoreEvidencePath,
      repairEvidence({
        manifest: bundle.manifest,
        manifestSha256,
        operation: 'restore',
        rows: restored,
        status: IDENTITY_REPAIR_EVIDENCE_STATES.COMMIT_UNKNOWN,
      }),
      bundle.manifest,
      manifestSha256
    )
    journalStatus = IDENTITY_REPAIR_EVIDENCE_STATES.COMMIT_UNKNOWN
    try {
      await client.query('COMMIT')
    } catch (error) {
      transaction = false
      throw new IdentityRepairError(
        'RESTORE_COMMIT_UNKNOWN',
        `restore COMMIT acknowledgement failed; reconcile the durable journal read-only: ${error.message}`
      )
    }
    transaction = false
    await client.end()
    clientEnded = true
    if (afterCommitBeforeVerify) {
      await afterCommitBeforeVerify({
        manifest: bundle.manifest,
        evidenceOutPath: restoreEvidencePath,
      })
    }
    await verifyRestoredRowsFresh({
      url,
      manifest: bundle.manifest,
      clientFactory: verificationClientFactory,
    })
    bundle.revalidate()
    const evidence = repairEvidence({
      manifest: bundle.manifest,
      manifestSha256,
      operation: 'restore',
      rows: restored,
      status: IDENTITY_REPAIR_EVIDENCE_STATES.COMMITTED_VERIFIED,
    })
    writeEvidenceAtomic(restoreEvidencePath, evidence, bundle.manifest, manifestSha256)
    journalStatus = IDENTITY_REPAIR_EVIDENCE_STATES.COMMITTED_VERIFIED
    return evidence
  } catch (error) {
    if (transaction) {
      let rollbackSucceeded = false
      try {
        await client.query('ROLLBACK')
        rollbackSucceeded = true
      } catch {
        // A non-acknowledged rollback leaves the prepared journal as a fence.
      }
      transaction = false
      if (rollbackSucceeded && journalStatus === IDENTITY_REPAIR_EVIDENCE_STATES.PREPARED) {
        try {
          writeEvidenceAtomic(
            restoreEvidencePath,
            repairEvidence({
              manifest: bundle.manifest,
              manifestSha256,
              operation: 'restore',
              rows: bundle.manifest.rows,
              status: IDENTITY_REPAIR_EVIDENCE_STATES.ROLLED_BACK,
            }),
            bundle.manifest,
            manifestSha256
          )
          journalStatus = IDENTITY_REPAIR_EVIDENCE_STATES.ROLLED_BACK
        } catch {
          // A prepared journal remains the durable fence when finalization fails.
        }
      }
    }
    if (
      journalStatus === IDENTITY_REPAIR_EVIDENCE_STATES.COMMIT_UNKNOWN &&
      error?.code !== 'RESTORE_COMMIT_UNKNOWN'
    ) {
      throw new IdentityRepairError(
        'RESTORE_COMMIT_UNKNOWN',
        `restore may be committed but fresh verification did not complete: ${error.message}`
      )
    }
    throw error
  } finally {
    if (!clientEnded) await client.end().catch(() => {})
    bundle.close()
  }
}

function assertAllowedRepairOptions(options, allowedKeys, label) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    fail('INVALID_REPAIR_OPTIONS', `${label} options must be an object`)
  }
  const allowed = new Set(allowedKeys)
  const unexpected = Object.keys(options).filter((key) => !allowed.has(key))
  if (unexpected.length > 0) {
    fail(
      'INVALID_REPAIR_OPTIONS',
      `${label} does not accept option(s): ${unexpected.sort().join(', ')}`
    )
  }
}

const MUTATION_OPTION_KEYS = Object.freeze([
  'url',
  'manifestPath',
  'manifestSha256',
  'snapshotRoot',
  'confirm',
  'evidenceOutPath',
  'lockTimeoutMs',
])
const RECONCILE_OPTION_KEYS = Object.freeze([
  'url',
  'manifestPath',
  'manifestSha256',
  'snapshotRoot',
  'confirm',
  'evidenceOutPath',
])
const PRODUCTION_MUTATION_OPTION_KEYS = Object.freeze([...MUTATION_OPTION_KEYS, 'rootPath'])
const PRODUCTION_RECONCILE_OPTION_KEYS = Object.freeze([...RECONCILE_OPTION_KEYS, 'rootPath'])
const TEST_REPAIR_OPTION_KEYS = Object.freeze([
  ...MUTATION_OPTION_KEYS,
  'testFenceRegistryRoot',
  'testLegacyFenceRegistryRoot',
  'testImplementationAuthority',
  'beforeDelete',
  'afterCommitBeforeVerify',
  'clientFactory',
  'verificationClientFactory',
])
const TEST_RESTORE_OPTION_KEYS = Object.freeze([
  ...MUTATION_OPTION_KEYS,
  'testFenceRegistryRoot',
  'testLegacyFenceRegistryRoot',
  'testImplementationAuthority',
  'afterCommitBeforeVerify',
  'clientFactory',
  'verificationClientFactory',
])
const TEST_RECONCILE_OPTION_KEYS = Object.freeze([
  ...RECONCILE_OPTION_KEYS,
  'testFenceRegistryRoot',
  'testLegacyFenceRegistryRoot',
  'testImplementationAuthority',
  'clientFactory',
])

/**
 * Production deletion boundary. Test callbacks, client factories, and journal
 * roots are rejected before any artifact is opened or database connection made.
 */
export async function executeIdentityBoundRepair(options) {
  assertNoRetiredRegistryEnvironmentOverride()
  assertAllowedRepairOptions(
    options,
    PRODUCTION_MUTATION_OPTION_KEYS,
    'production identity-bound repair'
  )
  const implementationAuthority = inspectIdentityRepairSourceAuthority(
    options.rootPath,
    EXECUTING_MODULE_PATH
  )
  const { rootPath: _rootPath, ...internalOptions } = options
  return executeIdentityBoundRepairAtRegistry({
    ...internalOptions,
    fenceRegistryRoot: IDENTITY_REPAIR_FENCE_REGISTRY_ROOT,
    implementationAuthority,
  })
}

/** Production restore boundary; accepts no executable callback or client. */
export async function restoreIdentityBoundSnapshot(options) {
  assertNoRetiredRegistryEnvironmentOverride()
  assertAllowedRepairOptions(
    options,
    PRODUCTION_MUTATION_OPTION_KEYS,
    'production identity-bound restore'
  )
  const implementationAuthority = inspectIdentityRepairSourceAuthority(
    options.rootPath,
    EXECUTING_MODULE_PATH
  )
  const { rootPath: _rootPath, ...internalOptions } = options
  return restoreIdentityBoundSnapshotAtRegistry({
    ...internalOptions,
    fenceRegistryRoot: IDENTITY_REPAIR_FENCE_REGISTRY_ROOT,
    implementationAuthority,
  })
}

/** Production read-only reconciliation boundary; the client is not injectable. */
export async function reconcileIdentityBoundRepair(options) {
  assertNoRetiredRegistryEnvironmentOverride()
  assertAllowedRepairOptions(
    options,
    PRODUCTION_RECONCILE_OPTION_KEYS,
    'production identity-bound reconciliation'
  )
  const implementationAuthority = inspectIdentityRepairSourceAuthority(
    options.rootPath,
    EXECUTING_MODULE_PATH
  )
  const { rootPath: _rootPath, ...internalOptions } = options
  return reconcileIdentityBoundRepairAtRegistry({
    ...internalOptions,
    fenceRegistryRoot: IDENTITY_REPAIR_FENCE_REGISTRY_ROOT,
    implementationAuthority,
  })
}

/**
 * Separately named proof-only boundary. It is unavailable unless both URL and
 * database name visibly identify the one isolated test-database lifecycle.
 */
export async function executeIdentityBoundRepairForIsolatedTest(options) {
  assertAllowedRepairOptions(options, TEST_REPAIR_OPTION_KEYS, 'isolated-test repair')
  const fenceRegistryRoot = isolatedTestFenceRegistryRoot(
    options.url,
    options.testFenceRegistryRoot
  )
  const legacyFenceRegistryRoot = isolatedTestLegacyFenceRegistryRoot(
    options.url,
    fenceRegistryRoot,
    options.testLegacyFenceRegistryRoot
  )
  const implementationAuthority = isolatedTestImplementationAuthority(
    options.url,
    options.testImplementationAuthority
  )
  const {
    testFenceRegistryRoot: _testFenceRegistryRoot,
    testLegacyFenceRegistryRoot: _testLegacyFenceRegistryRoot,
    testImplementationAuthority: _testImplementationAuthority,
    ...internalOptions
  } = options
  return executeIdentityBoundRepairAtRegistry({
    ...internalOptions,
    fenceRegistryRoot,
    legacyFenceRegistryRoot,
    implementationAuthority,
  })
}

export async function restoreIdentityBoundSnapshotForIsolatedTest(options) {
  assertAllowedRepairOptions(options, TEST_RESTORE_OPTION_KEYS, 'isolated-test restore')
  const fenceRegistryRoot = isolatedTestFenceRegistryRoot(
    options.url,
    options.testFenceRegistryRoot
  )
  const legacyFenceRegistryRoot = isolatedTestLegacyFenceRegistryRoot(
    options.url,
    fenceRegistryRoot,
    options.testLegacyFenceRegistryRoot
  )
  const implementationAuthority = isolatedTestImplementationAuthority(
    options.url,
    options.testImplementationAuthority
  )
  const {
    testFenceRegistryRoot: _testFenceRegistryRoot,
    testLegacyFenceRegistryRoot: _testLegacyFenceRegistryRoot,
    testImplementationAuthority: _testImplementationAuthority,
    ...internalOptions
  } = options
  return restoreIdentityBoundSnapshotAtRegistry({
    ...internalOptions,
    fenceRegistryRoot,
    legacyFenceRegistryRoot,
    implementationAuthority,
  })
}

export async function reconcileIdentityBoundRepairForIsolatedTest(options) {
  assertAllowedRepairOptions(options, TEST_RECONCILE_OPTION_KEYS, 'isolated-test reconciliation')
  const fenceRegistryRoot = isolatedTestFenceRegistryRoot(
    options.url,
    options.testFenceRegistryRoot
  )
  const legacyFenceRegistryRoot = isolatedTestLegacyFenceRegistryRoot(
    options.url,
    fenceRegistryRoot,
    options.testLegacyFenceRegistryRoot
  )
  const implementationAuthority = isolatedTestImplementationAuthority(
    options.url,
    options.testImplementationAuthority
  )
  const {
    testFenceRegistryRoot: _testFenceRegistryRoot,
    testLegacyFenceRegistryRoot: _testLegacyFenceRegistryRoot,
    testImplementationAuthority: _testImplementationAuthority,
    ...internalOptions
  } = options
  return reconcileIdentityBoundRepairAtRegistry({
    ...internalOptions,
    fenceRegistryRoot,
    legacyFenceRegistryRoot,
    implementationAuthority,
  })
}

function parseArguments(argv) {
  const operation = argv[0]
  if (!['repair', 'restore', 'reconcile'].includes(operation)) {
    fail('INVALID_ARGUMENT', 'first argument must be repair, restore, or reconcile')
  }
  const options = {
    operation,
    rootPath: '',
    url: process.env.SARA_INTEGRITY_DATABASE_URL ?? '',
    manifestPath: '',
    manifestSha256: '',
    snapshotRoot: '',
    evidenceOutPath: '',
    confirm: false,
  }
  for (let index = 1; index < argv.length; index += 1) {
    const flag = argv[index]
    if (flag === '--root') options.rootPath = argv[++index]
    else if (flag === '--url') options.url = argv[++index]
    else if (flag === '--manifest') options.manifestPath = argv[++index]
    else if (flag === '--manifest-sha256') options.manifestSha256 = argv[++index]
    else if (flag === '--snapshot-root') options.snapshotRoot = argv[++index]
    else if (flag === '--evidence-out') options.evidenceOutPath = argv[++index]
    else if (flag === '--confirm') options.confirm = true
    else fail('INVALID_ARGUMENT', `unknown argument ${flag}`)
  }
  for (const [key, label] of [
    ['rootPath', '--root'],
    ['url', '--url or SARA_INTEGRITY_DATABASE_URL'],
    ['manifestPath', '--manifest'],
    ['manifestSha256', '--manifest-sha256'],
    ['snapshotRoot', '--snapshot-root'],
  ]) {
    if (!options[key]) fail('INVALID_ARGUMENT', `${label} is required`)
  }
  if (!options.evidenceOutPath) {
    fail('INVALID_ARGUMENT', '--evidence-out is required')
  }
  return options
}

async function main() {
  const options = parseArguments(process.argv.slice(2))
  const { operation, ...runOptions } = options
  const run =
    operation === 'repair'
      ? executeIdentityBoundRepair
      : operation === 'restore'
        ? restoreIdentityBoundSnapshot
        : reconcileIdentityBoundRepair
  const evidence = await run(runOptions)
  process.stdout.write(
    `${operation} ${evidence.repair_id}: ${evidence.row_count} exact row(s), ` +
      `identity set ${evidence.identity_set_sha256}\n`
  )
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/^.*\//u, ''))) {
  main().catch((error) => {
    process.stderr.write(`[identity-bound-repair] ${error.code ?? 'ERROR'}: ${error.message}\n`)
    process.exitCode = 1
  })
}
