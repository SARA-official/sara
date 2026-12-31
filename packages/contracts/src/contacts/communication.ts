import { z } from 'zod'
import {
  ContactsV2CountSchema,
  ContactsV2IdSchema,
  ContactsV2TimeSchema,
  contactsV2CollectionSchema,
  contactsV2ReadSchema,
} from './common'

/** Measured thread buckets; waiting quality states whether they cover the whole authorized scope. */
export const ContactsV2WaitingCountsSchema = z.strictObject({
  us: z.number().int().nonnegative(),
  them: z.number().int().nonnegative(),
  none: z.number().int().nonnegative(),
  unknown: z.number().int().nonnegative(),
})

/**
 * Who stated a waiting value. `manual` is a person's own decision and always wins; `canonical` an
 * unambiguous task or approval status; `rule_v1` the no-cost rule assessor of decision D3, which
 * reads the conversation itself. Absent from older Core.
 */
export const ContactsV2WaitingSourceSchema = z.enum(['manual', 'canonical', 'rule_v1'])

export const ContactsV2WaitingSchema = z.discriminatedUnion('quality', [
  z.strictObject({
    quality: z.literal('unknown'),
    value: z.null(),
    counts: ContactsV2WaitingCountsSchema.nullable(),
    reason_code: z.string().min(1),
    source: ContactsV2WaitingSourceSchema.nullable().optional(),
    /** When SARA last looked at this contact's conversations; `null` = never. */
    assessed_at: z.string().datetime({ offset: true }).nullable().optional(),
  }),
  z.strictObject({
    quality: z.enum(['complete', 'partial']),
    value: z.enum(['us', 'them', 'none']),
    counts: ContactsV2WaitingCountsSchema,
    reason_code: z.string().nullable(),
    source: ContactsV2WaitingSourceSchema.nullable().optional(),
    assessed_at: z.string().datetime({ offset: true }).nullable().optional(),
  }),
])
export const ContactsV2CommunicationQuerySchema = z.strictObject({
  section: z.enum(['messages', 'threads', 'workstreams', 'cohorts', 'connections']),
  perspective: z.literal('personal'),
  account_ids: z.array(ContactsV2IdSchema).optional(),
  address_ids: z.array(ContactsV2IdSchema).optional(),
  from_date: z.iso.date().optional(),
  to_date: z.iso.date().optional(),
  time_zone: z.string().min(1).optional(),
  /** Messages only: narrows to one direction relative to the contact, for the from/to counts. */
  direction: z.enum(['inbound', 'outbound', 'other']).optional(),
  cursor: z.string().min(1).optional(),
  limit: z.coerce
    .number()
    .pipe(z.union([z.literal(25), z.literal(50), z.literal(100)]))
    .default(25),
})
/**
 * Why SARA cannot answer this message from here. Core accepts a reply only from the mailbox that
 * holds the message (`OutboundDraftService.send`), so every sender reason is that mailbox's state.
 */
export const ContactsV2CommunicationReplyReasonSchema = z.enum([
  /** The message is not linked to a conversation; a reply could not be threaded. */
  'no_thread',
  /** Nobody on the message can be answered (no usable sender or contact address). */
  'no_recipient',
  /** The mailbox that received it is no longer connected. */
  'sender_not_found',
  /** SARA sends through Google and Microsoft mailboxes only. */
  'sender_unsupported',
  'sender_reauth_required',
  'sender_paused',
  'sender_mail_disabled',
  'sender_send_not_permitted',
  'sender_no_address',
])
export type ContactsV2CommunicationReplyReason = z.infer<
  typeof ContactsV2CommunicationReplyReasonSchema
>

/**
 * What a reply to one message needs, computed by Core: the message and its SARA thread (the pair
 * the send check validates), its subject, whom a reply goes to, and the mailbox it must be sent
 * from. `available` is Core's answer; the browser never derives it.
 */
export const ContactsV2CommunicationReplySchema = z.strictObject({
  message_id: ContactsV2IdSchema,
  thread_id: ContactsV2IdSchema.nullable(),
  subject: z.string().nullable(),
  /** Reply-To of a message from the contact, else its sender; the contact's own addresses otherwise. */
  to: z.array(z.string().min(3)),
  account_id: ContactsV2IdSchema,
  available: z.boolean(),
  reason_code: ContactsV2CommunicationReplyReasonSchema.nullable(),
})
export type ContactsV2CommunicationReply = z.infer<typeof ContactsV2CommunicationReplySchema>

