import { z } from 'zod'
import { ContactsV2CountSchema, ContactsV2MailCoverageSchema, ContactsV2TimeSchema } from './common'

/**
 * The contact's activity and records beside the identity read: meetings from the principal's own
 * calendars, the typed CRM timeline, linked notes, dynamic linked records, closed tasks and the
 * attachments of mail exchanged with the contact.
 *
 * Every page shares one envelope. `count.value` is always the exact number of rows SARA holds in
 * this scope (a `count(*)`, never "the page plus one"); `count.relation` says whether that is the
 * whole truth: `exact` when the source is complete, `lower_bound` when the source itself is known
 * to be incomplete (a sync window, an unfinished mailbox sync), `unknown` (value `null`) when SARA
 * cannot say at all — then `items` is empty and `coverage.reason_codes` says why. An empty page
 * with an `exact` count of 0 is a measured "none".
 */

/** Database ids, including seeded ids that are not RFC 4122 variants. */
const RecordIdSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
/** In-app routes only; never an external or protocol-relative URL. */
const InternalHrefSchema = z
  .string()
  .startsWith('/')
  .refine((value) => !value.startsWith('//'), 'Internal paths only')

export const ContactsActivityQualitySchema = z.enum(['complete', 'partial', 'unknown'])

/** Tenant and principal the page was computed for; the revision is held along one cursor chain. */
export const ContactsActivityScopeSchema = z.strictObject({
  tenant_id: RecordIdSchema,
  principal_id: RecordIdSchema,
  permission_revision: z.string().min(1),
})

export const ContactsActivityCoverageSchema = z.strictObject({
  quality: ContactsActivityQualitySchema,
  reason_codes: z.array(z.string().min(1)),
  /**
   * For a page read from mail (the e-mail attachments): the window its source is complete for
   * (decision D2). A reader that shows this page's count as exact shows `mail.since` with it.
   */
  mail: ContactsV2MailCoverageSchema.optional(),
})

function activityPage<K extends string, T extends z.ZodType, E extends z.ZodRawShape>(
  kind: K,
  item: T,
  extra: E
) {
  return z
    .strictObject({
      kind: z.literal(kind),
      contact_id: RecordIdSchema,
      items: z.array(item),
      count: ContactsV2CountSchema,
      next_cursor: z.string().min(1).nullable(),
      coverage: ContactsActivityCoverageSchema,
      scope: ContactsActivityScopeSchema,
      sources: z.array(z.string().min(1)),
      ...extra,
    })
    .superRefine((value, ctx) => {
      const page = value as unknown as {
        items: readonly unknown[]
        count: z.output<typeof ContactsV2CountSchema>
        coverage: z.output<typeof ContactsActivityCoverageSchema>
      }
      if (page.count.relation === 'unknown' && page.items.length > 0)
        ctx.addIssue({ code: 'custom', message: 'An unknown count cannot carry items' })
      if (page.count.value !== null && page.count.value < page.items.length)
        ctx.addIssue({ code: 'custom', message: 'A count cannot be smaller than its items' })
      if (page.count.relation === 'exact' && page.coverage.quality === 'unknown')
        ctx.addIssue({ code: 'custom', message: 'An exact count needs a known source' })
    })
}

// ── Calendar ───────────────────────────────────────────────────────────────────────────────────

export const ContactsCalendarWhenSchema = z.enum(['upcoming', 'past'])
export type ContactsCalendarWhen = z.output<typeof ContactsCalendarWhenSchema>

/**
 * One meeting from the principal's own calendars (the calendar domain's rule: events are read by
 * their owner only) where one of the contact's addresses is an attendee or the organizer.
 */
