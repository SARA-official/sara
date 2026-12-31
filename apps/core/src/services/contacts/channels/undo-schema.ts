/**
 * Whether this database lets Core remove a channel or postal address a user added by hand by
 * mistake: migration V20260919230400 grants the DELETE and adds three restrictive policies that
 * limit it to evidence a user typed. Read from the catalog, so applying the migration activates
 * the undo without a restart; until then the channel read offers `end` only.
 */
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'

export const CHANNEL_UNDO_POLICIES = [
  'contact_field_observation_hand_added_delete',
  'contact_channel_link_hand_added_delete',
  'contact_postal_address_hand_added_delete',
] as const
export const CHANNEL_UNDO_SCHEMA_CACHE_MS = 60_000
let undoSchema: { at: number; ready: boolean } | null = null

export function resetChannelUndoSchemaCache(): void {
  undoSchema = null
}

/**
 * Whether the database lets Core remove a hand-added value: the DELETE grants and the three
 * policies that limit a delete to evidence a user typed. Read from the catalog and cached
 * briefly, so applying the migration activates undo without a restart.
 */
export async function channelUndoReady(db: Kysely<Database>): Promise<boolean> {
  if (undoSchema && (undoSchema.ready || Date.now() - undoSchema.at < CHANNEL_UNDO_SCHEMA_CACHE_MS))
    return undoSchema.ready
  const row = (
    await sql<{ ready: boolean }>`
      SELECT has_table_privilege('public.contact_channel_link', 'DELETE')
        AND has_table_privilege('public.contact_postal_address', 'DELETE')
        AND has_table_privilege('public.contact_field_observation', 'DELETE')
        AND (SELECT count(*) FROM pg_catalog.pg_policy
             WHERE polname = ANY(${[...CHANNEL_UNDO_POLICIES]}::text[])) = ${CHANNEL_UNDO_POLICIES.length}
        AS ready
    `.execute(db)
  ).rows[0]
  undoSchema = { at: Date.now(), ready: row?.ready === true }
  return undoSchema.ready
}
