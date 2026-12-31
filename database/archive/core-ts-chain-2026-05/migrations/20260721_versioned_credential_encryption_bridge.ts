import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const migrationSql = readFileSync(
  join(
    __dirname,
    '../../../../supabase/migrations/20260721210000_versioned_credential_encryption_bridge.sql'
  ),
  'utf8'
)

/** Additive bridge data and evidence must survive runtime rollback. */
export const rollbackSql = `SELECT 1;`
