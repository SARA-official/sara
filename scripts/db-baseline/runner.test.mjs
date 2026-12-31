import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { before, test } from 'node:test'
import { COMPONENT_SCHEMA, buildManifest, canonicalJson, prettyJson, sha256 } from './lib.mjs'
import {
  BASELINE_DATABASE_URL_ENVIRONMENT,
  FORWARD_MANIFEST_SCHEMA,
  RUNNER_VERSION,
  loadValidatedPackage,
  runBaselinePackage,
} from './runner.mjs'

const SOURCE_REVISION = '1fcf6fee074ff4a728548ef03a1bca1bc85cdae2'
const SOURCE_SHA256 = 'f6690be43db789ace4f578b87a9d57b51f5abe29b18009539cdc834a04cea82d'
const FORWARD_ID = '20260723000000_synthetic_additive_probe'

let packageRoot
let baselineManifestPath
let forwardManifestPath

function write(path, content) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content)
}

function component({
  root,
  filename,
  id,
  kind,
  order,
  dataPolicy,
  requires,
  files,
  provenance = [],
}) {
  const descriptor = {
    schema: COMPONENT_SCHEMA,
    id,
    kind,
    order,
    data_policy: dataPolicy,
    requires,
    provenance,
    files,
  }
  write(
    join(root, `database/baseline/components/${filename}`),
    `${JSON.stringify(descriptor, null, 2)}\n`
  )
}

function buildForwardManifest(baselineSha256, sqlSha256) {
  const migration = {
    id: FORWARD_ID,
    path: `database/forward/migrations/${FORWARD_ID}.sql`,
    sha256: sqlSha256,
    baseline_manifest_sha256: baselineSha256,
    transaction_policy: 'transactional',
    requires: [],
    purpose: 'Isolated additive exactly-once runner fixture',
    isolated_test_fixture: true,
  }
  const withoutDigest = {
    schema: FORWARD_MANIFEST_SCHEMA,
    baseline_manifest_sha256: baselineSha256,
    migrations: [migration],
  }
  return {
    ...withoutDigest,
    sha256: sha256(canonicalJson(withoutDigest)),
  }
}

