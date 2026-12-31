import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Additive SET-M19 privacy-safe compatibility telemetry. */
export const migrationSql = readFileSync(
  join(__dirname, '../../../../supabase/migrations/20260719020000_compatibility_access_ledger.sql'),
  'utf8'
)

/** Runtime rollback stops writes while retaining append-only retirement evidence. */
export const rollbackSql = `SELECT 1;`
