import type { FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'

export class ContactLabelError extends Error {
  constructor(
    readonly code:
      | 'unauthorized'
      | 'forbidden'
      | 'not_found'
      | 'version_conflict'
      | 'name_conflict'
      | 'catalogue_changed'
      | 'contact_in_trash'
      | 'contact_merged'
      | 'company_in_trash'
      | 'label_archived'
  ) {
    super(code)
  }
}

export interface ContactLabelRow {
  id: string
  name: string
  color_key: string
  sort_order: number
  archived_at: Date | null
  version: number
}

export interface ContactLabelUsageRow extends ContactLabelRow {
  contact_count: number
  company_count: number
}

export function contactActor(
  request: FastifyRequest,
  capability: 'read' | 'assign' | 'manage' = 'read'
) {
  const tenantId = request.tenantId
  const userId = request.user?.id
  if (!tenantId || !userId) throw new ContactLabelError('unauthorized')
  const role = request.tenantRole ?? request.user?.tenant_role
  if (
    capability === 'manage'
      ? role !== 'admin'
      : capability === 'assign'
        ? role !== 'admin' && role !== 'user'
        : role !== 'admin' && role !== 'user' && role !== 'viewer'
  )
    throw new ContactLabelError('forbidden')
  return { tenantId, userId }
}

export class ContactLabelService {
  constructor(private readonly db: Kysely<Database>) {}

  async list(request: FastifyRequest) {
    const { tenantId } = contactActor(request)
    return (
      await sql<ContactLabelUsageRow>`select l.id, l.name, l.color_key, l.sort_order, l.archived_at,
      l.record_version as version,
      (select count(*)::int from public.contact_label_membership m
        join public.contact c on c.tenant_id = m.tenant_id and c.id = m.contact_id
        where m.tenant_id = l.tenant_id and m.label_id = l.id and c.deleted_at is null
          and not exists (select 1 from public.contact_merge_redirect r
            where r.tenant_id = c.tenant_id and r.source_id = c.id)) as contact_count,
      (select count(*)::int from public.company_label_membership m
        join public.company co on co.tenant_id = m.tenant_id and co.id = m.company_id
        where m.tenant_id = l.tenant_id and m.label_id = l.id and co.deleted_at is null)
        as company_count
      from public.contact_label l where l.tenant_id = ${tenantId}::uuid
      order by (l.archived_at is not null), l.sort_order, l.name_norm, l.id`.execute(this.db)
    ).rows
  }

  async companyMemberships(request: FastifyRequest, companyId: string) {
    const { tenantId } = contactActor(request)
    const company = (
      await sql<{ id: string }>`select id from public.company
        where tenant_id = ${tenantId}::uuid and id = ${companyId}::uuid
          and deleted_at is null`.execute(this.db)
    ).rows[0]
    if (!company) throw new ContactLabelError('not_found')
    const items = (
      await sql<ContactLabelRow>`select l.id, l.name, l.color_key, l.sort_order, l.archived_at,
        l.record_version as version
        from public.company_label_membership m
        join public.contact_label l on l.tenant_id = m.tenant_id and l.id = m.label_id
        where m.tenant_id = ${tenantId}::uuid and m.company_id = ${companyId}::uuid
        order by (l.archived_at is not null), l.sort_order, l.name_norm, l.id`.execute(this.db)
    ).rows
    const role = request.tenantRole ?? request.user?.tenant_role
    return { items, can_write: role === 'admin' || role === 'user' }
  }

  async companyMembership(
    request: FastifyRequest,
    companyId: string,
    labelId: string,
    assigned: boolean
  ) {
    const { tenantId, userId } = contactActor(request, 'assign')
    return this.db.transaction().execute(async (trx) => {
      const company = (
        await sql<{ id: string; deleted_at: Date | null }>`select id, deleted_at
          from public.company where tenant_id = ${tenantId}::uuid and id = ${companyId}::uuid
          for update`.execute(trx)
      ).rows[0]
      if (!company) throw new ContactLabelError('not_found')
      if (company.deleted_at) throw new ContactLabelError('company_in_trash')
      const label = (
        await sql<{ id: string; archived_at: Date | null }>`select id, archived_at
          from public.contact_label where tenant_id = ${tenantId}::uuid and id = ${labelId}::uuid`
          .execute(trx)
      ).rows[0]
      if (!label) throw new ContactLabelError('not_found')
      if (assigned && label.archived_at) throw new ContactLabelError('label_archived')
      if (assigned) {
        await sql`insert into public.company_label_membership
          (tenant_id, company_id, label_id, source, actor_id)
          values (${tenantId}::uuid, ${companyId}::uuid, ${labelId}::uuid, 'manual', ${userId}::uuid)
          on conflict do nothing`.execute(trx)
      } else {
        await sql`delete from public.company_label_membership where tenant_id = ${tenantId}::uuid
          and company_id = ${companyId}::uuid and label_id = ${labelId}::uuid`.execute(trx)
      }
      return { company_id: companyId, label_id: labelId, assigned }
    })
  }

  async create(
    request: FastifyRequest,
    input: { name: string; colorKey: string; sortOrder: number }
  ) {
    const { tenantId, userId } = contactActor(request, 'manage')
    try {
      return (
        await sql<ContactLabelRow>`insert into public.contact_label
        (tenant_id, name, name_norm, color_key, sort_order, created_by)
        values (${tenantId}::uuid, ${input.name}, ${input.name.toLowerCase()}, ${input.colorKey},
          ${input.sortOrder}, ${userId}::uuid)
        returning id, name, color_key, sort_order, archived_at, record_version as version`.execute(
          this.db
        )
      ).rows[0]!
    } catch (error) {
      if (isUniqueViolation(error)) throw new ContactLabelError('name_conflict')
      throw error
    }
  }

  async update(
    request: FastifyRequest,
    id: string,
    input: {
      expectedVersion: number
      name?: string
      colorKey?: string
      sortOrder?: number
      archived?: boolean
    }
  ) {
    const { tenantId } = contactActor(request, 'manage')
    try {
      const row = (
        await sql<ContactLabelRow>`update public.contact_label
        set name = coalesce(${input.name ?? null}::text, name),
          name_norm = coalesce(${input.name?.toLowerCase() ?? null}::text, name_norm),
          color_key = coalesce(${input.colorKey ?? null}::text, color_key),
          sort_order = coalesce(${input.sortOrder ?? null}::integer, sort_order),
          archived_at = case when ${input.archived ?? null}::boolean is null then archived_at
            when ${input.archived ?? null}::boolean then coalesce(archived_at, now()) else null end,
          record_version = record_version + 1, updated_at = now()
        where tenant_id = ${tenantId}::uuid and id = ${id}::uuid
          and record_version = ${input.expectedVersion}
        returning id, name, color_key, sort_order, archived_at, record_version as version`.execute(
          this.db
        )
      ).rows[0]
      if (row) return row
    } catch (error) {
      if (isUniqueViolation(error)) throw new ContactLabelError('name_conflict')
      throw error
    }
    const exists = (
      await sql<{ id: string }>`select id from public.contact_label
      where tenant_id = ${tenantId}::uuid and id = ${id}::uuid`.execute(this.db)
    ).rows[0]
    throw new ContactLabelError(exists ? 'version_conflict' : 'not_found')
  }

  /**
   * Moves the whole catalogue into the given order in one transaction. Every label of the tenant
   * must be named exactly once with the version the editor saw; otherwise nothing moves and the
   * answer says whether a version changed or the catalogue gained or lost a label meanwhile.
   */
  async reorder(
    request: FastifyRequest,
    items: ReadonlyArray<{ id: string; expected_version: number }>
  ) {
    const { tenantId } = contactActor(request, 'manage')
    return this.db.transaction().execute(async (trx) => {
      const current = (
        await sql<{ id: string; version: number }>`select id, record_version as version
        from public.contact_label where tenant_id = ${tenantId}::uuid
        order by id for update`.execute(trx)
      ).rows
      const requested = new Map(items.map((item) => [item.id, item.expected_version]))
      if (current.length !== requested.size || current.some((label) => !requested.has(label.id)))
        throw new ContactLabelError('catalogue_changed')
      if (current.some((label) => requested.get(label.id) !== label.version))
        throw new ContactLabelError('version_conflict')
      for (const [index, item] of items.entries()) {
        await sql`update public.contact_label set sort_order = ${index},
          record_version = record_version + 1, updated_at = now()
          where tenant_id = ${tenantId}::uuid and id = ${item.id}::uuid
            and sort_order is distinct from ${index}`.execute(trx)
      }
      return (
        await sql<ContactLabelRow>`select id, name, color_key, sort_order, archived_at,
        record_version as version
        from public.contact_label where tenant_id = ${tenantId}::uuid
        order by (archived_at is not null), sort_order, name_norm, id`.execute(trx)
      ).rows
    })
  }

  async membership(request: FastifyRequest, contactId: string, labelId: string, assigned: boolean) {
    const { tenantId, userId } = contactActor(request, 'assign')
    return this.db.transaction().execute(async (trx) => {
      // A trashed contact is read-only until restored; a merged-away one is history, and its
      // labels live on the contact it was merged into.
      const contact = (
        await sql<{ id: string; deleted_at: Date | null; merged: boolean }>`select p.id,
          p.deleted_at, exists (select 1 from public.contact_merge_redirect r
            where r.tenant_id = p.tenant_id and r.source_id = p.id) as merged
        from public.contact p
        where p.tenant_id = ${tenantId}::uuid and p.id = ${contactId}::uuid`.execute(trx)
      ).rows[0]
      if (!contact) throw new ContactLabelError('not_found')
      if (contact.deleted_at) throw new ContactLabelError('contact_in_trash')
      if (contact.merged) throw new ContactLabelError('contact_merged')
      const label = (
        await sql<{ id: string; archived_at: Date | null }>`select id, archived_at
        from public.contact_label where tenant_id = ${tenantId}::uuid and id = ${labelId}::uuid`.execute(
          trx
        )
      ).rows[0]
      if (!label) throw new ContactLabelError('not_found')
      if (assigned && label.archived_at) throw new ContactLabelError('label_archived')
      if (assigned) {
        await sql`insert into public.contact_label_membership
          (tenant_id, contact_id, label_id, source, actor_id)
          values (${tenantId}::uuid, ${contactId}::uuid, ${labelId}::uuid, 'manual', ${userId}::uuid)
          on conflict do nothing`.execute(trx)
      } else {
        await sql`delete from public.contact_label_membership where tenant_id = ${tenantId}::uuid
          and contact_id = ${contactId}::uuid and label_id = ${labelId}::uuid`.execute(trx)
      }
      return { contact_id: contactId, label_id: labelId, assigned }
    })
  }
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '23505'
}
