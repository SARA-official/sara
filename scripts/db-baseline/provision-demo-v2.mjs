#!/usr/bin/env node

// Archive-only persistent Demo Database-v2 provisioner evidence.
//
// Lifecycle:
//   plan    read-only target attestation, published immutably
//   prepare baseline 0-30 -> exact pre-v2 set -> HBA/provision -> adopt-v2
//   apply   consume Demo backup evidence -> canonical plan/preflight/apply/verify
//
// The exported builders remain readable for historical contract tests. Direct
// execution is permanently retired: Schema V1 is the sole database authority.

import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  lstatSync,
  openSync,
  closeSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { canonicalJson, sha256 } from './lib.mjs'
import {
  assertPersistentDemoApplyBinding,
  buildPersistentDemoPreflight,
  loadPersistentDemoDatabaseContract,
  observePersistentDemoDatabaseIdentity,
  observePersistentDemoDockerTarget,
  readPersistentDemoPreflight,
  validatePersistentDemoDatabaseUrl,
} from './persistent-isolated-target.mjs'
import { installPersistentPreV2Baseline } from '../test-db/shared-forward-fixture.mjs'
import { installExecutorHbaContract } from '../db-forward-shared/hba-provision.mjs'
import { inventory } from '../db-integrity/foreign-key-check.mjs'
import {
  assertAuthoritativeRootPath,
  assertCleanGitWorktree,
  assertReviewedCommitAuthority,
  currentGitCommitSha,
} from '../db-forward-shared/plan.mjs'
import {
  EXECUTOR_PASSWORD_ENV,
  OWNER_TRANSITION_DATABASE_URL_ENV,
  V2_ADOPTION_FORWARD_MANIFEST_PATH,
  V2_FORWARD_MANIFEST_PATH,
  V2_FORWARD_MANIFEST_SHA256,
} from '../db-forward-shared/constants.mjs'
import { LOCALE_OWNERSHIP_TRANSITION_MIGRATION_ID } from '../db-forward-shared/locale-ownership-transition.mjs'
import { executorProvisioningPasswordIsValid } from '../db-forward-shared/role-contract.mjs'

const ROOT_PATH = fileURLToPath(new URL('../..', import.meta.url))
const BASELINE_MANIFEST_PATH = 'database/baseline/manifest.json'
const FORWARD_CLI_PATH = 'scripts/db-forward-shared/cli.mjs'
const EXECUTOR_ROLE = 'sara_migration_executor'
const ADMIN_URL_ENV = 'SARA_DEMO_DATABASE_ADMIN_URL'
const HISTORICAL_ADMIN_URL_ENV = 'SARA_DEMO_DATABASE_HISTORICAL_ADMIN_URL'
const EXECUTOR_PASSWORD_INPUT_ENV = 'SARA_DEMO_DATABASE_EXECUTOR_PASSWORD'
const FORWARD_DATABASE_URL_ENV = 'SARA_SHARED_FORWARD_DATABASE_URL'
const APPROVAL_TOKEN_ENV = 'SARA_SHARED_FORWARD_APPROVAL_TOKEN'
const PREPARED_SCHEMA = 'sara.demo-database-prepared.v1'
const RESULT_SCHEMA = 'sara.demo-database-provision-result.v1'
const MAX_COMMAND_OUTPUT_BYTES = 8 * 1024 * 1024
const SHA256_PATTERN = /^[0-9a-f]{64}$/u
export const ARCHIVE_ONLY_REFUSAL =
  'provision-demo-v2 is archive-only and cannot mutate a Demo database; use the governed Schema V1 lifecycle'

function fail(message) {
  throw new Error(message)
}

function exactKeys(value, keys, label) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    canonicalJson(Object.keys(value).sort()) !== canonicalJson([...keys].sort())
  ) {
    fail(`${label} has unexpected fields`)
  }
  return value
}

function requiredEnvironment(environment, name) {
  const value = environment[name]
  if (typeof value !== 'string' || value === '' || /[\0\r\n]/u.test(value)) {
    fail(`${name} is required as one environment-only value`)
  }
  return value
}

function assertRepositoryAuthority() {
  const rootPath = assertAuthoritativeRootPath(ROOT_PATH)
  assertCleanGitWorktree(rootPath)
  assertReviewedCommitAuthority(rootPath)
  return { rootPath, gitCommitSha: currentGitCommitSha(rootPath) }
}

