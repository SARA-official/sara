import { z } from 'zod'
import { ContactsV2IdSchema } from './common'
import { ContactsV2DetailsSchema } from './identity'

export const ContactsV2MutationIntentSchema = z.strictObject({
  request_id: z.string().min(1),
  idempotency_key: z.string().min(1).max(200),
  expected_version: z.number().int().nonnegative(),
})
export const ContactsV2CreateSchema = z.strictObject({
  request_id: z.string().min(1),
  idempotency_key: z.string().min(1).max(200),
  first_name: z.string().min(1),
  last_name: z.string(),
  title_before: z.string().nullable().optional(),
  title_after: z.string().nullable().optional(),
  nickname: z.string().nullable().optional(),
  gender: z.enum(['male', 'female', 'non-binary', 'other', 'unknown']).nullable().optional(),
  formality: z.enum(['du', 'Sie', 'unknown']).optional(),
  preferred_language: z.enum(['de', 'en', 'fr', 'es', 'it', 'unknown']).optional(),
  email: z.string().email().nullable().optional(),
  phone: z.string().nullable().optional(),
  role: z.string().nullable().optional(),
  linkedin_url: z.string().url().nullable().optional(),
  tags: z.record(z.string(), z.array(z.string())).optional(),
  notes: z.string().nullable().optional(),
})
export const ContactsV2PatchSchema = ContactsV2MutationIntentSchema.extend({
  /** Correct a historical agent creation origin only after Core verifies its stored create receipt. */
  provenance_correction: z.strictObject({ source_run_id: ContactsV2IdSchema, source_step_id: ContactsV2IdSchema }).optional(),
  changes: z.strictObject({
    first_name: z.string().min(1).optional(),
    last_name: z.string().optional(),
    title_before: z.string().nullable().optional(),
    title_after: z.string().nullable().optional(),
    nickname: z.string().nullable().optional(),
    gender: z.enum(['male', 'female', 'non-binary', 'other', 'unknown']).nullable().optional(),
    linkedin_url: z.string().url().nullable().optional(),
    email: z.string().email().nullable().optional(),
    phone: z.string().nullable().optional(),
    role: z.string().nullable().optional(),
    tags: z.record(z.string(), z.array(z.string())).optional(),
    notes: z.string().nullable().optional(),
    preferred_language: z.enum(['de', 'en', 'fr', 'es', 'it', 'unknown']).nullable().optional(),
    formality: z.enum(['du', 'Sie', 'unknown']).nullable().optional(),
  }),
})
export const ContactsV2MutationResultSchema = z.strictObject({
  schema_version: z.literal('sara.contacts.v2'),
  request_id: z.string().min(1),
  operation_id: ContactsV2IdSchema,
  state: z.enum(['applied', 'queued', 'partially_applied', 'failed']),
  affected_entities: z.array(
    z.strictObject({
      id: ContactsV2IdSchema,
      kind: z.string().min(1),
      version: z.number().int().nonnegative().nullable(),
    })
  ),
  contact: ContactsV2DetailsSchema.nullable(),
  projection_state: z.enum(['current', 'queued', 'rebuilding']),
  job_id: ContactsV2IdSchema.nullable(),
})
export const ContactsV2ErrorSchema = z.strictObject({
  error: z.strictObject({
    code: z.enum([
      'INVALID_QUERY',
      'AUTH_REQUIRED',
      'FORBIDDEN',
      'NOT_FOUND',
      'VERSION_CONFLICT',
      'IDEMPOTENCY_CONFLICT',
      'READ_SNAPSHOT_CHANGED',
      'RESTORE_EXPIRED',
      'CAPABILITY_UNAVAILABLE',
      /** The contact is in the trash: it is read-only until restored. */
      'CONTACT_IN_TRASH',
      /** The address belonged to a contact that was deleted for good; recreating needs a confirmation. */
      'ADDRESS_SUPPRESSED',
    ]),
    message: z.string().min(1),
    request_id: z.string().min(1),
  }),
})

// Relationship writes (companies, hats, legacy projects, person relations) are mutations too.
export * from './relations'
