#!/usr/bin/env node
// Re-baselining generator for the Schema V1 package (prepared 2026-10-05, not yet released).
//
// Input: the phase-A evidence of `rehearse-a.sh`, i.e. a disposable database built by the governed
// `cli.mjs fresh` from the CURRENT package plus every file in database/migrations/:
//   --schema-dump   pg_dump 17.6 --schema-only of that database, governance objects removed
//   --package-data  pg_dump --data-only of the current package alone (payloads 1-3, no Flyway)
//   --folded-data   pg_dump --data-only of the migrated database
// Output (in this tree): schema.sql, reference-seeds.sql, verify.sql, manifest.json and
// rebaseline.generated.json under database/schema-v1/. platform-and-roles.sql is unchanged because
// no migration creates or alters a role (measured: grep and the inventory cluster contract).
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { format, resolveConfig } from 'prettier'

import { normalizeSchemaDump } from '../build-baseline-package.mjs'
import {
  canonicalJson,
  computeBaselinePackageSha256,
  deriveExpectedFlywayHistory,
  renderVerificationSql,
  sha256,
  verificationSqlFiles,
} from '../../db-v1/lib.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const at = (path) => resolve(ROOT, path)
const PAYLOADS = [
  'database/schema-v1/platform-and-roles.sql',
  'database/schema-v1/schema.sql',
  'database/schema-v1/reference-seeds.sql',
  'database/schema-v1/verify.sql',
]

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, value, index, all) => {
    if (index % 2 === 0) pairs.push([value.replace(/^--/u, ''), all[index + 1]])
    return pairs
  }, [])
)
for (const name of ['schema-dump', 'package-data', 'folded-data', 'label']) {
  if (typeof args[name] !== 'string') throw new Error(`--${name} is required`)
}

const priorManifest = JSON.parse(readFileSync(at('database/schema-v1/manifest.json'), 'utf8'))
const priorHistory = deriveExpectedFlywayHistory(ROOT)

// 1. schema.sql: the migrated catalog, in exactly the shape the original generator normalizes.
const rawDump = readFileSync(resolve(args['schema-dump']), 'utf8')
const schemaSql = normalizeSchemaDump(rawDump)
for (const forbidden of [
  'sara_schema_v1_status',
  'sara_schema_v1_history_prefix_matches',
  'sara_schema_v1_origin',
  'sara_migrations',
]) {
  if (schemaSql.includes(forbidden)) throw new Error(`schema dump still carries ${forbidden}`)
}

// 2. reference-seeds.sql: the existing verified seed payload, unchanged, plus the global rows the
//    folded migrations inserted. The migrations only ever ADDED rows (checked here: every package
//    row is still present byte-for-byte), so the fold is an append in pg_dump dependency order.
const inserts = (path) =>
  readFileSync(resolve(path), 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('INSERT INTO '))
const packageRows = inserts(args['package-data'])
const foldedRows = inserts(args['folded-data'])
const foldedSet = new Set(foldedRows)
const lost = packageRows.filter((row) => !foldedSet.has(row))
if (lost.length !== 0) throw new Error(`folded migrations changed ${lost.length} package row(s)`)
const packageSet = new Set(packageRows)
const added = foldedRows.filter((row) => !packageSet.has(row))
const priorSeeds = readFileSync(at('database/schema-v1/reference-seeds.sql'), 'utf8')
const seedsSql = `${priorSeeds.trimEnd()}

-- folded-rows-begin: ${args.label}
-- Global rows inserted by the ${priorHistory.rows.length - 1} Flyway migrations folded into this
-- baseline, captured from the governed fresh build and frozen (ids and timestamps included) so a
-- fresh install is deterministic. Registered clusters already hold their own copies of these rows.
${added.join('\n')}
-- folded-rows-end: ${args.label}
`

// 3. verify.sql: the registered-phase contract the cli rendered after the last folded migration
//    (boards either-owner + runtime boundary for the physical contact table), now native.
const [registered] = verificationSqlFiles('registered', { contactCanonical: true })
const verifySql = renderVerificationSql(registered, (path) => readFileSync(at(path), 'utf8'))

writeFileSync(at('database/schema-v1/schema.sql'), schemaSql)
writeFileSync(at('database/schema-v1/reference-seeds.sql'), seedsSql)
writeFileSync(at('database/schema-v1/verify.sql'), verifySql)

const unsigned = {
  schema: priorManifest.schema,
  generated_by: priorManifest.generated_by,
  postgres_image: priorManifest.postgres_image,
  flyway: priorManifest.flyway,
  files: PAYLOADS.map((path) => ({ path, sha256: sha256(readFileSync(at(path))) })),
}
const manifest = { ...unsigned, sha256: computeBaselinePackageSha256(unsigned) }
const prettierConfig = (await resolveConfig(at('database/schema-v1/manifest.json'))) ?? {}
const writeJson = async (path, value) =>
  writeFileSync(
    at(path),
    await format(JSON.stringify(value), { ...prettierConfig, filepath: at(path) })
  )
await writeJson('database/schema-v1/manifest.json', manifest)

const unsignedReceipt = {
  schema: 'sara.schema-v1-rebaseline.v1',
  generated_by: 'scripts/schema-v1/rebaseline/build-package.mjs',
  label: args.label,
  epoch: 'schema-v1',
  prior_package_sha256: priorManifest.sha256,
  prior_flyway_history_sha256: priorHistory.flywayHistorySha256,
  prior_flyway_history_row_count: priorHistory.rows.length,
  prior_migration_set_sha256: priorHistory.migrationSetSha256,
  folded_migrations: priorHistory.rows
    .slice(1)
    .map((row) => `V${row.version}__${row.description.replaceAll(' ', '_')}.sql`),
  source_schema_dump_sha256: sha256(rawDump),
  folded_reference_rows: added.length,
  package_sha256: manifest.sha256,
}
await writeJson('database/schema-v1/rebaseline.generated.json', {
  ...unsignedReceipt,
  sha256: sha256(canonicalJson(unsignedReceipt)),
})
process.stdout.write(
  `${JSON.stringify({ prior: priorManifest.sha256, next: manifest.sha256, folded_rows: added.length, folded_migrations: unsignedReceipt.folded_migrations.length })}\n`
)
