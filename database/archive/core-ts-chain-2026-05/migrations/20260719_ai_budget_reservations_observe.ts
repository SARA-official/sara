import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Additive SET-M12 atomic observe/warn budget reservation lifecycle. */
export const migrationSql = readFileSync(
  join(
    __dirname,
    '../../../../supabase/migrations/20260719040000_ai_budget_reservations_observe.sql'
  ),
  'utf8'
)

/** Runtime rollback stops callers while retaining immutable reservation evidence. */
export const rollbackSql = `SELECT 1;`