function writeExclusiveJson(path, value) {
  const outputPath = resolve(path)
  let descriptor
  try {
    descriptor = openSync(outputPath, 'wx', 0o600)
    writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
  chmodSync(outputPath, 0o600)
  return outputPath
}

function readJson(path, label) {
  try {
    return JSON.parse(readFileSync(resolve(path), 'utf8'))
  } catch {
    fail(`${label} is missing or unreadable`)
  }
}

function assertWorkRoot(path) {
  const root = resolve(path)
  const stat = lstatSync(root)
  if (
    stat.isSymbolicLink() ||
    !stat.isDirectory() ||
    (stat.mode & 0o777) !== 0o700 ||
    realpathSync(root) !== root
  ) {
    fail('Demo database work root must be a real owner-only mode-0700 directory')
  }
  return root
}

function sha256File(path) {
  return sha256(readFileSync(resolve(path)))
}

function executorUrl(adminUrl, password) {
  const target = new URL(adminUrl)
  target.username = EXECUTOR_ROLE
  target.password = password
  return target.toString()
}

function dockerAllowlistFromBinding(binding) {
  const target = binding.target
  return Object.freeze({
    containerName: target.container_name,
    containerId: target.container_id,
    imageId: target.image_id,
    imageDigest: target.image_digest,
    labelsSha256: target.labels_sha256,
  })
}

function targetFlags({ binding, role }) {
  const target = binding.target
  return [
    '--transport',
    'url',
    '--allow-host',
    target.host,
    '--allow-port',
    String(target.port),
    '--allow-database',
    target.database_name,
    '--allow-role',
    role,
    '--ledger',
    'v2',
    '--root',
    ROOT_PATH,
    '--baseline-manifest',
    BASELINE_MANIFEST_PATH,
    '--allow-container-name',
    target.container_name,
    '--allow-container-id',
    target.container_id,
    '--allow-container-image-id',
    target.image_id,
    '--allow-container-image-digest',
    target.image_digest,
    '--allow-container-labels-sha256',
    target.labels_sha256,
  ]
}

/** Build one exact invocation of the sole governed Database-v2 runner. */
export function buildCanonicalForwardCommand({ mode, binding, role, flags = [] }) {
  const modeFlags = {
    provision: ['--forward-manifest', V2_ADOPTION_FORWARD_MANIFEST_PATH, '--confirm', 'true'],
    'adopt-v2': ['--forward-manifest', V2_ADOPTION_FORWARD_MANIFEST_PATH],
    plan: ['--forward-manifest', V2_FORWARD_MANIFEST_PATH],
    preflight: ['--forward-manifest', V2_FORWARD_MANIFEST_PATH],
    'stage-locale-transition': ['--forward-manifest', V2_FORWARD_MANIFEST_PATH],
    apply: ['--forward-manifest', V2_FORWARD_MANIFEST_PATH],
    verify: ['--forward-manifest', V2_FORWARD_MANIFEST_PATH],
  }
  if (!Object.hasOwn(modeFlags, mode) || flags.length % 2 !== 0) {
    fail('unsupported canonical Database-v2 command')
  }
  return Object.freeze([
    FORWARD_CLI_PATH,
    mode,
    ...targetFlags({ binding, role }),
    ...modeFlags[mode],
    ...flags,
  ])
}

function runCanonicalForwardCommand({ args, environment }) {
  const result = spawnSync(process.execPath, args, {
    cwd: ROOT_PATH,
    encoding: 'utf8',
    maxBuffer: MAX_COMMAND_OUTPUT_BYTES,
    timeout: 30 * 60 * 1_000,
    env: environment,
  })
  if (result.error || result.signal || result.status !== 0) {
    const detail = String(result.stderr ?? '')
      .trim()
      .slice(0, 2_000)
    fail(`canonical Database-v2 runner failed: ${detail || 'no diagnostic'}`)
  }
  try {
    return JSON.parse(String(result.stdout ?? '').trim())
  } catch {
    fail('canonical Database-v2 runner returned invalid JSON')
  }
}

function sealedArtifact({ schema, value }) {
  const withoutDigest = { schema, ...value }
  return Object.freeze({
    ...withoutDigest,
    sha256: sha256(canonicalJson(withoutDigest)),
  })
}

function validatePrepared(raw, preflight) {
  exactKeys(
    raw,
    [
      'schema',
      'run_id',
      'prepared_at',
      'preflight_sha256',
      'git_commit_sha',
      'target_system_identifier',
      'baseline_manifest_sha256',
      'baseline_contract_sha256',
      'applied_components',
      'applied_files',
      'pre_v2_migrations',
      'integrity_report_path',
      'integrity_report_sha256',
      'adoption_evidence_path',
      'adoption_evidence_sha256',
      'sha256',
    ],
    'Demo prepared artifact'
  )
  const { sha256: observedDigest, ...withoutDigest } = raw
  if (
    raw.schema !== PREPARED_SCHEMA ||
    raw.run_id !== preflight.run_id ||
    raw.preflight_sha256 !== preflight.sha256 ||
    raw.git_commit_sha !== preflight.git_commit_sha ||
    raw.target_system_identifier !== preflight.target.system_identifier ||
    raw.baseline_manifest_sha256 !== preflight.baseline_manifest_sha256 ||
    raw.baseline_contract_sha256 !== preflight.baseline_contract_sha256 ||
    !SHA256_PATTERN.test(String(observedDigest ?? '')) ||
    sha256(canonicalJson(withoutDigest)) !== observedDigest ||
    sha256File(raw.integrity_report_path) !== raw.integrity_report_sha256 ||
    sha256File(raw.adoption_evidence_path) !== raw.adoption_evidence_sha256
  ) {
    fail('Demo prepared artifact is invalid, changed, or belongs to another preflight')
  }
  return Object.freeze(structuredClone(raw))
}

function commonApplyBinding({ options, environment, requireFresh }) {
  const { rootPath, gitCommitSha } = assertRepositoryAuthority()
  const preflight = readPersistentDemoPreflight(options.preflight)
  const adminUrl = requiredEnvironment(environment, ADMIN_URL_ENV)
  validatePersistentDemoDatabaseUrl(adminUrl)
  const contract = loadPersistentDemoDatabaseContract({ rootPath })
  const docker = observePersistentDemoDockerTarget({
    databaseUrl: adminUrl,
    expectedImageDigest: contract.image_digest,
  })
  return observePersistentDemoDatabaseIdentity({ databaseUrl: adminUrl, requireFresh }).then(
    (identity) => ({
      rootPath,
      gitCommitSha,
      preflight,
      adminUrl,
      contract,
      docker,
      identity,
      binding: assertPersistentDemoApplyBinding({
        preflight,
        runId: options.runId,
        confirmSystemIdentifier: options.confirmSystemIdentifier,
        gitCommitSha,
        docker,
        identity,
      }),
    })
  )
}

export async function planPersistentDemo({ output, environment = process.env }) {
  const { rootPath, gitCommitSha } = assertRepositoryAuthority()
  const adminUrl = requiredEnvironment(environment, ADMIN_URL_ENV)
  validatePersistentDemoDatabaseUrl(adminUrl)
  const contract = loadPersistentDemoDatabaseContract({ rootPath })
  const docker = observePersistentDemoDockerTarget({
    databaseUrl: adminUrl,
    expectedImageDigest: contract.image_digest,
  })
  const identity = await observePersistentDemoDatabaseIdentity({ databaseUrl: adminUrl })
  const preflight = buildPersistentDemoPreflight({
    runId: randomUUID(),
    createdAt: new Date().toISOString(),
    gitCommitSha,
    contract,
    docker,
    identity,
  })
  writeExclusiveJson(output, preflight)
  return preflight
}

export async function preparePersistentDemo({ options, environment = process.env }) {
  const workRoot = assertWorkRoot(options.workRoot)
  const context = await commonApplyBinding({ options, environment, requireFresh: true })
  const historicalAdminUrl = requiredEnvironment(environment, HISTORICAL_ADMIN_URL_ENV)
  if (validatePersistentDemoDatabaseUrl(historicalAdminUrl).role !== 'supabase_admin') {
    fail(`${HISTORICAL_ADMIN_URL_ENV} must authenticate as exact supabase_admin`)
  }
  const executorPassword = requiredEnvironment(environment, EXECUTOR_PASSWORD_INPUT_ENV)
  if (!executorProvisioningPasswordIsValid(executorPassword)) {
    fail(`${EXECUTOR_PASSWORD_INPUT_ENV} does not satisfy the governed executor contract`)
  }

  const baseline = await installPersistentPreV2Baseline({
    rootPath: context.rootPath,
    baselineManifestPath: BASELINE_MANIFEST_PATH,
    administrativeDatabaseUrl: context.adminUrl,
    historicalAdminDatabaseUrl: historicalAdminUrl,
    expectedDatabaseName: context.preflight.target.database_name,
    expectedSystemIdentifier: context.preflight.target.system_identifier,
  })
  await installExecutorHbaContract({
    rootPath: context.rootPath,
    expectedGitCommitSha: context.gitCommitSha,
    databaseUrl: context.adminUrl,
    targetDatabase: context.preflight.target.database_name,
    docker: dockerAllowlistFromBinding(context.binding),
    confirm: true,
  })

  const baseEnvironment = { ...environment }
  const provision = runCanonicalForwardCommand({
    args: buildCanonicalForwardCommand({
      mode: 'provision',
      binding: context.binding,
      role: validatePersistentDemoDatabaseUrl(context.adminUrl).role,
    }),
    environment: {
      ...baseEnvironment,
      [FORWARD_DATABASE_URL_ENV]: context.adminUrl,
      [EXECUTOR_PASSWORD_ENV]: executorPassword,
    },
  })
  if (provision.applied_migration_count !== 0) {
    fail('canonical provision command unexpectedly applied a migration')
  }

  const integrityReportPath = resolve(workRoot, `${options.runId}-foreign-keys.json`)
  const integrityReport = await inventory({
    url: context.adminUrl,
    schemas: ['public'],
    sample: false,
    statementTimeoutMs: 120_000,
  })
  writeExclusiveJson(integrityReportPath, integrityReport)
  const executorDatabaseUrl = executorUrl(context.adminUrl, executorPassword)
  const adoptionEvidencePath = resolve(workRoot, `${options.runId}-adoption.json`)
  const adoption = runCanonicalForwardCommand({
    args: buildCanonicalForwardCommand({
      mode: 'adopt-v2',
      binding: context.binding,
      role: EXECUTOR_ROLE,
      flags: [
        '--confirm',
        'true',
        '--integrity-report',
        integrityReportPath,
        '--evidence-out',
        adoptionEvidencePath,
      ],
    }),
    environment: {
      ...baseEnvironment,
      [FORWARD_DATABASE_URL_ENV]: executorDatabaseUrl,
    },
  })
  const prepared = sealedArtifact({
    schema: PREPARED_SCHEMA,
    value: {
      run_id: options.runId,
      prepared_at: new Date().toISOString(),
      preflight_sha256: context.preflight.sha256,
      git_commit_sha: context.gitCommitSha,
      target_system_identifier: context.preflight.target.system_identifier,
      baseline_manifest_sha256: baseline.baseline_manifest_sha256,
      baseline_contract_sha256: baseline.baseline_contract_sha256,
      applied_components: baseline.applied_components,
      applied_files: baseline.applied_files,
      pre_v2_migrations: baseline.pre_v2_migrations,
      integrity_report_path: integrityReportPath,
      integrity_report_sha256: sha256File(integrityReportPath),
      adoption_evidence_path: adoptionEvidencePath,
      adoption_evidence_sha256: adoption.evidence_sha256,
    },
  })
  writeExclusiveJson(options.output, prepared)
  return prepared
}

export function buildCanonicalForwardSequence({
  binding,
  adminRole,
  planPath,
  backupEvidencePath,
  backupRoot,
  integrityReportPath,
  pendingMigrationIds,
}) {
  const common = [
    '--plan',
    planPath,
    '--backup-evidence',
    backupEvidencePath,
    '--backup-root',
    backupRoot,
  ]
  const sequence = [
    buildCanonicalForwardCommand({
      mode: 'plan',
      binding,
      role: EXECUTOR_ROLE,
      flags: [
        '--output',
        planPath,
        '--backup-evidence',
        backupEvidencePath,
        '--backup-root',
        backupRoot,
        '--integrity-report',
        integrityReportPath,
      ],
    }),
    buildCanonicalForwardCommand({
      mode: 'preflight',
      binding,
      role: EXECUTOR_ROLE,
      flags: common,
    }),
  ]
  if (pendingMigrationIds.includes(LOCALE_OWNERSHIP_TRANSITION_MIGRATION_ID)) {
    sequence.push(
      buildCanonicalForwardCommand({
        mode: 'stage-locale-transition',
        binding,
        role: adminRole,
        flags: ['--confirm', 'true', ...common],
      })
    )
  }
  sequence.push(
    buildCanonicalForwardCommand({ mode: 'apply', binding, role: EXECUTOR_ROLE, flags: common }),
    buildCanonicalForwardCommand({ mode: 'verify', binding, role: EXECUTOR_ROLE })
  )
  return Object.freeze(sequence)
}

/** Normalize the canonical CLI's public snake_case result without guessing. */
export function buildPersistentDemoResult({
  runId,
  completedAt,
  gitCommitSha,
  preflight,
  prepared,
  pendingMigrationIds,
  applyResult,
  verifyResult,
  backupEvidenceSha256,
}) {
  if (
    applyResult?.mode !== 'apply' ||
    !Array.isArray(applyResult?.applied_ids) ||
    !Array.isArray(applyResult?.applied_this_run_ids) ||
    !Array.isArray(applyResult?.pending_ids) ||
    applyResult.pending_ids.length !== 0 ||
    verifyResult?.mode !== 'verify' ||
    !Array.isArray(verifyResult?.applied_ids) ||
    !Array.isArray(verifyResult?.pending_ids) ||
    verifyResult.pending_ids.length !== 0 ||
    canonicalJson(verifyResult.applied_ids) !== canonicalJson(applyResult.applied_ids) ||
    !SHA256_PATTERN.test(String(backupEvidenceSha256 ?? ''))
  ) {
    fail('canonical Database-v2 apply/verify result has an unexpected shape')
  }
  return sealedArtifact({
    schema: RESULT_SCHEMA,
    value: {
      run_id: runId,
      preflight_created_at: preflight.created_at,
      prepared_at: prepared.prepared_at,
      completed_at: completedAt,
      git_commit_sha: gitCommitSha,
      target_system_identifier: preflight.target.system_identifier,
      baseline_manifest_sha256: prepared.baseline_manifest_sha256,
      baseline_contract_sha256: prepared.baseline_contract_sha256,
      v2_forward_manifest_path: V2_FORWARD_MANIFEST_PATH,
      v2_forward_manifest_sha256: V2_FORWARD_MANIFEST_SHA256,
      applied_components: prepared.applied_components,
      baseline_component_count: prepared.applied_components.length,
      baseline_file_count: prepared.applied_files.length,
      pre_v2_migration_ids: prepared.pre_v2_migrations.map((entry) => entry.id),
      pre_v2_migration_count: prepared.pre_v2_migrations.length,
      planned_v2_migration_ids: pendingMigrationIds,
      planned_v2_migration_count: pendingMigrationIds.length,
      applied_v2_migration_ids: applyResult.applied_this_run_ids,
      applied_v2_migration_count: applyResult.applied_this_run_ids.length,
      final_v2_migration_count: applyResult.applied_ids.length,
      adoption_evidence_sha256: prepared.adoption_evidence_sha256,
      backup_evidence_sha256: backupEvidenceSha256,
      verified: true,
    },
  })
}

export async function applyPersistentDemo({ options, environment = process.env }) {
  const workRoot = assertWorkRoot(options.workRoot)
  const context = await commonApplyBinding({ options, environment, requireFresh: false })
  if (context.identity.v2_adopted !== true) {
    fail('Demo apply requires a completed, validated prepare/adopt stage')
  }
  const prepared = validatePrepared(
    readJson(options.prepared, 'Demo prepared artifact'),
    context.preflight
  )
  const executorPassword = requiredEnvironment(environment, EXECUTOR_PASSWORD_INPUT_ENV)
  if (!executorProvisioningPasswordIsValid(executorPassword)) {
    fail(`${EXECUTOR_PASSWORD_INPUT_ENV} does not satisfy the governed executor contract`)
  }
  const approvalToken = requiredEnvironment(environment, APPROVAL_TOKEN_ENV)
  if (approvalToken.length < 32 || approvalToken.length > 512) {
    fail(`${APPROVAL_TOKEN_ENV} must contain 32-512 characters`)
  }
  const backupEvidencePath = resolve(options.backupEvidence)
  const backupRoot = resolve(options.backupRoot)
  const planPath = resolve(workRoot, `${options.runId}-forward-plan.json`)
  const executorDatabaseUrl = executorUrl(context.adminUrl, executorPassword)
  const baseEnvironment = {
    ...environment,
    [FORWARD_DATABASE_URL_ENV]: executorDatabaseUrl,
    [APPROVAL_TOKEN_ENV]: approvalToken,
    [OWNER_TRANSITION_DATABASE_URL_ENV]: context.adminUrl,
  }

  const planCommand = buildCanonicalForwardCommand({
    mode: 'plan',
    binding: context.binding,
    role: EXECUTOR_ROLE,
    flags: [
      '--output',
      planPath,
      '--backup-evidence',
      backupEvidencePath,
      '--backup-root',
      backupRoot,
      '--integrity-report',
      prepared.integrity_report_path,
    ],
  })
  const plan = runCanonicalForwardCommand({ args: planCommand, environment: baseEnvironment })
  const pendingMigrationIds = plan.pending_migrations.map((entry) => entry.id)
  const sequence = buildCanonicalForwardSequence({
    binding: context.binding,
    adminRole: validatePersistentDemoDatabaseUrl(context.adminUrl).role,
    planPath,
    backupEvidencePath,
    backupRoot,
    integrityReportPath: prepared.integrity_report_path,
    pendingMigrationIds,
  }).slice(1)
  const outcomes = []
  for (const command of sequence) {
    const mode = command[1]
    const commandEnvironment =
      mode === 'stage-locale-transition'
        ? { ...baseEnvironment, [FORWARD_DATABASE_URL_ENV]: context.adminUrl }
        : baseEnvironment
    outcomes.push({
      mode,
      result: runCanonicalForwardCommand({ args: command, environment: commandEnvironment }),
    })
  }
  const applied = outcomes.find((entry) => entry.mode === 'apply')?.result
  const finalBackupEvidenceSha256 = sha256File(backupEvidencePath)
  if (finalBackupEvidenceSha256 !== plan.backup_evidence_sha256) {
    fail('Demo backup evidence changed after the canonical plan was published')
  }
  const result = buildPersistentDemoResult({
    runId: options.runId,
    completedAt: new Date().toISOString(),
    gitCommitSha: context.gitCommitSha,
    preflight: context.preflight,
    prepared,
    pendingMigrationIds,
    applyResult: applied,
    verifyResult: outcomes.at(-1)?.result,
    backupEvidenceSha256: finalBackupEvidenceSha256,
  })
  writeExclusiveJson(options.output, result)
  return result
}

function parseArguments(argv) {
  const [mode, ...rest] = argv
  if (!['plan', 'prepare', 'apply'].includes(mode)) {
    fail('mode must be plan, prepare, or apply')
  }
  const values = new Map()
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index]
    const value = rest[index + 1]
    if (!flag?.startsWith('--') || typeof value !== 'string' || value.startsWith('--')) {
      fail('arguments must be exact flag/value pairs')
    }
    const key = flag.slice(2)
    if (values.has(key)) fail(`option --${key} may appear only once`)
    values.set(key, value)
  }
  const allowed = {
    plan: ['output'],
    prepare: ['preflight', 'run-id', 'confirm-system-identifier', 'work-root', 'output'],
    apply: [
      'preflight',
      'run-id',
      'confirm-system-identifier',
      'work-root',
      'prepared',
      'backup-evidence',
      'backup-root',
      'output',
    ],
  }[mode]
  if (
    [...values.keys()].some((key) => !allowed.includes(key)) ||
    allowed.some((key) => !values.has(key))
  ) {
    fail(`${mode} requires exactly: ${allowed.map((key) => `--${key}`).join(', ')}`)
  }
  return {
    mode,
    options: Object.fromEntries(
      [...values].map(([key, value]) => [
        key.replaceAll(/-([a-z])/gu, (_match, letter) => letter.toUpperCase()),
        value,
      ])
    ),
  }
}

async function main() {
  fail(ARCHIVE_ONLY_REFUSAL)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`[provision-demo-v2] ERROR: ${error.message}\n`)
    process.exitCode = 78
  })
}
