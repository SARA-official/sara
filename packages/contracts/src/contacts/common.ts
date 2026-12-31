import { z } from 'zod'

export const CONTACTS_V2_SCHEMA_VERSION = 'sara.contacts.v2' as const
export const ContactsV2IdSchema = z.string().uuid()
export const ContactsV2TimeSchema = z.string().datetime({ offset: true })

export const ContactsV2AvailabilitySchema = z.strictObject({
  state: z.enum(['planned', 'implementing', 'ready', 'degraded', 'disabled', 'forbidden']),
  reason_code: z.string().min(1).nullable(),
  binding_wave: z.string().nullable(),
})
/** One mailbox's share of the mail window; `since` is its earliest stored message. */
export const ContactsV2MailAccountCoverageSchema = z.strictObject({
  account_id: ContactsV2IdSchema,
  provider: z.string().min(1),
  quality: z.enum(['complete_since', 'partial', 'unknown']),
  since: ContactsV2TimeSchema.nullable(),
  last_sync_at: ContactsV2TimeSchema.nullable(),
})

/**
 * How complete the principal's mail is, as a period (decision D2). No mailbox is ever "fully
 * synced" — `integration_account.last_full_sync_at` is never written — so a mail number states
 * what it covers: `complete_since` means everything from `since` on is present, for as long as
 * the mailboxes keep syncing. With several mailboxes `since` is the latest of their starts, so
 * the statement holds for every one of them. **Every number derived from this coverage is shown
 * with `since` next to it**, never with the window hidden in a tooltip.
 */
export const ContactsV2MailCoverageSchema = z
  .strictObject({
    quality: z.enum(['complete_since', 'partial', 'unknown']),
    since: ContactsV2TimeSchema.nullable(),
    reason_code: z.string().min(1).nullable(),
    accounts: z.array(ContactsV2MailAccountCoverageSchema),
  })
  .superRefine((value, ctx) => {
    if (value.quality === 'complete_since' && value.since === null)
      ctx.addIssue({ code: 'custom', message: 'A complete mail window needs its start' })
    if (value.quality !== 'complete_since' && value.since !== null)
      ctx.addIssue({ code: 'custom', message: 'Only a complete mail window states a start' })
  })

export const ContactsV2CoverageSchema = z
  .strictObject({
    quality: z.enum(['complete', 'partial', 'unknown']),
    reason_codes: z.array(z.string().min(1)),
    sources: z.array(
      z.strictObject({
        source: z.string().min(1),
        quality: z.enum(['complete', 'partial', 'unknown']),
      })
    ),
    from: ContactsV2TimeSchema.nullable(),
    to: ContactsV2TimeSchema.nullable(),
    /**
     * The mail window behind every mail-derived number of this read. Absent from reads that hold
     * no mail number and from older Core builds.
     */
    mail: ContactsV2MailCoverageSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.quality === 'complete' && value.reason_codes.includes('continuation_unavailable')) {
      ctx.addIssue({ code: 'custom', message: 'An unavailable continuation is partial coverage' })
    }
  })
export const ContactsV2FreshnessSchema = z.strictObject({
  state: z.enum(['current', 'stale', 'rebuilding']),
  generated_at: ContactsV2TimeSchema.nullable(),
  source_watermark: ContactsV2TimeSchema.nullable(),
  projection_version: z.string().nullable(),
})
export const ContactsV2ScopeSchema = z.strictObject({
  tenant_id: ContactsV2IdSchema,
  workspace_id: ContactsV2IdSchema.nullable(),
  principal_id: ContactsV2IdSchema,
  perspective: z.enum(['personal', 'team']),
  account_ids: z.array(ContactsV2IdSchema),
  permission_revision: z.string().min(1),
  applied_filters: z.record(z.string(), z.unknown()),
})
export const ContactsV2CountSchema = z.discriminatedUnion('relation', [
  z.strictObject({ value: z.number().int().nonnegative(), relation: z.literal('exact') }),
  z.strictObject({ value: z.number().int().nonnegative(), relation: z.literal('lower_bound') }),
  z.strictObject({ value: z.null(), relation: z.literal('unknown') }),
])
export const ContactsV2PageInfoSchema = z
  .strictObject({
    mode: z.enum(['page', 'cursor', 'preview']),
    page: z.number().int().positive().nullable(),
    page_size: z.number().int().positive(),
    dataset_revision: z.string().min(1),
    has_more: z.boolean(),
    next_cursor: z.string().min(1).nullable(),
    full_view_href: z.string().min(1).nullable(),
  })
  .superRefine((value, ctx) => {
    if (value.has_more && !value.next_cursor)
      ctx.addIssue({ code: 'custom', message: 'has_more needs a cursor' })
    if (value.mode === 'preview' && !value.full_view_href)
      ctx.addIssue({ code: 'custom', message: 'preview needs a full view' })
  })
export const ContactsV2CapabilitySchema = z.strictObject({
  read: z.boolean(),
  write: z.boolean(),
  manage: z.boolean(),
  reason_code: z.string().nullable(),
  binding_state: ContactsV2AvailabilitySchema.shape.state,
  action_types: z.array(z.string().min(1)),
})

const readMetadata = {
  schema_version: z.literal(CONTACTS_V2_SCHEMA_VERSION),
  request_id: z.string().min(1),
  scope: ContactsV2ScopeSchema,
  availability: ContactsV2AvailabilitySchema,
  coverage: ContactsV2CoverageSchema,
  freshness: ContactsV2FreshnessSchema,
  server_now: ContactsV2TimeSchema,
}

/** Null means the read did not return data; an empty collection remains a concrete payload. */
export function contactsV2ReadSchema<T extends z.ZodType>(data: T) {
  const nullableData: z.ZodType<z.output<T> | null> = data.nullable()
  return z.strictObject({ ...readMetadata, data: nullableData }).superRefine((value, ctx) => {
    if (
      value.data === null &&
      value.availability.state === 'ready' &&
      value.coverage.quality === 'complete'
    ) {
      ctx.addIssue({ code: 'custom', message: 'A complete ready read needs data' })
    }
  })
}

export function contactsV2CollectionSchema<T extends z.ZodType>(item: T) {
  return z
    .strictObject({
      ...readMetadata,
      data: z
        .strictObject({
          items: z.array(item),
          page_info: ContactsV2PageInfoSchema,
          count: ContactsV2CountSchema,
          applied_filters: z.record(z.string(), z.unknown()),
          adjustments: z.array(z.string().min(1)),
        })
        .nullable(),
    })
    .superRefine((value, ctx) => {
      if (value.data === null) {
        if (value.availability.state === 'ready' && value.coverage.quality === 'complete') {
          ctx.addIssue({ code: 'custom', message: 'A complete ready collection needs data' })
        }
        return
      }
      if (value.data.page_info.has_more && value.coverage.quality === 'complete') {
        ctx.addIssue({ code: 'custom', message: 'More pages cannot be complete coverage' })
      }
      if (
        value.data.count.relation === 'exact' &&
        value.data.count.value < value.data.items.length
      ) {
        ctx.addIssue({ code: 'custom', message: 'Exact count cannot be smaller than items' })
      }
    })
}

/** Pass this exact schema to Fastify response[200] and use its inferred type in Web. */
export function contactsV2ResponseJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: 'draft-7' }) as Record<string, unknown>
}
