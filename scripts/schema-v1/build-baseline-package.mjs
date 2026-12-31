#!/usr/bin/env node

import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { format, resolveConfig } from 'prettier'

import { canonicalJson, computeBaselinePackageSha256, sha256 } from '../db-v1/lib.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const BASELINE = resolve(ROOT, 'database/schema-v1')
const CUTOVER = resolve(ROOT, 'database/cutover/schema-v1')
const MANIFEST = resolve(BASELINE, 'manifest.json')
const PROVENANCE = resolve(BASELINE, 'provenance.generated.json')
const PAYLOADS = [
  'database/schema-v1/platform-and-roles.sql',
  'database/schema-v1/schema.sql',
  'database/schema-v1/reference-seeds.sql',
  'database/schema-v1/verify.sql',
]
const SHA256 = /^[0-9a-f]{64}$/u
const POSITIVE_INTEGER = /^[1-9][0-9]*$/u

const fail = (message) => {
  throw new Error(message)
}

const readJson = (path, label) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    fail(`${label} is invalid: ${error.message}`)
  }
}

const parseArguments = (args) => {
  if (args.length === 1 && args[0] === '--check') return { check: true }
  const values = {}
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index]
    const value = args[index + 1]
    if (!flag?.startsWith('--') || value === undefined) fail('baseline generator arguments differ')
    const name = flag.slice(2)
    if (
      ![
        'schema-dump',
        'database',
        'database-oid',
        'system-identifier',
        'source-restore-sha256',
        'before-evidence',
        'after-evidence',
      ].includes(name) ||
      Object.hasOwn(values, name)
    ) {
      fail(`unknown or duplicate baseline generator option ${flag}`)
    }
    values[name] = value
  }
  if (Object.keys(values).length !== 7) fail('baseline generator requires every source binding')
  return { check: false, ...values }
}

const PAGEINSPECT_RUNTIME_GRANT =
  /^GRANT [^\n]* ON FUNCTION public\.(?:brin_|bt_|fsm_|gist_|hash_|heap_|page_|tuple_data_split)[^;\n]* TO service_role;$/mu

export const assertSafeBaselineSchema = (output) => {
  if (
    /^(?:COPY|DELETE|INSERT|MERGE|TRUNCATE|UPDATE)\b/mu.test(output) ||
    /sara_v1_epoch/u.test(output) ||
    /SCRAM-SHA-256\$[0-9]+:|rolpassword|PASSWORD\s+'/u.test(output) ||
    PAGEINSPECT_RUNTIME_GRANT.test(output)
  ) {
    fail('generated Schema V1 payload contains data, registration, credentials, or pageinspect runtime grants')
  }
  return output
}

export const normalizeSchemaDump = (raw) => {
  const restrict = raw.match(/^\\restrict ([A-Za-z0-9]+)$/mu)
  const unrestrict = raw.match(/^\\unrestrict ([A-Za-z0-9]+)$/mu)
  if (
    !restrict ||
    !unrestrict ||
    restrict[1] !== unrestrict[1] ||
    !raw.includes('-- Dumped from database version 17.6') ||
    !raw.includes('-- Dumped by pg_dump version 17.6') ||
    !raw.includes('CREATE EXTENSION IF NOT EXISTS pageinspect WITH SCHEMA public;')
  ) {
    fail('schema dump is not the exact PostgreSQL 17.6 public+extension export')
  }
  const body = raw
    .split(/\r?\n/u)
    .filter((line) => !line.startsWith('\\restrict ') && !line.startsWith('\\unrestrict '))
    .join('\n')
    .trimEnd()
  const output = `-- Canonical SARA Schema V1 application schema.
--
-- Generated from an independently verified, marker-free cutover rehearsal.
-- This payload is data-free and contains no epoch, Flyway history, or credentials.

\\set ON_ERROR_STOP on

BEGIN;

${body}

COMMIT;
`
  return assertSafeBaselineSchema(output)
}

const cutoverBinding = () => {
  const manifestBytes = readFileSync(resolve(CUTOVER, 'manifest.json'))
  const manifest = JSON.parse(manifestBytes)
  const entry = (suffix) => manifest.operational_files.find((item) => item.path.endsWith(suffix))
  return {
    manifest_file_sha256: sha256(manifestBytes),
    manifest_sha256: manifest.sha256,
    upgrade_sha256: entry('/upgrade.sql')?.sha256,
    finalizer_sha256: entry('/finalize-verification-candidate.sql')?.sha256,
    verify_data_sha256: entry('/verify-data.sql')?.sha256,
  }
}

const buildManifest = () => {
  const prior = readJson(MANIFEST, 'existing baseline manifest')
  const unsigned = {
    schema: 'sara.schema-v1-manifest.v1',
    generated_by: 'scripts/schema-v1/build-baseline-package.mjs',
    postgres_image: prior.postgres_image,
    flyway: prior.flyway,
    files: PAYLOADS.map((path) => ({ path, sha256: sha256(readFileSync(resolve(ROOT, path))) })),
  }
  return { ...unsigned, sha256: computeBaselinePackageSha256(unsigned) }
}

