import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'

import { closeDatabase, type Database } from '../../src/config/database'
import { M6ForensicBenchmarkHarness } from '../toolbroker/M6ForensicBenchmarkHarness'

function requiredEnv(...names: string[]): string {
  for (const name of names) {
    const value = process.env[name]?.trim()
    if (value) return value
  }
  throw new Error(`${names.join(' or ')} is required.`)
}

function adminDatabase(): Kysely<Database> {
  const connectionString = requiredEnv('SARA_MIGRATION_DATABASE_URL', 'ADMIN_DATABASE_URL')
  return new Kysely<Database>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString, max: 2 }) }),
  })
}

async function main(): Promise<void> {
  const actorUserId = requiredEnv('SARA_M6_FORENSIC_EVAL_USER_ID', 'SARA_C0_EVAL_USER_ID')
  const db = adminDatabase()
  try {
    const result = await new M6ForensicBenchmarkHarness(db).run({ actorUserId })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    if (!result.passed) process.exitCode = 1
  } finally {
    await db.destroy()
    await closeDatabase()
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
