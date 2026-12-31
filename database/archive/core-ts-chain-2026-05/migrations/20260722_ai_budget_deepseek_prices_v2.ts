import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sql, type Kysely } from 'kysely'

const migrationPath = join(
  __dirname,
  '../../../../supabase/migrations/20260722190000_ai_budget_deepseek_prices_v2.sql'
)

export const migrationSql = readFileSync(migrationPath, 'utf8')

export const rollbackSql = `
-- Price facts are immutable and may already be referenced by reservation/cost
-- evidence. Rollback is forward compensation with a new non-overlapping version.
SELECT 1;
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.transaction().execute(async (transaction) => {
    await sql.raw(migrationSql).execute(transaction)
  })
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.transaction().execute(async (transaction) => {
    await sql.raw(rollbackSql).execute(transaction)
  })
}
