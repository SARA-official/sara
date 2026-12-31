import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Additive SET-M12 immutable pricing and content-free cost-event foundation. */
export const migrationSql = readFileSync(
  join(
    __dirname,
    '../../../../supabase/migrations/20260719010000_ai_usage_pricing_cost_foundation.sql'
  ),
  'utf8'
)

/** Runtime rollback stops adoption while preserving immutable accounting evidence. */
export const rollbackSql = `SELECT 1;`
