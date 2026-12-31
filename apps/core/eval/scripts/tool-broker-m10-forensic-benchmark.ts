import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

import dotenv from 'dotenv'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'

import { closeDatabase, type Database } from '../../src/config/database'
import { M10ForensicBenchmarkRunner } from '../toolbroker/M10ForensicBenchmarkRunner'
import { assertImmutablePromotionBuildMetadata } from '../../src/toolbroker/rollout/PromotionBuildProvenance'

dotenv.config({ path: resolve(process.cwd(), '../../.env'), override: false, quiet: true })
dotenv.config({ path: resolve(process.cwd(), '../../.env.local'), override: false, quiet: true })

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

function configureBuildManifest(): void {
  if (process.env.SARA_BUILD_METADATA_PATH?.trim()) return
  const candidate = resolve(process.cwd(), 'dist/runtime-build-metadata.json')
  if (existsSync(candidate)) process.env.SARA_BUILD_METADATA_PATH = candidate
}

async function main(): Promise<void> {
  configureBuildManifest()
  const build = assertImmutablePromotionBuildMetadata()
  const actorUserId = requiredEnv('SARA_M10_FORENSIC_EVAL_USER_ID', 'SARA_C0_EVAL_USER_ID')
  const db = adminDatabase()
  try {
    const result = await new M10ForensicBenchmarkRunner(db).run({ actorUserId })
    process.stdout.write(
      `${JSON.stringify(
        {
          ...result,
          build: {
            commit: build.build_commit,
            time: build.build_time,
            dirty: build.build_dirty,
            metadata_source: build.metadata_source,
          },
        },
        null,
        2
      )}\n`
    )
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
