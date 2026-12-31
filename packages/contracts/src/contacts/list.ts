import { z } from 'zod'
import {
  ContactsV2CoverageSchema,
  ContactsV2CountSchema,
  ContactsV2FreshnessSchema,
  ContactsV2IdSchema,
  ContactsV2MailCoverageSchema,
  ContactsV2PageInfoSchema,
  ContactsV2ScopeSchema,
  ContactsV2TimeSchema,
  contactsV2CollectionSchema,
} from './common'
import { ContactsV2WaitingSchema } from './communication'

/** `favourites` is the default list structure: the principal's favourites first, then A–Z. */
export const ContactsV2GroupSchema = z.enum([
  'none',
  'alphabetical',
  'activity_age',
  'company',
  'favourites',
])
export const ContactsV2SortSchema = z.enum([
  'name',
  'last_name',
  'updated',
  'last_contact',
  'company',
  'volume',
])
/** `group` is a maintained contact group (F-3/M6); it is served only once M6 is applied. */
export const ContactsV2FacetKeySchema = z.enum([
  'company',
  'initiative',
  'hat',
  'label',
  'tag',
  'group',
])

export const ContactsV2ListQuerySchema = z.strictObject({
  activity: z.enum(['active', 'inactive', 'all']).optional(),
  record_domain: z.enum(['active', 'trash', 'unmatched', 'duplicates']).default('active'),
  search: z.string().trim().optional(),
  view: z.string().min(1).optional(),
  group: ContactsV2GroupSchema.default('none'),
  company_ids: z.array(ContactsV2IdSchema).optional(),
  initiative_ids: z.array(ContactsV2IdSchema).optional(),
  hat_ids: z.array(ContactsV2IdSchema).optional(),
  label_ids: z.array(ContactsV2IdSchema).optional(),
  /** Maintained contact groups (F-3/M6); refused with a named reason until M6 is applied. */
  group_ids: z.array(ContactsV2IdSchema).optional(),
  tags: z.array(z.string().min(1)).optional(),
  /** `unknown` also matches a contact with no recorded formality. */
  formality: z.enum(['du', 'Sie', 'unknown']).optional(),
  /** Contacts with a recorded `introduced_by` relation to this contact (the legacy filter). */
  introduced_by: ContactsV2IdSchema.optional(),
  sort: ContactsV2SortSchema.default('name'),
  order: z.enum(['asc', 'desc']).default('asc'),
  page: z.number().int().positive().default(1),
  page_size: z.union([z.literal(25), z.literal(50), z.literal(100)]).default(25),
  cursor: z.string().min(1).optional(),
  mail_metrics: z.literal('deferred').optional(),
})

export function contactsListQueryDefersMail(
  query: Pick<
    z.input<typeof ContactsV2ListQuerySchema>,
    'mail_metrics' | 'cursor' | 'record_domain' | 'view' | 'sort' | 'group'
  >
): boolean {
  const { mail_metrics, cursor, record_domain, view, sort, group } = query
  return (
    mail_metrics === 'deferred' &&
    cursor === undefined &&
    record_domain === 'active' &&
    (view === undefined ||
      ['all', 'favourites', 'label', 'waiting_on_us', 'waiting_on_them', 'open_work'].includes(view)) &&
    (sort === 'name' || sort === 'last_name' || sort === 'updated' || sort === 'company') &&
    (group === 'none' || group === 'alphabetical' || group === 'company' || group === 'favourites')
  )
}

export const ContactsV2FacetQuerySchema = z.strictObject({
  activity: z.enum(['active', 'inactive', 'all']).optional(),
  facet: ContactsV2FacetKeySchema,
  search: z.string().trim().optional(),
  /** Only these values (their filter keys), e.g. to name the chips of a reloaded filter URL. */
  keys: z.array(z.string().min(1).max(200)).min(1).max(30).optional(),
  page: z.number().int().positive().default(1),
  page_size: z.union([z.literal(25), z.literal(50), z.literal(100)]).default(25),
  cursor: z.string().min(1).optional(),
})
/**
 * The relationship sentence is Core's judgement, not the browser's: Web renders the phrase code
 * and never derives it from the counts. `volume_bps` is this contact's message total against the
 * busiest contact in the same filtered set, so the bar means the same thing on every page.
 */
export const ContactsV2RelationshipSchema = z.strictObject({
  phrase: z.enum([
    'no_exchange',
    'never_answered',
    'no_reply',
    'writes_far_more',
    'writes_more',
    'even',
    'you_write_more',
    'you_write_far_more',
  ]),
  tone: z.enum(['plain', 'warn', 'quiet']),
  volume_bps: z.number().int().min(0).max(10_000).nullable(),
})

