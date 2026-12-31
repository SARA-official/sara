#!/usr/bin/env node

// Explicit isolated provisioning stage for Database v2 calibration.
//
// The shared-forward fixture starts from the exact reviewed v2 baseline owner.
// Calibration is read-only and must not repair that state itself. This helper
// proves the reviewed owner, invokes the production `runProvision` API, and
// proves the exact post-provision owner before a caller launches the read-only
// calibration command.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { canonicalJson, sha256 } from '../db-baseline/lib.mjs'
import {
  DOCKER_CONTAINER_NAME_PATTERN,
  loadSharedForwardPackage,
} from '../db-forward-shared/lib.mjs'
import { createV2Ledger } from '../db-forward-shared/ledgers.mjs'
import { runProvision } from '../db-forward-shared/runner.mjs'
import { installExecutorHbaContractForTest } from '../db-forward-shared/hba-provision.mjs'
import { loadImageContract } from '../db-forward-shared/target-contract.mjs'
import { observeDockerTarget, PgSharedForwardTransport } from '../db-forward-shared/transports.mjs'
import {
  APPROVED_V2_BASELINE_CONTRACT_SHA256,
  DEFAULT_V2_CONTRACT_PATH,
  loadV2BaselineContract,
  v2BaselineAssertionSql,
} from '../db-forward-shared/v2-contract.mjs'

const require = createRequire(new URL('../../package.json', import.meta.url))
const { Client } = require('pg')

const ROOT_PATH = fileURLToPath(new URL('../..', import.meta.url))
const BASELINE_MANIFEST_PATH = 'database/baseline/manifest.json'
const FORWARD_MANIFEST_PATH = 'database/forward/manifest.v2.json'
const DOCUMENT_PARENT_LOOKUP_IDENTITY =
  'public.sara_asset_document_parent_candidate_page_lookup(uuid,text[],jsonb,text[],text[],text,uuid[],timestamptz,timestamptz,integer,integer)'
const LIVE_PORT = 54_322
const DOCKER_BINARY = '/usr/bin/docker'
const MAX_DOCKER_OUTPUT_BYTES = 2 * 1024 * 1024

function requiredEnvironment(name) {
  const value = process.env[name]
  if (typeof value !== 'string' || value === '') {
    throw new Error(`${name} is required; run through test-db --mode shared-forward`)
  }
  return value
}

function dockerJson(args, label) {
  const result = spawnSync(DOCKER_BINARY, args, {
    encoding: 'utf8',
    maxBuffer: MAX_DOCKER_OUTPUT_BYTES,
    timeout: 10_000,
    env: {
      PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      LANG: 'C.UTF-8',
    },
  })
  if (result.error || result.signal || result.status !== 0) {
    throw new Error(`${label} failed`)
  }
  const output = String(result.stdout ?? '').trim()
  if (output === '') throw new Error(`${label} returned no observation`)
  return JSON.parse(output)
}

