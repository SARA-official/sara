#!/usr/bin/env node

// Persistent isolated Database-v2 target attestation.
//
// This is deliberately separate from db-baseline/lib.mjs. That module owns the
// disposable test target on 25432 and its sara_test_* namespace; admitting Demo
// there would weaken the guard that makes baseline tests safe. Demo is one
// exact, persistent target and is accepted only after its URL, Compose labels,
// image RepoDigest, and fresh PostgreSQL system identity agree.

import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { canonicalJson, sha256 } from './lib.mjs'
import {
  APPROVED_V2_BASELINE_CONTRACT_SHA256,
  DEFAULT_V2_CONTRACT_PATH,
  loadV2BaselineContract,
} from '../db-forward-shared/v2-contract.mjs'

const require = createRequire(new URL('../../package.json', import.meta.url))
const { Client } = require('pg')

export const PERSISTENT_DEMO_TARGET_SCHEMA = 'sara.demo-database-target.v1'
export const PERSISTENT_DEMO_PREFLIGHT_SCHEMA = 'sara.demo-database-preflight.v1'
export const PERSISTENT_DEMO_HOST = '127.0.0.1'
export const PERSISTENT_DEMO_PORT = 55_322
export const PERSISTENT_DEMO_DATABASE = 'postgres'
export const PERSISTENT_DEMO_COMPOSE_PROJECT = 'sara-demo'
export const PERSISTENT_DEMO_COMPOSE_SERVICE = 'db'

const PROTECTED_SHARED_PORT = 54_322
const DOCKER_BINARY = '/usr/bin/docker'
const MAX_COMMAND_OUTPUT_BYTES = 2 * 1024 * 1024
const SHA256_PATTERN = /^[0-9a-f]{64}$/u
const IMAGE_ID_PATTERN = /^sha256:[0-9a-f]{64}$/u
const IMAGE_DIGEST_PATTERN = /^[^\s@]+@sha256:[0-9a-f]{64}$/u
const SYSTEM_IDENTIFIER_PATTERN = /^[0-9]{10,24}$/u
const DATABASE_OID_PATTERN = /^[0-9]{1,20}$/u
const RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const ADMIN_ROLES = new Set(['postgres', 'supabase_admin'])

function fail(message) {
  throw new Error(message)
}

function freezeRecursively(value) {
  if (Array.isArray(value)) {
    value.forEach(freezeRecursively)
  } else if (value && typeof value === 'object') {
    Object.values(value).forEach(freezeRecursively)
  }
  return Object.freeze(value)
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

/** Validate the one legal persistent Demo administrative URL. */
export function validatePersistentDemoDatabaseUrl(databaseUrl) {
  let parsed
  try {
    parsed = new URL(databaseUrl)
  } catch {
    fail('Demo database URL is invalid')
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    fail('Demo database URL must use PostgreSQL')
  }
  if (!parsed.username || !parsed.password || parsed.search !== '' || parsed.hash !== '') {
    fail('Demo database URL must contain administrative credentials and no options')
  }
  const host = parsed.hostname.replace(/^\[|\]$/gu, '')
  const port = Number.parseInt(parsed.port || '5432', 10)
  const database = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''))
  const role = decodeURIComponent(parsed.username)
  if (port === PROTECTED_SHARED_PORT) {
    fail(`protected shared database target ${PERSISTENT_DEMO_HOST}:${PROTECTED_SHARED_PORT}`)
  }
  if (
    host !== PERSISTENT_DEMO_HOST ||
    port !== PERSISTENT_DEMO_PORT ||
    database !== PERSISTENT_DEMO_DATABASE ||
    !ADMIN_ROLES.has(role)
  ) {
    fail('Demo database URL differs from the exact persistent isolated target')
  }
  return freezeRecursively({ host, port, database, role })
}

