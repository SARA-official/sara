import { z } from 'zod'
import { ContactsV2IdSchema } from './common'

/**
 * Hat-scoped sent-contact candidates, read for the Contacts review surface.
 *
 * Same rows as `GET /api/hats/:id/sent-contact-candidates` (`contact_candidate`, owned by
 * `SentContactIntelligenceService`); this read spans every hat of the tenant so the review can
 * show one queue. Deciding stays with the hat owner endpoints — nothing here writes.
 */
export const ContactsHatCandidateStatusSchema = z.enum([
  'pending',
  'accepted',
  'rejected',
  'merged',
])
export type ContactsHatCandidateStatus = z.infer<typeof ContactsHatCandidateStatusSchema>

/**
 * Where accepting would attach the candidate, resolved exactly as `acceptCandidate` resolves it:
 * the suggested contact when the candidate names one, otherwise a contact whose primary address
 * is this one. `trash` means Core refuses the acceptance until that contact is restored.
 */
export const ContactsHatCandidateContactSchema = z.strictObject({
  id: ContactsV2IdSchema,
  display_name: z.string().nullable(),
  state: z.enum(['active', 'trash']),
  /** `suggested`: the candidate names it. `address`: it carries this address today. */
  matched_by: z.enum(['suggested', 'address']),
})

/** The stored name parse, present once Core has judged the name (a `needs_review` acceptance). */
export const ContactsHatCandidateNameSchema = z.strictObject({
  title_before: z.string().nullable(),
  first_name: z.string().nullable(),
  last_name: z.string().nullable(),
  title_after: z.string().nullable(),
  requires_review: z.boolean().nullable(),
})

export const ContactsHatCandidateSchema = z.strictObject({
  id: ContactsV2IdSchema,
  hat_id: ContactsV2IdSchema,
  hat_name: z.string().nullable(),
  email: z.string().min(1),
  display_name: z.string().nullable(),
  company_name: z.string().nullable(),
  outbound_count: z.number().int().nonnegative(),
  inbound_count: z.number().int().nonnegative(),
  status: ContactsHatCandidateStatusSchema,
  updated_at: z.string(),
  /** True when the candidate came from the reader's own sent mail. */
  own_mailbox: z.boolean(),
  contact: ContactsHatCandidateContactSchema.nullable(),
  name_parse: ContactsHatCandidateNameSchema.nullable(),
})
export type ContactsHatCandidate = z.infer<typeof ContactsHatCandidateSchema>

export const ContactsHatCandidatePageSchema = z.strictObject({
  items: z.array(ContactsHatCandidateSchema),
  /** Exact number of candidates matching the filter, not only this page. */
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  page_size: z.number().int().positive(),
  /** Exact per-status totals for the tenant, independent of the search term and page. */
  status_counts: z.record(ContactsHatCandidateStatusSchema, z.number().int().nonnegative()),
  /** Every hat that has candidates, with its exact open count. */
  hats: z.array(
    z.strictObject({
      id: ContactsV2IdSchema,
      name: z.string().nullable(),
      pending: z.number().int().nonnegative(),
    })
  ),
})
export type ContactsHatCandidatePage = z.infer<typeof ContactsHatCandidatePageSchema>
