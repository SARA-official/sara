import { sql, type Kysely } from 'kysely'
import { loadEmailMessageRaw } from './EmailSourceObjectStore'
import { getDatabaseTenantContext } from './DatabaseTenantContext'

export { offloadEmailMessageRaw, loadEmailMessageRaw, restoreEmailMessageRaw } from './EmailSourceObjectStore'

/** Full provider reply for the existing authorized mail row. During the stock move an absent
 * cold row still means the original hot payload; a copied SQL NULL must remain NULL. The
 * identity and tenant predicates are repeated beside the cold table's FORCE RLS policy. */
export function emailMessageRawSql(alias: string) {
  const id = sql.ref(`${alias}.id`)
  const tenant = sql.ref(`${alias}.tenant_id`)
  return sql<any>`CASE WHEN EXISTS (
    SELECT 1 FROM public.email_message_raw cold
    WHERE cold.email_message_id=${id} AND cold.tenant_id=${tenant}
  ) THEN (
    SELECT cold.raw FROM public.email_message_raw cold
    WHERE cold.email_message_id=${id} AND cold.tenant_id=${tenant}
  ) ELSE ${sql.ref(`${alias}.raw`)} END`
}

/** Hydrate an already-authorized detail row without changing its query or list projections.
 * SQL-resolved callers invoke this only for NULL raw. Direct hot-row readers also need the
 * cold JSON during the transition. A cold NULL without an object remains NULL. */
export async function hydrateEmailMessageRaw(
  db: Kysely<any>, tenantId: string, message: { id: string; raw?: any }
): Promise<void> {
  if (getDatabaseTenantContext()?.tenantId !== tenantId) {
    throw new Error('EMAIL_RAW_TENANT_DENIED')
  }
  const result = await sql<{ raw: unknown; raw_object_key: string | null }>`
    SELECT raw, raw_object_key FROM public.email_message_raw
    WHERE tenant_id=${tenantId}::uuid AND email_message_id=${message.id}::uuid
  `.execute(db)
  const cold = result.rows[0]
  if (!cold) return
  if (cold.raw !== null) message.raw = cold.raw
  else if (cold.raw_object_key !== null) message.raw = await loadEmailMessageRaw(db, tenantId, message.id)
  else message.raw = null
}