/** Load the reviewed v2 contract instead of copying its image or hashes here. */
export function loadPersistentDemoDatabaseContract({ rootPath }) {
  const { contract, sha256: contractSha256 } = loadV2BaselineContract({
    rootPath,
    contractPath: DEFAULT_V2_CONTRACT_PATH,
    approvedContractSha256: APPROVED_V2_BASELINE_CONTRACT_SHA256,
  })
  const imageDigest = contract?.reviewed_against?.image?.image
  if (!IMAGE_DIGEST_PATTERN.test(String(imageDigest ?? ''))) {
    fail('Database-v2 contract does not pin an exact PostgreSQL image RepoDigest')
  }
  return freezeRecursively({
    contract_sha256: contractSha256,
    baseline_manifest_sha256: contract.reviewed_against.baseline_manifest_sha256,
    image_digest: imageDigest,
    server_version_num: String(contract.reviewed_against.image.server_version_num),
  })
}

/**
 * Pure parser for exact Docker observations. Production obtains these bytes
 * from the fixed Docker binary; tests exercise the parser without a container.
 */
export function parsePersistentDemoDockerObservation({
  databaseUrl,
  expectedImageDigest,
  inspection,
  imageInspection,
}) {
  const target = validatePersistentDemoDatabaseUrl(databaseUrl)
  exactKeys(inspection, ['Id', 'Name', 'Image', 'Running', 'Labels', 'Ports'], 'Demo container')
  exactKeys(imageInspection, ['Id', 'RepoDigests'], 'Demo image')
  if (
    !SHA256_PATTERN.test(String(inspection.Id ?? '')) ||
    typeof inspection.Name !== 'string' ||
    !/^\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/u.test(inspection.Name) ||
    !IMAGE_ID_PATTERN.test(String(inspection.Image ?? '')) ||
    inspection.Running !== true ||
    imageInspection.Id !== inspection.Image ||
    !Array.isArray(imageInspection.RepoDigests) ||
    !IMAGE_DIGEST_PATTERN.test(String(expectedImageDigest ?? '')) ||
    !imageInspection.RepoDigests.includes(expectedImageDigest)
  ) {
    fail('Demo target attestation mismatch: container or pinned image identity')
  }
  const labels = inspection.Labels
  if (
    !labels ||
    typeof labels !== 'object' ||
    Array.isArray(labels) ||
    labels['com.docker.compose.project'] !== PERSISTENT_DEMO_COMPOSE_PROJECT ||
    labels['com.docker.compose.service'] !== PERSISTENT_DEMO_COMPOSE_SERVICE
  ) {
    fail('Demo target attestation mismatch: Compose project/service labels')
  }
  const bindings = inspection.Ports?.['5432/tcp']
  if (
    !Array.isArray(bindings) ||
    bindings.length !== 1 ||
    bindings[0]?.HostIp !== PERSISTENT_DEMO_HOST ||
    bindings[0]?.HostPort !== String(PERSISTENT_DEMO_PORT)
  ) {
    fail('Demo target attestation mismatch: PostgreSQL must bind exact loopback port 55322')
  }
  return freezeRecursively({
    target,
    compose_project: PERSISTENT_DEMO_COMPOSE_PROJECT,
    compose_service: PERSISTENT_DEMO_COMPOSE_SERVICE,
    container_name: inspection.Name.slice(1),
    container_id: inspection.Id,
    image_id: inspection.Image,
    image_digest: expectedImageDigest,
    labels_sha256: sha256(canonicalJson(labels)),
  })
}

function runDocker(args, label) {
  const result = spawnSync(DOCKER_BINARY, args, {
    encoding: 'utf8',
    maxBuffer: MAX_COMMAND_OUTPUT_BYTES,
    timeout: 10_000,
    env: {
      PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      LANG: 'C.UTF-8',
    },
  })
  if (result.error || result.signal || result.status !== 0) {
    fail(`${label} failed`)
  }
  return String(result.stdout ?? '').trim()
}

