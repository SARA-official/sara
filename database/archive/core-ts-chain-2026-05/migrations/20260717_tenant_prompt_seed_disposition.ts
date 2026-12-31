import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Explicit production disposition for the historical fixed global prompt
 * seeds. The SQL clones the reviewed seed graph per existing tenant before the
 * tenant-governance migration installs its final constraints and RLS.
 */
export const migrationSql = readFileSync(
  join(
    __dirname,
    '../../../../supabase/migrations/20260717121500_tenant_prompt_seed_disposition.sql'
  ),
  'utf8'
)

// Rollback uses the verified pre-release database backup. Recombining tenant
// prompt histories into a global seed would be destructive and ambiguous.
export const rollbackSql = `SELECT 1;`
export const up = migrationSql
export const down = rollbackSql
