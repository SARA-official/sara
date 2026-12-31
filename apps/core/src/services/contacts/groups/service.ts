import type { FastifyRequest } from 'fastify'
import { sql, type Kysely, type Transaction } from 'kysely'
import type {
  ContactsGroup,
  ContactsGroupCapability,
  ContactsGroupErrorCode,
  ContactsGroupMember,
} from '@sara/contracts'
import { getDatabase, type Database } from '../../../config/database'
import { getRequestActorContext } from '../../../middleware/request-context'
import { auditLogService } from '../../logging/AuditLogService'
import { resolveMutationContext, type MutationContext } from '../../logging/types'

/**
 * Maintained contact groups (owner decision D5, migration M6).
 *
 * A group is a hand-kept list: tenant-wide, owned by the person who created it, with no smart
 * filters and nothing derived. Membership rows are only ever written by a person, and every write
 * records who and when.
 *
 * The two tables arrive with `V20260919230900__contacts_groups_foundation.sql`. Until then this
 * service answers `schema_pending` — an unknown count and an empty list, never a measured zero,
 * and never a 500. The check is a catalogue lookup on each request, so it clears itself as soon as
 * the migration is applied; it is deliberately not cached.
 *
 * Concurrency: a group edit carries the `record_version` its editor read and is refused with
 * `version_conflict` if the row moved on, so one editor never silently overwrites another's
 * rename or description. Membership rows are idempotent (`on conflict do nothing` / a delete that
 * is a no-op), so two people adding the same contact cannot fail each other.
 */

export const GROUP_ERROR_STATUS: Record<ContactsGroupErrorCode, number> = {
  unauthorized: 401,
  forbidden: 403,
  invalid_request: 400,
  not_found: 404,
  schema_pending: 409,
  name_conflict: 409,
  version_conflict: 409,
  group_archived: 409,
  contact_in_trash: 409,
  contact_merged: 409,
}

export class ContactGroupError extends Error {
  constructor(
    readonly code: ContactsGroupErrorCode,
    message: string = code
  ) {
    super(message)
  }

  get status(): number {
    return GROUP_ERROR_STATUS[this.code]
  }
}

export const GROUP_SCHEMA_PENDING_REASON = 'contact_group_schema_pending'

type Executor = Kysely<Database> | Transaction<Database>

interface Actor {
  tenantId: string
  userId: string
  role: 'admin' | 'user' | 'viewer'
}

/** Reads need any tenant role; assigning needs a writing role; the catalogue needs one too. */
function actor(request: FastifyRequest, capability: 'read' | 'write'): Actor {
  const tenantId = request.tenantId
  const userId = request.user?.id
  if (!tenantId || !userId) throw new ContactGroupError('unauthorized')
  const raw = request.tenantRole ?? request.user?.tenant_role
  const role = raw === 'admin' || raw === 'user' || raw === 'viewer' ? raw : null
  if (!role) throw new ContactGroupError('forbidden')
  if (capability === 'write' && role === 'viewer') throw new ContactGroupError('forbidden')
  return { tenantId, userId, role }
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '23505'
}

interface GroupRow {
  id: string
  name: string
  description: string | null
  owner_user_id: string
  owner_name: string | null
  archived_at: Date | null
  member_count: string | number
  version: number
  added_at?: Date | null
  added_by?: string | null
}

/**
 * The group's own columns plus its owner's name and its exact member count. The count is a
 * correlated aggregate over the membership table, so it is the same number the member read pages.
 */
const groupColumns = (tenantId: string) => sql`g.id::text as id, g.name, g.description,
  g.owner_user_id::text as owner_user_id,
  (select coalesce(nullif(btrim(profile.display_name), ''), nullif(btrim(profile.full_name), ''))
     from public.user_profiles profile
     where profile.user_id = g.owner_user_id and profile.tenant_id = ${tenantId}::uuid
     limit 1) as owner_name,
  g.archived_at,
  (select count(*) from public.contact_group_membership m
     where m.tenant_id = g.tenant_id and m.group_id = g.id)::text as member_count,
  g.record_version as version`

