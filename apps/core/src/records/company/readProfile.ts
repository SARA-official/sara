// The current addresses, phones and e-mail addresses of a company, in the words they are written with.
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { storedEmails } from './emails'

export interface StoredAddress {
  id: string; value_raw: string; line_1: string | null; line_2: string | null; postal_code: string | null
  locality: string | null; region: string | null; country_code: string | null; label: string | null; primary: boolean
}
export interface StoredPhone { id: string; value_raw: string; value_norm: string; label: string | null; primary: boolean; verified: boolean | null }

export async function readAddresses(db: Kysely<Database>, tenantId: string, companyId: string): Promise<StoredAddress[]> {
  return (await sql<StoredAddress>`
    SELECT id, value_raw, line_1, line_2, postal_code, locality, region, country_code, label, is_primary AS primary
    FROM public.company_postal_address
    WHERE tenant_id = ${tenantId}::uuid AND company_id = ${companyId}::uuid AND valid_to IS NULL
    ORDER BY is_primary DESC, created_at, id
  `.execute(db)).rows
}

export async function readPhones(db: Kysely<Database>, tenantId: string, companyId: string): Promise<StoredPhone[]> {
  return (await sql<StoredPhone>`
    SELECT l.id, l.value_raw, p.value_norm, l.label, l.is_primary AS primary, l.verified
    FROM public.company_channel_link l
    JOIN public.contact_point p ON p.id = l.contact_point_id AND p.tenant_id = l.tenant_id
    WHERE l.tenant_id = ${tenantId}::uuid AND l.company_id = ${companyId}::uuid AND l.type = 'phone' AND l.valid_to IS NULL
    ORDER BY l.is_primary DESC, l.created_at, l.id
  `.execute(db)).rows
}

export const oneLine = (address: string) => address.replace(/\s*\n\s*/g, ', ')

/** What a read and a receipt show. `contacts` is the column company.contacts. */
export async function readCompanyProfile(db: Kysely<Database>, tenantId: string, companyId: string, contacts: unknown) {
  const addresses = await readAddresses(db, tenantId, companyId)
  const phones = await readPhones(db, tenantId, companyId)
  return {
    postal_addresses: addresses.map(row => ({ address: oneLine(row.value_raw), label: row.label, primary: row.primary })),
    phones: phones.map(row => ({ number: row.value_raw, label: row.label, primary: row.primary,
      ...(row.verified === null ? {} : { verified: row.verified }) })),
    emails: storedEmails(contacts),
  }
}
