import { sql, type Kysely, type RawBuilder } from 'kysely'
import type { Database } from '../../config/database'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'
import { derivedChatNoteSourceUnavailableSql } from './atomicUnitDerivedSourceVisibility'

/** S83 marker only: the unit is excluded from SARA knowledge reads. The unit row,
 * lineage, outbox/archive sources and ledger remain available to the harness.
 * Broad candidate scans use this form; derived chat notes are filtered in the
 * admission batch after the candidates are narrowed, never per row over every
 * atomic_unit row. */
export function notSaraHiddenUnitByS83(alias: string): RawBuilder<boolean> {
  return sql<boolean>`NOT EXISTS (
    SELECT 1 FROM public.atomic_unit_sara_hidden_v1 sara_hidden
    WHERE sara_hidden.tenant_id = ${sql.ref(`${alias}.tenant_id`)}
      AND sara_hidden.workspace_key = ${sql.ref(`${alias}.workspace_key`)}
      AND sara_hidden.unit_id = ${sql.ref(`${alias}.id`)}
  )`
}

/** Full unit visibility (S83 hidden plus derived chat-note source withholding),
 * for narrow reads whose candidates are already bounded by ids or subjects. */
export function notSaraHiddenUnit(alias: string): RawBuilder<boolean> {
  return sql<boolean>`(
    ${notSaraHiddenUnitByS83(alias)}
    AND NOT (
      ${sql.ref(`${alias}.label_key`)} = 'sara.chat_note'
      AND ${derivedChatNoteSourceUnavailableSql(
        sql.ref(`${alias}.tenant_id`),
        sql.ref(`${alias}.workspace_key`),
        sql.ref(`${alias}.id`),
      )}
    )
  )`
}

export async function readSaraHiddenUnitIds(
  db: Kysely<Database>,
  tenantId: string,
  unitIds: readonly string[],
): Promise<Set<string>> {
  if (!unitIds.length) return new Set()
  const rows = await sql<{ unit_id: string }>`SELECT unit_id
    FROM public.atomic_unit_sara_hidden_v1
    WHERE tenant_id = ${tenantId}::uuid
      AND workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
      AND unit_id = ANY(${[...new Set(unitIds)]}::uuid[])`.execute(db)
  return new Set(rows.rows.map(row => row.unit_id))
}