/** Independently locate and inspect the sole Demo database container. */
export function observePersistentDemoDockerTarget({ databaseUrl, expectedImageDigest }) {
  const ids = runDocker(
    [
      'ps',
      '--no-trunc',
      '--filter',
      `label=com.docker.compose.project=${PERSISTENT_DEMO_COMPOSE_PROJECT}`,
      '--filter',
      `label=com.docker.compose.service=${PERSISTENT_DEMO_COMPOSE_SERVICE}`,
      '--format',
      '{{.ID}}',
    ],
    'Demo Docker container discovery'
  )
    .split('\n')
    .filter(Boolean)
  if (ids.length !== 1 || !SHA256_PATTERN.test(ids[0])) {
    fail('Demo target attestation mismatch: exactly one labelled database container is required')
  }
  const inspection = JSON.parse(
    runDocker(
      [
        'container',
        'inspect',
        '--format',
        '{"Id":{{json .Id}},"Name":{{json .Name}},"Image":{{json .Image}},"Running":{{json .State.Running}},"Labels":{{json .Config.Labels}},"Ports":{{json .NetworkSettings.Ports}}}',
        ids[0],
      ],
      'Demo Docker container inspection'
    )
  )
  const imageInspection = JSON.parse(
    runDocker(
      [
        'image',
        'inspect',
        '--format',
        '{"Id":{{json .Id}},"RepoDigests":{{json .RepoDigests}}}',
        inspection.Image,
      ],
      'Demo Docker image inspection'
    )
  )
  return parsePersistentDemoDockerObservation({
    databaseUrl,
    expectedImageDigest,
    inspection,
    imageInspection,
  })
}

/** Read only the identity and relations needed to prove a fresh SARA target. */
export async function observePersistentDemoDatabaseIdentity({ databaseUrl, requireFresh = true }) {
  const target = validatePersistentDemoDatabaseUrl(databaseUrl)
  const client = new Client({
    connectionString: databaseUrl,
    application_name: 'sara-demo-database-preflight',
    connectionTimeoutMillis: 10_000,
    query_timeout: 30_000,
  })
  await client.connect()
  try {
    await client.query('BEGIN TRANSACTION READ ONLY')
    const result = await client.query(`
      SELECT
        (SELECT system_identifier::text FROM pg_catalog.pg_control_system()) AS system_identifier,
        (SELECT oid::text FROM pg_catalog.pg_database WHERE datname = current_database()) AS database_oid,
        current_database() AS database_name,
        session_user AS session_role,
        current_user AS active_role,
        current_setting('server_version_num') AS server_version_num,
        to_regclass('public.tenant') IS NOT NULL AS sara_schema_present,
        to_regclass('public.sara_database_baseline') IS NOT NULL AS baseline_ledger_present,
        to_regclass('public.sara_schema_migration') IS NOT NULL AS baseline_migration_present,
        to_regclass('public.sara_legacy_shared_forward_adoption') IS NOT NULL AS legacy_adoption_present,
        to_regclass('public.sara_legacy_shared_forward_migration') IS NOT NULL AS legacy_migration_present,
        to_regclass('public.sara_db_v2_adoption') IS NOT NULL AS v2_adoption_present,
        to_regclass('public.sara_db_v2_migration') IS NOT NULL AS v2_migration_present
    `)
    await client.query('COMMIT')
    const row = result.rows[0] ?? {}
    if (
      row.database_name !== target.database ||
      row.session_role !== target.role ||
      row.active_role !== target.role ||
      !SYSTEM_IDENTIFIER_PATTERN.test(String(row.system_identifier ?? '')) ||
      !DATABASE_OID_PATTERN.test(String(row.database_oid ?? ''))
    ) {
      fail('Demo target attestation mismatch: PostgreSQL identity')
    }
    const freshnessFields = [
      'sara_schema_present',
      'baseline_ledger_present',
      'baseline_migration_present',
      'legacy_adoption_present',
      'legacy_migration_present',
      'v2_adoption_present',
      'v2_migration_present',
    ]
    const freshSaraDatabase = freshnessFields.every((field) => row[field] === false)
    if (requireFresh && !freshSaraDatabase) {
      fail('Demo target is not a fresh ledger-free SARA database')
    }
    return freezeRecursively({
      system_identifier: String(row.system_identifier),
      database_oid: String(row.database_oid),
      database_name: row.database_name,
      role_name: row.active_role,
      server_version_num: String(row.server_version_num),
      fresh_sara_database: freshSaraDatabase,
      v2_adopted: row.v2_adoption_present === true && row.v2_migration_present === true,
    })
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    await client.end().catch(() => {})
  }
}

