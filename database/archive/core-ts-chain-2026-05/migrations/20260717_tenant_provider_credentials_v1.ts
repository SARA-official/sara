import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * SET-M07 tenant provider credential cutover.
 *
 * The deployable SQL remains under supabase/migrations so production and
 * rehearsal use the exact same artifact. This wrapper exposes it to the Core
 * migration validation conventions without duplicating the schema text.
 */
export const migrationSql = readFileSync(
  join(__dirname, '../../../../supabase/migrations/20260717124000_tenant_provider_credentials.sql'),
  'utf8'
)

export const rollbackSql = `
-- Destructive credential rollback is deliberately manual. Retain encrypted
-- rows, fingerprints, audit events, and migration dispositions for recovery.
REVOKE EXECUTE ON FUNCTION public.lookup_telegram_tenant_credential_by_webhook_hash(TEXT)
  FROM sara_app;
`

export const up = migrationSql
export const down = rollbackSql
