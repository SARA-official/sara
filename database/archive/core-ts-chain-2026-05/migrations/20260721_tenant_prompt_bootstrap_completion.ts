import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sql, type Kysely } from 'kysely'

const migrationPath = join(
  __dirname,
  '../../../../supabase/migrations/20260721173000_tenant_prompt_bootstrap_completion.sql'
)

export const migrationSql = readFileSync(migrationPath, 'utf8')

export const rollbackSql = `
-- Forward compensation only: keep tenant-owned prompt defaults and durable
-- bootstrap evidence. Quarantine prompt routes before rolling application code back.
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
