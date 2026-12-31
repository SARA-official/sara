import { readFileSync } from 'node:fs'
import {
  MANIFEST_SCHEMA,
  TEST_DATABASE_IDENTITY,
  assertContainedRegularFile,
  canonicalJson,
  findSecretLikeMaterial,
  sha256,
  splitSqlStatements,
  validateDatabaseUrl,
  verifyManifestFiles,
} from './lib.mjs'
import { assertConnectedLegacyMutationTargetIsPreSchemaV1 } from '../db-forward-shared/retirement.mjs'

export const FORWARD_MANIFEST_SCHEMA = 'sara.db-forward-manifest.v1'
export const BASELINE_DATABASE_URL_ENVIRONMENT = 'SARA_BASELINE_DATABASE_URL'
export const RUNNER_VERSION = 'sara-db-baseline-runner-v1'
export const BASELINE_MANIFEST_VERSION = 1
export const INSTALLATION_IDENTITY = 'fresh-isolated'
export const ADVISORY_LOCK_KEY = '752309714236118421'

const EXPECTED_COMPONENTS = [
  {
    id: 'platform-prerequisites',
    descriptor: 'database/baseline/components/00-platform-prerequisites.component.json',
    kind: 'platform-prerequisites',
    order: 0,
    data_policy: 'ddl-only',
    requires: [],
  },
  {
    id: 'application-schema',
    descriptor: 'database/baseline/components/10-application-schema.component.json',
    kind: 'application-schema',
    order: 10,
    data_policy: 'ddl-only',
    requires: ['platform-prerequisites'],
  },
  {
    id: 'security-bootstrap',
    descriptor: 'database/baseline/components/20-security-bootstrap.component.json',
    kind: 'security-bootstrap',
    order: 20,
    data_policy: 'ddl-only',
    requires: ['application-schema'],
  },
  {
    id: 'reference-seeds',
    descriptor: 'database/baseline/components/30-reference-seeds.component.json',
    kind: 'reference-seeds',
    order: 30,
    data_policy: 'reference-data',
    requires: ['security-bootstrap'],
  },
  {
    id: 'migration-ledger',
    descriptor: 'database/baseline/components/40-migration-ledger.component.json',
    kind: 'migration-ledger',
    order: 40,
    data_policy: 'ddl-only',
    requires: ['reference-seeds'],
  },
]

const SCHEMA_SOURCE_REVISION = '1fcf6fee074ff4a728548ef03a1bca1bc85cdae2'
const SCHEMA_SOURCE_SHA256 = 'f6690be43db789ace4f578b87a9d57b51f5abe29b18009539cdc834a04cea82d'
const SCHEMA_SOURCE_REVISION_TAG = `schema-source-revision:${SCHEMA_SOURCE_REVISION}`
const SCHEMA_SOURCE_SHA256_TAG = `schema-source-sha256:${SCHEMA_SOURCE_SHA256}`

function fail(message) {
  throw new Error(message)
}