/** Scale a contact's volume using the busiest contact in the same filtered set. */
export function contactsV2ListVolumeBps(total: number | null, busiest: number | null): number | null {
  if (total === null || busiest === null || busiest <= 0) return null
  return Math.max(0, Math.min(10_000, Math.round((total * 10_000) / busiest)))
}
/** Open work that names this contact. `unknown` is not "no open work". */
export const ContactsV2OpenWorkSummarySchema = z.strictObject({
  quality: z.enum(['complete', 'partial', 'unknown']),
  count: z.number().int().nonnegative().nullable(),
  items: z
    .array(
      z.strictObject({
        id: z.string().min(1),
        kind: z.enum(['task', 'initiative', 'project']),
        label: z.string().min(1),
        href: z.string().min(1).nullable(),
      })
    )
    .max(3),
})
export const ContactsV2ListItemSchema = z.strictObject({
  is_active: z.boolean().optional(),
  /** Board relation writes address object_ref; `id` remains the legacy Contact/person ID. */
  object_ref_id: ContactsV2IdSchema.nullable().optional(),
  id: ContactsV2IdSchema,
  record_kind: z.literal('contact'),
  display_name: z.string().min(1),
  initials: z.string().min(1),
  avatar_url: z.string().nullable().optional(),
  primary_channel: z.string().nullable(),
  /** Split channels; `primary_channel` stays for older clients. */
  primary_email: z.string().nullable().optional(),
  /** All current canonical and legacy email channels, normalized and deduplicated. */
  emails: z.array(z.string()).optional(),
  primary_phone: z.string().nullable().optional(),
  company_name: z.string().nullable(),
  job_title: z.string().nullable().optional(),
  /** The principal's own card: never a relationship, never the scale for anyone else's volume. */
  is_self: z.boolean().optional(),
  label_ids: z.array(ContactsV2IdSchema),
  /** Present on W04 Core list responses; optional for older response fixtures. */
  is_favourite: z.boolean().optional(),
  waiting: ContactsV2WaitingSchema,
  updated_at: ContactsV2TimeSchema,
  record_version: z.number().int().nonnegative(),
  /** Server-owned grouping and presentation metadata; Web must preserve server order. */
  group_key: z.string().min(1).optional(),
  group_label: z.string().min(1).optional(),
  ordinal: z.number().int().positive().optional(),
  copy_codes: z.array(z.string().min(1)).optional(),
  ratio_bps: z
    .strictObject({
      inbound: z.number().int().min(0).max(10_000).nullable(),
      outbound: z.number().int().min(0).max(10_000).nullable(),
    })
    .optional(),
  traffic: z
    .strictObject({
      copied: ContactsV2CountSchema.optional(),
      bulk: ContactsV2CountSchema.optional(),
      inbound: ContactsV2CountSchema,
      outbound: ContactsV2CountSchema,
      total: ContactsV2CountSchema,
      last_sender: z.enum(['inbound', 'outbound']).nullable(),
    })
    .optional(),
  /** The latest recorded email either way; the direction is `traffic.last_sender`. */
  last_contact_at: ContactsV2TimeSchema.nullable().optional(),
  relationship: ContactsV2RelationshipSchema.nullable().optional(),
  open_work: ContactsV2OpenWorkSummarySchema.optional(),
})
const listCollection = contactsV2CollectionSchema(ContactsV2ListItemSchema)
const listData = listCollection.shape.data.unwrap()

export const ContactsV2ListResponseSchema = listCollection
  .safeExtend({
    data: listData
      .extend({
        page_info: z.union([
          ContactsV2PageInfoSchema,
          // The full read supplies the cursor for the same query after the first page is shown.
          z.strictObject({
            ...ContactsV2PageInfoSchema.shape,
            mode: z.literal('page'),
            has_more: z.literal(true),
            next_cursor: z.null(),
          }),
        ]),
      })
      .nullable(),
  })
  .superRefine(({ data, coverage }, ctx) => {
    if (
      data?.page_info.has_more &&
      !data.page_info.next_cursor &&
      (!data.adjustments.includes('communication_metrics_pending') ||
        !coverage.reason_codes.includes('communication_metrics_pending'))
    ) {
      ctx.addIssue({ code: 'custom', path: ['data', 'page_info'], message: 'has_more needs a cursor' })
    }
  })
export const ContactsV2FacetsSchema = z.strictObject({
  rail: z.array(z.strictObject({ key: z.string().min(1), count: ContactsV2CountSchema })),
  groups: z.array(z.strictObject({ key: z.string().min(1), count: ContactsV2CountSchema })),
})
export const ContactsV2FacetsResponseSchema = contactsV2CollectionSchema(
  z.strictObject({ key: z.string().min(1), label: z.string().min(1), count: ContactsV2CountSchema })
)

/** The W03 list overview adds server-computed facets and ordered grouping to the page. */
export const ContactsV2ListOverviewResponseSchema = ContactsV2ListResponseSchema.safeExtend({
  facets: ContactsV2FacetsSchema,
  groups: z.array(
    z.strictObject({
      key: z.string().min(1),
      label: z.string().min(1),
      item_ids: z.array(ContactsV2IdSchema),
      count: ContactsV2CountSchema,
    })
  ),
})

export const ContactsV2ListMailResponseSchema = z.strictObject({
  quality: z.enum(['complete', 'partial', 'unknown']),
  coverage: ContactsV2MailCoverageSchema,
  items: z.array(
    ContactsV2ListItemSchema.pick({
      id: true,
      copy_codes: true,
      ratio_bps: true,
      traffic: true,
      last_contact_at: true,
    })
      .required()
      .extend({ relationship: ContactsV2RelationshipSchema.omit({ volume_bps: true }).nullable() })
  ),
})

/** Continuation and whole-list mail metadata for a deferred overview, alongside its page IDs. */
export const ContactsV2ListMailPageResponseSchema = ContactsV2ListMailResponseSchema.pick({
  items: true,
}).extend({
  scope: ContactsV2ScopeSchema,
  coverage: ContactsV2CoverageSchema,
  freshness: ContactsV2FreshnessSchema,
  adjustments: listData.shape.adjustments,
  max_total_count: z.number().int().nonnegative().nullable(),
  rail: ContactsV2FacetsSchema.shape.rail,
  page_info: ContactsV2PageInfoSchema,
})