function capabilitiesFor(row: GroupRow, current: Actor): ContactsGroupCapability[] {
  const maintains = current.role === 'admin' || row.owner_user_id === current.userId
  const capabilities: ContactsGroupCapability[] = []
  if (maintains) capabilities.push('edit', row.archived_at ? 'restore' : 'archive')
  // An archived group is history: nobody is added to it until it is restored.
  if (current.role !== 'viewer' && !row.archived_at) capabilities.push('assign')
  return capabilities
}

function presentGroup(row: GroupRow, current: Actor): ContactsGroup {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    owner_user_id: row.owner_user_id,
    owner_name: row.owner_name?.trim() ? row.owner_name.trim() : null,
    archived_at: row.archived_at ? row.archived_at.toISOString() : null,
    member_count: { value: Number(row.member_count), relation: 'exact' },
    version: Number(row.version),
    capabilities: capabilitiesFor(row, current),
  }
}

const PAGE_SIZE = 25

function paging(input: { page?: number; page_size?: number }) {
  const pageSize = Math.max(1, Math.min(100, Math.trunc(input.page_size ?? PAGE_SIZE)))
  const page = Math.max(1, Math.trunc(input.page ?? 1))
  return { page, pageSize, offset: (page - 1) * pageSize }
}

/** The empty, honest answer while M6 is not applied: nothing is known, so nothing is claimed. */
function pending<T>(page: number, pageSize: number, extra: T) {
  return {
    availability: 'schema_pending' as const,
    reason_code: GROUP_SCHEMA_PENDING_REASON,
    items: [],
    count: { value: null, relation: 'unknown' as const },
    page,
    page_size: pageSize,
    has_more: false,
    ...extra,
  }
}

