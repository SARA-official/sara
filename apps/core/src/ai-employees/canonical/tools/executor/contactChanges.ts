// What a change to a contact has changed, for its receipt: every field whose stored value is another one than before,
// with both values. The state is read before and after the writer, so the receipt names what is stored, never what was
// sent, and also what the writer set beside it, such as the main company.
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../../config/database'
import { contactChannelTexts } from '../../../../services/contacts/read/contactChannelTexts'
import { extractContactAddresses } from '../../../../services/retrieval/contactAddresses'
import { normalizeLegacyToolName } from '../legacy-tool-names'
import type { CanonicalAgentExecutorInput } from './shared'
import type { ChangedField } from './writeVersions'

type Row = Record<string, unknown>
export interface ContactState { id: string; name: string; fields: Row }
const WRITERS = new Set(['crm_contact_update', 'crm_contact_enrich_from_mail'])
const FIELDS = ['title_before', 'first_name', 'last_name', 'title_after', 'nickname', 'gender', 'formality', 'preferred_language', 'linkedin_url', 'notes', 'business_relationship', 'is_active'] as const
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

async function stateOf(db: Kysely<Database>, tenantId: string, id: string): Promise<ContactState | undefined> {
  const { rows: [found] } = await sql<{ contact: Row; companies: { name: string; role: string | null; department: string | null; primary: boolean }[] }>`
    SELECT to_jsonb(p) AS contact, COALESCE((SELECT jsonb_agg(jsonb_build_object('name', c.name, 'role', link.role_title,
        'department', link.department, 'primary', COALESCE(link.is_primary, false)) ORDER BY link.is_primary DESC NULLS LAST, link.created_at, c.id)
      FROM public.contact_company link JOIN public.company c ON c.id = link.company_id AND c.tenant_id = link.tenant_id
      WHERE link.tenant_id = p.tenant_id AND link.contact_id = p.id AND link.is_current), '[]'::jsonb) AS companies
    FROM public.contact p WHERE p.tenant_id = ${tenantId}::uuid AND p.id = ${id}::uuid AND p.deleted_at IS NULL`.execute(db)
  if (!found) return
  const { phones, websites, postal_addresses } = contactChannelTexts(found.contact.contacts)
  return { id, name: [found.contact.first_name, found.contact.last_name].filter(Boolean).join(' '), fields: {
    ...Object.fromEntries(FIELDS.map(field => [field, found.contact[field] ?? null])),
    emails: extractContactAddresses(found.contact.contacts).join(', '), phones: phones.join(', '), websites: websites.join(', '), postal_addresses: postal_addresses.join('; '),
    companies: found.companies.map(({ name, role, department, primary }) => {
      const about = [role && 'role ' + role, department && 'department ' + department, primary && 'main company'].filter(Boolean).join(', ')
      return name + (about ? ` (${about})` : '')
    }).join('; ') } }
}

/** Undefined for every other action, and for a contact that is not there. */
export async function contactBeforeChange(input: CanonicalAgentExecutorInput, db: Kysely<Database>): Promise<ContactState | undefined> {
  const id = (input.payload as Row | null)?.contact_id
  if (!WRITERS.has(normalizeLegacyToolName(String(input.toolName))) || typeof id !== 'string' || !UUID.test(id)) return
  // The change goes on without it. The receipt then says less.
  return stateOf(db, input.tenantId, id).catch(() => undefined)
}

export async function withContactChanges(input: CanonicalAgentExecutorInput, db: Kysely<Database>, result: string, before: ContactState): Promise<string> {
  try {
    const receipt = JSON.parse(result) as Row
    // A refusal, and an action that stopped halfway, keep their own words.
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || receipt.error_code || receipt.contact_id !== before.id && receipt.contactId !== before.id) return result
    const after = await stateOf(db, input.tenantId, before.id)
    if (!after) return result
    const changed_fields = Object.entries(after.fields).flatMap(([field, to]): ChangedField[] =>
      (before.fields[field] ?? '') === (to ?? '') ? [] : [{ record: after.name, field, from: before.fields[field] ?? null, to: to ?? null }])
    return JSON.stringify({ ...receipt, changed_fields })
  } catch { return result } // The change is made. What cannot be read again only leaves the receipt.
}
