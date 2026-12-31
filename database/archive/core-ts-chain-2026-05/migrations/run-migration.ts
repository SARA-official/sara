import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { rejectLegacyMigrationInvocation } from './migration-loader'

const legacyArguments = process.argv.slice(2)
if (legacyArguments.length > 0) rejectLegacyMigrationInvocation(legacyArguments)

const wrapperPath = resolve(__dirname, '../../../../scripts/db-v1/cli.mjs')
const result = spawnSync(process.execPath, [wrapperPath, 'migrate'], {
  env: process.env,
  stdio: 'inherit',
})

if (result.error) {
  process.stderr.write(`Schema V1 migration wrapper failed to start: ${result.error.message}\n`)
  process.exitCode = 1
} else {
  process.exitCode = result.status ?? 1
}
