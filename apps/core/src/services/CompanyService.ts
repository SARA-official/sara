/**
 * Company Service
 *
 * Business logic for company CRUD operations
 */

import { ConflictError, ValidationError, NotFoundError, OperationError } from '../utils/errors'
import { getDatabase } from '../config/database'
import type { CompanyTable } from '../config/database'
import { sql, type Expression, type Kysely, type Selectable, type Transaction } from 'kysely'
import { jsonArrayFrom } from 'kysely/helpers/postgres'
import pg from 'pg'
import type { Database } from '../config/database'
import { auditLogService } from './logging/AuditLogService'
import { resolveMutationContext } from './logging/types'
import type { RequestActorContext } from './logging/types'
import { getKnowledgeJobService } from './KnowledgeJobService'
import { preparedObjectRegistrationService } from './prepared-metadata'
import { employmentHistoryReady } from './contacts/relations/employmentSchema'
import { touchContactsForCompanyLinkChanges } from './contacts/relations/ContactRelationWriteService'
import { noteService, type CreateNoteInput, type PreparedNoteCreate } from './NoteService'
import { companyProfileService } from './CompanyProfileService'
import { COMPANY_ORGANISATION_KINDS, COMPANY_RELATIONSHIP_TYPES, type CompanyProfileChange } from '../records/company/fields'
import { writeCompanyProfile } from '../records/company/writeProfile'
import { emailHost, registrableDomain } from './senderDomainClassification'
import { companyMasterPlanTitle, companyStructuredMetadata, verifyCompanySourceRefs, type CompanyStructuredFields } from './CompanyStructuredFields'
export { companyStructuredMetadata, companySourceReadContainsUrl, verifyCompanySourceRefs } from './CompanyStructuredFields'
export type { CompanyStructuredFields } from './CompanyStructuredFields'

type CompanyPersonRow = Pick<
  Selectable<Database['contact']>,
  'tenant_id' | 'first_name' | 'last_name' | 'contacts' | 'linkedin_url'
> &
  Pick<
    Selectable<Database['contact_company']>,
    'contact_id' | 'role_title' | 'department' | 'is_primary' | 'is_current'
  > & {
    contact_company_id: string
    is_company_primary_contact: boolean | null
    started_at: Date | string | null
  }

const parseDate = pg.types.getTypeParser(pg.types.builtins.DATE)
const parseTimestamp = pg.types.getTypeParser(pg.types.builtins.TIMESTAMPTZ)

function parseJsonTimestamp(value: string) {
  // Postgres JSON uses a T separator; pg's text parser expects a space.
  return parseTimestamp(value.replace('T', ' '))
}

function mapCompanyPerson(row: CompanyPersonRow) {
  return {
    id: row.contact_id,
    tenant_id: row.tenant_id,
    first_name: row.first_name,
    last_name: row.last_name,
    email: row.contacts?.email || null,
    phone: row.contacts?.phone || null,
    linkedin_url: row.linkedin_url,
    role_title: row.role_title || row.contacts?.role || null,
    department: row.department,
    is_primary: row.is_company_primary_contact ?? row.is_primary,
    is_current: row.is_current,
    started_at: typeof row.started_at === 'string' ? parseDate(row.started_at) : row.started_at,
    contact_company_id: row.contact_company_id,
  }
}

function emptyCompanyMasterPlanInput(
  tenantId: string,
  ownerId: string,
  companyId: string,
  companyName: string
): CreateNoteInput {
  return {
    tenantId,
    ownerId,
    title: companyMasterPlanTitle(companyName),
    initialMarkdown: '',
    links: [{ entity_type: 'company', entity_id: companyId, link_type: 'related' }],
  }
}

export { COMPANY_RELATIONSHIP_TYPES, COMPANY_ORGANISATION_KINDS }
export interface CompanyClassification {
  relationship_type: (typeof COMPANY_RELATIONSHIP_TYPES)[number] | null
  organisation_kind: (typeof COMPANY_ORGANISATION_KINDS)[number] | null
  version: string | null
}
export type CompanyClassificationPatch = Partial<Omit<CompanyClassification, 'version'>>
interface CompanyClassificationHistory {
  id: string
  before: CompanyClassificationPatch
  after: CompanyClassificationPatch
  actor_type: 'user' | 'ai_employee' | 'system'
  actor_id: string
  source: string
  created_at: Date
}

export type CompanyActivity = 'active' | 'inactive' | 'all'

export interface CompanyListFilters {
  industries?: readonly string[]
  size?: string
  projects?: readonly string[]
  search?: string
}

/** Server-only automatic producer hooks inside the canonical company creation transaction. */
export interface CompanyCreateAutomationContext {
  resolveExisting(trx: Transaction<Database>): Promise<Selectable<CompanyTable> | null>
  enrichExisting(
    trx: Transaction<Database>,
    company: Selectable<CompanyTable>
  ): Promise<{ company: Selectable<CompanyTable>; changed: boolean }>
}

export class CompanyService {
  private async classificationHistory(
    executor: ReturnType<typeof getDatabase> | Transaction<Database>,
    companyId: string,
    tenantId: string,
    limit: number,
    offset = 0
  ): Promise<CompanyClassificationHistory[]> {
    return (
      await sql<CompanyClassificationHistory>`
      SELECT r.id,
        COALESCE((SELECT jsonb_object_agg(key, value) FROM jsonb_each(r.before)
          WHERE key IN ('relationship_type', 'organisation_kind') AND key = ANY(r.changed_fields)), '{}'::jsonb) AS before,
        COALESCE((SELECT jsonb_object_agg(key, value) FROM jsonb_each(r.after)
          WHERE key IN ('relationship_type', 'organisation_kind') AND key = ANY(r.changed_fields)), '{}'::jsonb) AS after,
        a.actor_type, a.actor_id, a.source, r.created_at
      FROM audit_revisions r
      JOIN audit_activity a ON a.tenant_id = r.tenant_id AND a.id = r.activity_id
        AND a.created_at = r.activity_created_at
      WHERE r.tenant_id = ${tenantId}::uuid AND r.table_name = 'company'
        AND lower(r.record_pk) = ${companyId} AND r.op = 'U'
        AND r.changed_fields && ARRAY['relationship_type', 'organisation_kind']::text[]
      ORDER BY COALESCE((r.after ->> 'classification_written_at')::timestamptz, r.created_at) DESC, r.id DESC
      LIMIT ${limit} OFFSET ${offset}
    `.execute(executor)
    ).rows
  }