function exactKeys(value, expectedKeys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${label} must be an object`)
  }
  const actual = Object.keys(value).sort()
  const expected = [...expectedKeys].sort()
  if (canonicalJson(actual) !== canonicalJson(expected)) {
    fail(`${label} fields must be exactly: ${expected.join(', ')}`)
  }
}

function nonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') fail(`${label} must be a non-empty string`)
  return value
}

function sha256String(value, label) {
  const normalized = nonEmptyString(value, label)
  if (!/^[0-9a-f]{64}$/.test(normalized)) fail(`${label} must be a lowercase SHA-256`)
  return normalized
}

function readContainedBytes(rootPath, relativePath, label) {
  const resolved = assertContainedRegularFile(rootPath, relativePath, label)
  return {
    path: resolved.relativePath,
    bytes: readFileSync(resolved.absolutePath),
  }
}

function readContainedJson(rootPath, relativePath, label) {
  const artifact = readContainedBytes(rootPath, relativePath, label)
  if (artifact.bytes.includes(0)) fail(`${label} contains binary NUL data`)
  const text = artifact.bytes.toString('utf8')
  const secretFindings = findSecretLikeMaterial(text, artifact.path)
  if (secretFindings.length > 0) fail(`${label} contains secret-like material`)
  try {
    return {
      ...artifact,
      value: JSON.parse(text),
    }
  } catch {
    fail(`${label} is not valid JSON`)
  }
}

function validateFrozenBaselineComponents(manifest) {
  if (manifest.schema !== MANIFEST_SCHEMA) fail(`baseline manifest must use ${MANIFEST_SCHEMA}`)
  if (manifest.components.length !== EXPECTED_COMPONENTS.length) {
    fail(`baseline manifest must contain exactly ${EXPECTED_COMPONENTS.length} frozen components`)
  }
  for (let index = 0; index < EXPECTED_COMPONENTS.length; index += 1) {
    const actual = manifest.components[index]
    const expected = EXPECTED_COMPONENTS[index]
    if (actual.descriptor.path !== expected.descriptor) {
      fail(`baseline component ${actual.id} has unexpected descriptor path`)
    }
    for (const field of ['id', 'kind', 'order', 'data_policy']) {
      if (actual[field] !== expected[field]) {
        fail(`baseline component ${index} has unexpected ${field}`)
      }
    }
    if (canonicalJson(actual.requires) !== canonicalJson(expected.requires)) {
      fail(`baseline component ${actual.id} has unexpected dependencies`)
    }
  }

  const applicationSchema = manifest.components[1]
  if (applicationSchema.files.length !== 1) {
    fail('application-schema must contain exactly one frozen schema file')
  }
  if (applicationSchema.files[0].path !== 'scripts/test-db/schema/public-schema.sql') {
    fail('application-schema file path does not match the frozen source')
  }
  if (applicationSchema.files[0].sha256 !== SCHEMA_SOURCE_SHA256) {
    fail('application-schema file checksum does not match the frozen source')
  }
  if (
    !applicationSchema.provenance.includes(SCHEMA_SOURCE_REVISION_TAG) ||
    !applicationSchema.provenance.includes(SCHEMA_SOURCE_SHA256_TAG)
  ) {
    fail('application-schema provenance does not match the frozen source')
  }
  return {
    revision: SCHEMA_SOURCE_REVISION,
    sha256: SCHEMA_SOURCE_SHA256,
  }
}

function validateTransactionControlFreeSql(sql, path, context) {
  const statements = splitSqlStatements(sql, path)
  const forbidden =
    /^(?:BEGIN|START\s+TRANSACTION|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE\s+SAVEPOINT|PREPARE\s+TRANSACTION)\b/i
  for (let index = 0; index < statements.length; index += 1) {
    if (forbidden.test(statements[index].trim())) {
      fail(`${context} ${path} contains transaction control at statement ${index + 1}`)
    }
  }
  return statements.length
}

export function validateForwardManifest({
  rootPath,
  manifest: rawManifest,
  baselineManifestSha256,
}) {
  exactKeys(
    rawManifest,
    ['schema', 'baseline_manifest_sha256', 'migrations', 'sha256'],
    'forward manifest'
  )
  if (rawManifest.schema !== FORWARD_MANIFEST_SCHEMA) {
    fail(`forward manifest must use ${FORWARD_MANIFEST_SCHEMA}`)
  }
  const baselineHash = sha256String(
    rawManifest.baseline_manifest_sha256,
    'forward manifest baseline_manifest_sha256'
  )
  if (baselineHash !== baselineManifestSha256) {
    fail('forward manifest baseline checksum does not match the baseline manifest')
  }
  if (!Array.isArray(rawManifest.migrations)) fail('forward manifest migrations must be an array')
  const withoutDigest = {
    schema: rawManifest.schema,
    baseline_manifest_sha256: baselineHash,
    migrations: rawManifest.migrations,
  }
  if (sha256(canonicalJson(withoutDigest)) !== rawManifest.sha256) {
    fail('forward manifest checksum does not match its content')
  }

  const seen = new Set()
  const migrations = []
  let previousId = null
  for (let index = 0; index < rawManifest.migrations.length; index += 1) {
    const raw = rawManifest.migrations[index]
    const label = `forward manifest migration[${index}]`
    exactKeys(
      raw,
      [
        'id',
        'path',
        'sha256',
        'baseline_manifest_sha256',
        'transaction_policy',
        'requires',
        'purpose',
        'isolated_test_fixture',
      ],
      label
    )
    const id = nonEmptyString(raw.id, `${label}.id`)
    if (!/^[0-9]{14}_[a-z0-9][a-z0-9_]*$/.test(id)) {
      fail(`${label}.id must be an ordered immutable migration ID`)
    }
    if (seen.has(id)) fail(`forward manifest contains duplicate migration ID ${id}`)
    if (previousId !== null && id.localeCompare(previousId) <= 0) {
      fail('forward manifest migration IDs must be strictly ordered')
    }
    const expectedPath = `database/forward/migrations/${id}.sql`
    if (raw.path !== expectedPath) fail(`forward migration ${id} must use path ${expectedPath}`)
    const sqlSha256 = sha256String(raw.sha256, `${label}.sha256`)
    if (raw.baseline_manifest_sha256 !== baselineHash) {
      fail(`forward migration ${id} baseline checksum does not match the manifest`)
    }
    if (raw.transaction_policy !== 'transactional') {
      fail(`forward migration ${id} must use transactional policy in this release`)
    }
    if (!Array.isArray(raw.requires) || new Set(raw.requires).size !== raw.requires.length) {
      fail(`forward migration ${id} requires must be a duplicate-free array`)
    }
    for (const requirement of raw.requires) {
      if (typeof requirement !== 'string' || !seen.has(requirement)) {
        fail(`forward migration ${id} requires unknown or non-earlier migration ${requirement}`)
      }
    }
    const purpose = nonEmptyString(raw.purpose, `${label}.purpose`)
    if (typeof raw.isolated_test_fixture !== 'boolean') {
      fail(`forward migration ${id} isolated_test_fixture must be boolean`)
    }

    const artifact = readContainedBytes(rootPath, raw.path, `forward migration ${id}`)
    if (artifact.bytes.includes(0)) fail(`forward migration ${id} contains binary NUL data`)
    if (sha256(artifact.bytes) !== sqlSha256) {
      fail(`forward migration ${id} checksum does not match exact file bytes`)
    }
    const sql = artifact.bytes.toString('utf8')
    if (findSecretLikeMaterial(sql, artifact.path).length > 0) {
      fail(`forward migration ${id} contains secret-like material`)
    }
    const statementCount = validateTransactionControlFreeSql(
      sql,
      artifact.path,
      'transactional forward migration'
    )
    if (statementCount === 0) fail(`forward migration ${id} is empty`)

    migrations.push({
      id,
      path: artifact.path,
      sha256: sqlSha256,
      baseline_manifest_sha256: baselineHash,
      transaction_policy: 'transactional',
      requires: [...raw.requires],
      purpose,
      isolated_test_fixture: raw.isolated_test_fixture,
      sql,
    })
    seen.add(id)
    previousId = id
  }
  return {
    schema: FORWARD_MANIFEST_SCHEMA,
    baseline_manifest_sha256: baselineHash,
    migrations,
    sha256: rawManifest.sha256,
  }
}

export function loadValidatedPackage({
  rootPath,
  baselineManifestPath,
  forwardManifestPath,
  environment,
}) {
  const databaseUrl = environment?.[BASELINE_DATABASE_URL_ENVIRONMENT]
  if (typeof databaseUrl !== 'string' || databaseUrl === '') {
    fail(`${BASELINE_DATABASE_URL_ENVIRONMENT} is required`)
  }
  const target = validateDatabaseUrl(databaseUrl)
  const baselineArtifact = readContainedJson(rootPath, baselineManifestPath, 'baseline manifest')
  const baselineManifest = verifyManifestFiles({
    rootPath,
    manifest: baselineArtifact.value,
  })
  const schemaSource = validateFrozenBaselineComponents(baselineManifest)
  const baselineComponents = baselineManifest.components.map((component) => {
    const files = component.files
      .filter((file) => file.path.endsWith('.sql'))
      .map((file) => {
        const artifact = readContainedBytes(
          rootPath,
          file.path,
          `baseline component ${component.id}`
        )
        if (sha256(artifact.bytes) !== file.sha256) {
          fail(`baseline component ${component.id} changed after manifest validation`)
        }
        const sql = artifact.bytes.toString('utf8')
        validateTransactionControlFreeSql(sql, artifact.path, `baseline component ${component.id}`)
        return {
          path: artifact.path,
          sha256: file.sha256,
          sql,
        }
      })
    if (files.length === 0) fail(`baseline component ${component.id} has no executable SQL file`)
    return { id: component.id, files }
  })
  const forwardArtifact = readContainedJson(rootPath, forwardManifestPath, 'forward manifest')
  const forwardManifest = validateForwardManifest({
    rootPath,
    manifest: forwardArtifact.value,
    baselineManifestSha256: baselineManifest.sha256,
  })
  return {
    databaseUrl,
    target,
    baselineManifest,
    baselineComponents,
    schemaSource,
    forwardManifest,
  }
}

async function defaultCreateClient({ connectionString }) {
  const { Client } = await import('pg')
  return new Client({
    connectionString,
    application_name: RUNNER_VERSION,
    connectionTimeoutMillis: 10_000,
    query_timeout: 300_000,
  })
}

async function queryControlMarker(client) {
  let result
  try {
    result = await client.query({
      name: 'sara-baseline-control-marker-v1',
      text: `
        SELECT singleton, identity
        FROM sara_test_control.server_identity
        ORDER BY singleton
      `,
    })
  } catch {
    fail('isolated test control marker query failed')
  }
  if (
    result.rows.length !== 1 ||
    result.rows[0]?.singleton !== true ||
    result.rows[0]?.identity !== TEST_DATABASE_IDENTITY
  ) {
    fail('isolated test control marker must contain exactly one expected identity')
  }
}

async function inspectBaselineLedger(client) {
  const relations = await client.query({
    name: 'sara-baseline-ledger-relations-v1',
    text: `
      SELECT
        to_regclass('public.sara_database_baseline')::text AS baseline_table,
        to_regclass('public.sara_schema_migration')::text AS migration_table,
        to_regclass('public.sara_v1_epoch')::text AS schema_v1_epoch
    `,
  })
  const row = relations.rows[0] ?? {}
  if (row.schema_v1_epoch === 'sara_v1_epoch' || row.schema_v1_epoch === 'public.sara_v1_epoch') {
    fail('Schema V1 is active; the archived Database-v2 baseline runner is permanently disabled')
  }
  const baselineExists =
    row.baseline_table === 'sara_database_baseline' ||
    row.baseline_table === 'public.sara_database_baseline'
  const migrationExists =
    row.migration_table === 'sara_schema_migration' ||
    row.migration_table === 'public.sara_schema_migration'
  if (baselineExists !== migrationExists) {
    fail('baseline ledger relations are partially present')
  }
  if (!baselineExists) return null

  const baseline = await client.query({
    name: 'sara-baseline-ledger-row-v1',
    text: `
      SELECT
        manifest_schema,
        manifest_version,
        manifest_sha256,
        schema_source_revision,
        schema_source_sha256,
        runner_version,
        installation_identity
      FROM public.sara_database_baseline
      ORDER BY singleton
    `,
  })
  if (baseline.rows.length !== 1) fail('baseline ledger must contain exactly one accepted manifest')
  return baseline.rows[0]
}

function assertAcceptedBaseline(row, package_) {
  const expected = {
    manifest_schema: MANIFEST_SCHEMA,
    manifest_version: BASELINE_MANIFEST_VERSION,
    manifest_sha256: package_.baselineManifest.sha256,
    schema_source_revision: package_.schemaSource.revision,
    schema_source_sha256: package_.schemaSource.sha256,
    runner_version: RUNNER_VERSION,
    installation_identity: INSTALLATION_IDENTITY,
  }
  for (const [field, value] of Object.entries(expected)) {
    if (row[field] !== value) fail(`existing baseline ledger ${field} does not match this package`)
  }
}

async function assertSecurityContract(client) {
  await client.query({
    name: 'sara-baseline-security-contract-v1',
    text: 'SELECT public.sara_assert_security_contract_v1(TRUE)',
  })
}

async function installBaseline(client, package_) {
  await client.query('BEGIN')
  try {
    await client.query(`SET LOCAL lock_timeout = '15s'`)
    await client.query(`SET LOCAL statement_timeout = '5min'`)
    for (const component of package_.baselineComponents) {
      for (const file of component.files) {
        try {
          await client.query(file.sql)
        } catch (error) {
          const detail = error instanceof Error ? error.message : 'unknown PostgreSQL failure'
          throw new Error(`baseline component ${component.id} (${file.path}) failed: ${detail}`, {
            cause: error,
          })
        }
      }
    }
    await assertSecurityContract(client)
    await client.query('SET LOCAL row_security = on')
    await client.query('SET LOCAL ROLE sara_migration_admin')
    await client.query({
      name: 'sara-baseline-record-v1',
      text: `
        INSERT INTO public.sara_database_baseline (
          singleton,
          manifest_schema,
          manifest_version,
          manifest_sha256,
          schema_source_revision,
          schema_source_sha256,
          runner_version,
          installation_identity
        )
        VALUES (TRUE, $1, $2, $3, $4, $5, $6, $7)
      `,
      values: [
        MANIFEST_SCHEMA,
        BASELINE_MANIFEST_VERSION,
        package_.baselineManifest.sha256,
        package_.schemaSource.revision,
        package_.schemaSource.sha256,
        RUNNER_VERSION,
        INSTALLATION_IDENTITY,
      ],
    })
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  }
}

async function readAppliedMigrations(client) {
  const result = await client.query({
    name: 'sara-forward-ledger-v1',
    text: `
      SELECT
        migration_id,
        sql_sha256,
        baseline_manifest_sha256,
        transaction_policy,
        runner_version
      FROM public.sara_schema_migration
      ORDER BY migration_id
    `,
  })
  const applied = new Map()
  for (const row of result.rows) {
    if (applied.has(row.migration_id)) fail(`duplicate applied migration ${row.migration_id}`)
    applied.set(row.migration_id, row)
  }
  return applied
}

function assertAppliedMigration(entry, row) {
  const expected = {
    sql_sha256: entry.sha256,
    baseline_manifest_sha256: entry.baseline_manifest_sha256,
    transaction_policy: entry.transaction_policy,
    runner_version: RUNNER_VERSION,
  }
  for (const [field, value] of Object.entries(expected)) {
    if (row[field] !== value) fail(`applied migration ${entry.id} ${field} does not match`)
  }
}

async function applyForwardMigration(client, entry) {
  await client.query('BEGIN')
  try {
    await client.query(`SET LOCAL lock_timeout = '15s'`)
    await client.query(`SET LOCAL statement_timeout = '5min'`)
    await client.query('SET LOCAL row_security = on')
    await client.query('SET LOCAL ROLE sara_migration_admin')
    await client.query(entry.sql)
    await assertSecurityContract(client)
    await client.query({
      name: 'sara-forward-record-v1',
      text: `
        INSERT INTO public.sara_schema_migration (
          migration_id,
          sql_sha256,
          baseline_manifest_sha256,
          transaction_policy,
          runner_version
        )
        VALUES ($1, $2, $3, $4, $5)
      `,
      values: [
        entry.id,
        entry.sha256,
        entry.baseline_manifest_sha256,
        entry.transaction_policy,
        RUNNER_VERSION,
      ],
    })
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  }
}

async function applyForwardMigrations(client, package_) {
  const applied = await readAppliedMigrations(client)
  const known = new Set(package_.forwardManifest.migrations.map((migration) => migration.id))
  for (const migrationId of applied.keys()) {
    if (!known.has(migrationId)) {
      fail(`applied migration ${migrationId} is absent from the canonical forward manifest`)
    }
  }

  const result = { applied: [], skipped: [] }
  for (const entry of package_.forwardManifest.migrations) {
    const existing = applied.get(entry.id)
    if (existing) {
      assertAppliedMigration(entry, existing)
      result.skipped.push(entry.id)
      continue
    }
    for (const requirement of entry.requires) {
      if (!applied.has(requirement)) {
        fail(`forward migration ${entry.id} dependency ${requirement} is not applied`)
      }
    }
    await applyForwardMigration(client, entry)
    applied.set(entry.id, {
      migration_id: entry.id,
      sql_sha256: entry.sha256,
      baseline_manifest_sha256: entry.baseline_manifest_sha256,
      transaction_policy: entry.transaction_policy,
      runner_version: RUNNER_VERSION,
    })
    result.applied.push(entry.id)
  }
  return result
}

export async function runBaselinePackage({
  rootPath,
  baselineManifestPath,
  forwardManifestPath,
  environment = process.env,
  createClient = defaultCreateClient,
}) {
  const package_ = {
    rootPath,
    ...loadValidatedPackage({
      rootPath,
      baselineManifestPath,
      forwardManifestPath,
      environment,
    }),
  }

  const client = await createClient({ connectionString: package_.databaseUrl })
  let connected = false
  let locked = false
  let primaryError = null
  try {
    await client.connect()
    connected = true
    await queryControlMarker(client)
    await assertConnectedLegacyMutationTargetIsPreSchemaV1({
      assert: (sql) => client.query(sql),
    })
    const lock = await client.query({
      name: 'sara-baseline-advisory-lock-v1',
      text: 'SELECT pg_try_advisory_lock($1::bigint) AS acquired',
      values: [ADVISORY_LOCK_KEY],
    })
    if (lock.rows.length !== 1 || lock.rows[0]?.acquired !== true) {
      fail('another canonical baseline runner owns the advisory lock')
    }
    locked = true

    const accepted = await inspectBaselineLedger(client)
    let baseline
    if (accepted) {
      assertAcceptedBaseline(accepted, package_)
      await assertSecurityContract(client)
      baseline = 'verified'
    } else {
      await installBaseline(client, package_)
      baseline = 'installed'
    }
    const forward = await applyForwardMigrations(client, package_)
    return {
      runner_version: RUNNER_VERSION,
      target: package_.target,
      baseline_manifest_sha256: package_.baselineManifest.sha256,
      baseline,
      forward,
    }
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    if (locked) {
      try {
        await client.query({
          name: 'sara-baseline-advisory-unlock-v1',
          text: 'SELECT pg_advisory_unlock($1::bigint)',
          values: [ADVISORY_LOCK_KEY],
        })
      } catch (error) {
        if (!primaryError) throw error
      }
    }
    if (connected || typeof client.end === 'function') {
      try {
        await client.end()
      } catch (error) {
        if (!primaryError) throw error
      }
    }
  }
}