export function isolatedPolicy(databaseUrl, imageDigest) {
  const parsed = new URL(databaseUrl)
  const port = Number.parseInt(parsed.port, 10)
  const database = decodeURIComponent(parsed.pathname.replace(/^\//u, ''))
  assert.ok(parsed.hostname === '127.0.0.1' || parsed.hostname === '::1')
  assert.notEqual(port, LIVE_PORT)
  assert.match(database, /^sara_test_[a-z0-9_]+$/u)

  const containerId = requiredEnvironment('SARA_TEST_CONTAINER_ID')
  const containerName = requiredEnvironment('SARA_TEST_CONTAINER_NAME')
  assert.match(containerId, /^[0-9a-f]{64}$/u)
  assert.match(containerName, DOCKER_CONTAINER_NAME_PATTERN)
  assert.equal(requiredEnvironment('SARA_TEST_POSTGRES_IMAGE'), imageDigest)

  const container = dockerJson(
    [
      'container',
      'inspect',
      '--format',
      '{"Id":{{json .Id}},"Name":{{json .Name}},"Image":{{json .Image}},"Labels":{{json .Config.Labels}}}',
      containerId,
    ],
    'isolated Docker container inspection'
  )
  assert.deepEqual(Object.keys(container).sort(), ['Id', 'Image', 'Labels', 'Name'])
  assert.equal(container.Id, containerId)
  assert.equal(container.Name, `/${containerName}`)
  assert.match(container.Image, /^sha256:[0-9a-f]{64}$/u)
  assert.ok(container.Labels && typeof container.Labels === 'object')

  const image = dockerJson(
    [
      'image',
      'inspect',
      '--format',
      '{"Id":{{json .Id}},"RepoDigests":{{json .RepoDigests}}}',
      container.Image,
    ],
    'isolated Docker image inspection'
  )
  assert.equal(image.Id, container.Image)
  assert.ok(Array.isArray(image.RepoDigests) && image.RepoDigests.includes(imageDigest))

  return {
    transport: 'url',
    host: parsed.hostname,
    port,
    database,
    role: decodeURIComponent(parsed.username),
    databaseUrl,
    docker: {
      containerName,
      containerId,
      imageId: image.Id,
      imageDigest,
      labelsSha256: sha256(canonicalJson(container.Labels)),
    },
  }
}

async function functionOwner(databaseUrl) {
  const client = new Client({
    connectionString: databaseUrl,
    application_name: 'sara-db-v2-calibration-owner-proof',
    connectionTimeoutMillis: 10_000,
    query_timeout: 30_000,
  })
  await client.connect()
  try {
    const result = await client.query(
      `SELECT owner.rolname AS owner_name
       FROM pg_catalog.pg_proc routine
       JOIN pg_catalog.pg_roles owner ON owner.oid = routine.proowner
       WHERE routine.oid = $1::regprocedure`,
      [DOCUMENT_PARENT_LOOKUP_IDENTITY]
    )
    return result.rows[0]?.owner_name ?? null
  } finally {
    await client.end().catch(() => {})
  }
}

export async function provisionV2AdoptionBaseline({
  databaseUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL,
  executorPassword = undefined,
} = {}) {
  if (process.env.SARA_INTEGRATION_TESTS !== '1') {
    throw new Error('SARA_INTEGRATION_TESTS=1 is required')
  }
  if (typeof databaseUrl !== 'string' || databaseUrl === '') {
    throw new Error('SARA_TEST_ADMIN_DATABASE_URL is required')
  }
  assert.equal(await functionOwner(databaseUrl), 'sara_rls_definer')

  const imageContract = loadImageContract(ROOT_PATH)
  const package_ = loadSharedForwardPackage({
    rootPath: ROOT_PATH,
    baselineManifestPath: BASELINE_MANIFEST_PATH,
    forwardManifestPath: FORWARD_MANIFEST_PATH,
  })
  const { contract, sha256: contractSha256 } = loadV2BaselineContract({
    rootPath: ROOT_PATH,
    contractPath: DEFAULT_V2_CONTRACT_PATH,
    baselineManifestSha256: package_.baselineManifestSha256,
    approvedContractSha256: APPROVED_V2_BASELINE_CONTRACT_SHA256,
  })
  const ledger = createV2Ledger({
    contract,
    contractSha256,
    baselineAssertionSql: v2BaselineAssertionSql(contract),
    buildSchemaHeadAssertionSql: (schemaHead) => v2BaselineAssertionSql(contract, schemaHead),
    imageDigest: imageContract.current_live.image,
  })
  const policy = isolatedPolicy(databaseUrl, imageContract.current_live.image)
  const hbaAdministrativeUrl = requiredEnvironment('SARA_TEST_ADMIN_DATABASE_URL')
  const hba = await installExecutorHbaContractForTest({
    databaseUrl: hbaAdministrativeUrl,
    targetDatabase: policy.database,
    docker: policy.docker,
    confirm: true,
  })
  const result = await runProvision({
    rootPath: ROOT_PATH,
    baselineManifestPath: BASELINE_MANIFEST_PATH,
    forwardManifestPath: FORWARD_MANIFEST_PATH,
    policy,
    transport: new PgSharedForwardTransport({ connectionString: databaseUrl }),
    confirm: true,
    ledger,
    observedDocker: observeDockerTarget({ policy }),
    executorPassword,
  })

  assert.equal(result.applied_migration_count, 0)
  assert.equal(await functionOwner(databaseUrl), 'sara_rls_definer')
  return { ...result, hba }
}

async function main() {
  const executorUrl = requiredEnvironment('SARA_TEST_EXECUTOR_DATABASE_URL')
  const executorPassword = decodeURIComponent(new URL(executorUrl).password)
  const result = await provisionV2AdoptionBaseline({ executorPassword })
  process.stdout.write(
    `${JSON.stringify({
      schema: 'sara.db-v2-isolated-provisioning-proof.v1',
      passed: true,
      role_contract_sha256: result.role_contract_sha256,
      applied_migration_count: result.applied_migration_count,
    })}\n`
  )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`[db-v2-isolated-provision] ERROR: ${error.message}\n`)
    process.exitCode = 1
  })
}
