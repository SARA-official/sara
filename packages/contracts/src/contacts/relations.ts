import { z } from 'zod'

/**
 * Contact relationship writes (companies, hats, legacy projects, recorded person relations).
 *
 * Each write goes to the route that already owns the relation kind; these schemas only describe
 * the bodies those routes accept and the error codes they answer with. The tenant is always the
 * authenticated one: a `tenant_id` in a body or query is never authority.
 */

/** Database ids, including seeded test ids that are not RFC 4122 variants. */
export const ContactsRelationIdSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)

/** `person_relation.type` CHECK vocabulary; `collaborator` is the only symmetric type. */
export const ContactsRelationTypeSchema = z.enum([
  'introduced_by',
  'referred_by',
  'dislikes',
  'collaborator',
  'gatekeeper_for',
])
export type ContactsRelationType = z.output<typeof ContactsRelationTypeSchema>

/** A calendar date as stored in `person_company.started_at` / `ended_at`. */
export const ContactsRelationDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const date = new Date(`${value}T00:00:00Z`)
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
  }, 'Invalid calendar date')

/** Optional free text: `null` or an empty string clears the value, absent keeps it. */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .optional()
    .transform((value) => (value === '' ? null : value))

/** Stored-row version (`updated_at` in microseconds) for rows that carry one. */
export const ContactsRelationVersionSchema = z.string().regex(/^\d{1,20}$/)

/**
 * `POST /api/contacts/relations`. The edge is stored exactly as sent: `contact_id` is the person
 * the type is said of ("contact_id was introduced by related_contact_id").
 */
export const ContactsRelationCreateSchema = z.object({
  contact_id: ContactsRelationIdSchema,
  related_contact_id: ContactsRelationIdSchema,
  type: ContactsRelationTypeSchema,
  /** 0–1. Left out, the relation is stored as not rated (no invented default). */
  weight: z.number().min(0).max(1).optional(),
  notes: optionalText(4000),
  /** Ignored; accepted so older callers keep working. The tenant comes from the token. */
  tenant_id: z.string().optional(),
})
export type ContactsRelationCreate = z.input<typeof ContactsRelationCreateSchema>

/**
 * `PATCH /api/contacts/relations/:relationId`. Sending both ids in the opposite order turns the
 * edge around; the pair itself cannot change (that is a different relation).
 */
export const ContactsRelationUpdateSchema = z
  .object({
    type: ContactsRelationTypeSchema.optional(),
    /** 0–1; `null` clears it back to "not rated". */
    weight: z.number().min(0).max(1).nullable().optional(),
    notes: optionalText(4000),
    contact_id: ContactsRelationIdSchema.optional(),
    related_contact_id: ContactsRelationIdSchema.optional(),
    expected_version: ContactsRelationVersionSchema.optional(),
    tenant_id: z.string().optional(),
  })
  .refine(
    (value) => (value.contact_id === undefined) === (value.related_contact_id === undefined),
    'contact_id and related_contact_id are sent together'
  )
export type ContactsRelationUpdate = z.input<typeof ContactsRelationUpdateSchema>

/** `POST /api/contacts/:id/companies` — a new current employment link. */
export const ContactsCompanyAssignSchema = z.object({
  company_id: ContactsRelationIdSchema,
  role: optionalText(200),
  department: optionalText(200),
  email: optionalText(320),
  phone: optionalText(64),
  is_primary: z.boolean().optional(),
  /** A date; older callers send an ISO date-time, whose date part is kept. */
  started_at: z
    .union([ContactsRelationDateSchema, z.string().datetime({ offset: true })])
    .transform((value) => value.slice(0, 10))
    .nullable()
    .optional(),
})
export type ContactsCompanyAssign = z.input<typeof ContactsCompanyAssignSchema>

/** `PATCH /api/contacts/:id/companies/links/:linkId` — edit one employment link in place. */
export const ContactsCompanyLinkUpdateSchema = z
  .strictObject({
    role: optionalText(200),
    department: optionalText(200),
    email: optionalText(320),
    phone: optionalText(64),
    started_at: ContactsRelationDateSchema.nullable().optional(),
    ended_at: ContactsRelationDateSchema.nullable().optional(),
    is_primary: z.boolean().optional(),
    expected_version: ContactsRelationVersionSchema.optional(),
  })
  .refine(
    (value) => Object.keys(value).some((key) => key !== 'expected_version'),
    'Nothing to change'
  )
