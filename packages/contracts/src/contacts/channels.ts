import { z } from 'zod'
import { ContactsV2IdSchema, ContactsV2TimeSchema } from './common'

export const ContactsChannelTypeSchema = z.enum(['email', 'phone', 'url'])
/**
 * What the principal may do with one channel or postal address, decided by Core from the role,
 * the contact's lifecycle and the row itself: `edit` (label, verification), `primary` (make it the
 * primary of its type), `end` (it stops being current and stays as history), `undo` (remove a
 * value added by hand by mistake; only for a value no import, provider or backfill ever reported
 * and no other contact carries). Absent = not evaluated; empty = nothing offered.
 */
export const ContactsChannelRowActionSchema = z.enum(['edit', 'primary', 'end', 'undo'])
/** Where a canonical row first came from; `unrecorded` = no visible observation says. */
export const ContactsChannelOriginSchema = z.enum([
  'legacy_import',
  'manual',
  'provider',
  'unrecorded',
])
export const ContactsChannelObservationSchema = z.strictObject({
  id: ContactsV2IdSchema,
  field_path: z.string().min(1),
  source_type: z.enum(['manual', 'legacy_import', 'provider']),
  source_ref: z.string().min(1),
  source_version: z.string().min(1),
  presence: z.enum(['value', 'empty', 'missing']),
  value_raw: z.unknown().nullable(),
  value_norm: z.string().nullable(),
  confidence: z.number().min(0).max(1).nullable(),
  authority: z.enum(['unknown', 'imported', 'user_confirmed']),
  confirmation: z.enum(['unknown', 'confirmed', 'rejected']),
  extraction_locator: z.string().nullable(),
  captured_at: ContactsV2TimeSchema,
  valid_at: ContactsV2TimeSchema.nullable(),
})
export const ContactsChannelLinkSchema = z.strictObject({
  id: ContactsV2IdSchema,
  point_id: ContactsV2IdSchema.nullable(),
  type: ContactsChannelTypeSchema,
  value_raw: z.string().min(1),
  value_norm: z.string().min(1),
  label: z.string().nullable(),
  primary: z.boolean(),
  verified: z.boolean().nullable(),
  ambiguous: z.boolean(),
  valid_from: ContactsV2TimeSchema.nullable(),
  valid_to: ContactsV2TimeSchema.nullable(),
  provenance: z.enum(['canonical', 'legacy_bridge']),
  observations: z.array(ContactsChannelObservationSchema),
  /** Legacy-bridge rows are `null`: only the contact record holds them so far. */
  origin: ContactsChannelOriginSchema.nullable().optional(),
  actions: z.array(ContactsChannelRowActionSchema).optional(),
})
export const ContactsPostalAddressSchema = z.strictObject({
  id: ContactsV2IdSchema,
  value_raw: z.string().min(1),
  line_1: z.string().nullable(),
  line_2: z.string().nullable(),
  locality: z.string().nullable(),
  region: z.string().nullable(),
  postal_code: z.string().nullable(),
  country_code: z.string().nullable(),
  label: z.string().nullable(),
  primary: z.boolean(),
  valid_from: ContactsV2TimeSchema.nullable(),
  valid_to: ContactsV2TimeSchema.nullable(),
  provenance: z.enum(['canonical', 'legacy_bridge']),
  origin: ContactsChannelOriginSchema.nullable().optional(),
  actions: z.array(ContactsChannelRowActionSchema).optional(),
})
export const ContactsChannelAddActionSchema = z.enum(['channel.add', 'postal_address.add'])
export const ContactsChannelWriteReasonSchema = z.enum([
  'role_read_only',
  'contact_in_trash',
  'contact_merged',
])
export const ContactsChannelSourceSchema = z.strictObject({
  id: ContactsV2IdSchema,
  external_contact_id: ContactsV2IdSchema.nullable(),
  uconnector_record_id: ContactsV2IdSchema.nullable().optional(),
  source_account_id: ContactsV2IdSchema,
  source_object_id: z.string().min(1),
  source_provider: z.string().min(1),
  sync_state: z.string().min(1),
  last_read_at: ContactsV2TimeSchema.nullable(),
  error: z.string().nullable(),
  name_quality: z.string().min(1),
}).refine(
  (source) => (source.external_contact_id !== null) !== (source.uconnector_record_id != null),
  { message: 'Exactly one native or generic connector source identity is required.' }
)
export const ContactsChannelReadSchema = z.strictObject({
  contact_id: ContactsV2IdSchema,
  quality: z.enum(['complete', 'partial', 'unknown']),
  reason_codes: z.array(z.string()),
  channels: z.array(ContactsChannelLinkSchema),
  postal_addresses: z.array(ContactsPostalAddressSchema),
  sources: z.array(ContactsChannelSourceSchema),
  field_observations: z.array(ContactsChannelObservationSchema),
  review: z.array(z.strictObject({ field_path: z.string(), reason: z.string() })),
  /** The contact's record version: every channel write sends it back as `expected_version`. */
  record_version: z.number().int().positive().optional(),
  /** Adds the principal may make here; absent = not evaluated, empty = none. */
  actions: z.array(ContactsChannelAddActionSchema).optional(),
  /**
   * Why no write is offered: the role only reads, the contact is in the trash, or it was merged
   * into another contact. `null` = writes are offered (row by row in `actions`).
   */
  write_reason_code: ContactsChannelWriteReasonSchema.nullable().optional(),
})

