import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Additive SET-M05/M06 + SET-M11 foundation. Keep this migration idempotent. */
export const migrationSql = readFileSync(
  join(
    __dirname,
    '../../../../supabase/migrations/20260717120000_settings_usage_pareto_foundation.sql'
  ),
  'utf8'
)

/**
 * Compensating application rollback intentionally retains append-only audit and
 * provider-attempt evidence. Removing these tables is a separately reviewed data
 * retention operation, never an automatic deploy rollback.
 */
export const rollbackSql = `SELECT 1;`
