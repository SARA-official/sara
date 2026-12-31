import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'

import { closeDatabase, type Database } from '../../src/config/database'
import { C0CaseResearchObservationCollector } from '../toolbroker/C0CaseResearchObservationCollector'
import { evaluateC0ResearchObservations } from '../toolbroker/C0ResearchEvaluationService'
import { loadC0ResearchFixturePack } from '../toolbroker/C0ResearchFixtureRegistry'
import { emitC0ObserverOutput } from '../toolbroker/C0ObserverProtocol'

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required.`)
  return value
}

function adminDatabase(): Kysely<Database> {
  const connectionString =
    process.env.SARA_MIGRATION_DATABASE_URL?.trim() || process.env.ADMIN_DATABASE_URL?.trim()
  if (!connectionString) {
    throw new Error('SARA_MIGRATION_DATABASE_URL or ADMIN_DATABASE_URL is required.')
  }
  return new Kysely<Database>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString, max: 2 }) }),
  })
}

async function main(): Promise<void> {
  const actorUserId = requiredEnv('SARA_C0_EVAL_USER_ID')
  const db = adminDatabase()
  try {
    const observations = await new C0CaseResearchObservationCollector(db).collect({
      actorUserId,
    })
    const { pack } = await loadC0ResearchFixturePack()
    const scorecard = evaluateC0ResearchObservations({
      pack: {
        ...pack,
        fixtures: pack.fixtures.filter((fixture) => fixture.kind === 'evidence_dossier_create'),
      },
      observations,
    })
    emitC0ObserverOutput({
      schema: 'sara.toolbroker.c0-observer-output.v1',
      kind: 'evidence_dossier_create',
      observations,
      scorecard,
    })
    if (!scorecard.passed) process.exitCode = 1
  } finally {
    await db.destroy()
    await closeDatabase()
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