/** Build the immutable, secret-free binding consumed by the apply command. */
export function buildPersistentDemoPreflight({
  runId,
  createdAt,
  gitCommitSha,
  contract,
  docker,
  identity,
}) {
  if (!RUN_ID_PATTERN.test(String(runId ?? ''))) fail('Demo preflight run id must be UUID v4')
  if (!Number.isFinite(Date.parse(createdAt))) fail('Demo preflight timestamp is invalid')
  if (!/^[0-9a-f]{40}$/u.test(String(gitCommitSha ?? ''))) {
    fail('Demo preflight requires an exact reviewed Git commit')
  }
  if (
    !contract ||
    !SHA256_PATTERN.test(String(contract.contract_sha256 ?? '')) ||
    !SHA256_PATTERN.test(String(contract.baseline_manifest_sha256 ?? '')) ||
    !IMAGE_DIGEST_PATTERN.test(String(contract.image_digest ?? '')) ||
    docker?.image_digest !== contract.image_digest ||
    identity?.server_version_num !== contract.server_version_num ||
    identity?.fresh_sara_database !== true ||
    docker?.target?.host !== PERSISTENT_DEMO_HOST ||
    docker?.target?.port !== PERSISTENT_DEMO_PORT ||
    docker?.target?.database !== identity?.database_name
  ) {
    fail('Demo target attestation mismatch: Database-v2 contract')
  }
  const target = {
    host: docker.target.host,
    port: docker.target.port,
    database_name: identity.database_name,
    database_oid: identity.database_oid,
    system_identifier: identity.system_identifier,
    server_version_num: identity.server_version_num,
    compose_project: docker.compose_project,
    compose_service: docker.compose_service,
    container_name: docker.container_name,
    container_id: docker.container_id,
    image_id: docker.image_id,
    image_digest: docker.image_digest,
    labels_sha256: docker.labels_sha256,
  }
  const withoutDigest = {
    schema: PERSISTENT_DEMO_PREFLIGHT_SCHEMA,
    run_id: runId,
    created_at: new Date(createdAt).toISOString(),
    git_commit_sha: gitCommitSha,
    baseline_contract_sha256: contract.contract_sha256,
    baseline_manifest_sha256: contract.baseline_manifest_sha256,
    fresh_sara_database: true,
    target,
  }
  return freezeRecursively({
    ...withoutDigest,
    sha256: sha256(canonicalJson(withoutDigest)),
  })
}

