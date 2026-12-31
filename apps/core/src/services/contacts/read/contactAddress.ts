import { sql, type RawBuilder } from 'kysely'

/** Contacts whose stored channels contain one of these normalized addresses, in any letter case and in any stored form.
 * The database leaves the other contacts out. The caller still compares the values: the text can stand in a label or
 * inside a longer address. */
export function contactMayHaveAddress(alias: string, addresses: readonly string[]): RawBuilder<boolean> {
  const stored = sql`lower(${sql.ref(`${alias}.contacts`)}::text)`
  return sql<boolean>`(${sql.join(addresses.map(address =>
    sql`${stored} LIKE ${`%${JSON.stringify(address).slice(1, -1).replace(/[\\%_]/g, '\\$&')}%`}`), sql` or `)})`
}

/** One indexed lookup for either a current channel or a legacy address on a workspace contact. */
export function candidateContactIds(tenantId: string, address: string | RawBuilder<unknown>) {
  return sql<string>`
    SELECT p.id FROM public.contact p
    WHERE p.tenant_id = ${tenantId}::uuid
      AND public.contact_email_addresses_v1(p.contacts) && ARRAY[${address}]::text[]
    UNION
    SELECT link.person_id FROM public.contact_point point
    JOIN public.contact_channel_link link
      ON link.tenant_id = point.tenant_id AND link.contact_point_id = point.id
    WHERE point.tenant_id = ${tenantId}::uuid AND point.type = 'email'
      AND point.value_norm = ${address} AND link.valid_to IS NULL
  `
}

export function knownCandidateAddress(tenantId: string, alias: string) {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM (${candidateContactIds(tenantId, sql.ref(`${alias}.email_norm`))}) hits
    JOIN public.contact known ON known.id = hits.id
    WHERE known.tenant_id = ${tenantId}::uuid AND known.deleted_at IS NULL
  )`
}

/** Same transaction lock as AutoContactCreator, shared across every acceptance path. */
export function lockCandidateAddress(tenantId: string, email: string) {
  return sql`SELECT pg_advisory_xact_lock(hashtextextended(${`auto-contact:${tenantId}:email:${email.trim().toLowerCase()}`}, 0))`
}
