#!/usr/bin/env node

// Assemble the exact archived Board prerequisite state that existed immediately
// before Schema V1 adoption. This is deliberately not a migration runner: the
// three reviewed sources, their order, and their whole-file digests are fixed.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { tsImport } from 'tsx/esm/api'

import { schemaV1PreAdoptionAssertionSql } from '../db-backup/schema-v1-evidence.mjs'

const require = createRequire(new URL('../../package.json', import.meta.url))
const { Client } = require('pg')

const ROOT_PATH = fileURLToPath(new URL('../..', import.meta.url))
const LIVE_POSTGRES_PORT = 54_322

export const REVIEWED_PRE_ADOPTION_MIGRATIONS = Object.freeze([
  Object.freeze({
    path: 'database/archive/core-ts-chain-2026-05/migrations/20260713_board_core_v1.ts',
    sha256: 'bf303e33c3ac91470c154e79af2e101dfd94988a7392ca662716d0ea57b639bb',
  }),
  Object.freeze({
    path: 'database/archive/core-ts-chain-2026-05/migrations/20260713_brd2_01_task_object_ref_integrity_v1.ts',
    sha256: '8d7bfd93795e7c10a69ee9b527be9076d4775961c4b47a1bf0926b481df1e41f',
  }),
  Object.freeze({
    path: 'database/archive/core-ts-chain-2026-05/migrations/20260713_brd2_02_board_membership_v1.ts',
    sha256: 'e44585aac7f1cb2915784b36453d824b8ce949fca9c5774a983d63f485e87378',
  }),
])

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function assertReviewedPreAdoptionMigrationSources(observed) {
  assert.deepEqual(
    observed,
    REVIEWED_PRE_ADOPTION_MIGRATIONS,
    'Schema V1 pre-adoption migration sources, digests, or order differ'
  )
}

export function assertIsolatedPreAdoptionTarget(databaseUrl) {
  const target = new URL(databaseUrl)
  assert.ok(
    target.protocol === 'postgresql:' || target.protocol === 'postgres:',
    'pre-adoption source requires a PostgreSQL URL'
  )
  assert.ok(
    target.hostname === '127.0.0.1' || target.hostname === '::1',
    'pre-adoption source must be loopback-only'
  )
  const port = Number.parseInt(target.port, 10)
  assert.ok(Number.isInteger(port) && port > 0, 'pre-adoption source requires an explicit port')
  assert.notEqual(port, LIVE_POSTGRES_PORT, 'pre-adoption source refuses the live PostgreSQL port')
  assert.match(
    decodeURIComponent(target.pathname.replace(/^\//u, '')),
    /^sara_test_[a-z0-9_]+$/u,
    'pre-adoption source requires a visibly isolated sara_test_* database'
  )
  return target
}

export async function loadReviewedPreAdoptionMigrations({ rootPath = ROOT_PATH } = {}) {
  const observed = REVIEWED_PRE_ADOPTION_MIGRATIONS.map(({ path }) => ({
    path,
    sha256: sha256(readFileSync(resolve(rootPath, path))),
  }))
  assertReviewedPreAdoptionMigrationSources(observed)

  const migrations = []
  for (const source of REVIEWED_PRE_ADOPTION_MIGRATIONS) {
    const module = await tsImport(
      pathToFileURL(resolve(rootPath, source.path)).href,
      import.meta.url
    )
    const migrationSql = module.migrationSql ?? module.default?.migrationSql
    assert.equal(typeof migrationSql, 'string', `${source.path} must export migrationSql`)
    assert.ok(migrationSql.trim() !== '', `${source.path} migrationSql must not be empty`)
    migrations.push({ ...source, migrationSql })
  }
  return migrations
}

export async function applyReviewedPreAdoptionMigrations({ client, migrations }) {
  assert.deepEqual(
    migrations.map(({ path, sha256: digest }) => ({ path, sha256: digest })),
    REVIEWED_PRE_ADOPTION_MIGRATIONS,
    'loaded pre-adoption migrations differ from the reviewed source set'
  )

  const marker = await client.query(`
    SELECT
      pg_catalog.to_regclass('public.sara_v1_epoch') IS NOT NULL AS epoch_present,
      pg_catalog.to_regclass('public.sara_v1_verification_candidate') IS NOT NULL
        AS verification_candidate_present
  `)
  assert.equal(marker.rows.length, 1, 'pre-adoption marker query must return exactly one row')
  assert.equal(
    marker.rows[0]?.epoch_present,
    false,
    'pre-adoption source refuses an existing Schema V1 epoch'
  )
  assert.equal(
    marker.rows[0]?.verification_candidate_present,
    false,
    'pre-adoption source refuses an existing Schema V1 verification candidate'
  )

  for (const migration of migrations) {
    await client.query('BEGIN')
    try {
      await client.query(migration.migrationSql)
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    }
  }

  // This remains the single canonical acceptance boundary. A partial source
  // assembly is rejected before FK inventory, dump, or restore can begin.
  await client.query(schemaV1PreAdoptionAssertionSql())
}

export async function prepareSchemaV1PreAdoptionSource({
  databaseUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL,
  rootPath = ROOT_PATH,
  client = null,
} = {}) {
  if (process.env.SARA_INTEGRATION_TESTS !== '1') {
    throw new Error('SARA_INTEGRATION_TESTS=1 is required')
  }
  if (typeof databaseUrl !== 'string' || databaseUrl === '') {
    throw new Error('SARA_TEST_ADMIN_DATABASE_URL is required')
  }
  assertIsolatedPreAdoptionTarget(databaseUrl)

  const ownedClient = client ?? new Client({ connectionString: databaseUrl })
  if (client === null) await ownedClient.connect()
  try {
    const migrations = await loadReviewedPreAdoptionMigrations({ rootPath })
    await applyReviewedPreAdoptionMigrations({ client: ownedClient, migrations })
  } finally {
    if (client === null) await ownedClient.end().catch(() => {})
  }
}

async function main() {
  await prepareSchemaV1PreAdoptionSource()
  process.stdout.write(
    `${JSON.stringify({
      schema: 'sara.schema-v1-pre-adoption-source.v1',
      passed: true,
      migration_count: REVIEWED_PRE_ADOPTION_MIGRATIONS.length,
    })}\n`
  )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`[schema-v1-pre-adoption-source] ERROR: ${error.message}\n`)
    process.exitCode = 1
  })
}
