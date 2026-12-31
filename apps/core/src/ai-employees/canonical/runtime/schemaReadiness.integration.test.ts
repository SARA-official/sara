import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Database } from '../../../config/database'
import {
  createTestDb,
  requireDraftMigrationTestDatabaseUrl,
} from '../../../tests/heartbeat/test-fixtures'
import {
  inspectAgentRuntimeDurabilitySchema,
  type AgentRuntimeSchemaInspection,
} from './schemaReadiness'

/**
 * Both halves run against the immutable Schema V1 package, never against a draft.
 *
 * The absent-P11 half rolls the relation drops back. Applying a DRAFT_*.sql here instead would
 * create the schema whose absence the census is supposed to report, which is the tautology TD-041
 * names: the suite would stay green while the relation is missing from production.
 */
class RollbackAfterInspection extends Error {
  constructor(readonly inspection: AgentRuntimeSchemaInspection) {
    super('rollback after schema census')
  }
}

describe('Agent runtime durability schema census', () => {
  let db: Kysely<Database>

  beforeAll(() => {
    db = createTestDb()
  })

  afterAll(async () => {
    await db?.destroy()
  })

  it('rejects an exact P11-absent fixture and accepts only the complete P06-P11 boundary', async () => {
    // A dedicated single-connection pool, so the DDL and the census that must observe it share one
    // session and the transaction owns the single connection for its whole duration.
    const pool = new pg.Pool({
      connectionString: requireDraftMigrationTestDatabaseUrl(),
      max: 1,
    })
    const transactionDb = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })

    let before: AgentRuntimeSchemaInspection
    try {
      before = await transactionDb.transaction().execute(async (trx) => {
        await sql`DROP TABLE IF EXISTS public.agent_subprocess_result CASCADE`.execute(trx)
        await sql`DROP TABLE IF EXISTS public.agent_subprocess_dispatch CASCADE`.execute(trx)
        const inspection = await inspectAgentRuntimeDurabilitySchema(trx as Kysely<Database>)
        // Rolling back restores the relations: this fixture measures the real schema and must
        // never leave it reduced for the next test or the next run.
        throw new RollbackAfterInspection(inspection)
      })
    } catch (error) {
      if (!(error instanceof RollbackAfterInspection)) throw error
      before = error.inspection
    } finally {
      await transactionDb.destroy()
    }

    expect(before.schemaReady).toBe(false)
    expect(before.missingRequirements).toContain('column:agent_subprocess_result.id:uuid')
    expect(before.missingRequirements).toContain('forced-rls:agent_subprocess_result')

    const after = await inspectAgentRuntimeDurabilitySchema(db)
    expect(after).toEqual({ schemaReady: true, missingRequirements: [] })
  }, 120_000)
})
