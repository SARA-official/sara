/** The count of visible mail uses its own index. A changed condition would still count right, only slowly. */
import { randomUUID } from 'node:crypto'
import { CompiledQuery, Kysely, PostgresDialect, sql, type CompiledQuery as Query } from 'kysely'
import pg from 'pg'
import { afterAll, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'
import { requireDraftMigrationTestDatabaseUrl } from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'

vi.hoisted(() => { process.env.SARA_RUNTIME_ENVIRONMENT ??= 'dev' })

import { emailMessageCorrespondencePredicate } from '../MailIdentityService'
import { PreparedEmailIntelligenceService } from './PreparedEmailIntelligenceService'

const INDEX = 'idx_email_message_visible_coverage_v1'
const sent: Query[] = []
const db = new Kysely<Database>({
  dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: requireDraftMigrationTestDatabaseUrl(), max: 4 }) }),
  log: event => { sent.push(event.query) },
})
afterAll(async () => { await db.destroy() })

/** Only this index may be used: the others are gone inside a transaction that is rolled back, a full scan costs most. */
async function planWithOnlyThisIndex(query: Query): Promise<string> {
  const rollback = new Error('ROLLBACK')
  let plan = ''
  await db.transaction().execute(async trx => {
    const others = await sql<{ name: string }>`SELECT i.indexrelid::regclass::text AS name FROM pg_index i
      WHERE i.indrelid = 'public.email_message'::regclass AND i.indexrelid <> ${`public.${INDEX}`}::regclass
        AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.indexrelid)`.execute(trx)
    for (const { name } of others.rows) await sql.raw(`DROP INDEX ${name}`).execute(trx)
    await sql`SET LOCAL enable_seqscan = off`.execute(trx)
    const explained = await trx.executeQuery(CompiledQuery.raw(`EXPLAIN (COSTS OFF) ${query.sql}`, [...query.parameters]))
    plan = JSON.stringify(explained.rows)
    throw rollback
  }).catch(error => { if (error !== rollback) throw error })
  return plan
}

it('counts the visible mail of a tenant over the index made for it', async () => {
  const tenantId = randomUUID()
  await runWithDatabaseTenantContext({ tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false },
    () => new PreparedEmailIntelligenceService(db).getCoverageSnapshot(tenantId))
  const count = sent.find(query => query.sql.includes('"rspamd_scanned_count"'))
  expect(count, 'the count was not asked').toBeDefined()
  expect(await planWithOnlyThisIndex(count!)).toContain(INDEX)
  // The general predicate reads the same mail, but does not fit the index. This is how it was lost on 05.11.2026.
  const general = db.selectFrom('email_message').select(({ fn }) => fn.countAll().as('n'))
    .where(emailMessageCorrespondencePredicate('email_message')).where('tenant_id', '=', tenantId).compile()
  expect(await planWithOnlyThisIndex(general)).not.toContain(INDEX)
})
