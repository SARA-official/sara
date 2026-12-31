import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Additive SET-M12 reporting, reconciliation, and observe-only budget foundation. */
export const migrationSql = readFileSync(
  join(
    __dirname,
    '../../../../supabase/migrations/20260719030000_ai_usage_accounting_reconciliation_observe.sql'
  ),
  'utf8'
)

/** Runtime rollback stops readers/importers while retaining immutable evidence. */
export const rollbackSql = `SELECT 1;`
