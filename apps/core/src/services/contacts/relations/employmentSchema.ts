import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'

/**
 * Read-only census of migration M8 (`V20260919230000__person_company_history_and_primary_split`):
 * employment history (a partial unique over current rows instead of one row per person and
 * company) and the company's own primary contact (`is_company_primary_contact`), split from the
 * person's primary employer (`is_primary`).
 *
 * Until both exist, re-joining a former employer answers `rejoin_needs_history` and the company
 * side keeps writing `is_primary` as before; nothing writes a column that is not there. The
 * answer is cached briefly, so applying the migration activates both without a restart.
 */
export const EMPLOYMENT_SCHEMA_CACHE_MS = 60_000

let cached: { at: number; ready: boolean } | null = null

export function resetEmploymentSchemaCache(): void {
  cached = null
}

export async function employmentHistoryReady(db: Kysely<Database>): Promise<boolean> {
  if (cached && (cached.ready || Date.now() - cached.at < EMPLOYMENT_SCHEMA_CACHE_MS))
    return cached.ready
  const row = (
    await sql<{ ready: boolean }>`
      SELECT to_regclass('public.person_company_current_once_idx') IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'contact_company'
            AND column_name = 'is_company_primary_contact'
        ) AS ready
    `.execute(db)
  ).rows[0]
  cached = { at: Date.now(), ready: row?.ready === true }
  return cached.ready
}