export const ContactsV2CommunicationItemSchema = z.strictObject({
  id: ContactsV2IdSchema,
  kind: z.enum(['messages', 'threads', 'workstreams', 'cohorts', 'connections']),
  occurred_at: ContactsV2TimeSchema,
  subject: z.string().nullable(),
  direction: z.enum(['inbound', 'outbound', 'other', 'unknown']),
  message_count_in_scope: z.number().int().nonnegative(),
  message_count_total: z.number().int().nonnegative().nullable(),
  metric_scope: z.literal('filtered'),
  /**
   * Where the row opens: a message opens itself in the mail workspace; a conversation, work
   * context or group opens its newest email in this scope; a connection opens that contact
   * (`evidence_kind` says which).
   */
  evidence_href: z.string().nullable(),
  evidence_kind: z.enum(['message', 'latest_message', 'contact']).nullable().optional(),
  /** Messages and conversations (its newest scoped message); absent for derived collections. */
  reply: ContactsV2CommunicationReplySchema.nullable().optional(),
})
export const ContactsV2CommunicationResponseSchema = contactsV2CollectionSchema(
  ContactsV2CommunicationItemSchema
)

/** The traffic card's metrics: same scope and filters as the collections, computed by Core. */
export const ContactsV2CommunicationMetricsQuerySchema = ContactsV2CommunicationQuerySchema.pick({
  account_ids: true,
  address_ids: true,
  from_date: true,
  to_date: true,
  time_zone: true,
}).extend({ perspective: z.literal('personal').default('personal') })

/**
 * One reply-latency figure. `measured` needs at least `min_sample` pairs; below that the pairs
 * found are reported but no median is claimed. `unknown` means the source cannot be read at all.
 */
export const ContactsV2ReplyLatencySchema = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('measured'),
    median_seconds: z.number().int().nonnegative(),
    sample_size: z.number().int().positive(),
    reason_code: z.string().nullable(),
  }),
  z.strictObject({
    state: z.literal('insufficient_sample'),
    median_seconds: z.null(),
    sample_size: z.number().int().nonnegative(),
    reason_code: z.string().nullable(),
  }),
  z.strictObject({
    state: z.literal('unknown'),
    median_seconds: z.null(),
    sample_size: z.null(),
    reason_code: z.string().min(1),
  }),
])
export type ContactsV2ReplyLatency = z.infer<typeof ContactsV2ReplyLatencySchema>

export const ContactsV2CommunicationMetricsSchema = z.strictObject({
  contact_id: ContactsV2IdSchema,
  /**
   * Direct mail with the contact in this scope. `ratio_bps` are the two shares in basis points
   * (they add up to 10000), from the same two counts; null when there is no direct mail
   * (`no_exchange`) or the source is unknown. With partial coverage the counts are lower bounds
   * and the shares describe the mail synced so far.
   */
  exchange: z.strictObject({
    state: z.enum(['measured', 'no_exchange', 'unknown']),
    inbound: ContactsV2CountSchema,
    outbound: ContactsV2CountSchema,
    ratio_bps: z
      .strictObject({
        inbound: z.number().int().min(0).max(10_000),
        outbound: z.number().int().min(0).max(10_000),
      })
      .nullable(),
  }),
  /**
   * Reply latency from attributable reply pairs only: a message whose In-Reply-To (or last
   * References entry) names an earlier message in the same mailboxes. The next arbitrary mail in
   * the other direction is not treated as an answer. `yours`: you answering the contact;
   * `theirs`: the contact answering you. The reply falls in the selected date window.
   */
  reply_latency: z.strictObject({
    definition: z.literal('header_reply_pairs_v1'),
    unit: z.literal('seconds'),
    min_sample: z.number().int().positive(),
    yours: ContactsV2ReplyLatencySchema,
    theirs: ContactsV2ReplyLatencySchema,
  }),
})
export const ContactsV2CommunicationMetricsResponseSchema = contactsV2ReadSchema(
  ContactsV2CommunicationMetricsSchema
)
