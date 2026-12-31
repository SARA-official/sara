import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Additive SET-M09/SET-M13 rollout foundation. Keep this migration idempotent. */
export const migrationSql = readFileSync(
  join(
    __dirname,
    '../../../../supabase/migrations/20260718100000_settings_workload_limits_wave.sql'
  ),
  'utf8'
)

/** Evidence and seeded compatibility policy are retained on application rollback. */
export const rollbackSql = `SELECT 1;`
