// Stores what stands beside the company row, inside the transaction of the write and through the services of the company page.
import { sql, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { companyProfileService } from '../../services/CompanyProfileService'
import type { CompanyService } from '../../services/CompanyService'
import { auditLogService } from '../../services/logging/AuditLogService'
import { resolveMutationContext, type RequestActorContext } from '../../services/logging/types'
import { normalizeChannel } from '../../services/contacts/channels/normalize'
import { OperationError } from '../../utils/errors'
import { allEmails, contactsWithEmails, type StoredEmail } from './emails'
import type { CompanyAddressEntry, CompanyEmailEntry, CompanyPhoneEntry, CompanyProfileChange } from './fields'
import { oneLine, readAddresses, readPhones, type StoredAddress, type StoredPhone } from './readProfile'

interface Target { trx: Transaction<Database>; tenantId: string; companyId: string }

const flat = (value: string | null | undefined) => (value ?? '').toLowerCase().replace(/[\s,]+/g, ' ').trim()

/** The one stored entry `existing` names: by the first of these comparisons that finds any. */
function one<Row>(rows: readonly Row[], existing: string, kind: string, shown: (row: Row) => string, tests: ((row: Row) => boolean)[]): Row {
  for (const test of tests) {
    const found = rows.filter(test)
    if (found.length === 1) return found[0]!
    if (found.length) break
  }
  throw new OperationError(`existing "${existing}" does not name exactly one current ${kind} of this company, so nothing was changed. ` +
    (rows.length ? `Send one of these as existing: ${rows.map(row => `"${shown(row)}"`).join('; ')}.` : `It has no ${kind}; send the entry without existing to add it.`),
  'COMPANY_ENTRY_NOT_FOUND', 404)
}

async function writeAddress({ trx, tenantId, companyId }: Target, entry: CompanyAddressEntry) {
  const rows = await readAddresses(trx, tenantId, companyId)
  const { existing, remove, primary, ...parts } = entry
  const named = existing ? one<StoredAddress>(rows, existing, 'address', row => oneLine(row.value_raw), [
    row => flat(row.value_raw) === flat(existing), row => flat(row.line_1) === flat(existing) || flat(row.label) === flat(existing),
    row => flat(row.value_raw).includes(flat(existing))])
    // The same street, code and city again is the stored one.
    : rows.find(row => (['line_1', 'line_2', 'postal_code', 'locality'] as const).every(key => flat(row[key]) === flat(parts[key])))
  if (named && remove) return companyProfileService.endAddress(tenantId, companyId, named.id, trx)
  if (named) return companyProfileService.updateAddress(tenantId, companyId, named.id, { ...parts, ...(primary ? { primary: true as const } : {}) }, trx)
  await companyProfileService.addAddress(tenantId, companyId, { ...parts, primary }, trx)
}

async function writePhone({ trx, tenantId, companyId }: Target, entry: CompanyPhoneEntry) {
  const rows = await readPhones(trx, tenantId, companyId)
  const { existing, remove, number, label, primary, verified } = entry
  const normalized = (value: string) => normalizeChannel('phone', value)
  const named = existing ? one<StoredPhone>(rows, existing, 'phone', row => row.value_raw, [
    row => row.value_norm === normalized(existing), row => flat(row.label) === flat(existing)])
    : rows.find(row => row.value_norm === normalized(number!))
  if (named && remove) return companyProfileService.endPhone(tenantId, companyId, named.id, trx)
  if (named && (!number || normalized(number) === named.value_norm)) return companyProfileService.updatePhone(tenantId, companyId, named.id,
    { label, verified, ...(primary ? { primary: true as const } : {}) }, trx)
  // The page cannot rewrite a number either: the old one is ended and the new one takes its place.
  if (named) await companyProfileService.endPhone(tenantId, companyId, named.id, trx)
  await companyProfileService.addPhone(tenantId, companyId, { value: number!, label: label === undefined ? named?.label : label,
    primary: primary ?? (named ? named.primary : undefined), verified: verified === undefined ? named?.verified : verified }, trx)
}

function changedEmails(stored: StoredEmail[], entry: CompanyEmailEntry): StoredEmail[] {
  const { existing, remove, address, label, primary } = entry
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
  const named = existing ? one(stored, existing, 'e-mail address', row => row.address, [
    row => same(row.address, existing), row => flat(row.label) === flat(existing)])
    : stored.find(row => same(row.address, address!))
  if (named && remove) return stored.filter(row => row !== named)
  const next: StoredEmail = { address: address ?? named!.address, label: label === undefined ? named?.label ?? null : label,
    primary: primary ?? named?.primary ?? !stored.some(row => row.primary) }
  const list = named ? stored.map(row => row === named ? next : row) : [...stored, next]
  return next.primary ? list.map(row => row === next ? row : { ...row, primary: false }) : list
}

async function writeEmails({ trx, tenantId, companyId }: Target, entries: readonly CompanyEmailEntry[], actor?: RequestActorContext) {
  const before = (await sql<{ contacts: unknown }>`SELECT contacts FROM public.company
    WHERE tenant_id = ${tenantId}::uuid AND id = ${companyId}::uuid AND deleted_at IS NULL FOR UPDATE`.execute(trx)).rows[0]!.contacts
  const after = contactsWithEmails(before, entries.reduce(changedEmails, allEmails(before)))
  await sql`UPDATE public.company SET contacts = ${JSON.stringify(after)}::jsonb, updated_at = clock_timestamp()
    WHERE tenant_id = ${tenantId}::uuid AND id = ${companyId}::uuid`.execute(trx)
  await auditLogService.logMutation(trx, resolveMutationContext(tenantId, actor), {
    action: 'update', entityType: 'company', entityId: companyId,
    revisions: [{ tableName: 'company', recordPk: companyId, op: 'U', before: { contacts: before as object }, after: { contacts: after } }],
  })
}

export async function writeCompanyProfile(target: Target, profile: CompanyProfileChange, actor: RequestActorContext | undefined, companies: CompanyService): Promise<void> {
  const { trx, tenantId, companyId } = target
  const { relationship_type, organisation_kind, is_active, postal_addresses, phones, emails } = profile
  if (relationship_type !== undefined || organisation_kind !== undefined) await companies.setClassification(companyId, tenantId,
    { ...(relationship_type !== undefined ? { relationship_type } : {}), ...(organisation_kind !== undefined ? { organisation_kind } : {}) },
    undefined, actor!, undefined, trx)
  if (is_active !== undefined) await companies.setActive(companyId, tenantId, is_active, actor, trx)
  for (const entry of postal_addresses ?? []) await writeAddress(target, entry)
  for (const entry of phones ?? []) await writePhone(target, entry)
  if (emails?.length) await writeEmails(target, emails, actor)
}
