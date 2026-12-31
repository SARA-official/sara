import { sql, type Kysely, type Selectable } from 'kysely'
import { getDatabase } from '../../../config/database'
import type { Database, ContactTable } from '../../../config/database'
import { ContactLifecycleService } from '../lifecycle/service'

/** The identity row plus the physical lifecycle column the identity view does not carry. */
export type ContactIdentityRow = Selectable<ContactTable> & { deleted_at: Date | null }

/** Lifecycle state read from `public.contact`, decided on the database clock. */
export interface ContactIdentityLifecycle {
  deleted_at: Date | null
  deleted_by: string | null
  purge_at: Date | null
  /** True only while the row is trashed and the database clock is before `purge_at`. */
  restorable: boolean
}

export interface ContactIdentityLabelRow {
  id: string
  name: string
  color_key: string
  sort_order: number
  archived_at: Date | null
  version: number
}

export interface ContactIdentityDetailRecord {
  person: ContactIdentityRow
  lifecycle: ContactIdentityLifecycle
  dbNow: Date
}

type IdentityDetailSqlRow = ContactIdentityRow & {
  deleted_by: string | null
  purge_at: Date | null
  restorable: boolean
  db_now: Date
}

/**
 * Identity reads use the additive security-invoker identity view. That view predates the
 * lifecycle columns and does not filter trashed rows, so every read joins the RLS-scoped
 * `public.contact` row for `deleted_at`/`deleted_by`/`purge_at` instead of presenting a trashed
 * contact as active.
 */
export interface ContactOriginFacts {
  candidate: {
    email_norm: string | null
    outbound_count: number | null
    inbound_count: number | null
    created_at: Date | null
  } | null
  links: Array<{
    source_provider: string | null
    name_quality: string | null
    linked_at: Date | null
  }>
}

export class ContactsIdentityRepository {
  private readonly db = getDatabase()

  async getById(id: string, tenantId: string): Promise<ContactIdentityRow | null> {
    const result = await sql<ContactIdentityRow>`
      SELECT v.id, v.tenant_id, v.title_before, v.first_name, v.last_name, v.title_after,
             v.gender, v.formality, v.nickname, v.avatar_url, v.avatar_storage_bucket,
             v.avatar_storage_path, v.avatar_content_type, v.avatar_uploaded_at,
             v.contacts, v.notes, v.metadata, v.linkedin_url, v.preferred_language, v.tags,
             v.created_at, v.updated_at, v.record_version, p.is_active, p.deleted_at
      FROM public.contact_identity_v2 v
      JOIN public.contact p ON p.id = v.id AND p.tenant_id = v.tenant_id
      WHERE v.id = ${id} AND v.tenant_id = ${tenantId}
      LIMIT 1
    `.execute(this.db)
    return result.rows[0] ?? null
  }

  /** One statement: identity, lifecycle, and the restore decision on the same database clock. */
  async getDetailRecord(
    id: string,
    tenantId: string,
    executor: Kysely<Database> = this.db
  ): Promise<ContactIdentityDetailRecord | null> {
    const result = await sql<IdentityDetailSqlRow>`
      SELECT v.id, v.tenant_id, v.title_before, v.first_name, v.last_name, v.title_after,
             v.gender, v.formality, v.nickname, v.avatar_url, v.avatar_storage_bucket,
             v.avatar_storage_path, v.avatar_content_type, v.avatar_uploaded_at,
             v.contacts, v.notes, v.metadata, v.linkedin_url, v.preferred_language, v.tags,
             v.created_at, v.updated_at, v.record_version,
             p.is_active, p.deleted_at, p.deleted_by, p.purge_at,
             (p.deleted_at IS NOT NULL AND p.purge_at IS NOT NULL
               AND clock.db_now < p.purge_at) AS restorable,
             clock.db_now
      FROM public.contact_identity_v2 v
      JOIN public.contact p ON p.id = v.id AND p.tenant_id = v.tenant_id
      CROSS JOIN (SELECT clock_timestamp() AS db_now) clock
      WHERE v.id = ${id} AND v.tenant_id = ${tenantId}
      LIMIT 1
    `.execute(executor)
    const row = result.rows[0]
    if (!row) return null
    const { deleted_by, purge_at, restorable, db_now, ...person } = row
    return {
      person,
      lifecycle: { deleted_at: person.deleted_at, deleted_by, purge_at, restorable },
      dbNow: db_now,
    }
  }

