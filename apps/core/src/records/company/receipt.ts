// What a receipt says about a stored company, and about what a call did not store.
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { companyMasterPlanTitle } from '../../services/CompanyStructuredFields'
import { storedEmails } from './emails'
import { COMPANY_FIELD_NAMES, COMPANY_LIST_NAMES } from './fields'
import { readCompanyProfile } from './readProfile'

/** The values of the company row, as a receipt names them. */
function rowValues(row: Record<string, unknown>) {
  const { vat_id, services } = (row.metadata ?? {}) as Record<string, unknown>
  return { name: row.name, website: row.website, industry: row.industry, size: row.size, vat_id, services,
    relationship_type: row.relationship_type, organisation_kind: row.organisation_kind,
    ...(typeof row.is_active === 'boolean' ? { is_active: row.is_active } : {}) }
}

/** Everything stored about the company, so that nothing has to be read again. */
export async function storedCompany(db: Kysely<Database>, tenantId: string, row: Record<string, unknown>) {
  const profile = await readCompanyProfile(db, tenantId, String(row.id), row.contacts)
  return { state_after: { company: { ...rowValues(row), ...profile } } }
}

/** If the stored state cannot be read again, the receipt still names the row: the change is made. */
export async function createdCompany(db: Kysely<Database>, tenantId: string, row: Record<string, unknown>, payload: object): Promise<Record<string, unknown>> {
  const stored = await storedCompany(db, tenantId, row).catch(() => {
    const emails = storedEmails(row.contacts)
    return { state_after: { company: { ...rowValues(row), ...(emails.length ? { emails } : {}) } },
      ...(COMPANY_LIST_NAMES.some(name => Object.hasOwn(payload, name))
        ? { not_read_again: 'The company is stored. Its addresses and phones could not be read again: read the company to see them.' } : {}) }
  })
  return { ...stored, ...(row.master_plan_note_id ? { also_created: `the empty note "${companyMasterPlanTitle(String(row.name))}"` } : {}) }
}

/** The fields of a call that found the company already there: none of them is stored. */
export function notStored(payload: object): string[] {
  // Name and web address are what the existing company was found by.
  return COMPANY_FIELD_NAMES.filter(name => !['name', 'domain', 'website'].includes(name) && (payload as Record<string, unknown>)[name] != null)
}
