/**
 * Whether this database can record what a purged contact leaves in private avatar storage:
 * migration V20260919232000 adds `avatar_storage_bucket`, `avatar_storage_path` and
 * `avatar_cleanup_done_at` to `contact_lifecycle_tombstone`. Read from the catalog and cached
 * briefly, so applying the migration takes effect without a restart.
 */
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../config/database'

export const AVATAR_RESIDUE_COLUMNS = [
  'avatar_storage_bucket',
  'avatar_storage_path',
  'avatar_cleanup_done_at',
] as const
export const AVATAR_RESIDUE_SCHEMA_CACHE_MS = 60_000
let residueSchema: { at: number; ready: boolean } | null = null

export function resetAvatarResidueSchemaCache(): void {
  residueSchema = null
}

export async function avatarResidueReady(
  db: Kysely<Database> | Transaction<Database>
): Promise<boolean> {
  if (
    residueSchema &&
    (residueSchema.ready || Date.now() - residueSchema.at < AVATAR_RESIDUE_SCHEMA_CACHE_MS)
  )
    return residueSchema.ready
  const row = (
    await sql<{ ready: boolean }>`
      SELECT count(*) = ${AVATAR_RESIDUE_COLUMNS.length} AS ready
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'contact_lifecycle_tombstone'
        AND column_name = ANY(${[...AVATAR_RESIDUE_COLUMNS]}::text[])
    `.execute(db)
  ).rows[0]
  residueSchema = { at: Date.now(), ready: row?.ready === true }
  return residueSchema.ready
}