  async getClassification(companyId: string, tenantId: string): Promise<CompanyClassification> {
    companyId = companyId.toLowerCase()
    // Read fields and their history version from one snapshot, including for read-only roles.
    return getDatabase()
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (trx) => {
        const row = (
          await sql<Omit<CompanyClassification, 'version'>>`
        SELECT relationship_type, organisation_kind FROM company
        WHERE tenant_id = ${tenantId}::uuid AND id = ${companyId}::uuid
          AND deleted_at IS NULL
      `.execute(trx)
        ).rows[0]
        if (!row) throw new NotFoundError('Company')
        const latest = (await this.classificationHistory(trx, companyId, tenantId, 1))[0]
        return { ...row, version: latest?.id ?? null }
      })
  }

  async getClassificationHistory(companyId: string, tenantId: string, page = 1, pageSize = 25) {
    companyId = companyId.toLowerCase()
    await this.requireActiveCompany(companyId, tenantId)
    if (
      !Number.isSafeInteger(page) ||
      page < 1 ||
      !Number.isSafeInteger(pageSize) ||
      pageSize < 1 ||
      pageSize > 100 ||
      !Number.isSafeInteger((page - 1) * pageSize)
    )
      throw new ValidationError('Invalid history page')
    const rows = await this.classificationHistory(
      getDatabase(),
      companyId,
      tenantId,
      pageSize + 1,
      (page - 1) * pageSize
    )
    return {
      items: rows.slice(0, pageSize),
      page,
      page_size: pageSize,
      has_more: rows.length > pageSize,
    }
  }

  /** Canonical writer for both manual classification and stale-safe Undo. No inferred defaults. */
  async setClassification(
    companyId: string,
    tenantId: string,
    patch: CompanyClassificationPatch,
    // Undefined: the caller's own write decides what was read before, as for a change in the chat.
    expectedVersion: string | null | undefined,
    actorContext: RequestActorContext,
    undoHistoryId?: string,
    within?: Transaction<Database>
  ): Promise<CompanyClassification> {
    companyId = companyId.toLowerCase()
    const forUser = actorContext.actorType === 'user' || actorContext.actorType === 'ai_employee' && Boolean(actorContext.principalUserId)
    if (actorContext.tenantId !== tenantId || !forUser) {
      throw new ValidationError('Classification requires an authenticated tenant user')
    }
    const validPatch = (value: CompanyClassificationPatch) => {
      if (
        Object.keys(value).some(
          (key) => !['relationship_type', 'organisation_kind'].includes(key)
        ) ||
        (value.relationship_type !== undefined &&
          value.relationship_type !== null &&
          !COMPANY_RELATIONSHIP_TYPES.includes(value.relationship_type)) ||
        (value.organisation_kind !== undefined &&
          value.organisation_kind !== null &&
          !COMPANY_ORGANISATION_KINDS.includes(value.organisation_kind))
      ) {
        throw new ValidationError('Invalid company classification')
      }
    }
    validPatch(patch)
    const run = async (trx: Transaction<Database>): Promise<CompanyClassification> => {
        const before = (
          await sql<Omit<CompanyClassification, 'version'>>`
        SELECT relationship_type, organisation_kind FROM company
        WHERE tenant_id = ${tenantId}::uuid AND id = ${companyId}::uuid
          AND deleted_at IS NULL FOR UPDATE
      `.execute(trx)
        ).rows[0]
        if (!before) throw new NotFoundError('Company')
        const latest = (await this.classificationHistory(trx, companyId, tenantId, 1))[0]
        if (expectedVersion !== undefined && (latest?.id ?? null) !== expectedVersion)
          throw new ConflictError('Company classification changed; reload before saving')
        if (undoHistoryId) {
          if (
            !latest ||
            latest.id !== undoHistoryId ||
            latest.source === 'company.classification.undo'
          ) {
            throw new ConflictError('This classification change can no longer be undone')
          }
          const fields = ['relationship_type', 'organisation_kind'] as const
          patch = {}
          for (const field of fields) {
            if (!Object.prototype.hasOwnProperty.call(latest.after, field)) continue
            if (
              before[field] !== latest.after[field] ||
              !Object.prototype.hasOwnProperty.call(latest.before, field)
            ) {
              throw new ConflictError('Company classification changed; reload before undoing')
            }
            // Assigning each field separately retains its own enum type.
            if (field === 'relationship_type')
              patch.relationship_type = latest.before.relationship_type
            else patch.organisation_kind = latest.before.organisation_kind
          }
          validPatch(patch)
        }
        if (Object.keys(patch).length === 0)
          throw new ValidationError('No classification fields supplied')
        const after = {
          relationship_type:
            patch.relationship_type === undefined
              ? before.relationship_type
              : patch.relationship_type,
          organisation_kind:
            patch.organisation_kind === undefined
              ? before.organisation_kind
              : patch.organisation_kind,
        }
        if (
          after.relationship_type === before.relationship_type &&
          after.organisation_kind === before.organisation_kind
        ) {
          return {
            relationship_type: before.relationship_type,
            organisation_kind: before.organisation_kind,
            version: latest?.id ?? null,
          }
        }
        // The existing updated_at trigger uses transaction start time; retain write-order provenance
        // separately in audit history so contending transactions cannot reorder classification revisions.
        const saved = (
          await sql<{
            classification_written_at: string
          }>`UPDATE company SET relationship_type = ${after.relationship_type},
        organisation_kind = ${after.organisation_kind}, updated_at = clock_timestamp()
        WHERE tenant_id = ${tenantId}::uuid AND id = ${companyId}::uuid AND deleted_at IS NULL RETURNING clock_timestamp()::text AS classification_written_at`.execute(
            trx
          )
        ).rows[0]
        await auditLogService.logMutation(
          trx,
          resolveMutationContext(tenantId, {
            ...actorContext,
            source: undoHistoryId ? 'company.classification.undo' : 'company.classification.manual',
          }),
          {
            action: 'update',
            entityType: 'company',
            entityId: companyId,
            revisions: [
              {
                tableName: 'company',
                recordPk: companyId,
                op: 'U',
                before,
                after: { ...after, classification_written_at: saved.classification_written_at },
              },
            ],
          }
        )
        const revision = (await this.classificationHistory(trx, companyId, tenantId, 1))[0]
        return { ...after, version: revision.id }
    }
    return within ? run(within) : getDatabase().transaction().execute(run)
  }

  private normalizeDomain(value: string | null | undefined): string | null {
    if (!value) return null
    const trimmed = value.trim().toLowerCase()
    if (!trimmed) return null
    const withoutProtocol = trimmed.replace(/^https?:\/\//, '').replace(/^www\./, '')
    const domain = withoutProtocol.split('/')[0]?.trim()
    return domain || null
  }

  private async requireActiveCompany(companyId: string, tenantId: string): Promise<void> {
    if (!(await this.getByIdForTenant(companyId, tenantId))) {
      throw new NotFoundError('Company not found')
    }
  }

  /** Serialize company-page affiliation edits without conflicting with FK KEY SHARE locks. */
  private async lockCompanyContacts(
    trx: Transaction<Database>,
    companyId: string,
    tenantId: string,
    contactIds: readonly string[],
    includePrimaryContacts = false
  ): Promise<{ active: Set<string>; locked: string[] }> {
    const company = await trx
      .selectFrom('company')
      .select('id')
      .where('id', '=', companyId)
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
      .forNoKeyUpdate()
      .executeTakeFirst()
    if (!company) throw new NotFoundError('Company not found')
    const others = includePrimaryContacts
      ? await trx
          .selectFrom('contact_company')
          .select('contact_id')
          .where('tenant_id', '=', tenantId)
          .where('company_id', '=', companyId)
          .where('is_current', '=', true)
          .execute()
      : []
    const ids = [
      ...new Set(
        [...contactIds, ...others.map((row) => row.contact_id)].map((id) => id.toLowerCase())
      ),
    ].sort()
    const active = new Set<string>()
    const locked: string[] = []
    for (const id of ids) {
      const contact = await trx
        .selectFrom('contact')
        .select(['id', 'deleted_at'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .forNoKeyUpdate()
        .executeTakeFirst()
      if (contact) {
        locked.push(contact.id.toLowerCase())
        if (!contact.deleted_at) active.add(contact.id.toLowerCase())
      }
    }
    return { active, locked }
  }

  private rethrowMasterPlanBindingConflict(error: unknown): never {
    const databaseError = error as { code?: string; constraint?: string }
    if (
      databaseError?.code === '23505' &&
      databaseError.constraint === 'ux_company_tenant_master_plan_note'
    ) {
      throw new OperationError(
        'This note is already the master plan of another company',
        'COMPANY_MASTER_PLAN_NOTE_BOUND',
        409
      )
    }
    throw error
  }

  /**
   * List non-deleted companies for identity/relation callers, including inactive by default.
   */
  async list(tenantId: string, activity: CompanyActivity = 'all'): Promise<any[]> {
    const db = getDatabase()
    let query = db
      .selectFrom('company')
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
      .selectAll()
      .select(sql<boolean>`not company.is_active and exists (
        select 1 from object_ref r where r.tenant_id = company.tenant_id
          and r.object_type = 'company' and r.object_id = company.id and r.source_kind = 'agent_created'
      )`.as('is_internal'))
    if (activity !== 'all') query = query.where('is_active', '=', activity === 'active')
    return query.execute()
  }

  private companyListScope(
    tenantId: string,
    favouriteUserId: string,
    assignee: { kind: 'user' | 'agent'; id: string } | undefined,
    labelIds: string[],
    favouritesOnly: boolean,
    activity: CompanyActivity,
    filters: CompanyListFilters = {}
  ) {
    let query = getDatabase()
      .selectFrom('company')
      .where('company.tenant_id', '=', tenantId)
      .where('company.deleted_at', 'is', null)

    if (activity !== 'all') query = query.where('company.is_active', '=', activity === 'active')
    if (assignee) {
      query = query.where(({ exists, selectFrom }) =>
        exists(
          selectFrom('company_assignee as ca')
            .select('ca.id')
            .whereRef('ca.tenant_id', '=', 'company.tenant_id')
            .whereRef('ca.company_id', '=', 'company.id')
            .where(
              assignee.kind === 'user' ? 'ca.assignee_user_profile_id' : 'ca.assigned_agent_id',
              '=',
              assignee.id
            )
        )
      )
    }
    if (labelIds.length) {
      query = query.where(sql<boolean>`exists (
        select 1 from public.company_label_membership clm
        join public.contact_label label
          on label.tenant_id = clm.tenant_id and label.id = clm.label_id
        where clm.tenant_id = company.tenant_id and clm.company_id = company.id
          and clm.label_id = any(${labelIds}::uuid[])
          and label.archived_at is null
      )`)
    }
    if (favouritesOnly) query = query.where(this.companyFavouriteMatch(favouriteUserId))
    if (filters.industries?.length) {
      query = query.where(
        sql<boolean>`coalesce(company.industry, '') = any(${filters.industries}::text[])`
      )
    }
    if (filters.size !== undefined) query = query.where('company.size', '=', filters.size)
    if (filters.projects?.length) {
      query = query.where(sql<boolean>`exists (
        select 1 from public.project p
        where p.tenant_id = company.tenant_id and p.company_id = company.id
          and p.name = any(${filters.projects}::text[])
      )`)
    }
    const search = filters.search?.trim()
    if (search) {
      query = query.where(sql<boolean>`(
        strpos(lower(company.name), lower(${search})) > 0
        or strpos(lower(company.industry), lower(${search})) > 0
        or strpos(lower(company.website), lower(${search})) > 0
        or strpos(lower(company.size), lower(${search})) > 0
      )`)
    }
    return query
  }

  private companyFavouriteMatch(userId: string) {
    return sql<boolean>`exists (
      select 1 from public.company_favourite favourite
      where favourite.tenant_id = company.tenant_id
        and favourite.company_id = company.id
        and favourite.user_id = ${userId}::uuid
        and favourite.is_favourite = true
    )`
  }

  private companyListItems(scope: ReturnType<CompanyService['companyListScope']>, userId: string) {
    return scope.selectAll().select([
      this.companyFavouriteMatch(userId).as('is_favourite'),
      sql<number>`coalesce((select favourite.record_version
        from public.company_favourite favourite
        where favourite.tenant_id = company.tenant_id
          and favourite.company_id = company.id
          and favourite.user_id = ${userId}::uuid), 0)::integer`.as('favourite_version'),
    ])
  }

  async listPage(
    tenantId: string,
    page: number,
    pageSize: number,
    favouriteUserId: string,
    assignee?: { kind: 'user' | 'agent'; id: string },
    labelIds: string[] = [],
    favouritesOnly = false,
    favouritesFirst = false,
    activity: CompanyActivity = 'active',
    filters: CompanyListFilters = {}
  ) {
    const scope = this.companyListScope(
      tenantId, favouriteUserId, assignee, labelIds, favouritesOnly, activity, filters
    )
    const companyItems = this.companyListItems(scope, favouriteUserId)
    const orderedCompanyItems = favouritesFirst
      ? companyItems.orderBy('is_favourite', 'desc')
      : companyItems
    const [totalRow, items] = await Promise.all([
      scope.select((eb) => eb.fn.countAll().as('total')).executeTakeFirst(),
      orderedCompanyItems
        .orderBy('name', 'asc')
        .orderBy('id', 'asc')
        .limit(pageSize)
        .offset((page - 1) * pageSize)
        .execute(),
    ])
    return { items, total: Number(totalRow?.total ?? 0) }
  }

  async getListCandidates(
    tenantId: string,
    userId: string,
    assignee?: { kind: 'user' | 'agent'; id: string },
    labelIds: string[] = [],
    favouritesOnly = false,
    activity: CompanyActivity = 'active',
    filters: CompanyListFilters = {}
  ) {
    return this.companyListScope(tenantId, userId, assignee, labelIds, favouritesOnly, activity, filters)
      .select(['id', 'name', 'industry', 'size', 'created_at', 'updated_at'])
      .select(this.companyFavouriteMatch(userId).as('is_favourite'))
      .orderBy('name', 'asc')
      .orderBy('id', 'asc')
      .execute()
  }

  async getListItems(tenantId: string, userId: string, activity: CompanyActivity, ids: string[]) {
    if (!ids.length) return []
    const scope = this.companyListScope(tenantId, userId, undefined, [], false, activity)
    const items = await this.companyListItems(scope, userId).where('id', 'in', ids).execute()
    const byId = new Map(items.map((item) => [item.id, item]))
    return ids.flatMap((id) => {
      const item = byId.get(id)
      return item ? [item] : []
    })
  }

  async getListContactProjection(companyIds: string[], tenantId: string) {
    if (companyIds.length === 0) return []
    const db = getDatabase()
    const result = await sql<{
      company_id: string
      total_count: string
      id: string
      first_name: string
      last_name: string
    }>`
      select ranked.company_id, ranked.total_count, ranked.id, ranked.first_name, ranked.last_name
      from (
        select cc.company_id, c.id, c.first_name, c.last_name,
          count(*) over (partition by cc.company_id)::text as total_count,
          row_number() over (
            partition by cc.company_id
            order by cc.is_company_primary_contact desc nulls last, c.last_name, c.first_name, c.id
          ) as preview_rank
        from contact_company cc
        inner join contact c on c.id = cc.contact_id and c.tenant_id = cc.tenant_id
        where cc.tenant_id = ${tenantId}::uuid
          and cc.company_id = any(${sql`${companyIds}::uuid[]`})
          and cc.is_current = true
          and c.deleted_at is null
      ) ranked
      where ranked.preview_rank <= 2
      order by ranked.company_id, ranked.preview_rank
    `.execute(db)
    return result.rows
  }

  async getListProjectProjection(companyIds: string[], tenantId: string) {
    if (companyIds.length === 0) return []
    const db = getDatabase()
    const result = await sql<{
      company_id: string
      total_count: string
      id: string
      name: string
      status: string
    }>`
      select ranked.company_id, ranked.total_count, ranked.id, ranked.name, ranked.status
      from (
        select p.company_id, p.id, p.name, p.status,
          count(*) over (partition by p.company_id)::text as total_count,
          row_number() over (
            partition by p.company_id
            order by p.updated_at desc, p.name, p.id
          ) as preview_rank
        from project p
        where p.tenant_id = ${tenantId}::uuid
          and p.company_id = any(${sql`${companyIds}::uuid[]`})
      ) ranked
      where ranked.preview_rank <= 2
      order by ranked.company_id, ranked.preview_rank
    `.execute(db)
    return result.rows
  }

  async getListLabelProjection(companyIds: string[], tenantId: string) {
    if (companyIds.length === 0) return []
    const db = getDatabase()
    const result = await sql<{ company_id: string; label_id: string }>`
      select membership.company_id, membership.label_id
      from public.company_label_membership membership
      inner join public.contact_label label
        on label.tenant_id = membership.tenant_id and label.id = membership.label_id
      where membership.tenant_id = ${tenantId}::uuid
        and membership.company_id = any(${companyIds}::uuid[])
        and label.archived_at is null
      order by membership.company_id, label.sort_order, label.name_norm, label.id
    `.execute(db)
    return result.rows
  }

  private companyProjects(tenantId: string) {
    return getDatabase()
      .selectFrom('project')
      .innerJoin('company', (join) =>
        join
          .onRef('company.id', '=', 'project.company_id')
          .onRef('company.tenant_id', '=', 'project.tenant_id')
      )
      .where('project.tenant_id', '=', tenantId)
      .where('project.company_id', 'is not', null)
      .where('company.deleted_at', 'is', null)
  }

  async getProjectFilterOptions(tenantId: string) {
    return this.companyProjects(tenantId)
      .select([
        'project.id',
        'project.company_id',
        'project.name',
        'project.status',
        'project.priority',
      ])
      .orderBy('project.name', 'asc')
      .orderBy('project.id', 'asc')
      .execute()
  }

  async getActiveListProjectFacets(tenantId: string) {
    return this.companyProjects(tenantId)
      .where('company.is_active', '=', true)
      .select(['project.name', sql<string>`count(distinct company.id)`.as('company_count')])
      .groupBy('project.name')
      .execute()
  }

  /**
   * Get company by ID
   */
  async getById(id: string): Promise<any | null> {
    const db = getDatabase()
    const company = await db
      .selectFrom('company')
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .selectAll()
      .executeTakeFirst()

    return company || null
  }

  async getByIdForTenant(id: string, tenantId: string): Promise<any | null> {
    const company = await this.selectActiveCompany(getDatabase(), id, tenantId)
      .selectAll()
      .executeTakeFirst()

    return company || null
  }

  private selectActiveCompany(db: Kysely<Database>, id: string, tenantId: string) {
    return db
      .selectFrom('company')
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
  }

  async getMasterPlan(companyId: string, tenantId: string): Promise<{
    company_id: string
    state: 'none' | 'active' | 'trashed' | 'unavailable'
    note: null | {
      id: string
      title: string
      deleted_at: Date | null
      current_asset_version_id: string | null
      current_version_number: number | null
      version_count: number
      updated_at: Date
      last_saved_at: Date | null
      last_saved_by: {
        kind: 'user' | 'agent' | 'unknown'
        id: string | null
        name: string | null
      }
    }
  }> {
    const db = getDatabase()
    const result = await sql<{
      company_id: string
      master_plan_note_id: string | null
      note_id: string | null
      note_title: string | null
      note_status: string | null
      note_deleted_at: Date | null
      note_updated_at: Date | null
      current_asset_version_id: string | null
      current_version_number: number | null
      version_count: number | null
      last_saved_at: Date | null
      last_saved_by_id: string | null
      last_saved_by_kind: 'user' | 'agent' | 'unknown'
      last_saved_by_name: string | null
    }>`
      SELECT
        c.id AS company_id,
        c.master_plan_note_id,
        n.id AS note_id,
        n.title AS note_title,
        n.status AS note_status,
        n.deleted_at AS note_deleted_at,
        n.updated_at AS note_updated_at,
        n.current_asset_version_id,
        current_note_version.version_number AS current_version_number,
        CASE WHEN n.id IS NULL THEN NULL ELSE (
          SELECT count(*)::integer
          FROM note_versions all_versions
          WHERE all_versions.tenant_id = n.tenant_id
            AND all_versions.note_id = n.id
        ) END AS version_count,
        current_asset_version.created_at AS last_saved_at,
        current_asset_version.created_by AS last_saved_by_id,
        CASE
          WHEN profile.id IS NOT NULL THEN 'user'
          WHEN saved_agent.id IS NOT NULL THEN 'agent'
          ELSE 'unknown'
        END AS last_saved_by_kind,
        COALESCE(
          NULLIF(btrim(profile.display_name), ''),
          NULLIF(btrim(profile.full_name), ''),
          NULLIF(btrim(profile.email), ''),
          NULLIF(btrim(saved_agent.display_name), ''),
          NULLIF(btrim(saved_agent.name), '')
        ) AS last_saved_by_name
      FROM company c
      LEFT JOIN notes n
        ON n.id = c.master_plan_note_id
        AND n.tenant_id = c.tenant_id
      LEFT JOIN note_versions current_note_version
        ON current_note_version.tenant_id = n.tenant_id
        AND current_note_version.note_id = n.id
        AND current_note_version.asset_version_id = n.current_asset_version_id
      LEFT JOIN asset_versions current_asset_version
        ON current_asset_version.id = n.current_asset_version_id
      LEFT JOIN LATERAL (
        SELECT up.id, up.user_id, up.display_name, up.full_name, up.email
        FROM user_profiles up
        WHERE up.tenant_id = n.tenant_id
          AND (
            up.id = current_asset_version.created_by
            OR up.user_id = current_asset_version.created_by
          )
        ORDER BY (up.id = current_asset_version.created_by) DESC
        LIMIT 1
      ) profile ON true
      LEFT JOIN agent saved_agent
        ON saved_agent.id = current_asset_version.created_by
        AND saved_agent.tenant_id = n.tenant_id
      WHERE c.id = ${companyId}
        AND c.tenant_id = ${tenantId}
        AND c.deleted_at IS NULL
    `.execute(db)

    const row = result.rows[0]
    if (!row) throw new NotFoundError('Company')
    if (!row.master_plan_note_id) return { company_id: companyId, state: 'none', note: null }
    if (!row.note_id) return { company_id: companyId, state: 'unavailable', note: null }

    const deleted = row.note_deleted_at !== null || row.note_status === 'deleted'
    return {
      company_id: companyId,
      state: deleted ? 'trashed' : 'active',
      note: {
        id: row.note_id,
        title: row.note_title ?? '',
        deleted_at: row.note_deleted_at,
        current_asset_version_id: row.current_asset_version_id,
        current_version_number: row.current_version_number,
        version_count: row.version_count ?? 0,
        updated_at: row.note_updated_at!,
        last_saved_at: row.last_saved_at,
        last_saved_by: {
          kind: row.last_saved_by_kind,
          id: row.last_saved_by_id,
          name: row.last_saved_by_name,
        },
      },
    }
  }

  private async assignMasterPlanNote(
    trx: any,
    company: { id: string; tenant_id: string; master_plan_note_id: string | null },
    noteId: string,
    expectedCurrentNoteId: string | null,
    actorContext?: RequestActorContext
  ): Promise<void> {
    if (company.master_plan_note_id === noteId) return
    if (company.master_plan_note_id !== expectedCurrentNoteId) {
      throw new OperationError(
        'The company master plan changed before this assignment was saved',
        'COMPANY_MASTER_PLAN_CHANGED',
        409,
        { current_note_id: company.master_plan_note_id }
      )
    }

    const note = await trx
      .selectFrom('notes')
      .select(['id', 'tenant_id', 'status', 'deleted_at'])
      .where('id', '=', noteId)
      .where('tenant_id', '=', company.tenant_id)
      .executeTakeFirst()
    if (!note || note.deleted_at || note.status === 'deleted') {
      throw new NotFoundError('Active note')
    }

    const existingOwner = await sql<{ id: string }>`
      SELECT id
      FROM company
      WHERE tenant_id = ${company.tenant_id}
        AND master_plan_note_id = ${noteId}
        AND id <> ${company.id}
      LIMIT 1
    `.execute(trx)
    if (existingOwner.rows[0]) {
      throw new OperationError(
        'This note is already the master plan of another company',
        'COMPANY_MASTER_PLAN_NOTE_BOUND',
        409
      )
    }

    const updatedResult = await sql<Record<string, unknown>>`
      UPDATE company
      SET master_plan_note_id = ${noteId}, updated_at = now()
      WHERE id = ${company.id}
        AND tenant_id = ${company.tenant_id}
        AND deleted_at IS NULL
      RETURNING *
    `.execute(trx)
    const updated = updatedResult.rows[0]
    if (!updated) throw new NotFoundError('Company')

    const context = resolveMutationContext(company.tenant_id, actorContext)
    await auditLogService.logMutation(trx, context, {
      action: 'update',
      entityType: 'company',
      entityId: company.id,
      revisions: [
        {
          tableName: 'company',
          recordPk: company.id,
          op: 'U',
          before: company as Record<string, unknown>,
          after: updated,
        },
      ],
    })
  }

  async createMasterPlanNoteIfMissing(
    companyId: string,
    tenantId: string,
    createNote: (companyName: string, trx: any) => Promise<string>,
    actorContext?: RequestActorContext
  ): Promise<{ noteId: string; created: boolean }> {
    const db = getDatabase()
    try {
      return await db.transaction().execute(async (trx) => {
        const companyResult = await sql<{
          id: string
          tenant_id: string
          master_plan_note_id: string | null
          name: string
        }>`
          SELECT *
          FROM company
          WHERE id = ${companyId}
            AND tenant_id = ${tenantId}
            AND deleted_at IS NULL
          FOR UPDATE
        `.execute(trx)
        const company = companyResult.rows[0]
        if (!company) throw new NotFoundError('Company')
        if (company.master_plan_note_id) {
          return { noteId: company.master_plan_note_id, created: false }
        }

        // Serialize explicit create clicks before invoking NoteService so only one note is made.
        const noteId = await createNote(company.name, trx)
        await this.assignMasterPlanNote(trx, company, noteId, null, actorContext)
        return { noteId, created: true }
      })
    } catch (error) {
      return this.rethrowMasterPlanBindingConflict(error)
    }
  }

  async setMasterPlanNote(
    companyId: string,
    tenantId: string,
    noteId: string,
    expectedCurrentNoteId: string | null,
    actorContext?: RequestActorContext
  ): Promise<void> {
    const db = getDatabase()
    try {
      await db.transaction().execute(async (trx) => {
        const companyResult = await sql<{
          id: string
          tenant_id: string
          master_plan_note_id: string | null
        }>`
          SELECT *
          FROM company
          WHERE id = ${companyId}
            AND tenant_id = ${tenantId}
            AND deleted_at IS NULL
          FOR UPDATE
        `.execute(trx)
        const company = companyResult.rows[0]
        if (!company) throw new NotFoundError('Company')
        await this.assignMasterPlanNote(trx, company, noteId, expectedCurrentNoteId, actorContext)
      })
    } catch (error) {
      this.rethrowMasterPlanBindingConflict(error)
    }
  }

  /**
   * Create a new company
   */
  async create(
    data: {
      tenant_id: string
      name: string
      website?: string | null
      industry?: string | null
      size?: string | null
      contacts?: Record<string, any>
      metadata?: Record<string, any>
      profile?: CompanyProfileChange
    } & CompanyStructuredFields,
    actorContext?: RequestActorContext,
    automation?: CompanyCreateAutomationContext,
    internalTransaction?: Transaction<Database>
  ): Promise<any> {
    const ownerId =
      actorContext?.actorType === 'user' ? actorContext.actorId : actorContext?.principalUserId
    if (!ownerId) {
      throw new OperationError(
        'Company creation requires an authenticated user to own its initial master plan',
        'COMPANY_MASTER_PLAN_OWNER_REQUIRED',
        403
      )
    }

    const db = getDatabase()
    const context = resolveMutationContext(data.tenant_id, actorContext)
    const { vat_id, services, source_refs, profile, ...storedData } = data
    let preparedMasterPlan: PreparedNoteCreate | null = null
    let company: Selectable<CompanyTable>
    try {
      const insert = async (trx: Transaction<Database>) => {
        await verifyCompanySourceRefs(trx, data.tenant_id, ownerId, source_refs ?? [])
        if (automation) {
          const existing = await automation.resolveExisting(trx)
          if (existing) {
            const applied = await automation.enrichExisting(trx, existing)
            if (applied.changed)
              await auditLogService.logMutation(trx, context, {
                action: 'update',
                entityType: 'company',
                entityId: existing.id,
                revisions: [
                  {
                    tableName: 'company',
                    recordPk: existing.id,
                    op: 'U',
                    before: existing as unknown as Record<string, unknown>,
                    after: applied.company as unknown as Record<string, unknown>,
                  },
                ],
              })
            return applied.company
          }
        }
        // Serialize the existing tenant/name rule so concurrent requests cannot both pass the lookup.
        await sql`select pg_advisory_xact_lock(
          hashtextextended(${`${data.tenant_id}:${data.name}`}::text, 0)
        )`.execute(trx)

        // Check if company already exists
        const existing = await trx
          .selectFrom('company')
          .where('tenant_id', '=', data.tenant_id)
          .where('name', '=', data.name)
          .where('deleted_at', 'is', null)
          .selectAll()
          .executeTakeFirst()

        if (existing) {
          throw new OperationError(
            'Company with this name already exists for this tenant',
            'COMPANY_NAME_EXISTS',
            409,
            { existing_company_id: existing.id }
          )
        }

        let company = await trx
          .insertInto('company')
          .values({
            ...storedData,
            ...(automation || internalTransaction ? { is_active: false } : {}),
            id: crypto.randomUUID(),
            website: data.website ?? null,
            industry: data.industry ?? null,
            size: data.size ?? null,
            contacts: data.contacts ?? {},
            metadata: companyStructuredMetadata({ ...data.metadata,
              ...(!automation && !data.metadata?.source && actorContext?.actorType === 'ai_employee'
                ? { source: 'canonical-agent', agent_id: actorContext.actorId } : {}) },
              { vat_id, services, source_refs }),
            created_at: new Date(),
            updated_at: new Date(),
          })
          .returningAll()
          .executeTakeFirstOrThrow()

        const noteInput = emptyCompanyMasterPlanInput(
          data.tenant_id,
          ownerId,
          company.id,
          company.name
        )
        preparedMasterPlan = await noteService.prepareCreate(noteInput, actorContext)
        const createdNote = await noteService.createWithinTransaction(
          trx,
          noteInput,
          actorContext,
          preparedMasterPlan
        )
        company = await trx
          .updateTable('company')
          .set({ master_plan_note_id: createdNote.id, updated_at: new Date() })
          .where('id', '=', company.id)
          .where('tenant_id', '=', company.tenant_id)
          .returningAll()
          .executeTakeFirstOrThrow()

        await auditLogService.logMutation(trx, context, {
          action: 'create',
          entityType: 'company',
          entityId: company.id,
          revisions: [
            {
              tableName: 'company',
              recordPk: company.id,
              op: 'I',
              after: company as Record<string, unknown>,
            },
          ],
        })

        if (profile) {
          await writeCompanyProfile({ trx, tenantId: company.tenant_id, companyId: company.id }, profile, actorContext, this)
          company = await trx.selectFrom('company').selectAll().where('id', '=', company.id).where('tenant_id', '=', company.tenant_id).executeTakeFirstOrThrow()
        }
        return company
      }
      if (internalTransaction) return await insert(internalTransaction)
      company = await db.transaction().execute(insert)
    } catch (error) {
      if (preparedMasterPlan) {
        try {
          await noteService.cleanupFailedCreate(preparedMasterPlan)
        } catch (cleanupError) {
          console.error('[CompanyService] Failed to clean up uncommitted master plan', cleanupError)
        }
      }
      throw error
    }
    if (automation && !preparedMasterPlan) {
      const reference = await db
        .selectFrom('object_ref')
        .select('id')
        .where('tenant_id', '=', company.tenant_id)
        .where('object_type', '=', 'company')
        .where('object_id', '=', company.id)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
      if (!reference)
        await preparedObjectRegistrationService.registerCompanyById(company.tenant_id, company.id, {
          fullEnrichmentEligible: false,
        })
      return company
    }
    if (!preparedMasterPlan) {
      throw new OperationError(
        'Company creation did not prepare its master plan',
        'INVALID_STATE',
        500
      )
    }
    if (automation) {
      // The automatic master plan is empty. Its canonical storage/link/audit already committed;
      // registering this empty note would opt it into the default full AI enrichment flow.
      await preparedObjectRegistrationService.registerCompanyById(company.tenant_id, company.id, {
        fullEnrichmentEligible: false,
      })
      return company
    }
    await noteService.afterCreateCommitted(data.tenant_id, preparedMasterPlan.noteId)
    void getKnowledgeJobService()
      .enqueueEntityRefresh({
        tenantId: company.tenant_id,
        entityType: 'company',
        entityId: company.id,
        source: 'company_service.create',
      })
      .catch((error) =>
        console.error('[KnowledgeJobService] Failed to enqueue company create refresh', error)
      )
    void preparedObjectRegistrationService.registerCompanyById(company.tenant_id, company.id)
    return company
  }

  /** Change list activity without changing identity, knowledge or lifecycle. */
  async setActive(
    id: string,
    tenantId: string,
    isActive: boolean,
    actorContext?: RequestActorContext,
    within?: Transaction<Database>
  ): Promise<{ id: string; is_active: boolean }> {
    const run = async (trx: Transaction<Database>) => {
      const existing = await trx
        .selectFrom('company')
        .select(['id', 'is_active'])
        .where('id', '=', id)
        .where('tenant_id', '=', tenantId)
        .where('deleted_at', 'is', null)
        .forUpdate()
        .executeTakeFirst()
      if (!existing) throw new OperationError('Company not found', 'NOT_FOUND', 404)
      if (existing.is_active === isActive) return existing

      const updated = await trx
        .updateTable('company')
        .set({ is_active: isActive })
        .where('id', '=', existing.id)
        .where('tenant_id', '=', tenantId)
        .returning(['id', 'is_active'])
        .executeTakeFirst()
      if (!updated) throw new OperationError('Company not found', 'NOT_FOUND', 404)

      await auditLogService.logMutation(trx, resolveMutationContext(tenantId, actorContext), {
        action: 'update',
        entityType: 'company',
        entityId: updated.id,
        revisions: [{
          tableName: 'company',
          recordPk: updated.id,
          op: 'U',
          before: { is_active: existing.is_active },
          after: { is_active: updated.is_active },
        }],
      })
      return updated
    }
    return within ? run(within) : getDatabase().transaction().execute(run)
  }

  /**
   * Update a company
   */
  async update(
    id: string,
    tenantId: string,
    data: Partial<Pick<CompanyTable, 'name' | 'website' | 'industry' | 'size'>> & CompanyStructuredFields & { profile?: CompanyProfileChange },
    actorContext?: RequestActorContext
  ): Promise<any> {
    const db = getDatabase()
    const { vat_id, services, source_refs, profile, ...storedData } = data
    const updated = await db.transaction().execute(async (trx) => {
      const principalId = actorContext?.actorType === 'user' ? actorContext.actorId : actorContext?.principalUserId
      if (source_refs?.length && !principalId) throw new OperationError('Authenticated principal required for company provenance.', 'COMPANY_SOURCE_UNVERIFIED', 403)
      await verifyCompanySourceRefs(trx, tenantId, principalId ?? '', source_refs ?? [])
      if (data.name !== undefined) {
        await sql`select pg_advisory_xact_lock(
          hashtextextended(${`${tenantId}:${data.name}`}::text, 0)
        )`.execute(trx)
      }

      const company = await trx
        .selectFrom('company')
        .where('id', '=', id)
        .where('tenant_id', '=', tenantId)
        .where('deleted_at', 'is', null)
        .selectAll()
        .forUpdate()
        .executeTakeFirst()

      if (!company) {
        throw new NotFoundError('Company not found')
      }

      if (data.name !== undefined) {
        const duplicate = await trx
          .selectFrom('company')
          .where('tenant_id', '=', tenantId)
          .where('name', '=', data.name)
          .where('id', '!=', id)
          .where('deleted_at', 'is', null)
          .select('id')
          .executeTakeFirst()
        if (duplicate) {
          throw new OperationError(
            'Company with this name already exists for this tenant',
            'COMPANY_NAME_EXISTS',
            409,
            { existing_company_id: duplicate.id }
          )
        }
      }

      const context = resolveMutationContext(company.tenant_id, actorContext)
      const updated = await trx
        .updateTable('company')
        .set({
          ...storedData,
          ...(vat_id !== undefined || services !== undefined || source_refs !== undefined
            ? { metadata: companyStructuredMetadata(company.metadata ?? {}, { vat_id, services, source_refs }) } : {}),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .where('tenant_id', '=', tenantId)
        .returningAll()
        .executeTakeFirst()

      if (!updated) throw new NotFoundError('Company not found')

      await auditLogService.logMutation(trx, context, {
        action: 'update',
        entityType: 'company',
        entityId: updated.id,
        revisions: [
          {
            tableName: 'company',
            recordPk: updated.id,
            op: 'U',
            before: company as Record<string, unknown>,
            after: updated as Record<string, unknown>,
          },
        ],
      })

      if (!profile) return updated
      await writeCompanyProfile({ trx, tenantId, companyId: updated.id }, profile, actorContext, this)
      return trx.selectFrom('company').selectAll().where('id', '=', updated.id).where('tenant_id', '=', tenantId).executeTakeFirstOrThrow()
    })
    void getKnowledgeJobService()
      .enqueueEntityRefresh({
        tenantId: updated.tenant_id,
        entityType: 'company',
        entityId: updated.id,
        source: 'company_service.update',
      })
      .catch((error) =>
        console.error('[KnowledgeJobService] Failed to enqueue company update refresh', error)
      )
    void preparedObjectRegistrationService.registerCompanyById(updated.tenant_id, updated.id)
    return updated
  }

  /**
   * Apply one server-reviewed Setup finding inside the caller's transaction.
   *
   * This is the canonical Company write seam for Setup. It locks the active company, compares the
   * value the run reviewed, and writes only the four fields the normal Company editor owns. Empty
   * fills therefore cannot overwrite a user edit, and accepted replacement suggestions fail stale
   * instead of applying to a value the reviewer did not see.
   */
  async applySetupFieldWithinTransaction(
    trx: Transaction<Database>,
    input: {
      companyId: string
      tenantId: string
      field: 'name' | 'website' | 'industry' | 'size'
      proposedValue: string
      expectedCurrentValue: string | null
      emptyOnly: boolean
    },
    actorContext: RequestActorContext
  ): Promise<{ applied: boolean; currentValue: string | null; company: CompanyTable }> {
    const company = await trx
      .selectFrom('company')
      .selectAll()
      .where('id', '=', input.companyId)
      .where('tenant_id', '=', input.tenantId)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst()
    if (!company) throw new NotFoundError('Company not found')

    const currentValue = company[input.field]
    const currentText = typeof currentValue === 'string' ? currentValue : null
    const isEmpty = currentText == null || currentText.trim() === ''
    if (input.emptyOnly ? !isEmpty : currentText !== input.expectedCurrentValue) {
      return { applied: false, currentValue: currentText, company }
    }

    const proposedText = input.proposedValue.trim()
    const proposedValue =
      input.field === 'website' && proposedText && !/^https?:\/\//i.test(proposedText)
        ? `https://${proposedText}`
        : proposedText
    if (!proposedValue) throw new ValidationError('Company Setup value must not be empty')

    if (input.field === 'name') {
      await sql`select pg_advisory_xact_lock(
        hashtextextended(${`${input.tenantId}:${proposedValue}`}::text, 0)
      )`.execute(trx)
      const duplicate = await trx
        .selectFrom('company')
        .select('id')
        .where('tenant_id', '=', input.tenantId)
        .where('name', '=', proposedValue)
        .where('id', '!=', input.companyId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
      if (duplicate) {
        throw new OperationError(
          'Company with this name already exists for this tenant',
          'COMPANY_NAME_EXISTS',
          409,
          { existing_company_id: duplicate.id }
        )
      }
    }

    const updated = await trx
      .updateTable('company')
      .set({ [input.field]: proposedValue, updated_at: new Date() })
      .where('id', '=', input.companyId)
      .where('tenant_id', '=', input.tenantId)
      .where('deleted_at', 'is', null)
      .returningAll()
      .executeTakeFirst()
    if (!updated) throw new NotFoundError('Company not found')

    await auditLogService.logMutation(trx, resolveMutationContext(input.tenantId, actorContext), {
      action: 'update',
      entityType: 'company',
      entityId: updated.id,
      revisions: [
        {
          tableName: 'company',
          recordPk: updated.id,
          op: 'U',
          before: company as Record<string, unknown>,
          after: updated as Record<string, unknown>,
        },
      ],
    })

    return { applied: true, currentValue: proposedValue, company: updated }
  }

  /**
   * Undo of a Setup fill: empties one field again, only while it still holds exactly the value
   * Setup wrote. `name` is never filled directly (it is never empty), so it cannot be undone here.
   */
  async clearSetupFieldWithinTransaction(
    trx: Transaction<Database>,
    input: {
      companyId: string
      tenantId: string
      field: 'website' | 'industry' | 'size'
      expectedCurrentValue: string
    },
    actorContext: RequestActorContext
  ): Promise<{ cleared: boolean; currentValue: string | null }> {
    const company = await trx
      .selectFrom('company')
      .selectAll()
      .where('id', '=', input.companyId)
      .where('tenant_id', '=', input.tenantId)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst()
    if (!company) throw new NotFoundError('Company not found')

    const currentValue = company[input.field]
    const currentText = typeof currentValue === 'string' ? currentValue : null
    if (currentText !== input.expectedCurrentValue) {
      return { cleared: false, currentValue: currentText }
    }

    const updated = await trx
      .updateTable('company')
      .set({ [input.field]: null, updated_at: new Date() })
      .where('id', '=', input.companyId)
      .where('tenant_id', '=', input.tenantId)
      .where('deleted_at', 'is', null)
      .returningAll()
      .executeTakeFirst()
    if (!updated) throw new NotFoundError('Company not found')

    await auditLogService.logMutation(trx, resolveMutationContext(input.tenantId, actorContext), {
      action: 'update',
      entityType: 'company',
      entityId: updated.id,
      revisions: [
        {
          tableName: 'company',
          recordPk: updated.id,
          op: 'U',
          before: company as Record<string, unknown>,
          after: updated as Record<string, unknown>,
        },
      ],
    })
    return { cleared: true, currentValue: null }
  }

  afterSetupFieldsCommitted(tenantId: string, companyId: string): void {
    void getKnowledgeJobService()
      .enqueueEntityRefresh({
        tenantId,
        entityType: 'company',
        entityId: companyId,
        source: 'company_service.setup',
      })
      .catch((error) =>
        console.error('[KnowledgeJobService] Failed to enqueue company Setup refresh', error)
      )
    void preparedObjectRegistrationService.registerCompanyById(tenantId, companyId)
  }

  /** Move a company to Trash while preserving every dependent relationship. */
  async delete(id: string, tenantId: string, actorContext?: RequestActorContext): Promise<void> {
    const db = getDatabase()
    let deletedTenantId: string | null = null
    await db.transaction().execute(async (trx) => {
      const company = await trx
        .selectFrom('company')
        .where('id', '=', id)
        .where('tenant_id', '=', tenantId)
        .where('deleted_at', 'is', null)
        .selectAll()
        .forUpdate()
        .executeTakeFirst()

      if (!company) {
        throw new NotFoundError('Company not found')
      }

      const context = resolveMutationContext(company.tenant_id, actorContext)
      const deletedAt = new Date()
      const purgeAt = new Date(deletedAt.getTime() + 30 * 24 * 60 * 60 * 1000)
      const deleted = await trx
        .updateTable('company')
        .set({
          deleted_at: deletedAt,
          deleted_by: context.actorId,
          purge_at: purgeAt,
          updated_at: deletedAt,
        })
        .where('id', '=', id)
        .where('tenant_id', '=', tenantId)
        .where('deleted_at', 'is', null)
        .returningAll()
        .executeTakeFirst()

      if (!deleted) throw new NotFoundError('Company not found')
      deletedTenantId = company.tenant_id

      await auditLogService.logMutation(trx, context, {
        action: 'delete',
        entityType: 'company',
        entityId: id,
        revisions: [
          {
            tableName: 'company',
            recordPk: id,
            op: 'U',
            before: company as Record<string, unknown>,
            after: deleted as Record<string, unknown>,
          },
        ],
      })
    })
    if (deletedTenantId) {
      await getKnowledgeJobService().invalidatePrimaryEntity(deletedTenantId, 'company', id)
    }
  }

  async listTrashPage(tenantId: string, page: number, pageSize: number) {
    const db = getDatabase()
    const offset = (page - 1) * pageSize
    const [totalRow, items] = await Promise.all([
      db
        .selectFrom('company')
        .where('tenant_id', '=', tenantId)
        .where('deleted_at', 'is not', null)
        .select((eb) => eb.fn.countAll().as('total'))
        .executeTakeFirst(),
      db
        .selectFrom('company')
        .where('tenant_id', '=', tenantId)
        .where('deleted_at', 'is not', null)
        .selectAll()
        .orderBy('deleted_at', 'desc')
        .orderBy('id', 'desc')
        .limit(pageSize)
        .offset(offset)
        .execute(),
    ])
    return { items, total: Number(totalRow?.total ?? 0) }
  }

  async getTrashByIdForTenant(
    tenantId: string,
    companyId: string
  ): Promise<{
    company_id: string
    name: string
    deleted_by: string | null
    deleted_at: Date | null
    purge_at: Date | null
  } | null> {
    const company = await getDatabase()
      .selectFrom('company')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', companyId)
      .where('deleted_at', 'is not', null)
      .select([
        'id as company_id',
        'name',
        'deleted_by',
        'deleted_at',
        'purge_at',
      ])
      .executeTakeFirst()

    return company ?? null
  }

  async restore(id: string, tenantId: string, actorContext?: RequestActorContext): Promise<any> {
    const db = getDatabase()
    const restored = await db.transaction().execute(async (trx) => {
      const company = await trx
        .selectFrom('company')
        .where('id', '=', id)
        .where('tenant_id', '=', tenantId)
        .where('deleted_at', 'is not', null)
        .selectAll()
        .forUpdate()
        .executeTakeFirst()
      if (!company) throw new NotFoundError('Company not found in Trash')
      if (!company.purge_at || company.purge_at.getTime() <= Date.now()) {
        throw new OperationError(
          'The company restore window has expired',
          'COMPANY_RESTORE_EXPIRED',
          409
        )
      }

      await sql`select pg_advisory_xact_lock(
        hashtextextended(${`${tenantId}:${company.name}`}::text, 0)
      )`.execute(trx)
      const duplicate = await trx
        .selectFrom('company')
        .where('tenant_id', '=', tenantId)
        .where('name', '=', company.name)
        .where('id', '!=', id)
        .where('deleted_at', 'is', null)
        .select('id')
        .executeTakeFirst()
      if (duplicate) {
        throw new OperationError(
          'Company with this name already exists for this tenant',
          'COMPANY_NAME_EXISTS',
          409,
          { existing_company_id: duplicate.id }
        )
      }

      const context = resolveMutationContext(company.tenant_id, actorContext)
      const restored = await trx
        .updateTable('company')
        .set({
          deleted_at: null,
          deleted_by: null,
          purge_at: null,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .where('tenant_id', '=', tenantId)
        .where('deleted_at', 'is not', null)
        .returningAll()
        .executeTakeFirst()
      if (!restored) throw new NotFoundError('Company not found in Trash')

      await auditLogService.logMutation(trx, context, {
        action: 'restore',
        entityType: 'company',
        entityId: id,
        revisions: [
          {
            tableName: 'company',
            recordPk: id,
            op: 'U',
            before: company as Record<string, unknown>,
            after: restored as Record<string, unknown>,
          },
        ],
      })
      return restored
    })

    void getKnowledgeJobService()
      .enqueueEntityRefresh({
        tenantId: restored.tenant_id,
        entityType: 'company',
        entityId: restored.id,
        source: 'company_service.restore',
      })
      .catch((error) =>
        console.error('[KnowledgeJobService] Failed to enqueue company restore refresh', error)
      )
    void preparedObjectRegistrationService.registerCompanyById(restored.tenant_id, restored.id)
    return restored
  }

  /**
   * Get all people associated with a company
   */
  async getPeople(companyId: string, tenantId: string): Promise<any[]> {
    await this.requireActiveCompany(companyId, tenantId)
    const rows = await this.selectCompanyPeople(getDatabase(), companyId, tenantId).execute()
    return rows.map(mapCompanyPerson)
  }

  private selectCompanyPeople(
    db: Kysely<Database>,
    companyId: string | Expression<string>,
    tenantId: string | Expression<string>
  ) {
    return db
      .selectFrom('contact_company')
      .innerJoin('contact', 'contact.id', 'contact_company.contact_id')
      .where('contact_company.company_id', '=', companyId)
      .where('contact_company.tenant_id', '=', tenantId)
      .where('contact_company.is_current', '=', true)
      .select([
        'contact_company.contact_id',
        'contact.tenant_id',
        'contact.first_name',
        'contact.last_name',
        'contact.contacts',
        'contact.linkedin_url',
        'contact_company.role_title',
        'contact_company.department',
        'contact_company.is_primary',
        'contact_company.is_current',
        'contact_company.started_at',
        // The joined SELECT * previously returned contact.id for the duplicate id column.
        'contact.id as contact_company_id',
        // Read the split flag when the column exists, with the old flag as the mapper fallback.
        sql<boolean | null>`(to_jsonb(contact_company)->>'is_company_primary_contact')::boolean`.as(
          'is_company_primary_contact'
        ),
      ])
  }

  async addContactsByDomain(
    companyId: string,
    tenantId: string
  ): Promise<{
    company_id: string
    company_name: string
    domain: string
    matched_contacts: number
    created_links: number
  }> {
    await this.requireActiveCompany(companyId, tenantId)
    const db = getDatabase()
    const company = await db
      .selectFrom('company')
      .selectAll()
      .where('id', '=', companyId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()

    if (!company) {
      throw new NotFoundError('Company not found')
    }

    const websiteHost = this.normalizeDomain(company.website)
    if (!websiteHost) {
      throw new ValidationError('Company has no domain yet')
    }
    // Match on the registrable domain of the website, so a contact on mail.example.com belongs to
    // a company whose website is example.com (or shop.example.com). A host the shared rule cannot
    // parse keeps the former exact-host match.
    const domain = registrableDomain(websiteHost) ?? websiteHost
    const onCompanyDomain = (email: string): boolean => {
      const host = emailHost(email)
      const registrable = registrableDomain(host)
      return registrable ? registrable === domain : email.endsWith(`@${domain}`)
    }

    const candidates = await db
      .selectFrom('contact')
      .select(['id', 'contacts'])
      .where('tenant_id', '=', tenantId)
      // Contacts in the Trash are never linked.
      .where(sql<boolean>`deleted_at IS NULL`)
      .where(sql<boolean>`CAST(coalesce(contacts, '{}'::jsonb) AS TEXT) ILIKE ${`%${domain}%`}`)
      .execute()

    const matchingContactIds = candidates
      .filter((row) => {
        const primary =
          typeof row.contacts?.email === 'string' ? row.contacts.email.toLowerCase() : null
        const extras = Array.isArray(row.contacts?.emails) ? row.contacts.emails : []
        const extraValues = extras
          .map((entry: any) =>
            typeof entry?.value === 'string'
              ? entry.value.toLowerCase()
              : typeof entry?.email === 'string'
                ? entry.email.toLowerCase()
                : typeof entry === 'string'
                  ? entry.toLowerCase()
                  : null
          )
          .filter((value): value is string => Boolean(value))
        const emails = [primary, ...extraValues].filter((value): value is string => Boolean(value))
        return emails.some(onCompanyDomain)
      })
      .map((row) => row.id)

    if (matchingContactIds.length === 0) {
      return {
        company_id: company.id,
        company_name: company.name,
        domain,
        matched_contacts: 0,
        created_links: 0,
      }
    }

    const createdLinks = await db.transaction().execute(async (trx) => {
      const { active } = await this.lockCompanyContacts(
        trx,
        companyId,
        tenantId,
        matchingContactIds
      )
      const activeIds = matchingContactIds.filter((id) => active.has(id.toLowerCase()))
      if (!activeIds.length) return 0
      const existingLinks = await trx
        .selectFrom('contact_company')
        .select('contact_id')
        .where('tenant_id', '=', tenantId)
        .where('company_id', '=', companyId)
        .where('is_current', '=', true)
        .where('contact_id', 'in', activeIds)
        .execute()

      const existingSet = new Set(existingLinks.map((row) => row.contact_id))
      const toCreate = activeIds.filter((id) => !existingSet.has(id))

      if (toCreate.length > 0) {
        await trx
          .insertInto('contact_company')
          .values(
            toCreate.map((contactId) => ({
              id: crypto.randomUUID(),
              tenant_id: tenantId,
              company_id: companyId,
              contact_id: contactId,
              role_title: null,
              department: null,
              email: null,
              phone: null,
              is_current: true,
              is_primary: false,
              started_at: null,
              ended_at: null,
              created_at: new Date(),
              updated_at: new Date(),
            }))
          )
          .execute()
      }

      await touchContactsForCompanyLinkChanges(trx, tenantId, toCreate)
      return toCreate.length
    })

    void getKnowledgeJobService()
      .enqueueEntityRefresh({
        tenantId,
        entityType: 'company',
        entityId: companyId,
        source: 'company_service.add_contacts_by_domain',
      })
      .catch((error) =>
        console.error('[KnowledgeJobService] Failed to enqueue company domain refresh', error)
      )

    return {
      company_id: company.id,
      company_name: company.name,
      domain,
      matched_contacts: matchingContactIds.length,
      created_links: createdLinks,
    }
  }

  /**
   * Get all projects associated with a company
   */
  async getProjects(companyId: string, tenantId: string): Promise<any[]> {
    await this.requireActiveCompany(companyId, tenantId)
    return this.selectCompanyProjects(getDatabase(), companyId, tenantId).execute()
  }

  private selectCompanyProjects(
    db: Kysely<Database>,
    companyId: string | Expression<string>,
    tenantId: string | Expression<string>
  ) {
    return db
      .selectFrom('project')
      .where('project.company_id', '=', companyId)
      .where('project.tenant_id', '=', tenantId)
      .selectAll()
  }

  /**
   * Read the canonical initiative plan associated with a company and its legacy company projects.
   *
   * Company projects and canonical initiatives are distinct records. The association is therefore
   * resolved only from tenant-scoped task links and confirmed object relationships; matching names
   * or compatibility `/projects` aliases are never treated as authority.
   */
  async getCanonicalPlan(
    companyId: string,
    tenantId: string,
    projects: Array<{ id: string }>
  ): Promise<any> {
    await this.requireActiveCompany(companyId, tenantId)
    const db = getDatabase()
    const projectIds = projects.map((project) => project.id)

    const [companyTaskLinks, projectTaskLinks, companyOutgoing, companyIncoming] =
      await Promise.all([
        db
          .selectFrom('task')
          .select(['project_id', 'initiative_id'])
          .where('tenant_id', '=', tenantId)
          .where('company_id', '=', companyId)
          .where('deleted_at', 'is', null)
          .where('initiative_id', 'is not', null)
          .execute(),
        projectIds.length
          ? db
              .selectFrom('task')
              .select(['project_id', 'initiative_id'])
              .where('tenant_id', '=', tenantId)
              .where('project_id', 'in', projectIds)
              .where('deleted_at', 'is', null)
              .where('initiative_id', 'is not', null)
              .execute()
          : Promise.resolve([]),
        db
          .selectFrom('object_relationships')
          .select(['source_object_id', 'target_object_id'])
          .where('tenant_id', '=', tenantId)
          .where('workspace_id', '=', tenantId)
          .where('source_object_type', '=', 'company')
          .where('source_object_id', '=', companyId)
          .where('target_object_type', '=', 'initiative')
          .where('deleted_at', 'is', null)
          .execute(),
        db
          .selectFrom('object_relationships')
          .select(['source_object_id', 'target_object_id'])
          .where('tenant_id', '=', tenantId)
          .where('workspace_id', '=', tenantId)
          .where('source_object_type', '=', 'initiative')
          .where('target_object_type', '=', 'company')
          .where('target_object_id', '=', companyId)
          .where('deleted_at', 'is', null)
          .execute(),
      ])

    const [projectOutgoing, projectIncoming] = projectIds.length
      ? await Promise.all([
          db
            .selectFrom('object_relationships')
            .select(['source_object_id', 'target_object_id'])
            .where('tenant_id', '=', tenantId)
            .where('workspace_id', '=', tenantId)
            .where('source_object_type', '=', 'project')
            .where('source_object_id', 'in', projectIds)
            .where('target_object_type', '=', 'initiative')
            .where('deleted_at', 'is', null)
            .execute(),
          db
            .selectFrom('object_relationships')
            .select(['source_object_id', 'target_object_id'])
            .where('tenant_id', '=', tenantId)
            .where('workspace_id', '=', tenantId)
            .where('source_object_type', '=', 'initiative')
            .where('target_object_type', '=', 'project')
            .where('target_object_id', 'in', projectIds)
            .where('deleted_at', 'is', null)
            .execute(),
        ])
      : [[], []]

    const companyInitiativeIds = new Set<string>()
    const projectInitiativeIds = new Map<string, Set<string>>()
    const linkProject = (projectId: string | null, initiativeId: string | null) => {
      if (!initiativeId) return
      companyInitiativeIds.add(initiativeId)
      if (!projectId) return
      const ids = projectInitiativeIds.get(projectId) ?? new Set<string>()
      ids.add(initiativeId)
      projectInitiativeIds.set(projectId, ids)
    }

    for (const row of companyTaskLinks) linkProject(row.project_id, row.initiative_id)
    for (const row of projectTaskLinks) linkProject(row.project_id, row.initiative_id)
    for (const row of companyOutgoing) companyInitiativeIds.add(row.target_object_id)
    for (const row of companyIncoming) companyInitiativeIds.add(row.source_object_id)
    for (const row of projectOutgoing) linkProject(row.source_object_id, row.target_object_id)
    for (const row of projectIncoming) linkProject(row.target_object_id, row.source_object_id)

    const initiativeIds = [...companyInitiativeIds]
    if (initiativeIds.length === 0) {
      return {
        source: 'canonical_initiatives',
        native_company_master_plan: false,
        acceptance: { available: false, reason: 'Delivery acceptance is not connected yet.' },
        initiatives: [],
        dependencies: [],
        project_initiatives: projectIds.map((projectId) => ({
          project_id: projectId,
          initiative_ids: [],
        })),
      }
    }

    const [initiatives, goals, deliverables, dependencies] = await Promise.all([
      db
        .selectFrom('initiative')
        .select([
          'id',
          'hat_id',
          'name',
          'code',
          'definition',
          'status',
          'type',
          'start_date',
          'target_date',
          'mission_title',
          'mission_statement',
          'mission_success_criteria',
        ])
        .where('tenant_id', '=', tenantId)
        .where('id', 'in', initiativeIds)
        .execute(),
      db
        .selectFrom('initiative_goal as goal')
        .leftJoin('initiative_goal_current as current', 'current.goal_id', 'goal.id')
        .leftJoin('metric_registry as metric', 'metric.id', 'goal.metric_id')
        .select([
          'goal.id',
          'goal.initiative_id',
          'goal.title',
          'goal.status',
          'goal.priority',
          'goal.start_date',
          'goal.end_date',
          'goal.metric_id',
          'goal.target_value',
          'goal.mission_title',
          'goal.mission_statement',
          'goal.mission_next_move',
          'current.current_value',
          'metric.key as metric_key',
          'metric.label as metric_label',
          'metric.unit as metric_unit',
        ])
        .where('goal.tenant_id', '=', tenantId)
        .where('goal.initiative_id', 'in', initiativeIds)
        .orderBy('goal.priority', 'desc')
        .orderBy('goal.created_at', 'asc')
        .execute(),
      db
        .selectFrom('initiative_deliverable')
        .select([
          'id',
          'initiative_id',
          'title',
          'description',
          'status',
          'due_date',
          'owner_person_id',
          'owner_agent_id',
          'sort_order',
        ])
        .where('tenant_id', '=', tenantId)
        .where('initiative_id', 'in', initiativeIds)
        .orderBy('sort_order', 'asc')
        .execute(),
      db
        .selectFrom('initiative_dependency')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('initiative_id', 'in', initiativeIds)
        .execute(),
    ])

    const validInitiativeIds = new Set(initiatives.map((initiative) => initiative.id))
    return {
      source: 'canonical_initiatives',
      native_company_master_plan: false,
      acceptance: { available: false, reason: 'Delivery acceptance is not connected yet.' },
      initiatives: initiatives.map((initiative) => ({
        ...initiative,
        goals: goals.filter((goal) => goal.initiative_id === initiative.id),
        deliverables: deliverables.filter(
          (deliverable) => deliverable.initiative_id === initiative.id
        ),
      })),
      dependencies: dependencies.filter((dependency) =>
        validInitiativeIds.has(dependency.depends_on_initiative_id)
      ),
      project_initiatives: projectIds.map((projectId) => ({
        project_id: projectId,
        initiative_ids: [...(projectInitiativeIds.get(projectId) ?? [])].filter((initiativeId) =>
          validInitiativeIds.has(initiativeId)
        ),
      })),
    }
  }

  /**
   * Add a person to a company
   */
  async addContact(
    companyId: string,
    personId: string,
    data: {
      role_title?: string
      department?: string
      email?: string
      phone?: string
      is_primary?: boolean
      started_at?: string
      tenant_id: string
    }
  ): Promise<any> {
    await this.requireActiveCompany(companyId, data.tenant_id)
    const db = getDatabase()
    const split = await employmentHistoryReady(db)
    return db.transaction().execute(async (trx) => {
      const { active, locked } = await this.lockCompanyContacts(
        trx,
        companyId,
        data.tenant_id,
        [personId],
        Boolean(data.is_primary)
      )
      if (!active.has(personId.toLowerCase())) throw new NotFoundError('Contact not found')
      const existing = await trx
        .selectFrom('contact_company')
        .select(['id', 'is_current'])
        .where('company_id', '=', companyId)
        .where('contact_id', '=', personId)
        .where('tenant_id', '=', data.tenant_id)
        .execute()
      if (existing.some((row) => row.is_current !== false))
        throw new ConflictError('This person is already linked to the company')
      if (existing.length && !split)
        throw new ConflictError(
          'This person worked at the company before; a second employment needs employment history'
        )
      // Company-page primary contact is distinct from the person's primary employer after M8.
      const primaryColumn = split ? 'is_company_primary_contact' : 'is_primary'
      const changed = new Set<string>([personId])
      if (data.is_primary) {
        const demoted = await trx
          .updateTable('contact_company')
          .set({ [primaryColumn]: false, updated_at: new Date() })
          .where('company_id', '=', companyId)
          .where('tenant_id', '=', data.tenant_id)
          .where('is_current', '=', true)
          .where('contact_id', 'in', locked)
          .where(primaryColumn, '=', true)
          .returning('contact_id')
          .execute()
        demoted.forEach((row) => changed.add(row.contact_id))
      }
      const contactCompany = await trx
        .insertInto('contact_company')
        .values({
          id: crypto.randomUUID(),
          contact_id: personId,
          company_id: companyId,
          role_title: data.role_title || null,
          department: data.department || null,
          email: data.email || null,
          phone: data.phone || null,
          is_primary: split ? false : data.is_primary || false,
          ...(split ? { is_company_primary_contact: data.is_primary || false } : {}),
          is_current: true,
          started_at: data.started_at ? new Date(data.started_at) : null,
          ended_at: null,
          tenant_id: data.tenant_id,
          updated_at: new Date(),
          created_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow()
      await touchContactsForCompanyLinkChanges(trx, data.tenant_id, [...changed])
      return contactCompany
    })
  }

  /** Ends only the current affiliation; repeated removal is a no-op. */
  async removeContact(companyId: string, personId: string, tenantId: string): Promise<void> {
    const db = getDatabase()
    const split = await employmentHistoryReady(db)
    await db.transaction().execute(async (trx) => {
      await this.lockCompanyContacts(trx, companyId, tenantId, [personId])
      const ended = await trx
        .updateTable('contact_company')
        .set({
          is_current: false,
          is_primary: false,
          ...(split ? { is_company_primary_contact: false } : {}),
          ended_at: new Date(),
          updated_at: new Date(),
        })
        .where('company_id', '=', companyId)
        .where('contact_id', '=', personId)
        .where('tenant_id', '=', tenantId)
        .where('is_current', '=', true)
        .returning('contact_id')
        .execute()
      await touchContactsForCompanyLinkChanges(
        trx,
        tenantId,
        ended.map((row) => row.contact_id)
      )
    })
  }

  /** Edits the company page's primary contact, not a person's primary employer. */
  async updateContactAssociation(
    companyId: string,
    personId: string,
    tenantId: string,
    data: { role_title?: string; department?: string; is_primary?: boolean }
  ): Promise<any> {
    const db = getDatabase()
    const split = await employmentHistoryReady(db)
    return db.transaction().execute(async (trx) => {
      const { active, locked } = await this.lockCompanyContacts(
        trx,
        companyId,
        tenantId,
        [personId],
        Boolean(data.is_primary)
      )
      if (!active.has(personId.toLowerCase())) throw new NotFoundError('Contact not found')
      const before = await trx
        .selectFrom('contact_company')
        .selectAll()
        .where('company_id', '=', companyId)
        .where('contact_id', '=', personId)
        .where('tenant_id', '=', tenantId)
        .where('is_current', '=', true)
        .executeTakeFirst()
      if (!before) throw new NotFoundError('Company contact association not found')
      const primaryColumn = split ? 'is_company_primary_contact' : 'is_primary'
      const changed = new Set<string>()
      if (data.is_primary) {
        const demoted = await trx
          .updateTable('contact_company')
          .set({ [primaryColumn]: false, updated_at: new Date() })
          .where('company_id', '=', companyId)
          .where('tenant_id', '=', tenantId)
          .where('contact_id', '!=', personId)
          .where('is_current', '=', true)
          .where('contact_id', 'in', locked)
          .where(primaryColumn, '=', true)
          .returning('contact_id')
          .execute()
        demoted.forEach((row) => changed.add(row.contact_id))
      }
      const values = {
        ...(data.role_title !== undefined && data.role_title !== before.role_title
          ? { role_title: data.role_title }
          : {}),
        ...(data.department !== undefined && data.department !== before.department
          ? { department: data.department }
          : {}),
        ...(data.is_primary !== undefined && data.is_primary !== before[primaryColumn]
          ? { [primaryColumn]: data.is_primary }
          : {}),
      }
      let updated = before
      if (Object.keys(values).length) {
        updated = await trx
          .updateTable('contact_company')
          .set({ ...values, updated_at: new Date() })
          .where('id', '=', before.id)
          .where('tenant_id', '=', tenantId)
          .returningAll()
          .executeTakeFirstOrThrow()
        changed.add(personId)
      }
      await touchContactsForCompanyLinkChanges(trx, tenantId, [...changed])
      return updated
    })
  }

  /**
   * Get comprehensive company details including people, projects, and analytics
   */
  async getDetails(companyId: string, tenantId: string): Promise<any> {
    const db = getDatabase()
    const snapshot = await this.selectActiveCompany(db, companyId, tenantId)
      .selectAll('company')
      .select((eb) => {
        const id = eb.ref('company.id')
        const tenant = eb.ref('company.tenant_id')
        return [
          jsonArrayFrom(this.selectCompanyPeople(db, id, tenant)).as('snapshot_people'),
          jsonArrayFrom(this.selectCompanyProjects(db, id, tenant)).as('snapshot_projects'),
        ]
      })
      .executeTakeFirst()
    if (!snapshot) {
      throw new NotFoundError('Company not found')
    }

    const { snapshot_people, snapshot_projects, ...company } = snapshot
    const people = snapshot_people.map(mapCompanyPerson)
    // The JSON aggregate encodes timestamps as strings; the standalone query uses pg Dates.
    const projects = snapshot_projects.map((project) => ({
      ...project,
      created_at: parseJsonTimestamp(project.created_at),
      updated_at: parseJsonTimestamp(project.updated_at),
    }))

    // Get analytics
    const analytics = {
      total_people: people.length,
      total_projects: projects.length,
      // TODO: Add interaction count when interactions are tracked
      interaction_count: 0,
      last_interaction: null,
    }

    const canonicalPlan = await this.getCanonicalPlan(companyId, tenantId, projects)
    const profile = await companyProfileService.get(companyId, tenantId)

    return {
      company,
      profile,
      people,
      projects,
      analytics,
      canonical_plan: canonicalPlan,
    }
  }
}

// Export singleton instance
export const companyService = new CompanyService()