export type ContactsCompanyLinkUpdate = z.input<typeof ContactsCompanyLinkUpdateSchema>

/** `POST /api/contacts/:id/companies/links/:linkId/end` — the person left; history stays. */
export const ContactsCompanyLinkEndSchema = z.strictObject({
  ended_at: ContactsRelationDateSchema.optional(),
  expected_version: ContactsRelationVersionSchema.optional(),
})
export type ContactsCompanyLinkEnd = z.input<typeof ContactsCompanyLinkEndSchema>

/** `POST /api/contacts/:id/hats`. */
export const ContactsHatAssignSchema = z.object({
  hat_id: ContactsRelationIdSchema,
  role_in_context: optionalText(200),
  is_primary: z.boolean().optional(),
})
export type ContactsHatAssign = z.input<typeof ContactsHatAssignSchema>

/** `PATCH /api/contacts/:id/hats/:hatId` — role, primary (one per contact), active. */
export const ContactsHatLinkUpdateSchema = z
  .strictObject({
    role_in_context: optionalText(200),
    is_primary: z.boolean().optional(),
    is_active: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'Nothing to change')
  .refine(
    (value) => !(value.is_primary === true && value.is_active === false),
    'An inactive hat cannot be primary'
  )
export type ContactsHatLinkUpdate = z.input<typeof ContactsHatLinkUpdateSchema>

/**
 * `PUT /api/contacts/:id/initiatives/:initiativeId` — this contact's participation in one
 * initiative (C060). The write goes through the initiative's own intent registry
 * (`initiative.stakeholder.upsert`), which touches exactly this one participation row, so no other
 * stakeholder of that initiative can be lost. Sending the body again edits what is stored.
 */
export const ContactsInitiativeParticipationSchema = z.strictObject({
  role: optionalText(200),
  /** 1–5 as the initiative records it; `null` means "not rated", never 0. */
  influence: z.number().int().min(1).max(5).nullable().optional(),
  note: optionalText(4000),
})
export type ContactsInitiativeParticipation = z.input<typeof ContactsInitiativeParticipationSchema>

/** `GET /api/contacts/:id/relationship-options` — companies, hats or initiatives, searched by Core. */
export const ContactsRelationOptionsQuerySchema = z.strictObject({
  kind: z.enum(['company', 'hat', 'initiative']),
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
})
export type ContactsRelationOptionsQuery = z.input<typeof ContactsRelationOptionsQuerySchema>

export const ContactsRelationOptionSchema = z.strictObject({
  id: ContactsRelationIdSchema,
  name: z.string(),
  detail: z.string().nullable(),
  /** This contact's existing link to the option, if any (companies: current or ended). */
  link: z
    .strictObject({
      relation_id: ContactsRelationIdSchema,
      state: z.enum(['current', 'ended', 'active', 'inactive']),
    })
    .nullable(),
})
export const ContactsRelationOptionsSchema = z.strictObject({
  kind: z.enum(['company', 'hat', 'initiative']),
  items: z.array(ContactsRelationOptionSchema),
  /** Every option matching the search, not only the ones returned. */
  count: z.strictObject({ value: z.number().int().nonnegative(), relation: z.literal('exact') }),
})
export type ContactsRelationOption = z.output<typeof ContactsRelationOptionSchema>
export type ContactsRelationOptions = z.output<typeof ContactsRelationOptionsSchema>

/** Error codes the relationship write routes answer with, as `{ error: { code, message } }`. */
export const ContactsRelationErrorCodeSchema = z.enum([
  'unauthorized',
  'forbidden',
  'invalid_request',
  'not_found',
  'contact_in_trash',
  'self_relation',
  'pair_mismatch',
  'relation_exists',
  'already_linked',
  /** The person worked there before; a second employment needs history support (migration). */
  'rejoin_needs_history',
  'link_current',
  'link_ended',
  'invalid_period',
  'inactive_primary',
  /** The system hat ("Unassigned") is set by SARA, never assigned by hand. */
  'system_hat',
  /** Nobody joins an archived initiative; an existing participation can still be edited or ended. */
  'initiative_archived',
  'stale',
])
export type ContactsRelationErrorCode = z.output<typeof ContactsRelationErrorCodeSchema>