export const ContactsCalendarItemSchema = z.strictObject({
  id: RecordIdSchema,
  /** The event's title, else its series' title; `null` = the calendar recorded none. */
  title: z.string().min(1).nullable(),
  starts_at: ContactsV2TimeSchema,
  ends_at: ContactsV2TimeSchema.nullable(),
  all_day: z.boolean(),
  location: z.string().nullable(),
  status: z.string().min(1),
  /** How the contact takes part: `organizer` when their address organises it, else `attendee`. */
  contact_role: z.enum(['organizer', 'attendee']),
  /** The contact's own reply as the calendar recorded it; `null` = not recorded. */
  response_status: z.string().nullable(),
  attendee_count: z.number().int().nonnegative(),
  provider: z.string().min(1),
  /** The day in the calendar, in the requested time zone. */
  href: InternalHrefSchema,
})
export const ContactsCalendarPageSchema = activityPage('calendar', ContactsCalendarItemSchema, {
  when: ContactsCalendarWhenSchema,
})
export type ContactsCalendarItem = z.output<typeof ContactsCalendarItemSchema>
export type ContactsCalendarPage = z.output<typeof ContactsCalendarPageSchema>

// ── Timeline ───────────────────────────────────────────────────────────────────────────────────

/**
 * The typed CRM timeline: `timeline_event` rows linked to the contact and legacy CRM
 * `interaction` rows for them. System telemetry (command runs, tool syncs, tests) is not
 * activity and is left out; `omitted_telemetry` says how many such rows were linked.
 */
export const ContactsTimelineItemSchema = z.strictObject({
  id: RecordIdSchema,
  source: z.enum(['timeline_event', 'interaction']),
  /** `timeline_event.event_type`, or `interaction.<channel>` for a legacy interaction. */
  type: z.string().min(1),
  occurred_at: ContactsV2TimeSchema,
  title: z.string().nullable(),
  status: z.string().nullable(),
  direction: z.string().nullable(),
  href: InternalHrefSchema.nullable(),
  /**
   * How the row reaches the contact: `direct` = recorded for the contact itself; `task` = a
   * `task.*` event of a task linked to the contact (`task.person_id`) that does not name the
   * contact itself ("via task"). Each event is listed once. Absent from older Core = `direct`.
   */
  link: z.enum(['direct', 'task']).optional(),
})
export const ContactsTimelinePageSchema = activityPage('timeline', ContactsTimelineItemSchema, {
  omitted_telemetry: z.number().int().nonnegative(),
})
export type ContactsTimelineItem = z.output<typeof ContactsTimelineItemSchema>
export type ContactsTimelinePage = z.output<typeof ContactsTimelinePageSchema>

// ── Linked notes ───────────────────────────────────────────────────────────────────────────────

/** A note linked to the contact (`note_links` of type `person` or `contact`), newest change first. */
export const ContactsLinkedNoteItemSchema = z.strictObject({
  id: RecordIdSchema,
  title: z.string(),
  status: z.string().min(1),
  pinned: z.boolean(),
  /** Latest stored version number; `null` = no version recorded. */
  version: z.number().int().positive().nullable(),
  owner: z.strictObject({ id: RecordIdSchema, name: z.string().nullable() }),
  /** How the note is linked (`related`, …), one entry per link. */
  link_types: z.array(z.string().min(1)),
  created_at: ContactsV2TimeSchema,
  updated_at: ContactsV2TimeSchema,
  href: InternalHrefSchema,
})
export const ContactsLinkedNotesPageSchema = activityPage(
  'linked_notes',
  ContactsLinkedNoteItemSchema,
  {}
)
export type ContactsLinkedNoteItem = z.output<typeof ContactsLinkedNoteItemSchema>
export type ContactsLinkedNotesPage = z.output<typeof ContactsLinkedNotesPageSchema>

// ── Linked records (dynamic object relations) ──────────────────────────────────────────────────

/**
 * An active `object_relationship` between the contact and another record, with where it came
 * from, how sure it is and when it holds. Derived by SARA or recorded by a person, never a
 * maintained CRM relationship (those are on the Relationships tab).
 */
