#!/usr/bin/env node

import { resolve } from 'node:path'
import process from 'node:process'
import { URL, fileURLToPath } from 'node:url'

import { loadExpectedFlywayHistory } from './lib.mjs'

const rootPath = fileURLToPath(new URL('../../', import.meta.url))

export const expectedFlywayHistory = (root = rootPath) => loadExpectedFlywayHistory(resolve(root))

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const expected = expectedFlywayHistory()
    process.stdout.write(
      `${JSON.stringify({
        schema: 'sara.flyway-expected-history.v1',
        flyway_history_sha256: expected.flywayHistorySha256,
        migration_set_sha256: expected.migrationSetSha256,
        row_count: expected.rows.length,
      })}\n`
    )
  } catch (error) {
    process.stderr.write(`[db-v1-expected-history] ERROR: ${error.message}\n`)
    process.exitCode = 1
  }
}
