import { z } from 'zod'
import {
  ContactsV2CapabilitySchema,
  ContactsV2IdSchema,
  ContactsV2TimeSchema,
  contactsV2ReadSchema,
} from './common'
import { ContactsV2WaitingSchema } from './communication'
import { ContactsV2LabelSchema } from './labels'
import { ContactsV2LifecycleSchema } from './lifecycle'

export const ContactsV2ChannelSchema = z.strictObject({
  id: ContactsV2IdSchema,
  type: z.enum(['email', 'phone', 'url']),
  value: z.string().min(1),
  normalized_value: z.string().min(1),
  label: z.string().nullable(),
  primary: z.boolean(),
  source: z.string().min(1),
  verified: z.boolean().nullable(),
  ambiguous: z.boolean(),
})
/** Safe source summary only; raw provider payloads and credentials stay in Core. */
export const ContactsV2IdentitySourceSchema = z.strictObject({
  kind: z.enum(['manual', 'import', 'provider']),
  label: z.string().min(1),
})
/**
 * How the record came about, only from recorded facts. `complete` = its creation is recorded;
 * `unknown` = nothing records it (older records), never a plausible guess.
 */
export const ContactsV2OriginEntrySchema = z.strictObject({
  code: z.enum([
    'sent_mail_candidate',
    'chat_question',
    'research',
    'document',
    'mail_candidate',
    'file_import',
    'provider_import',
    'linkedin',
    'manual',
    'other',
    'merge',
    'picture_mail',
    'picture_file',
    'picture_web_search',
    'picture_upload',
    'provider_link',
  ]),
  at: ContactsV2TimeSchema.nullable(),
  facts: z.record(z.string(), z.union([z.string(), z.number(), z.null()])),
})
export const ContactsV2OriginSchema = z.strictObject({
  quality: z.enum(['complete', 'unknown']),
  entries: z.array(ContactsV2OriginEntrySchema),
})
export const ContactsV2DetailsSchema = z.strictObject({
  id: ContactsV2IdSchema,
  record_kind: z.literal('contact'),
  is_active: z.boolean().optional(),
  record_version: z.number().int().nonnegative(),
  first_name: z.string(),
  last_name: z.string(),
  display_name: z.string().min(1),
  title_before: z.string().nullable(),
  title_after: z.string().nullable(),
  nickname: z.string().nullable(),
  gender: z.enum(['male', 'female', 'non-binary', 'other', 'unknown']).nullable().optional(),
  avatar_url: z.string().nullable().optional(),
  linkedin_url: z.string().nullable().optional(),
  role: z.string().nullable().optional(),
  /** Current company, primary first: the same one the contacts list shows. */
  primary_company: z
    .strictObject({ id: ContactsV2IdSchema, name: z.string(), role_title: z.string().nullable() })
    .nullable()
    .optional(),
  notes: z.string().nullable(),
  preferred_language: z.string().nullable(),
  formality: z.enum(['du', 'Sie', 'unknown']).nullable(),
  channels: z.array(ContactsV2ChannelSchema),
  postal_addresses: z.array(z.string().min(1)).optional(),
  sources: z.array(ContactsV2IdentitySourceSchema).optional(),
  origin: ContactsV2OriginSchema.optional(),
  /**
   * Channel coverage: `complete` = every value of the legacy record is in the canonical channel
   * rows and no source is hidden from this principal; `partial` = not yet (backfill pending or a
   * source hidden); `unknown` = the canonical rows were not read.
   */
  source_quality: z.enum(['complete', 'partial', 'unknown']).optional(),
  /**
   * Present only when this contact was merged into another: the contact its redirect chain ends
   * at (`state` says whether that one is active, in the trash, or gone), and when the merge
   * happened. This record is then history and read-only; open the surviving contact instead.
   */
  merged_into: z
    .strictObject({
      id: ContactsV2IdSchema,
      merged_at: ContactsV2TimeSchema,
      state: z.enum(['active', 'trash', 'missing']),
    })
    .optional(),
  labels: z.array(ContactsV2LabelSchema),
  tags: z.record(z.string(), z.array(z.string())),
  relationship_summaries: z.array(
    z.strictObject({ kind: z.string().min(1), count: z.number().int().nonnegative() })
  ),
  waiting: ContactsV2WaitingSchema,
  lifecycle: ContactsV2LifecycleSchema,
  capability: ContactsV2CapabilitySchema,
  created_at: ContactsV2TimeSchema,
  updated_at: ContactsV2TimeSchema,
})
export const ContactsV2DetailsResponseSchema = contactsV2ReadSchema(ContactsV2DetailsSchema)
