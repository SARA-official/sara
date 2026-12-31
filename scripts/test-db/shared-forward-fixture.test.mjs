import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import {
  FIXTURE_COMPONENTS,
  FORBIDDEN_RELATIONS,
  OMITTED_COMPONENTS,
  PRE_V2_MIGRATION_IDS,
  assertNoMigrationLedgers,
  loadPersistentPreV2Package,
} from './shared-forward-fixture.mjs'

const ROOT = new URL('../..', import.meta.url).pathname.replace(/\/$/u, '')

test('persistent pre-v2 package is exactly baseline components 0-30 and contract-bound migrations', () => {
  const package_ = loadPersistentPreV2Package({
    rootPath: ROOT,
    baselineManifestPath: 'database/baseline/manifest.json',
  })
  assert.deepEqual(
    package_.components.map((component) => component.id),
    [...FIXTURE_COMPONENTS]
  )
  assert.deepEqual(OMITTED_COMPONENTS, ['migration-ledger'])
  assert.deepEqual(
    package_.preV2Migrations.map((migration) => migration.id),
    [...PRE_V2_MIGRATION_IDS]
  )

  const contract = JSON.parse(readFileSync(`${ROOT}/database/v2/baseline-contract.json`, 'utf8'))
  assert.deepEqual(package_.preV2Migrations, contract.reviewed_against.pre_v2_migrations)
  assert.equal(package_.baselineManifestSha256, contract.reviewed_against.baseline_manifest_sha256)
})

test('ledger-free assertion probes every legacy, baseline and v2 owner and rejects one present relation', async () => {
  const observed = []
  await assertNoMigrationLedgers({
    query: async (_sql, [relation]) => {
      observed.push(relation)
      return { rows: [{ present: false }] }
    },
  })
  assert.deepEqual(observed, [...FORBIDDEN_RELATIONS])

  await assert.rejects(
    () =>
      assertNoMigrationLedgers({
        query: async (_sql, [relation]) => ({
          rows: [{ present: relation === 'public.sara_schema_migration' }],
        }),
      }),
    /Adoption owns the first v2 ledger write/u
  )
})

test('the disposable baseline guard remains exact and separate from Demo', () => {
  const source = readFileSync(`${ROOT}/scripts/db-baseline/lib.mjs`, 'utf8')
  assert.match(source, /export const TEST_DATABASE_PORT = '25432'/u)
  assert.match(source, /if \(port !== TEST_DATABASE_PORT\)/u)
  assert.doesNotMatch(source, /55322/u)
})
