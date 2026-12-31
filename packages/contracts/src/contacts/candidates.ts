import { z } from 'zod'
import { ContactsV2CountSchema, ContactsV2IdSchema, contactsV2CollectionSchema } from './common'

/** An unmatched address is a candidate, never a ContactDetails record. */
export const ContactsV2CandidateSchema = z.strictObject({
  record_kind: z.literal('unmatched_address'),
  address_ref: z.string().min(1),
  address: z.string().email(),
  display_name: z.string().nullable(),
  status: z.enum(['pending', 'linked', 'classified', 'ignored']),
  evidence_count: ContactsV2CountSchema,
  version: z.number().int().nonnegative(),
})
export const ContactsV2CandidateResponseSchema =
  contactsV2CollectionSchema(ContactsV2CandidateSchema)
export const ContactsV2CandidateDecisionSchema = z.strictObject({
  request_id: z.string().min(1),
  expected_version: z.number().int().nonnegative(),
  decision: z.enum(['create', 'link', 'classify', 'ignore', 'reopen']),
  contact_id: ContactsV2IdSchema.nullable(),
})