// ── Channel and postal-address writes ─────────────────────────────────────────────────────────
// One writer in Core (`services/contacts/channels/writer.ts`) keeps the canonical rows and the
// contact record's legacy JSON in step. Every write sends the contact's `record_version` back as
// `expected_version`; a newer version answers `stale`. Nothing is overwritten: an ended value stays
// as history, and only a value added by hand by mistake can be removed (`undo`).

const ExpectedVersionSchema = z.number().int().positive()
/** A label as the user typed it; blank clears it. */
const ChannelLabelSchema = z.string().trim().max(80).nullable()
const AddressPartSchema = z.string().trim().max(200).nullable().optional()

/** Add one channel. `primary` absent: it becomes the primary only when its type has none yet. */
export const ContactsChannelWriteSchema = z.strictObject({
  type: ContactsChannelTypeSchema,
  value_raw: z.string().trim().min(1).max(2048),
  label: ChannelLabelSchema.optional(),
  primary: z.boolean().optional(),
  verified: z.boolean().nullable().optional(),
  ambiguous: z.boolean().optional(),
  /**
   * The user confirmed using an email address whose earlier contact was deleted permanently
   * (Core refused the first attempt with `ADDRESS_SUPPRESSED`). An address of a contact still in
   * the trash is never taken over: that contact is restored instead.
   */
  confirm_deleted_address: z.boolean().optional(),
  expected_version: ExpectedVersionSchema,
})
/** Change a current channel: its label, make it the primary of its type, or its verification. */
export const ContactsChannelUpdateSchema = z
  .strictObject({
    label: ChannelLabelSchema.optional(),
    primary: z.literal(true).optional(),
    verified: z.boolean().nullable().optional(),
    expected_version: ExpectedVersionSchema,
  })
  .refine(
    (value) =>
      value.label !== undefined || value.primary !== undefined || value.verified !== undefined,
    { message: 'Nothing to change' }
  )
/** End a current channel or address (kept as history), or undo one added by mistake. */
export const ContactsChannelEndSchema = z.strictObject({
  expected_version: ExpectedVersionSchema,
})
/** @deprecated Use `ContactsChannelEndSchema`; kept for callers of the first channel route. */
export const ContactsChannelPrimarySchema = ContactsChannelEndSchema
const addressParts = {
  line_1: AddressPartSchema,
  line_2: AddressPartSchema,
  locality: AddressPartSchema,
  region: AddressPartSchema,
  postal_code: AddressPartSchema,
  country_code: AddressPartSchema,
}
const hasAddressText = (value: {
  value_raw?: string | null
  line_1?: string | null
  locality?: string | null
}) => Boolean(value.value_raw?.trim() || value.line_1?.trim() || value.locality?.trim())
/**
 * Add one postal address. Either the address as one text (`value_raw`) or its parts; without a
 * text Core composes it from the parts. `primary` absent: primary only when none is current.
 */
