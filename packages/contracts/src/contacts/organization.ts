import { z } from 'zod'
import { ContactsV2IdSchema } from './common'
import { ContactsV2ListQuerySchema } from './list'

export const ContactsV2ColorKeySchema = z.enum([
  'slate',
  'blue',
  'cyan',
  'green',
  'amber',
  'orange',
  'red',
  'purple',
  'pink',
])
export const ContactsV2LabelCreateSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  color_key: ContactsV2ColorKeySchema,
  sort_order: z.number().int().nonnegative().default(0),
})
export const ContactsV2LabelUpdateSchema = z.strictObject({
  expected_version: z.number().int().positive(),
  name: ContactsV2LabelCreateSchema.shape.name.optional(),
  color_key: ContactsV2ColorKeySchema.optional(),
  sort_order: z.number().int().nonnegative().optional(),
  archived: z.boolean().optional(),
})
/**
 * The whole catalogue in its new order, each label with the version the editor saw. Core applies
 * it in one transaction or not at all: a changed version or a label added or removed elsewhere is
 * a 409 and nothing moves.
 */
export const ContactsV2LabelReorderSchema = z
  .strictObject({
    items: z
      .array(
        z.strictObject({
          id: ContactsV2IdSchema,
          expected_version: z.number().int().positive(),
        })
      )
      .min(1)
      .max(500),
  })
  .refine(
    (value) => new Set(value.items.map((item) => item.id)).size === value.items.length,
    'items must not repeat a label'
  )
export const ContactsV2ViewPreferenceSchema = z
  .strictObject({
    quiet_after_days: z.number().int().min(14).max(365),
    view_mode: z.enum(['list', 'grid']),
    column_set: z
      .array(z.enum(['name', 'company', 'last_contact', 'primary_channel', 'waiting', 'labels']))
      .min(1)
      .max(6),
    /**
     * The four list defaults are `null` when not chosen: the list then uses its own default
     * (name order, favourites first then A–Z, 100 rows, side panel open). Choosing one needs the
     * vocabulary migration; before it Core answers 409 `schema_pending` for a non-null value.
     */
    sort_key: z
      .enum(['name', 'last_name', 'updated', 'last_contact', 'company', 'volume'])
      .nullable(),
    group_key: z.enum(['none', 'alphabetical', 'activity_age', 'company', 'favourites']).nullable(),
    page_size: z.union([z.literal(25), z.literal(50), z.literal(100)]).nullable(),
    rail_state: z.enum(['expanded', 'collapsed']).nullable(),
    record_version: z.number().int().nonnegative(),
  })
  .refine(
    (value) => new Set(value.column_set).size === value.column_set.length,
    'column_set must not contain duplicates'
  )
/** The stored preferences as read back; `choices` says whether the list defaults can be saved. */
export const ContactsV2ViewPreferenceReadSchema = z.object({
  quiet_after_days: z.number().int().min(14).max(365),
  view_mode: z.enum(['list', 'grid']),
  column_set: z.array(z.string()),
  sort_key: z
    .enum(['name', 'last_name', 'updated', 'last_contact', 'company', 'volume'])
    .nullable(),
  group_key: z.enum(['none', 'alphabetical', 'activity_age', 'company', 'favourites']).nullable(),
  page_size: z.union([z.literal(25), z.literal(50), z.literal(100)]).nullable(),
  rail_state: z.enum(['expanded', 'collapsed']).nullable(),
  record_version: z.number().int().nonnegative(),
  choices: z.enum(['ready', 'schema_pending']).optional(),
})
export const ContactsV2FavouriteWriteSchema = z.strictObject({
  is_favourite: z.boolean(),
  expected_version: z.number().int().nonnegative(),
})
export const ContactsV2SelectionCreateSchema = z
  .strictObject({
    request_key: z.string().min(1).max(128),
    mode: z.enum(['current_page', 'entire_query']),
    query: ContactsV2ListQuerySchema,
    contact_ids: z.array(ContactsV2IdSchema).min(1).max(100).optional(),
  })
  .superRefine((value, ctx) => {
    if ((value.mode === 'current_page') !== (value.contact_ids !== undefined))
      ctx.addIssue({ code: 'custom', message: 'current_page requires contact_ids only' })
  })
