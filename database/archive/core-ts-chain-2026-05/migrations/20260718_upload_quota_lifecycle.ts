import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Additive SET-M14 upload reservation and lifecycle foundation. */
export const migrationSql = readFileSync(
  join(__dirname, '../../../../supabase/migrations/20260718150000_upload_quota_lifecycle.sql'),
  'utf8'
)

/** Runtime rollback disables adoption while retaining additive evidence and lifecycle state. */
export const rollbackSql = `SELECT 1;`