export const ContactsLinkedRecordItemSchema = z.strictObject({
  id: RecordIdSchema,
  relationship_type: z.string().min(1),
  label: z.string().nullable(),
  /** Relative to the contact: `outgoing` = the contact is the source of the relation. */
  direction: z.enum(['outgoing', 'incoming']),
  target: z.strictObject({
    type: z.string().min(1),
    id: RecordIdSchema,
    name: z.string().nullable(),
    href: InternalHrefSchema.nullable(),
  }),
  source_method: z.string().nullable(),
  confidence: z.string().nullable(),
  confidence_score: z.number().nullable(),
  valid_from: ContactsV2TimeSchema.nullable(),
  valid_to: ContactsV2TimeSchema.nullable(),
  evidence_count: z.number().int().nonnegative(),
  created_at: ContactsV2TimeSchema,
})
export const ContactsLinkedRecordsPageSchema = activityPage(
  'linked_records',
  ContactsLinkedRecordItemSchema,
  {
    /** Linked records of kinds this read cannot open for you, counted per kind, never listed. */
    unresolved: z.array(
      z.strictObject({ object_type: z.string().min(1), count: z.number().int().positive() })
    ),
  }
)
export type ContactsLinkedRecordItem = z.output<typeof ContactsLinkedRecordItemSchema>
export type ContactsLinkedRecordsPage = z.output<typeof ContactsLinkedRecordsPageSchema>

// ── Closed tasks ───────────────────────────────────────────────────────────────────────────────

/** A task linked to the contact that is behind the user: `done` or `cancelled`. */
export const ContactsClosedTaskItemSchema = z.strictObject({
  id: RecordIdSchema,
  title: z.string(),
  status: z.enum(['done', 'cancelled']),
  completed_at: ContactsV2TimeSchema.nullable(),
  updated_at: ContactsV2TimeSchema,
  href: InternalHrefSchema,
})
export const ContactsClosedTasksPageSchema = activityPage(
  'closed_tasks',
  ContactsClosedTaskItemSchema,
  {}
)
export type ContactsClosedTaskItem = z.output<typeof ContactsClosedTaskItemSchema>
export type ContactsClosedTasksPage = z.output<typeof ContactsClosedTasksPageSchema>

// ── Documents from e-mail ──────────────────────────────────────────────────────────────────────

export const ContactsEmailDocumentsInlineSchema = z.enum(['exclude', 'include'])

/**
 * An attachment of a message exchanged with the contact, read in exactly the mailbox scope of the
 * Communication tab (the principal's own active mailboxes and the contact's addresses).
 */
export const ContactsEmailDocumentItemSchema = z.strictObject({
  id: RecordIdSchema,
  filename: z.string(),
  mime: z.string().nullable(),
  size_bytes: z.number().int().nonnegative().nullable(),
  inline: z.boolean(),
  /** Whether the file was stored in the DAM: `ready`, `pending`, `failed` or `skipped`. */
  dam_status: z.string().min(1),
  /** The stored file in the DAM, which applies its own access rights; `null` = not stored. */
  asset_href: InternalHrefSchema.nullable(),
  message: z.strictObject({
    id: RecordIdSchema,
    subject: z.string().nullable(),
    occurred_at: ContactsV2TimeSchema,
    direction: z.enum(['inbound', 'outbound', 'other']),
    href: InternalHrefSchema,
  }),
})
export const ContactsEmailDocumentsPageSchema = activityPage(
  'email_documents',
  ContactsEmailDocumentItemSchema,
  {
    inline: ContactsEmailDocumentsInlineSchema,
    /** Inline images (logos, signatures) in the same scope; listed only with `inline=include`. */
    inline_count: z.number().int().nonnegative().nullable(),
  }
)
export type ContactsEmailDocumentItem = z.output<typeof ContactsEmailDocumentItemSchema>
export type ContactsEmailDocumentsPage = z.output<typeof ContactsEmailDocumentsPageSchema>
