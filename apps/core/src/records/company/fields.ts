// Every field of a company that SARA writes, defined once: its form, what the model reads about it and where it is stored.
import { z } from 'zod'
import { addressEntry, emailEntry, phoneEntry, type AddressEntry, type ChannelEntry, type EmailEntry, type PhoneEntry } from '../entries'

export const COMPANY_SIZES = ['1-10', '11-50', '51-200', '201-500', '501-1000', '1000+'] as const
export const COMPANY_RELATIONSHIP_TYPES = ['customer', 'supplier', 'partner', 'private', 'unclear'] as const
export const COMPANY_ORGANISATION_KINDS = ['company', 'association', 'political_party', 'public_authority', 'foundation', 'other'] as const

const line = (max: number) => z.string().trim().max(max).nullable().optional()

export const companyAddressEntry = addressEntry
export const companyPhoneEntry = phoneEntry
// The company page keeps no verification of an e-mail address.
export const companyEmailEntry = emailEntry.refine(entry => (entry as ChannelEntry).verified === undefined, { path: ['verified'], message: 'an e-mail address of a company has no verified' })

export type CompanyAddressEntry = AddressEntry
export type CompanyPhoneEntry = PhoneEntry
export type CompanyEmailEntry = EmailEntry

/** `record` is a column or a metadata value of the company row, every other store is written beside the row. */
type Store = 'record' | 'classification' | 'active' | 'addresses' | 'phones' | 'emails'
const field = <Form extends z.ZodType>(store: Store, form: Form, help: string) => ({ store, form, help })

/** In the order the model reads them. */
export const COMPANY_FIELDS = {
  name: field('record', z.string().trim().min(1).max(180), 'the name of the company'),
  website: field('record', z.string().max(2_048).nullable().optional(), 'e.g. "https://musterwerk.example"'),
  domain: field('record', z.string().max(255).nullable().optional(), 'only instead of website, e.g. "musterwerk.example"'),
  industry: field('record', z.string().trim().max(180).nullable().optional(), 'free text, e.g. "Joinery"'),
  size: field('record', z.enum(COMPANY_SIZES).nullable().optional(),
    `number of employees, one of ${COMPANY_SIZES.join(', ')}; a one-person business is 1-10`),
  vat_id: field('record', z.string().trim().min(1).max(40).nullable().optional(), 'VAT number, e.g. "DE123456789"'),
  services: field('record', z.array(z.string().trim().min(1).max(300)).max(100).optional(),
    'what the company offers, e.g. ["Proofreading", "Translation"]; the list sent replaces the stored one'),
  relationship_type: field('classification', z.enum(COMPANY_RELATIONSHIP_TYPES).nullable().optional(),
    `what the company is to the user: ${COMPANY_RELATIONSHIP_TYPES.join('|')}`),
  organisation_kind: field('classification', z.enum(COMPANY_ORGANISATION_KINDS).nullable().optional(), COMPANY_ORGANISATION_KINDS.join('|')),
  is_active: field('active', z.boolean().optional(), 'false takes it out of the list of active companies, true brings it back'),
  postal_addresses: field('addresses', z.array(companyAddressEntry).min(1).optional(),
    '[{line_1: "Musterweg 1", postal_code: "1010", locality: "Wien", country_code?: "AT", line_2?, region?, label?: "Office", primary?}]; line_1 or locality is needed, country_code is AT unless given'),
  phones: field('phones', z.array(companyPhoneEntry).min(1).optional(), '[{number: "+43 1 5550100", label?: "Fax", primary?, verified?}]'),
  emails: field('emails', z.array(companyEmailEntry).min(1).optional(), '[{address: "office@musterwerk.example", label?, primary?}]'),
}

export type CompanyFieldName = keyof typeof COMPANY_FIELDS
export const COMPANY_FIELD_NAMES = Object.keys(COMPANY_FIELDS) as CompanyFieldName[]
/** What is not a value of the company row. The writer stores it with the row, in the same transaction. */
export const COMPANY_PROFILE_NAMES = COMPANY_FIELD_NAMES.filter(name => COMPANY_FIELDS[name].store !== 'record')
export const COMPANY_LIST_NAMES = COMPANY_FIELD_NAMES.filter(name => ['addresses', 'phones', 'emails'].includes(COMPANY_FIELDS[name].store))

export const companyProfileSchema = z.object({
  relationship_type: COMPANY_FIELDS.relationship_type.form,
  organisation_kind: COMPANY_FIELDS.organisation_kind.form,
  is_active: COMPANY_FIELDS.is_active.form,
  postal_addresses: COMPANY_FIELDS.postal_addresses.form,
  phones: COMPANY_FIELDS.phones.form,
  emails: COMPANY_FIELDS.emails.form,
}).strict()
export type CompanyProfileChange = z.infer<typeof companyProfileSchema>

/** The part of a write that stands beside the company row, or nothing. */
export function companyProfileOf(payload: object): CompanyProfileChange | undefined {
  const given = Object.entries(payload).filter(([name, value]) => (COMPANY_PROFILE_NAMES as string[]).includes(name) && value !== undefined)
  return given.length ? Object.fromEntries(given) as CompanyProfileChange : undefined
}