  /** Assigned, non-archived tenant labels in catalogue order. */
  async getLabels(
    id: string,
    tenantId: string,
    executor: Kysely<Database> = this.db
  ): Promise<ContactIdentityLabelRow[]> {
    const result = await sql<ContactIdentityLabelRow>`
      SELECT l.id, l.name, l.color_key, l.sort_order, l.archived_at, l.record_version AS version
      FROM public.contact_label_membership m
      JOIN public.contact_label l ON l.tenant_id = m.tenant_id AND l.id = m.label_id
      WHERE m.tenant_id = ${tenantId}::uuid AND m.contact_id = ${id}::uuid
        AND l.tenant_id = ${tenantId}::uuid AND l.archived_at IS NULL
      ORDER BY l.sort_order, l.name_norm, l.id
    `.execute(executor)
    return result.rows
  }

  async getRelationSummaries(
    id: string,
    tenantId: string,
    executor: Kysely<Database> = this.db
  ): Promise<Array<{ kind: string; count: number }>> {
    const result = await sql<{ kind: string; count: number }>`
      SELECT r.type AS kind, count(*)::integer AS count
      FROM public.contact_relation r
      JOIN public.contact source ON source.id = r.contact_id AND source.tenant_id = ${tenantId}
      JOIN public.contact target ON target.id = r.related_contact_id AND target.tenant_id = ${tenantId}
      WHERE r.tenant_id = ${tenantId} AND (r.contact_id = ${id} OR r.related_contact_id = ${id})
      GROUP BY r.type
    `.execute(executor)
    return result.rows
  }

  /** Recorded facts behind a contact's origin: the address candidate it came from, provider links. */
  async getOriginFacts(
    id: string,
    tenantId: string,
    candidateId: string | null,
    principalId: string,
    executor: Kysely<Database> = this.db
  ): Promise<ContactOriginFacts> {
    const candidate =
      candidateId && /^[0-9a-f-]{36}$/i.test(candidateId)
        ? ((
            await sql<ContactOriginFacts['candidate'] & object>`
              SELECT email_norm, outbound_count, inbound_count, created_at
              FROM public.contact_candidate
              WHERE id = ${candidateId}::uuid AND tenant_id = ${tenantId}::uuid AND user_id = ${principalId}::uuid
              UNION ALL
              SELECT email_norm, outbound_count, inbound_count, created_at
              FROM public.contact_email_import_candidate
              WHERE id = ${candidateId}::uuid AND tenant_id = ${tenantId}::uuid AND user_id = ${principalId}::uuid
              LIMIT 1
            `.execute(executor)
          ).rows[0] ?? null)
        : null
    const links = (
      await sql<ContactOriginFacts['links'][number]>`
        SELECT source_provider, name_quality, linked_at
        FROM public.contact_source_link
        WHERE person_id = ${id}::uuid AND tenant_id = ${tenantId}::uuid
          AND unlinked_at IS NULL
        ORDER BY linked_at
      `.execute(executor)
    ).rows
    return { candidate, links }
  }

  /**
   * Where a merged-away contact leads now: its redirect, followed to the end of the chain (a
   * target can itself be merged later). `null` = this contact was not merged away.
   */
  async getMergeRedirect(
    id: string,
    tenantId: string,
    executor: Kysely<Database> = this.db
  ): Promise<{ id: string; merged_at: Date; state: 'active' | 'trash' | 'missing' } | null> {
    const redirect = (
      await sql<{ target_id: string; created_at: Date }>`
        SELECT target_id, created_at FROM public.contact_merge_redirect
        WHERE tenant_id = ${tenantId}::uuid AND source_id = ${id}::uuid
        LIMIT 1
      `.execute(executor)
    ).rows[0]
    if (!redirect) return null
    const target = await new ContactLifecycleService(executor).resolveContact(
      tenantId,
      redirect.target_id
    )
    return { id: target.id, merged_at: redirect.created_at, state: target.state }
  }

  /** The same current, primary-first company the contacts list shows, so both surfaces agree. */
  async getPrimaryCompany(
    id: string,
    tenantId: string,
    executor: Kysely<Database> = this.db
  ): Promise<{ id: string; name: string; role_title: string | null } | null> {
    const result = await sql<{ id: string; name: string; role_title: string | null }>`
      SELECT c.id, c.name, nullif(btrim(cc.role_title), '') AS role_title
      FROM public.contact_company cc
      JOIN public.company c ON c.id = cc.company_id AND c.tenant_id = cc.tenant_id
      WHERE cc.contact_id = ${id} AND cc.tenant_id = ${tenantId} AND cc.is_current = true
      ORDER BY cc.is_primary DESC, cc.created_at DESC, c.id ASC
      LIMIT 1
    `.execute(executor)
    return result.rows[0] ?? null
  }
}

export const contactsIdentityRepository = new ContactsIdentityRepository()