export function validatePersistentDemoPreflight(preflight) {
  exactKeys(
    preflight,
    [
      'schema',
      'run_id',
      'created_at',
      'git_commit_sha',
      'baseline_contract_sha256',
      'baseline_manifest_sha256',
      'fresh_sara_database',
      'target',
      'sha256',
    ],
    'Demo preflight'
  )
  exactKeys(
    preflight.target,
    [
      'host',
      'port',
      'database_name',
      'database_oid',
      'system_identifier',
      'server_version_num',
      'compose_project',
      'compose_service',
      'container_name',
      'container_id',
      'image_id',
      'image_digest',
      'labels_sha256',
    ],
    'Demo preflight target'
  )
  const { sha256: observedDigest, ...withoutDigest } = preflight
  if (
    preflight.schema !== PERSISTENT_DEMO_PREFLIGHT_SCHEMA ||
    !RUN_ID_PATTERN.test(String(preflight.run_id ?? '')) ||
    !Number.isFinite(Date.parse(preflight.created_at)) ||
    !/^[0-9a-f]{40}$/u.test(String(preflight.git_commit_sha ?? '')) ||
    !SHA256_PATTERN.test(String(preflight.baseline_contract_sha256 ?? '')) ||
    !SHA256_PATTERN.test(String(preflight.baseline_manifest_sha256 ?? '')) ||
    preflight.fresh_sara_database !== true ||
    preflight.target.host !== PERSISTENT_DEMO_HOST ||
    preflight.target.port !== PERSISTENT_DEMO_PORT ||
    preflight.target.database_name !== PERSISTENT_DEMO_DATABASE ||
    preflight.target.compose_project !== PERSISTENT_DEMO_COMPOSE_PROJECT ||
    preflight.target.compose_service !== PERSISTENT_DEMO_COMPOSE_SERVICE ||
    !DATABASE_OID_PATTERN.test(String(preflight.target.database_oid ?? '')) ||
    !SYSTEM_IDENTIFIER_PATTERN.test(String(preflight.target.system_identifier ?? '')) ||
    !/^[0-9]{6}$/u.test(String(preflight.target.server_version_num ?? '')) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/u.test(String(preflight.target.container_name ?? '')) ||
    !SHA256_PATTERN.test(String(preflight.target.container_id ?? '')) ||
    !IMAGE_ID_PATTERN.test(String(preflight.target.image_id ?? '')) ||
    !IMAGE_DIGEST_PATTERN.test(String(preflight.target.image_digest ?? '')) ||
    !SHA256_PATTERN.test(String(preflight.target.labels_sha256 ?? '')) ||
    !SHA256_PATTERN.test(String(observedDigest ?? '')) ||
    sha256(canonicalJson(withoutDigest)) !== observedDigest
  ) {
    fail('Demo preflight artifact is invalid or changed')
  }
  return freezeRecursively(structuredClone(preflight))
}

export function readPersistentDemoPreflight(path) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(resolve(path), 'utf8'))
  } catch {
    fail('Demo preflight artifact is missing or unreadable')
  }
  return validatePersistentDemoPreflight(parsed)
}

/** Rebind apply to the exact preflight and a fresh same-target observation. */
export function assertPersistentDemoApplyBinding({
  preflight: rawPreflight,
  runId,
  confirmSystemIdentifier,
  gitCommitSha,
  docker,
  identity,
}) {
  const preflight = validatePersistentDemoPreflight(rawPreflight)
  if (
    preflight.run_id !== runId ||
    preflight.git_commit_sha !== gitCommitSha ||
    preflight.target.system_identifier !== confirmSystemIdentifier
  ) {
    fail('Demo apply confirmation differs from its same-run preflight')
  }
  const observedTarget = {
    host: docker.target.host,
    port: docker.target.port,
    database_name: identity.database_name,
    database_oid: identity.database_oid,
    system_identifier: identity.system_identifier,
    server_version_num: identity.server_version_num,
    compose_project: docker.compose_project,
    compose_service: docker.compose_service,
    container_name: docker.container_name,
    container_id: docker.container_id,
    image_id: docker.image_id,
    image_digest: docker.image_digest,
    labels_sha256: docker.labels_sha256,
  }
  if (canonicalJson(observedTarget) !== canonicalJson(preflight.target)) {
    fail('Demo target attestation mismatch between preflight and apply')
  }
  return freezeRecursively({
    schema: PERSISTENT_DEMO_TARGET_SCHEMA,
    run_id: runId,
    git_commit_sha: gitCommitSha,
    baseline_contract_sha256: preflight.baseline_contract_sha256,
    baseline_manifest_sha256: preflight.baseline_manifest_sha256,
    target: observedTarget,
  })
}