export const ContactsPostalAddressWriteSchema = z
  .strictObject({
    value_raw: z.string().trim().max(1000).optional(),
    ...addressParts,
    label: ChannelLabelSchema.optional(),
    primary: z.boolean().optional(),
    expected_version: ExpectedVersionSchema,
  })
  .refine(hasAddressText, { message: 'The address is empty', path: ['value_raw'] })
/**
 * Change a current postal address. Label and primary change the row in place; a new text or new
 * parts end the current row (history) and add the corrected address as a new row.
 */
export const ContactsPostalAddressUpdateSchema = z
  .strictObject({
    value_raw: z.string().trim().max(1000).optional(),
    ...addressParts,
    label: ChannelLabelSchema.optional(),
    primary: z.literal(true).optional(),
    expected_version: ExpectedVersionSchema,
  })
  .refine(
    (value) =>
      Object.entries(value).some(([key, item]) => key !== 'expected_version' && item !== undefined),
    { message: 'Nothing to change' }
  )
/** What a channel or address write did, and the contact version it produced. */
export const ContactsChannelWriteResultSchema = z.strictObject({
  contact_id: ContactsV2IdSchema,
  record_version: z.number().int().positive(),
  /** The channel or address written; `null` after `removed`. */
  id: ContactsV2IdSchema.nullable(),
  state: z.enum(['added', 'updated', 'ended', 'removed', 'unchanged']),
  /** A corrected address replaces this row, which ended and stays as history. */
  replaced_id: ContactsV2IdSchema.nullable().optional(),
})
/**
 * Error codes of the channel and address writes, as `{ error: { code, message, … } }`.
 * `CONTACT_IN_TRASH` / `ADDRESS_SUPPRESSED` are the lifecycle codes every contact creator
 * answers; with `contact_id` they name the contact the address belongs to (this one when the
 * contact itself is in the trash).
 */
export const ContactsChannelErrorCodeSchema = z.enum([
  'unauthorized',
  'forbidden',
  'invalid_request',
  /** Not an email address, not an http(s) link, or an empty value. */
  'invalid_value',
  'not_found',
  /** The channel or address is not (or no longer) one of this contact's. */
  'channel_not_found',
  'CONTACT_IN_TRASH',
  'ADDRESS_SUPPRESSED',
  /** This contact was merged into `contact_id`; edit that one. */
  'contact_merged',
  /** The value is already a current channel (`channel_id`) of this contact. */
  'already_linked',
  /** The channel or address already ended; it is history now. */
  'channel_ended',
  /** The contact changed since it was read; reload and decide again. */
  'stale',
  /** `reason`: `not_hand_added` | `shared_value` | `schema_pending`. End it instead. */
  'undo_not_allowed',
])
export const ContactsChannelErrorSchema = z.strictObject({
  error: z.strictObject({
    code: ContactsChannelErrorCodeSchema,
    message: z.string().min(1),
    contact_id: ContactsV2IdSchema.optional(),
    channel_id: ContactsV2IdSchema.optional(),
    reason: z.enum(['not_hand_added', 'shared_value', 'schema_pending']).optional(),
  }),
  details: z.array(z.strictObject({ field: z.string(), message: z.string() })).optional(),
})

export type ContactsChannelRead = z.output<typeof ContactsChannelReadSchema>
export type ContactsChannelLink = z.output<typeof ContactsChannelLinkSchema>
export type ContactsPostalAddress = z.output<typeof ContactsPostalAddressSchema>
export type ContactsChannelRowAction = z.output<typeof ContactsChannelRowActionSchema>
export type ContactsChannelWrite = z.input<typeof ContactsChannelWriteSchema>
export type ContactsChannelUpdate = z.input<typeof ContactsChannelUpdateSchema>
export type ContactsPostalAddressWrite = z.input<typeof ContactsPostalAddressWriteSchema>
export type ContactsPostalAddressUpdate = z.input<typeof ContactsPostalAddressUpdateSchema>
export type ContactsChannelWriteResult = z.output<typeof ContactsChannelWriteResultSchema>
export type ContactsChannelErrorCode = z.output<typeof ContactsChannelErrorCodeSchema>
