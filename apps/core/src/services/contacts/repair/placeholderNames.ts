import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { runWithDatabaseTenantContext } from '../../DatabaseTenantContext'

/**
 * Removes the placeholder names an earlier sent-mail import wrote as if they were real names:
 * the last name "Contact", the first name "Unknown", and an e-mail address stored as the first
 * name. An unknown name becomes empty (the columns are NOT NULL), so every surface falls back to
 * the address instead of showing an invented person. Nothing else about the name changes; the
 * previous values are kept in `metadata.name_repair`, so the repair is reversible and a second
 * run finds nothing.
 *
 * Only rows the legacy import created (`metadata.source = 'sent_contact_candidate'`) qualify:
 * someone who is really called "Contact" and was entered by hand is never touched.
 */
export const PLACEHOLDER_NAME_RULE = 'legacy_placeholder_v1'

export interface PlaceholderNameRow {
  id: string
  first_name: string
  last_name: string
}

export interface PlaceholderNameFix {
  id: string
  first_name: string
  last_name: string
  clears: Array<'first_name' | 'last_name'>
}

/** What the rule changes in one row, or null when the row carries no placeholder. */
export function placeholderNameFix(row: PlaceholderNameRow): PlaceholderNameFix | null {
  const first = row.first_name.trim()
  const last = row.last_name.trim()
  const clears: PlaceholderNameFix['clears'] = []
  if (first === 'Unknown' || first.includes('@')) clears.push('first_name')
  if (last === 'Contact') clears.push('last_name')
  if (!clears.length) return null
  return {
    id: row.id,
    first_name: clears.includes('first_name') ? '' : row.first_name,
    last_name: clears.includes('last_name') ? '' : row.last_name,
    clears,
  }
}

export interface PlaceholderNameReport {
  tenant_id: string
  mode: 'dry_run' | 'apply'
  matched: number
  first_names_cleared: number
  last_names_cleared: number
  /** Contact ids only, never names or addresses. */
  contact_ids: string[]
  /** Dry run only: Postgres confirmed the transaction was read-only. */
  read_only_verified?: boolean
  error?: string
}

/** Rows the rule may change; `lock` takes the row locks an apply needs (refused read-only). */
async function candidates(executor: Kysely<Database>, tenantId: string, lock: boolean) {
  return (
    await sql<PlaceholderNameRow>`
      SELECT id, first_name, last_name FROM public.contact
      WHERE tenant_id = ${tenantId}::uuid
        AND metadata->>'source' = 'sent_contact_candidate'
        AND (last_name = 'Contact' OR first_name = 'Unknown' OR first_name LIKE '%@%')
      ORDER BY id
      ${lock ? sql`FOR NO KEY UPDATE` : sql``}
    `.execute(executor)
  ).rows
    .map(placeholderNameFix)
    .filter((fix) => fix !== null)
}

function report(
  tenantId: string,
  mode: PlaceholderNameReport['mode'],
  fixes: PlaceholderNameFix[]
): PlaceholderNameReport {
  return {
    tenant_id: tenantId,
    mode,
    matched: fixes.length,
    first_names_cleared: fixes.filter((fix) => fix.clears.includes('first_name')).length,
    last_names_cleared: fixes.filter((fix) => fix.clears.includes('last_name')).length,
    contact_ids: fixes.map((fix) => fix.id),
  }
}

/** One tenant, one transaction: read-only for a dry run, all rows or none for apply. */
export async function repairPlaceholderNames(
  db: Kysely<Database>,
  tenantId: string,
  mode: PlaceholderNameReport['mode']
): Promise<PlaceholderNameReport> {
  return runWithDatabaseTenantContext(
    { tenantId, tenantRole: 'admin', isPlatformAdmin: false },
    () =>
      mode === 'dry_run'
        ? db
            .transaction()
            .setAccessMode('read only')
            .execute(async (trx) => {
              const readOnly = await sql<{ read_only: string }>`
              SELECT current_setting('transaction_read_only') AS read_only
            `.execute(trx)
              const fixes = await candidates(trx, tenantId, false)
              return {
                ...report(tenantId, 'dry_run', fixes),
                read_only_verified: readOnly.rows[0]?.read_only === 'on',
              }
            })
        : db.transaction().execute(async (trx) => {
            const fixes = await candidates(trx, tenantId, true)
            for (const fix of fixes) {
              await sql`
              UPDATE public.contact
              SET first_name = ${fix.first_name},
                  last_name = ${fix.last_name},
                  metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
                    'name_repair', jsonb_build_object(
                      'rule', ${PLACEHOLDER_NAME_RULE}::text,
                      'previous_first_name', first_name,
                      'previous_last_name', last_name,
                      'repaired_at', clock_timestamp()
                    )
                  ),
                  updated_at = clock_timestamp()
              WHERE tenant_id = ${tenantId}::uuid AND id = ${fix.id}::uuid
            `.execute(trx)
            }
            return report(tenantId, 'apply', fixes)
          })
  )
}

/** Every tenant id, read under platform context in a read-only transaction. */
export async function allTenantIds(db: Kysely<Database>): Promise<string[]> {
  return runWithDatabaseTenantContext({ isPlatformAdmin: true, tenantRole: 'admin' }, () =>
    db
      .transaction()
      .setAccessMode('read only')
      .execute(async (trx) =>
        (await sql<{ id: string }>`SELECT id FROM public.tenant ORDER BY id`.execute(trx)).rows.map(
          (row) => row.id
        )
      )
  )
}