export const ContactsV2BulkOperationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('label_add'), label_id: ContactsV2IdSchema }),
  z.strictObject({ kind: z.literal('label_remove'), label_id: ContactsV2IdSchema }),
  z.strictObject({ kind: z.literal('favourite_set'), value: z.boolean() }),
  /** Needs migration M1; until then Core answers `schema_pending` and creates no job. */
  z.strictObject({ kind: z.literal('trash') }),
  z.strictObject({ kind: z.literal('restore') }),
])
export const ContactsV2BulkOperationKindSchema = z.enum([
  'label_add',
  'label_remove',
  'favourite_set',
  'trash',
  'restore',
])
/**
 * Per target, what the job did: `applied` changed it, `unchanged` found it already so,
 * `forbidden` refused it (role, archived label, passed restore deadline), `missing` found it gone,
 * in the trash or merged away, `failed` could not complete. `reason_code` says which.
 */
export const ContactsV2BulkOutcomeKindSchema = z.enum([
  'applied',
  'unchanged',
  'forbidden',
  'missing',
  'failed',
])
export const ContactsV2BulkOutcomeSchema = z.object({
  contact_id: ContactsV2IdSchema,
  outcome: ContactsV2BulkOutcomeKindSchema,
  reason_code: z.string().min(1).nullable(),
  /** Null once the contact no longer exists (purged); never a guessed name. */
  display_name: z.string().min(1).nullable().optional(),
})
export const ContactsV2BulkJobSchema = z.object({
  id: ContactsV2IdSchema,
  status: z.enum(['pending', 'running', 'complete']),
  operation: ContactsV2BulkOperationKindSchema,
  target_count: z.number().int().nonnegative(),
  completed_count: z.number().int().nonnegative(),
  /** Exact totals over every recorded outcome, not only the returned page. */
  outcome_counts: z
    .strictObject({
      applied: z.number().int().nonnegative(),
      unchanged: z.number().int().nonnegative(),
      forbidden: z.number().int().nonnegative(),
      missing: z.number().int().nonnegative(),
      failed: z.number().int().nonnegative(),
    })
    .optional(),
  outcomes: z.array(ContactsV2BulkOutcomeSchema),
  outcomes_has_more: z.boolean(),
})
export const ContactsV2BulkOutcomePageSchema = z.object({
  items: z.array(ContactsV2BulkOutcomeSchema),
  /** Exact number of outcomes matching the requested kinds. */
  total: z.number().int().nonnegative(),
  has_more: z.boolean(),
  next_cursor: ContactsV2IdSchema.nullable(),
})
const ContactsV2BulkCapabilitySchema = z.object({
  available: z.boolean(),
  reason_code: z.enum(['write_not_permitted', 'schema_pending']).nullable(),
})
export const ContactsV2BulkCapabilitiesSchema = z.object({
  operations: z.object({
    label_add: ContactsV2BulkCapabilitySchema,
    label_remove: ContactsV2BulkCapabilitySchema,
    favourite_set: ContactsV2BulkCapabilitySchema,
    trash: ContactsV2BulkCapabilitySchema,
    restore: ContactsV2BulkCapabilitySchema,
  }),
  /** Whether the database objects trash and restore need exist yet (migration M1). */
  schema: z.enum(['ready', 'pending']),
})
export const ContactsV2BulkJobCreateSchema = z.strictObject({
  request_key: z.string().min(1).max(128),
  selection_token: z.string().min(1).max(1024),
  operation: ContactsV2BulkOperationSchema,
})
export const ContactsV2ExportRequestSchema = z.strictObject({
  selection_token: z.string().min(1).max(1024),
  format: z.enum(['csv', 'vcard', 'json']),
})