const validateProvenance = (value) => {
  const { sha256: claimed, ...unsigned } = value ?? {}
  if (
    value?.schema !== 'sara.schema-v1-baseline-provenance.v1' ||
    value.generated_by !== 'scripts/schema-v1/build-baseline-package.mjs' ||
    value.database !== 'sara_v1_work' ||
    !POSITIVE_INTEGER.test(String(value.database_oid ?? '')) ||
    !POSITIVE_INTEGER.test(String(value.system_identifier ?? '')) ||
    !SHA256.test(String(value.source_restore_sha256 ?? '')) ||
    !SHA256.test(String(value.source_schema_dump_sha256 ?? '')) ||
    value.preservation?.table_count !== 20 ||
    !SHA256.test(String(value.preservation?.before_sha256 ?? '')) ||
    !SHA256.test(String(value.preservation?.after_sha256 ?? '')) ||
    canonicalJson(value.cutover) !== canonicalJson(cutoverBinding()) ||
    !SHA256.test(String(claimed ?? '')) ||
    sha256(canonicalJson(unsigned)) !== claimed
  ) {
    fail('generated baseline provenance differs from the exact source and cutover contract')
  }
  return value
}

const write = async (options) => {
  if (
    options.database !== 'sara_v1_work' ||
    !POSITIVE_INTEGER.test(options['database-oid']) ||
    !POSITIVE_INTEGER.test(options['system-identifier']) ||
    !SHA256.test(options['source-restore-sha256'])
  ) {
    fail('baseline source identity is not the approved isolated workspace')
  }
  const raw = readFileSync(resolve(options['schema-dump']), 'utf8')
  const before = readJson(resolve(options['before-evidence']), 'before evidence')
  const after = readJson(resolve(options['after-evidence']), 'after evidence')
  if (
    before.database !== options.database ||
    after.database !== options.database ||
    String(before.database_oid) !== options['database-oid'] ||
    String(after.database_oid) !== options['database-oid'] ||
    before.system_identifier !== options['system-identifier'] ||
    after.system_identifier !== options['system-identifier'] ||
    before.tables?.length !== 20 ||
    canonicalJson(before.tables) !== canonicalJson(after.tables)
  ) {
    fail('baseline preservation evidence differs from the approved source identity or tables')
  }
  writeFileSync(resolve(BASELINE, 'schema.sql'), normalizeSchemaDump(raw))
  const unsignedProvenance = {
    schema: 'sara.schema-v1-baseline-provenance.v1',
    generated_by: 'scripts/schema-v1/build-baseline-package.mjs',
    database: options.database,
    database_oid: options['database-oid'],
    system_identifier: options['system-identifier'],
    source_restore_sha256: options['source-restore-sha256'],
    source_schema_dump_sha256: sha256(raw),
    cutover: cutoverBinding(),
    preservation: {
      table_count: 20,
      before_sha256: sha256(readFileSync(resolve(options['before-evidence']))),
      after_sha256: sha256(readFileSync(resolve(options['after-evidence']))),
    },
  }
  const provenance = {
    ...unsignedProvenance,
    sha256: sha256(canonicalJson(unsignedProvenance)),
  }
  const prettierConfig = (await resolveConfig(PROVENANCE)) ?? {}
  writeFileSync(
    PROVENANCE,
    await format(JSON.stringify(provenance), { ...prettierConfig, filepath: PROVENANCE })
  )
  const manifest = buildManifest()
  writeFileSync(
    MANIFEST,
    await format(JSON.stringify(manifest), { ...prettierConfig, filepath: MANIFEST })
  )
  return { manifest, provenance }
}

const check = () => {
  validateProvenance(readJson(PROVENANCE, 'baseline provenance'))
  const actual = readJson(MANIFEST, 'baseline manifest')
  const expected = buildManifest()
  if (canonicalJson(actual) !== canonicalJson(expected)) fail('Schema V1 baseline manifest is stale')
  const schema = readFileSync(resolve(BASELINE, 'schema.sql'), 'utf8')
  if (
    !schema.startsWith('-- Canonical SARA Schema V1 application schema.') ||
    !schema.includes('\n\\set ON_ERROR_STOP on\n\nBEGIN;\n') ||
    !schema.endsWith('\nCOMMIT;\n') ||
    !schema.includes('-- Dumped from database version 17.6') ||
    !schema.includes('-- Dumped by pg_dump version 17.6') ||
    !schema.includes('CREATE EXTENSION IF NOT EXISTS pageinspect WITH SCHEMA public;') ||
    /^\\(?:un)?restrict\b/mu.test(schema)
  ) {
    fail('committed Schema V1 baseline is not the exact generated PostgreSQL 17.6 payload')
  }
  assertSafeBaselineSchema(schema)
  return { manifest: actual }
}

async function main() {
  const options = parseArguments(process.argv.slice(2))
  const result = options.check ? check() : await write(options)
  process.stdout.write(
    `${JSON.stringify({ schema: result.manifest.schema, sha256: result.manifest.sha256 })}\n`
  )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`[build-baseline-package] ERROR: ${error.message}\n`)
    process.exitCode = 1
  })
}