function createPackage({ platformSql = 'CREATE SCHEMA extensions;\n' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sara-baseline-runner-'))
  const schemaPath = join(root, 'scripts/test-db/schema/public-schema.sql')
  mkdirSync(join(root, 'scripts/test-db/schema'), { recursive: true })
  copyFileSync('scripts/test-db/schema/public-schema.sql', schemaPath)
  assert.equal(sha256(readFileSync(schemaPath)), SOURCE_SHA256)

  write(join(root, 'database/baseline/sql/00-platform-prerequisites.sql'), platformSql)
  write(
    join(root, 'database/baseline/sql/20-security-bootstrap.sql'),
    `CREATE FUNCTION public.sara_assert_security_contract_v1(BOOLEAN)
RETURNS BOOLEAN LANGUAGE sql AS $function$ SELECT TRUE $function$;\n`
  )
  write(
    join(root, 'database/baseline/sql/30-reference-seeds.sql'),
    'INSERT INTO public.synthetic_reference_seed(id) VALUES (1);\n'
  )
  write(
    join(root, 'database/baseline/reference-seed-assertions.json'),
    '{"schema":"synthetic-reference-seed-evidence"}\n'
  )
  mkdirSync(join(root, 'database/baseline/sql'), { recursive: true })
  copyFileSync(
    'database/baseline/sql/40-migration-ledger.sql',
    join(root, 'database/baseline/sql/40-migration-ledger.sql')
  )

  component({
    root,
    filename: '00-platform-prerequisites.component.json',
    id: 'platform-prerequisites',
    kind: 'platform-prerequisites',
    order: 0,
    dataPolicy: 'ddl-only',
    requires: [],
    files: ['database/baseline/sql/00-platform-prerequisites.sql'],
  })
  component({
    root,
    filename: '10-application-schema.component.json',
    id: 'application-schema',
    kind: 'application-schema',
    order: 10,
    dataPolicy: 'ddl-only',
    requires: ['platform-prerequisites'],
    files: ['scripts/test-db/schema/public-schema.sql'],
    provenance: [
      `schema-source-revision:${SOURCE_REVISION}`,
      `schema-source-sha256:${SOURCE_SHA256}`,
    ],
  })
  component({
    root,
    filename: '20-security-bootstrap.component.json',
    id: 'security-bootstrap',
    kind: 'security-bootstrap',
    order: 20,
    dataPolicy: 'ddl-only',
    requires: ['application-schema'],
    files: ['database/baseline/sql/20-security-bootstrap.sql'],
  })
  component({
    root,
    filename: '30-reference-seeds.component.json',
    id: 'reference-seeds',
    kind: 'reference-seeds',
    order: 30,
    dataPolicy: 'reference-data',
    requires: ['security-bootstrap'],
    files: [
      'database/baseline/reference-seed-assertions.json',
      'database/baseline/sql/30-reference-seeds.sql',
    ],
  })
  component({
    root,
    filename: '40-migration-ledger.component.json',
    id: 'migration-ledger',
    kind: 'migration-ledger',
    order: 40,
    dataPolicy: 'ddl-only',
    requires: ['reference-seeds'],
    files: ['database/baseline/sql/40-migration-ledger.sql'],
  })

  const descriptorPaths = [
    'database/baseline/components/00-platform-prerequisites.component.json',
    'database/baseline/components/10-application-schema.component.json',
    'database/baseline/components/20-security-bootstrap.component.json',
    'database/baseline/components/30-reference-seeds.component.json',
    'database/baseline/components/40-migration-ledger.component.json',
  ]
  const baseline = buildManifest({ rootPath: root, descriptorPaths })
  write(join(root, 'database/baseline/manifest.json'), prettyJson(baseline))

  const forwardSql = 'CREATE TABLE public.synthetic_forward_probe (id bigint PRIMARY KEY);\n'
  const forwardPath = join(root, `database/forward/migrations/${FORWARD_ID}.sql`)
  write(forwardPath, forwardSql)
  const forward = buildForwardManifest(baseline.sha256, sha256(Buffer.from(forwardSql)))
  write(join(root, 'database/forward/manifest.json'), prettyJson(forward))
  return root
}

function environment({
  host = '127.0.0.1',
  port = '25432',
  database = 'sara_test_rehearsal_runner',
} = {}) {
  return {
    [BASELINE_DATABASE_URL_ENVIRONMENT]: `postgresql://test_admin:test-only-password@${host}:${port}/${database}`,
  }
}

class FakeClient {
  constructor(state = {}) {
    this.state = {
      controlRows: [{ singleton: true, identity: 'sara-local-postgres-test-v1' }],
      baseline: null,
      migrations: new Map(),
      failForward: false,
      failForwardSecurity: false,
      failBaseline: false,
      lockAcquired: true,
      partialRelations: false,
      schemaV1Candidate: false,
      schemaV1Present: false,
      ...state,
    }
    this.log = []
    this.pending = null
  }

  async connect() {
    this.log.push('connect')
  }

  async end() {
    this.log.push('end')
  }

  async query(input) {
    const config = typeof input === 'string' ? null : input
    const text = typeof input === 'string' ? input : input.text
    const name = config?.name ?? null
    this.log.push(name ?? text.slice(0, 80))

    if (text.includes('$sara_schema_v1_retirement$')) {
      if (this.state.schemaV1Present || this.state.schemaV1Candidate) {
        throw new Error('SARA_SCHEMA_V1_ACTIVE_ARCHIVED_MUTATION_DENIED')
      }
      return { rows: [] }
    }

    if (name === 'sara-baseline-control-marker-v1') {
      return { rows: this.state.controlRows }
    }
    if (name === 'sara-baseline-advisory-lock-v1') {
      return { rows: [{ acquired: this.state.lockAcquired }] }
    }
    if (name === 'sara-baseline-advisory-unlock-v1') return { rows: [{ pg_advisory_unlock: true }] }
    if (name === 'sara-baseline-ledger-relations-v1') {
      if (this.state.partialRelations) {
        return {
          rows: [{ baseline_table: 'public.sara_database_baseline', migration_table: null }],
        }
      }
      const value = this.state.baseline ? 'present' : null
      return {
        rows: [
          {
            baseline_table: value ? 'public.sara_database_baseline' : null,
            migration_table: value ? 'public.sara_schema_migration' : null,
            schema_v1_epoch: this.state.schemaV1Present ? 'public.sara_v1_epoch' : null,
          },
        ],
      }
    }
    if (name === 'sara-baseline-ledger-row-v1') {
      return { rows: this.state.baseline ? [this.state.baseline] : [] }
    }
    if (name === 'sara-baseline-security-contract-v1') {
      if (this.state.failForwardSecurity && this.state.baseline) {
        throw new Error('synthetic forward security failure')
      }
      return { rows: [{ result: true }] }
    }
    if (name === 'sara-forward-ledger-v1') {
      return {
        rows: [...this.state.migrations.values()].sort((a, b) =>
          a.migration_id.localeCompare(b.migration_id)
        ),
      }
    }
    if (text === 'BEGIN') {
      this.pending = { baseline: null, migrations: [] }
      return { rows: [] }
    }
    if (text === 'ROLLBACK') {
      this.pending = null
      return { rows: [] }
    }
    if (text === 'COMMIT') {
      if (this.pending?.baseline) this.state.baseline = this.pending.baseline
      for (const migration of this.pending?.migrations ?? []) {
        this.state.migrations.set(migration.migration_id, migration)
      }
      this.pending = null
      return { rows: [] }
    }
    if (name === 'sara-baseline-record-v1') {
      const [
        manifestSchema,
        manifestVersion,
        manifestSha,
        sourceRevision,
        sourceSha,
        runner,
        identity,
      ] = config.values
      this.pending.baseline = {
        manifest_schema: manifestSchema,
        manifest_version: manifestVersion,
        manifest_sha256: manifestSha,
        schema_source_revision: sourceRevision,
        schema_source_sha256: sourceSha,
        runner_version: runner,
        installation_identity: identity,
      }
      return { rows: [] }
    }
    if (name === 'sara-forward-record-v1') {
      const [id, sqlSha, baselineSha, policy, runner] = config.values
      this.pending.migrations.push({
        migration_id: id,
        sql_sha256: sqlSha,
        baseline_manifest_sha256: baselineSha,
        transaction_policy: policy,
        runner_version: runner,
      })
      return { rows: [] }
    }
    if (text.includes('synthetic_forward_probe') && this.state.failForward) {
      throw new Error('synthetic forward failure')
    }
    if (text.includes('CREATE SCHEMA extensions') && this.state.failBaseline) {
      throw new Error('synthetic baseline failure')
    }
    return { rows: [] }
  }
}

function runWith(client, overrides = {}) {
  return runBaselinePackage({
    rootPath: packageRoot,
    baselineManifestPath,
    forwardManifestPath,
    environment: environment(),
    createClient: async () => client,
    ...overrides,
  })
}

before(() => {
  packageRoot = createPackage()
  baselineManifestPath = 'database/baseline/manifest.json'
  forwardManifestPath = 'database/forward/manifest.json'
})

test('validates frozen package and URL before constructing a client', async () => {
  let clientFactoryCalls = 0
  await assert.rejects(
    runBaselinePackage({
      rootPath: packageRoot,
      baselineManifestPath,
      forwardManifestPath,
      environment: environment({ port: '54322' }),
      createClient: async () => {
        clientFactoryCalls += 1
        return new FakeClient()
      },
    }),
    /live PostgreSQL port/
  )
  assert.equal(clientFactoryCalls, 0)

  const tamperedRoot = createPackage()
  write(
    join(tamperedRoot, `database/forward/migrations/${FORWARD_ID}.sql`),
    'CREATE TABLE public.tampered (id bigint);\n'
  )
  await assert.rejects(
    runBaselinePackage({
      rootPath: tamperedRoot,
      baselineManifestPath,
      forwardManifestPath,
      environment: environment(),
      createClient: async () => {
        clientFactoryCalls += 1
        return new FakeClient()
      },
    }),
    /checksum does not match exact file bytes/
  )
  assert.equal(clientFactoryCalls, 0)
})

test('rejects baseline component transaction control before constructing a client', async () => {
  const root = createPackage({
    platformSql: 'CREATE SCHEMA extensions;\nCOMMIT;\n',
  })
  let constructed = false
  await assert.rejects(
    runBaselinePackage({
      rootPath: root,
      baselineManifestPath: 'database/baseline/manifest.json',
      forwardManifestPath: 'database/forward/manifest.json',
      environment: environment(),
      createClient: async () => {
        constructed = true
        return new FakeClient()
      },
    }),
    /baseline component platform-prerequisites .* contains transaction control/
  )
  assert.equal(constructed, false)
})

test('rejects missing, wrong, and multiple control markers before lock or mutation', async () => {
  for (const controlRows of [
    [],
    [{ singleton: true, identity: 'wrong' }],
    [{ singleton: false, identity: 'sara-local-postgres-test-v1' }],
    [
      { singleton: true, identity: 'sara-local-postgres-test-v1' },
      { singleton: true, identity: 'sara-local-postgres-test-v1' },
    ],
  ]) {
    const client = new FakeClient({ controlRows })
    await assert.rejects(runWith(client), /exactly one expected identity/)
    assert.equal(client.log.includes('sara-baseline-advisory-lock-v1'), false)
    assert.equal(client.log.includes('BEGIN'), false)
  }
})

test('fails closed when another runner owns the advisory lock', async () => {
  const client = new FakeClient({ lockAcquired: false })
  await assert.rejects(runWith(client), /owns the advisory lock/)
  assert.equal(client.log.includes('BEGIN'), false)
  assert.equal(client.log.includes('sara-baseline-advisory-unlock-v1'), false)
})

test('the archived baseline runner refuses a Schema V1 target before baseline mutation', async () => {
  const client = new FakeClient({ schemaV1Present: true })
  await assert.rejects(runWith(client), /Schema V1 is active.*permanently disabled/u)
  assert.equal(client.log.includes('BEGIN'), false)
})

test('the archived baseline runner refuses a marker-free Schema V1 verification candidate', async () => {
  const client = new FakeClient({ schemaV1Candidate: true })
  await assert.rejects(runWith(client), /cutover delta is awaiting epoch registration/u)
  assert.equal(client.log.includes('sara-baseline-advisory-lock-v1'), false)
  assert.equal(client.log.includes('BEGIN'), false)
})

test('the archived baseline runner permits only an explicitly non-V1 legacy fixture', async () => {
  const client = new FakeClient()
  const result = await runWith(client)
  assert.equal(result.baseline, 'installed')
  assert.ok(client.log.some((entry) => entry.includes('$sara_schema_v1_retirement$')))
})

test('installs baseline atomically, applies forward migration, and then skips both exactly once', async () => {
  const state = {
    controlRows: [{ singleton: true, identity: 'sara-local-postgres-test-v1' }],
    baseline: null,
    migrations: new Map(),
  }
  const firstClient = new FakeClient(state)
  const first = await runWith(firstClient)
  assert.equal(first.baseline, 'installed')
  assert.deepEqual(first.forward, { applied: [FORWARD_ID], skipped: [] })
  assert.ok(firstClient.state.baseline)
  assert.ok(firstClient.state.migrations.has(FORWARD_ID))
  assert.ok(
    firstClient.log.indexOf('sara-baseline-security-contract-v1') <
      firstClient.log.indexOf('sara-baseline-record-v1')
  )
  const forwardSqlIndex = firstClient.log.findIndex((entry) =>
    entry.includes('synthetic_forward_probe')
  )
  const forwardSecurityIndex = firstClient.log.indexOf(
    'sara-baseline-security-contract-v1',
    forwardSqlIndex
  )
  const forwardRecordIndex = firstClient.log.indexOf('sara-forward-record-v1')
  assert.ok(forwardSqlIndex < forwardSecurityIndex)
  assert.ok(forwardSecurityIndex < forwardRecordIndex)
  assert.equal(firstClient.log.filter((entry) => entry === 'SET LOCAL row_security = on').length, 2)
  for (const [index, entry] of firstClient.log.entries()) {
    if (entry === 'SET LOCAL ROLE sara_migration_admin') {
      assert.equal(firstClient.log[index - 1], 'SET LOCAL row_security = on')
    }
  }

  const secondClient = new FakeClient(firstClient.state)
  const second = await runWith(secondClient)
  assert.equal(second.baseline, 'verified')
  assert.deepEqual(second.forward, { applied: [], skipped: [FORWARD_ID] })
  assert.equal(
    secondClient.log.some((entry) => entry.includes('synthetic_forward_probe')),
    false
  )
})

test('rejects migration checksum mismatch without applying SQL', async () => {
  const firstClient = new FakeClient()
  await runWith(firstClient)
  firstClient.state.migrations.get(FORWARD_ID).sql_sha256 = '0'.repeat(64)

  const secondClient = new FakeClient(firstClient.state)
  await assert.rejects(runWith(secondClient), /sql_sha256 does not match/)
  assert.equal(
    secondClient.log.some((entry) => entry.includes('synthetic_forward_probe')),
    false
  )
})

test('failed forward migration rolls back its ledger row and succeeds on retry', async () => {
  const client = new FakeClient({ failForward: true })
  await assert.rejects(runWith(client), /synthetic forward failure/)
  assert.ok(client.state.baseline)
  assert.equal(client.state.migrations.has(FORWARD_ID), false)
  assert.ok(client.log.includes('ROLLBACK'))

  client.state.failForward = false
  const retry = new FakeClient(client.state)
  const result = await runWith(retry)
  assert.deepEqual(result.forward, { applied: [FORWARD_ID], skipped: [] })
})

test('failed post-forward security assertion rolls back the migration ledger and permits retry', async () => {
  const client = new FakeClient({ failForwardSecurity: true })
  await assert.rejects(runWith(client), /synthetic forward security failure/)
  assert.ok(client.state.baseline)
  assert.equal(client.state.migrations.has(FORWARD_ID), false)

  const forwardSqlIndex = client.log.findIndex((entry) => entry.includes('synthetic_forward_probe'))
  const forwardSecurityIndex = client.log.indexOf(
    'sara-baseline-security-contract-v1',
    forwardSqlIndex
  )
  const rollbackIndex = client.log.indexOf('ROLLBACK', forwardSecurityIndex)
  assert.ok(forwardSqlIndex < forwardSecurityIndex)
  assert.ok(forwardSecurityIndex < rollbackIndex)
  assert.equal(client.log.includes('sara-forward-record-v1'), false)

  client.state.failForwardSecurity = false
  const retry = new FakeClient(client.state)
  const result = await runWith(retry)
  assert.deepEqual(result.forward, { applied: [FORWARD_ID], skipped: [] })
  assert.equal(retry.state.migrations.has(FORWARD_ID), true)
})

test('failed baseline component rolls back the complete baseline and permits retry', async () => {
  const client = new FakeClient({ failBaseline: true })
  await assert.rejects(runWith(client), /synthetic baseline failure/)
  assert.equal(client.state.baseline, null)
  assert.equal(client.state.migrations.size, 0)
  assert.ok(client.log.includes('ROLLBACK'))

  client.state.failBaseline = false
  const retry = new FakeClient(client.state)
  const result = await runWith(retry)
  assert.equal(result.baseline, 'installed')
})

test('rejects partial ledger relations and unknown applied migration IDs', async () => {
  const partial = new FakeClient({ partialRelations: true })
  await assert.rejects(runWith(partial), /partially present/)

  const installed = new FakeClient()
  await runWith(installed)
  installed.state.migrations.set('20260722000000_unknown_migration', {
    migration_id: '20260722000000_unknown_migration',
    sql_sha256: '1'.repeat(64),
    baseline_manifest_sha256: installed.state.baseline.manifest_sha256,
    transaction_policy: 'transactional',
    runner_version: RUNNER_VERSION,
  })
  const drifted = new FakeClient(installed.state)
  await assert.rejects(runWith(drifted), /absent from the canonical forward manifest/)
})

test('load validation returns no credential-bearing material', () => {
  const validated = loadValidatedPackage({
    rootPath: packageRoot,
    baselineManifestPath,
    forwardManifestPath,
    environment: environment(),
  })
  assert.deepEqual(validated.target, {
    host: '127.0.0.1',
    port: '25432',
    database: 'sara_test_rehearsal_runner',
  })
  assert.deepEqual(
    validated.baselineComponents
      .find((component) => component.id === 'reference-seeds')
      ?.files.map((file) => file.path),
    ['database/baseline/sql/30-reference-seeds.sql']
  )
  const printable = {
    target: validated.target,
    baseline_manifest_sha256: validated.baselineManifest.sha256,
    forward_manifest_sha256: validated.forwardManifest.sha256,
  }
  assert.doesNotMatch(JSON.stringify(printable), /test-only-password|postgresql:\/\//)
})
