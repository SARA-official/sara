import { z } from 'zod'
import { ContactsV2IdSchema, ContactsV2TimeSchema } from './common'

/**
 * Maintained contact groups (owner decision D5, migration M6).
 *
 * A group is a hand-kept list of contacts: tenant-wide, with a named owner, no smart filters and
 * nothing derived. Core never invents a membership; every member row was added by a person.
 *
 * The tables arrive with `V20260919230900__contacts_groups_foundation.sql`. Until that migration
 * is applied every read answers `availability: 'schema_pending'` with `reason_code`
 * `contact_group_schema_pending`, an empty list and a `null` count — "not set up yet", never a
 * measured zero — and every write is refused with `schema_pending`. Core measures this from the
 * catalogue on each request, so it clears itself the moment the migration lands.
 */

/** Exactly the ids the database stores, including seeded ids that are not RFC 4122 variants. */
export const ContactsGroupIdSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)

export const ContactsGroupAvailabilitySchema = z.enum(['ready', 'schema_pending'])
export type ContactsGroupAvailability = z.output<typeof ContactsGroupAvailabilitySchema>

/** A group count is either measured exactly or not known at all; there is no lower bound here. */
export const ContactsGroupCountSchema = z.discriminatedUnion('relation', [
  z.strictObject({ value: z.number().int().nonnegative(), relation: z.literal('exact') }),
  z.strictObject({ value: z.null(), relation: z.literal('unknown') }),
])
export type ContactsGroupCount = z.output<typeof ContactsGroupCountSchema>

/** What this principal may do with this group, decided by Core (owner or tenant admin). */
export const ContactsGroupCapabilitySchema = z.enum(['edit', 'archive', 'restore', 'assign'])
export type ContactsGroupCapability = z.output<typeof ContactsGroupCapabilitySchema>

export const ContactsGroupSchema = z.strictObject({
  id: ContactsGroupIdSchema,
  name: z.string().min(1),
  description: z.string().nullable(),
  owner_user_id: ContactsGroupIdSchema,
  /** The owner's display name when Core could read it; `null` means the name is not known. */
  owner_name: z.string().min(1).nullable(),
  archived_at: ContactsV2TimeSchema.nullable(),
  /** Members in this tenant, always measured; `unknown` only when the schema is pending. */
  member_count: ContactsGroupCountSchema,
  /** Optimistic-concurrency version; every edit sends the one it read back. */
  version: z.number().int().positive(),
  capabilities: z.array(ContactsGroupCapabilitySchema),
})
export type ContactsGroup = z.output<typeof ContactsGroupSchema>

/** One member of a group, as the group management read lists them. */
export const ContactsGroupMemberSchema = z.strictObject({
  contact_id: ContactsV2IdSchema,
  display_name: z.string().min(1),
  href: z.string().min(1),
  added_by: ContactsGroupIdSchema,
  added_at: ContactsV2TimeSchema,
})
export type ContactsGroupMember = z.output<typeof ContactsGroupMemberSchema>

/** Every group list is paged and carries the exact number of rows the filter matched. */
function paged<T extends z.ZodType>(item: T) {
  return z.strictObject({
    availability: ContactsGroupAvailabilitySchema,
    reason_code: z.string().min(1).nullable(),
    items: z.array(item),
    count: ContactsGroupCountSchema,
    page: z.number().int().positive(),
    page_size: z.number().int().positive(),
    /** `true` when more rows match than this page holds; the caller asks for the next page. */
    has_more: z.boolean(),
  })
}

export const ContactsGroupListSchema = paged(ContactsGroupSchema).safeExtend({
  /** Group-level actions this principal may take (`group.create`); empty when it may not. */
  actions: z.array(z.enum(['group.create'])),
})
export type ContactsGroupList = z.output<typeof ContactsGroupListSchema>

export const ContactsGroupMembersSchema = paged(ContactsGroupMemberSchema).safeExtend({
  group: ContactsGroupSchema.nullable(),
})
export type ContactsGroupMembers = z.output<typeof ContactsGroupMembersSchema>

/** `GET /api/contacts/:id/groups` — the groups this one contact is in, paged with an exact total. */
export const ContactsContactGroupsSchema = paged(
  ContactsGroupSchema.safeExtend({
    added_at: ContactsV2TimeSchema,
    added_by: ContactsGroupIdSchema,
  })
).safeExtend({
  /** What this principal may do here: add this contact to a group, or maintain the catalogue. */
  actions: z.array(z.enum(['group.assign', 'group.create'])),
})
export type ContactsContactGroups = z.output<typeof ContactsContactGroupsSchema>

export const ContactsGroupListQuerySchema = z.strictObject({
  search: z.string().trim().max(200).optional(),
  /**
   * Archived groups are history: they are listed only when asked for. Read strictly, because
   * `Boolean("false")` is `true` — only `true` and `1` mean yes.
   */
  include_archived: z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
    .optional()
    .transform((value) =>
      value === undefined ? undefined : value === true || value === 'true' || value === '1'
    ),
  page: z.coerce.number().int().min(1).max(10_000).optional(),
  page_size: z.coerce.number().int().min(1).max(100).optional(),
})
export type ContactsGroupListQuery = z.input<typeof ContactsGroupListQuerySchema>

export const ContactsGroupPageQuerySchema = z.strictObject({
  page: z.coerce.number().int().min(1).max(10_000).optional(),
  page_size: z.coerce.number().int().min(1).max(100).optional(),
})
export type ContactsGroupPageQuery = z.input<typeof ContactsGroupPageQuerySchema>

const groupName = z.string().trim().min(1).max(120)
const groupDescription = z
  .string()
  .trim()
  .max(2000)
  .nullable()
  .optional()
  .transform((value) => (value === '' ? null : value))

export const ContactsGroupCreateSchema = z.strictObject({
  name: groupName,
  description: groupDescription,
})
export type ContactsGroupCreate = z.input<typeof ContactsGroupCreateSchema>

/**
 * `PATCH /api/contacts/groups/:groupId`. `expected_version` is what the editor read; a group that
 * moved on since is refused with `version_conflict` rather than overwriting the other edit.
 * An absent field keeps its stored value, so two people editing different fields never collide.
 */
export const ContactsGroupUpdateSchema = z
  .strictObject({
    expected_version: z.number().int().positive(),
    name: groupName.optional(),
    description: groupDescription,
    archived: z.boolean().optional(),
  })
  .refine(
    (value) => Object.keys(value).some((key) => key !== 'expected_version'),
    'Nothing to change'
  )
export type ContactsGroupUpdate = z.input<typeof ContactsGroupUpdateSchema>

export const ContactsGroupErrorCodeSchema = z.enum([
  'unauthorized',
  'forbidden',
  'invalid_request',
  'not_found',
  /** The group tables do not exist yet (migration M6 is not applied on this database). */
  'schema_pending',
  'name_conflict',
  'version_conflict',
  'group_archived',
  'contact_in_trash',
  'contact_merged',
])
export type ContactsGroupErrorCode = z.output<typeof ContactsGroupErrorCodeSchema>