export class ContactGroupService {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly audit = (
      executor: Executor,
      context: MutationContext,
      input: Parameters<typeof auditLogService.logMutation>[2]
    ) => auditLogService.logMutation(executor as never, context, input)
  ) {}

  /** Measured from the catalogue on every call: the code goes live with the migration. */
  async schemaReady(executor: Executor = this.db): Promise<boolean> {
    const result = await sql<{ ready: boolean }>`select
      to_regclass('public.contact_group') is not null
      and to_regclass('public.contact_group_membership') is not null as ready`.execute(executor)
    return result.rows[0]?.ready === true
  }

  private context(request: FastifyRequest, tenantId: string): MutationContext {
    return resolveMutationContext(tenantId, getRequestActorContext(request))
  }

  private async requireReady(executor: Executor = this.db): Promise<void> {
    if (!(await this.schemaReady(executor)))
      throw new ContactGroupError(
        'schema_pending',
        'Contact groups are not set up on this database'
      )
  }

  // ── Catalogue ────────────────────────────────────────────────────────────────────────────────

  async list(
    request: FastifyRequest,
    input: { search?: string; include_archived?: boolean; page?: number; page_size?: number } = {}
  ) {
    const current = actor(request, 'read')
    const { page, pageSize, offset } = paging(input)
    const create = current.role === 'viewer' ? [] : (['group.create'] as const)
    // Nothing can be maintained before the tables exist, so no action is offered that would fail.
    if (!(await this.schemaReady())) return pending(page, pageSize, { actions: [] })
    const term = input.search?.trim()
    const pattern = term ? `%${term.replace(/[\\%_]/g, (match) => `\\${match}`)}%` : null
    const where = sql`g.tenant_id = ${current.tenantId}::uuid
      ${input.include_archived ? sql`` : sql`and g.archived_at is null`}
      and (${pattern}::text is null or g.name ilike ${pattern}::text escape '\\')`
    const [countResult, rows] = await Promise.all([
      sql<{ total: string }>`select count(*)::text as total
        from public.contact_group g where ${where}`.execute(this.db),
      sql<GroupRow>`select ${groupColumns(current.tenantId)}
        from public.contact_group g where ${where}
        order by (g.archived_at is not null), g.name_norm, g.id
        limit ${pageSize} offset ${offset}`.execute(this.db),
    ])
    const total = Number(countResult.rows[0]?.total ?? 0)
    return {
      availability: 'ready' as const,
      reason_code: null,
      items: rows.rows.map((row) => presentGroup(row, current)),
      count: { value: total, relation: 'exact' as const },
      page,
      page_size: pageSize,
      has_more: offset + rows.rows.length < total,
      actions: [...create],
    }
  }

  /** One group with its members, paged, with the exact number of members it has. */
  async members(
    request: FastifyRequest,
    groupId: string,
    input: { page?: number; page_size?: number } = {}
  ) {
    const current = actor(request, 'read')
    const { page, pageSize, offset } = paging(input)
    if (!(await this.schemaReady())) return pending(page, pageSize, { group: null })
    const group = (
      await sql<GroupRow>`select ${groupColumns(current.tenantId)} from public.contact_group g
        where g.tenant_id = ${current.tenantId}::uuid and g.id = ${groupId}::uuid`.execute(this.db)
    ).rows[0]
    if (!group) throw new ContactGroupError('not_found', 'Group not found')
    const rows = (
      await sql<{
        contact_id: string
        display_name: string
        added_by: string
        added_at: Date
      }>`select m.contact_id::text as contact_id,
        coalesce(
          nullif(concat_ws(' ', nullif(btrim(p.first_name), ''), nullif(btrim(p.last_name), '')), ''),
          nullif(btrim(p.nickname), ''), nullif(btrim(p.contacts->>'email'), ''),
          m.contact_id::text) as display_name,
        m.added_by::text as added_by, m.added_at
        from public.contact_group_membership m
        join public.contact p on p.id = m.contact_id and p.tenant_id = m.tenant_id
        where m.tenant_id = ${current.tenantId}::uuid and m.group_id = ${groupId}::uuid
        order by lower(coalesce(
          nullif(concat_ws(' ', nullif(btrim(p.first_name), ''), nullif(btrim(p.last_name), '')), ''),
          nullif(btrim(p.nickname), ''), nullif(btrim(p.contacts->>'email'), ''),
          m.contact_id::text)), m.contact_id
        limit ${pageSize} offset ${offset}`.execute(this.db)
    ).rows
    const total = Number(group.member_count)
    const items: ContactsGroupMember[] = rows.map((row) => ({
      contact_id: row.contact_id,
      display_name: row.display_name,
      href: `/contacts/${row.contact_id}`,
      added_by: row.added_by,
      added_at: row.added_at.toISOString(),
    }))
    return {
      availability: 'ready' as const,
      reason_code: null,
      items,
      count: { value: total, relation: 'exact' as const },
      page,
      page_size: pageSize,
      has_more: offset + items.length < total,
      group: presentGroup(group, current),
    }
  }

  /** The groups one contact is in, paged, with the exact number of groups it belongs to. */
  async forContact(
    request: FastifyRequest,
    contactId: string,
    input: { page?: number; page_size?: number } = {}
  ) {
    const current = actor(request, 'read')
    const { page, pageSize, offset } = paging(input)
    const actions = current.role === 'viewer' ? [] : (['group.assign', 'group.create'] as const)
    // No "+" while the tables are missing: a control that cannot work is not offered at all.
    if (!(await this.schemaReady())) return pending(page, pageSize, { actions: [] })
    const contact = (
      await sql<{ id: string }>`select id from public.contact
        where tenant_id = ${current.tenantId}::uuid and id = ${contactId}::uuid`.execute(this.db)
    ).rows[0]
    if (!contact) throw new ContactGroupError('not_found', 'Contact not found')
    const where = sql`m.tenant_id = ${current.tenantId}::uuid and m.contact_id = ${contactId}::uuid`
    const [countResult, rows] = await Promise.all([
      sql<{ total: string }>`select count(*)::text as total
        from public.contact_group_membership m where ${where}`.execute(this.db),
      sql<GroupRow>`select ${groupColumns(current.tenantId)}, m.added_at, m.added_by::text as added_by
        from public.contact_group_membership m
        join public.contact_group g on g.tenant_id = m.tenant_id and g.id = m.group_id
        where ${where}
        order by (g.archived_at is not null), g.name_norm, g.id
        limit ${pageSize} offset ${offset}`.execute(this.db),
    ])
    const total = Number(countResult.rows[0]?.total ?? 0)
    return {
      availability: 'ready' as const,
      reason_code: null,
      items: rows.rows.map((row) => ({
        ...presentGroup(row, current),
        added_at: (row.added_at ?? new Date(0)).toISOString(),
        added_by: row.added_by ?? row.owner_user_id,
      })),
      count: { value: total, relation: 'exact' as const },
      page,
      page_size: pageSize,
      has_more: offset + rows.rows.length < total,
      actions: [...actions],
    }
  }

  // ── Catalogue writes ─────────────────────────────────────────────────────────────────────────

  async create(
    request: FastifyRequest,
    input: { name: string; description?: string | null }
  ): Promise<ContactsGroup> {
    const current = actor(request, 'write')
    await this.requireReady()
    const context = this.context(request, current.tenantId)
    return this.db.transaction().execute(async (trx) => {
      let created: { id: string }
      try {
        created = // `name_norm` is computed by the database, not here: the table's CHECK is
          // `name_norm = lower(btrim(name))`, and PostgreSQL's `lower` and JavaScript's
          // `toLowerCase` disagree on a few scripts. Letting one side do both keeps a name
          // like that a normal save instead of a check violation.
          (
            await sql<{ id: string }>`insert into public.contact_group
            (tenant_id, name, name_norm, description, owner_user_id)
            values (${current.tenantId}::uuid, btrim(${input.name}::text),
              lower(btrim(${input.name}::text)),
              ${input.description ?? null}, ${current.userId}::uuid)
            returning id::text as id`.execute(trx)
          ).rows[0]!
      } catch (error) {
        if (isUniqueViolation(error))
          throw new ContactGroupError('name_conflict', 'A group of that name already exists')
        throw error
      }
      const row = await this.readGroup(trx, current.tenantId, created.id)
      await this.audit(trx, context, {
        action: 'create',
        entityType: 'contact_group',
        entityId: created.id,
        revisions: [
          {
            tableName: 'contact_group',
            recordPk: created.id,
            op: 'I',
            after: { id: created.id, name: row.name, description: row.description },
          },
        ],
      })
      return presentGroup(row, current)
    })
  }

  private async readGroup(
    executor: Executor,
    tenantId: string,
    groupId: string,
    lock = false
  ): Promise<GroupRow> {
    const row = (
      await sql<GroupRow>`select ${groupColumns(tenantId)} from public.contact_group g
        where g.tenant_id = ${tenantId}::uuid and g.id = ${groupId}::uuid
        ${lock ? sql`for no key update` : sql``}`.execute(executor)
    ).rows[0]
    if (!row) throw new ContactGroupError('not_found', 'Group not found')
    return row
  }

  /**
   * Renames, re-describes, archives or restores one group. Only the fields sent change, and only
   * if the stored version is still the one the editor read — so a rename never swallows somebody
   * else's description change.
   */
  async update(
    request: FastifyRequest,
    groupId: string,
    input: {
      expected_version: number
      name?: string
      description?: string | null
      archived?: boolean
    }
  ): Promise<ContactsGroup> {
    const current = actor(request, 'write')
    await this.requireReady()
    const context = this.context(request, current.tenantId)
    return this.db.transaction().execute(async (trx) => {
      const before = await this.readGroup(trx, current.tenantId, groupId, true)
      if (current.role !== 'admin' && before.owner_user_id !== current.userId)
        throw new ContactGroupError('forbidden', 'Only the group owner or an admin may change it')
      if (Number(before.version) !== input.expected_version)
        throw new ContactGroupError('version_conflict', 'The group changed; reload it')
      const nextName = input.name ?? null
      try {
        await sql`update public.contact_group
          set name = coalesce(btrim(${nextName}::text), name),
            -- Computed by the database, like the insert, so the table's CHECK always holds.
            name_norm = coalesce(lower(btrim(${nextName}::text)), name_norm),
            description = case when ${input.description === undefined}::boolean then description
              else ${input.description ?? null}::text end,
            archived_at = case when ${input.archived ?? null}::boolean is null then archived_at
              when ${input.archived ?? null}::boolean then coalesce(archived_at, now())
              else null end,
            record_version = record_version + 1, updated_at = now()
          where tenant_id = ${current.tenantId}::uuid and id = ${groupId}::uuid`.execute(trx)
      } catch (error) {
        if (isUniqueViolation(error))
          throw new ContactGroupError('name_conflict', 'A group of that name already exists')
        throw error
      }
      const after = await this.readGroup(trx, current.tenantId, groupId)
      await this.audit(trx, context, {
        action: 'update',
        entityType: 'contact_group',
        entityId: groupId,
        revisions: [
          {
            tableName: 'contact_group',
            recordPk: groupId,
            op: 'U',
            before: {
              name: before.name,
              description: before.description,
              archived_at: before.archived_at,
            },
            after: {
              name: after.name,
              description: after.description,
              archived_at: after.archived_at,
            },
          },
        ],
      })
      return presentGroup(after, current)
    })
  }

  // ── Membership ───────────────────────────────────────────────────────────────────────────────

  /**
   * Adds or removes exactly one contact in one group. A trashed contact is read-only and a merged
   * one is history (its groups live on the contact it was merged into), so both are refused by
   * name rather than silently ignored. Adding is idempotent; removing a membership that is not
   * there answers `not_found` so the caller knows nothing was removed.
   */
  async setMembership(
    request: FastifyRequest,
    contactId: string,
    groupId: string,
    assigned: boolean
  ): Promise<{ contact_id: string; group_id: string; assigned: boolean }> {
    const current = actor(request, 'write')
    await this.requireReady()
    const context = this.context(request, current.tenantId)
    return this.db.transaction().execute(async (trx) => {
      const contact = (
        await sql<{ id: string; deleted_at: Date | null; merged: boolean }>`select p.id,
          p.deleted_at, exists (select 1 from public.contact_merge_redirect r
            where r.tenant_id = p.tenant_id and r.source_id = p.id) as merged
          from public.contact p
          where p.tenant_id = ${current.tenantId}::uuid and p.id = ${contactId}::uuid
          for no key update`.execute(trx)
      ).rows[0]
      if (!contact) throw new ContactGroupError('not_found', 'Contact not found')
      if (contact.deleted_at) throw new ContactGroupError('contact_in_trash')
      if (contact.merged) throw new ContactGroupError('contact_merged')
      const group = await this.readGroup(trx, current.tenantId, groupId)
      if (assigned && group.archived_at) throw new ContactGroupError('group_archived')
      if (assigned) {
        const inserted = (
          await sql<{ contact_id: string }>`insert into public.contact_group_membership
            (tenant_id, group_id, contact_id, added_by)
            values (${current.tenantId}::uuid, ${groupId}::uuid, ${contactId}::uuid,
              ${current.userId}::uuid)
            on conflict do nothing
            returning contact_id::text as contact_id`.execute(trx)
        ).rows[0]
        // Already a member: the answer is the same, and no second audit record is written.
        if (!inserted) return { contact_id: contactId, group_id: groupId, assigned }
      } else {
        const removed = (
          await sql<{ contact_id: string }>`delete from public.contact_group_membership
            where tenant_id = ${current.tenantId}::uuid and group_id = ${groupId}::uuid
              and contact_id = ${contactId}::uuid
            returning contact_id::text as contact_id`.execute(trx)
        ).rows[0]
        if (!removed) throw new ContactGroupError('not_found', 'The contact is not in this group')
      }
      await this.audit(trx, context, {
        action: assigned ? 'create' : 'delete',
        entityType: 'contact_group_membership',
        entityId: `${groupId}:${contactId}`,
        parentEntityType: 'contact',
        parentEntityId: contactId,
        revisions: [
          {
            tableName: 'contact_group_membership',
            recordPk: `${groupId}:${contactId}`,
            op: assigned ? 'I' : 'D',
            ...(assigned
              ? { after: { group_id: groupId, contact_id: contactId, added_by: current.userId } }
              : { before: { group_id: groupId, contact_id: contactId } }),
          },
        ],
      })
      return { contact_id: contactId, group_id: groupId, assigned }
    })
  }
}

let shared: ContactGroupService | null = null

/** The process-wide instance; created on first use so importing this module opens nothing. */
export function getContactGroupService(): ContactGroupService {
  shared ??= new ContactGroupService()
  return shared
}
