#!/usr/bin/env node

import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { deriveExpectedFlywayHistory, expectedFlywayHistoryArtifact } from './lib.mjs'

const rootPath = fileURLToPath(new URL('../../', import.meta.url))
const artifactPath = resolve(rootPath, 'scripts/db-v1/expected-history.generated.json')
const expectedBytes = `${JSON.stringify(
  expectedFlywayHistoryArtifact(deriveExpectedFlywayHistory(rootPath)),
  null,
  2
)}\n`

const [mode, ...extra] = process.argv.slice(2)
if (extra.length !== 0 || !['--check', '--write'].includes(mode)) {
  process.stderr.write(
    'Usage: node scripts/db-v1/generate-expected-history.mjs <--check|--write>\n'
  )
  process.exitCode = 2
} else if (mode === '--write') {
  writeFileSync(artifactPath, expectedBytes)
} else if (readFileSync(artifactPath, 'utf8') !== expectedBytes) {
  process.stderr.write(
    '[db-v1-expected-history] ERROR: generated history data is stale; run with --write\n'
  )
  process.exitCode = 1
}
