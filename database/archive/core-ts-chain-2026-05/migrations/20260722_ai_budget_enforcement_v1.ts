import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sql, type Kysely } from 'kysely'

const migrationPath = join(
  __dirname,
  '../../../../supabase/migrations/20260722100000_ai_budget_enforcement_v1.sql'
)

export const migrationSql = readFileSync(migrationPath, 'utf8')

export const rollbackSql = `
-- Forward compensation only: retain immutable policies and reservation evidence.
-- Runtime rollback uses the observe-suffixed reservation function and ignores
-- enforce-mode denial semantics.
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
