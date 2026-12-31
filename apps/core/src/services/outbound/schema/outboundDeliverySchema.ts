import { sql, type Kysely } from 'kysely'
import { OUTBOUND_DELIVERY_SCHEMA_MIGRATION } from '@sara/contracts'
import type { Database } from '../../../config/database'

/**
 * Read-only census of migration M2 (`OUTBOUND_DELIVERY_SCHEMA_MIGRATION`).
 *
 * Cancel, human reconciliation, retry after an unknown delivery and reopening a draft write
 * objects that exist only once M2 is applied. Until then those commands answer `schema_pending`
 * instead of writing a column that is not there. The answer is cached briefly so that applying
 * the migration activates the commands without a restart, and one catalog query per request is
 * avoided.
 */
export interface OutboundDeliverySchema {
  cancelledStatus: boolean
  cancelledAt: boolean
  reconciliationEvidence: boolean
  draftVersionOnce: boolean
  /** Every M2 object exists. */
  ready: boolean
  missing: string[]
}

export const OUTBOUND_DELIVERY_SCHEMA_CACHE_MS = 60_000

let cached: { at: number; value: OutboundDeliverySchema } | null = null

export function resetOutboundDeliverySchemaCache(): void {
  cached = null
}

export async function inspectOutboundDeliverySchema(
  db: Kysely<Database>
): Promise<OutboundDeliverySchema> {
  const result = await sql<{
    cancelled_status: boolean
    cancelled_at: boolean
    reconciliation_evidence: boolean
    draft_version_once: boolean
  }>`
    SELECT
      EXISTS (
        SELECT 1 FROM pg_catalog.pg_enum e
        JOIN pg_catalog.pg_type t ON t.oid = e.enumtypid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = 'public' AND t.typname = 'outbound_send_status_enum'
          AND e.enumlabel = 'cancelled'
      ) AS cancelled_status,
      EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'outbound_send'
          AND column_name = 'cancelled_at'
      ) AS cancelled_at,
      EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'outbound_send'
          AND column_name = 'reconciliation_evidence'
      ) AS reconciliation_evidence,
      to_regclass('public.outbound_send_draft_version_once_idx') IS NOT NULL AS draft_version_once
  `.execute(db)
  const row = result.rows[0]
  const value = {
    cancelledStatus: row?.cancelled_status === true,
    cancelledAt: row?.cancelled_at === true,
    reconciliationEvidence: row?.reconciliation_evidence === true,
    draftVersionOnce: row?.draft_version_once === true,
  }
  const missing = [
    value.cancelledStatus ? null : 'enum:outbound_send_status_enum.cancelled',
    value.cancelledAt ? null : 'column:outbound_send.cancelled_at',
    value.reconciliationEvidence ? null : 'column:outbound_send.reconciliation_evidence',
    value.draftVersionOnce ? null : 'index:outbound_send_draft_version_once_idx',
  ].filter((item): item is string => item !== null)
  return { ...value, ready: missing.length === 0, missing }
}

export async function getOutboundDeliverySchema(
  db: Kysely<Database>,
  now: number = Date.now()
): Promise<OutboundDeliverySchema> {
  // Only a complete schema is cached for the full window; a pending one is re-read sooner so an
  // applied migration is picked up quickly.
  if (
    cached &&
    now - cached.at < (cached.value.ready ? OUTBOUND_DELIVERY_SCHEMA_CACHE_MS : 15_000)
  ) {
    return cached.value
  }
  const value = await inspectOutboundDeliverySchema(db)
  cached = { at: now, value }
  return value
}

export function outboundSchemaBinding(schema: Pick<OutboundDeliverySchema, 'ready'>): {
  schema: 'ready' | 'pending'
  pending_migration: string | null
} {
  return schema.ready
    ? { schema: 'ready', pending_migration: null }
    : { schema: 'pending', pending_migration: OUTBOUND_DELIVERY_SCHEMA_MIGRATION }
}
