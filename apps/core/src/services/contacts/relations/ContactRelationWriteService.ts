import type { FastifyRequest } from 'fastify'
import { sql, type Kysely, type Transaction } from 'kysely'
import type {
  ContactsRelationType,
  ContactsRelationErrorCode,
  ContactsRelationOption,
} from '@sara/contracts'
import { getDatabase, type Database } from '../../../config/database'
import { getRequestActorContext } from '../../../middleware/request-context'
import { auditLogService } from '../../logging/AuditLogService'
import type { NotificationOrigin } from '../../NotificationService'
import {
  resolveMutationContext,
  type MutationContext,
  type RequestActorContext,
} from '../../logging/types'
import { canWriteRelations } from './ContactRelationshipsReadService'
import { employmentHistoryReady } from './employmentSchema'

/**
 * Writes for the links the contact Relationships tab shows: employment (`person_company`), hats
 * (`person_hats`), legacy projects (`person_project`) and recorded person relations
 * (`person_relation`). Each write runs in one transaction that first locks the contact row(s), so
 * "one primary per contact" and the tenant check cannot race; every write leaves an audit record
 * with the row before and after.
 *
 * Tenant and actor always come from the authenticated request. A foreign key would accept a
 * person or company of another tenant (FK checks bypass RLS), so every referenced row is looked
 * up in the caller's tenant first.
 *
 * Ending an employment keeps it as history; removing deletes a mistaken entry. `person_company`
 * still has `UNIQUE (contact_id, company_id)`, so a second employment at the same company is
 * refused with `rejoin_needs_history` until the history migration exists.
 */

export const RELATION_ERROR_STATUS: Record<ContactsRelationErrorCode, number> = {
  unauthorized: 401,
  forbidden: 403,
  invalid_request: 400,
  not_found: 404,
  contact_in_trash: 409,
  self_relation: 400,
  pair_mismatch: 400,
  relation_exists: 409,
  already_linked: 409,
  rejoin_needs_history: 409,
  link_current: 409,
  link_ended: 409,
  invalid_period: 400,
  inactive_primary: 400,
  system_hat: 409,
  initiative_archived: 409,
  stale: 409,
}

export class ContactRelationError extends Error {
  constructor(
    readonly code: ContactsRelationErrorCode,
    message: string = code,
    /** The existing link the conflict is about, when there is one. */
    readonly relationId: string | null = null
  ) {
    super(message)
  }

  get status(): number {
    return RELATION_ERROR_STATUS[this.code]
  }
}

function writer(request: FastifyRequest) {
  const tenantId = request.tenantId
  const userId = request.user?.id
  if (!tenantId || !userId) throw new ContactRelationError('unauthorized')
  if (!canWriteRelations(request)) throw new ContactRelationError('forbidden')
  return { tenantId, userId }
}

function reader(request: FastifyRequest) {
  const tenantId = request.tenantId
  if (!tenantId || !request.user?.id) throw new ContactRelationError('unauthorized')
  return { tenantId }
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '23505'
}

/** Row version: `updated_at` to the microsecond, independent of the session time zone. */
const version = (column: string) =>
  sql.raw(`to_char(${column} at time zone 'UTC', 'YYYYMMDDHH24MISSUS')`)

type Executor = Kysely<Database> | Transaction<Database>
type AuditInput = Parameters<typeof auditLogService.logMutation>[2]
export type RelationAudit = (
  executor: Executor,
  context: MutationContext,
  input: AuditInput
) => Promise<void>

export interface ContactRelationRow {
  id: string
  contact_id: string
  related_contact_id: string
  type: ContactsRelationType
  weight: number | null
  notes: string | null
  source_interaction_id: string | null
  created_at: Date
  updated_at: Date
  version: string
}

export interface CompanyLinkRow {
  id: string
  contact_id: string
  company_id: string
  role: string | null
  department: string | null
  email: string | null
  phone: string | null
  is_primary: boolean
  is_current: boolean
  started_at: string | null
  ended_at: string | null
  created_at: Date
  updated_at: Date
  version: string
}

export interface HatLinkRow {
  contact_id: string
  hat_id: string
  role_in_context: string | null
  is_primary: boolean
  is_active: boolean
  created_at: Date | null
}

const contactRelationColumns = sql`id, contact_id, related_contact_id,
  type, weight, notes, source_interaction_id, created_at, updated_at, ${version('updated_at')} AS version`
const companyLinkColumns = sql`id, contact_id, company_id, role_title AS role, department,
  email, phone, coalesce(is_primary, false) AS is_primary, coalesce(is_current, true) AS is_current,
  started_at::text AS started_at, ended_at::text AS ended_at, created_at, updated_at,
  ${version('updated_at')} AS version`
const hatLinkColumns = sql`contact_id, hat_id, role_in_context, is_primary, is_active,
  created_at`

/** `undefined` keeps the stored value; `null` clears it. */
function next<T>(input: T | undefined, current: T): T {
  return input === undefined ? current : input
}

export interface ContactRelationCreateInput {
  contact_id: string
  related_contact_id: string
  type: ContactsRelationType
  weight?: number
  notes?: string | null
}
export interface ContactRelationUpdateInput {
  type?: ContactsRelationType
  weight?: number | null
  notes?: string | null
  contact_id?: string
  related_contact_id?: string
  expected_version?: string
}
export interface CompanyAssignInput {
  company_id: string
  role?: string | null
  department?: string | null
  email?: string | null
  phone?: string | null
  is_primary?: boolean
  started_at?: string | null
}
/** Authenticated principal data resolved by Core, never supplied by a model/tool payload. */
export interface ContactRelationPrincipalContext {
  tenantId: string
  principalId: string
  tenantRole: string | null
  actorContext: RequestActorContext
  /** Snapshot-derived provenance, never a contact/tool payload field. */
  notificationOrigin?: NotificationOrigin
}
export interface CompanyLinkUpdateInput {
  role?: string | null
  department?: string | null
  email?: string | null
  phone?: string | null
  started_at?: string | null
  ended_at?: string | null
  is_primary?: boolean
  expected_version?: string
}
export interface HatAssignInput {
  hat_id: string
  role_in_context?: string | null
  is_primary?: boolean
}
export interface HatLinkUpdateInput {
  role_in_context?: string | null
  is_primary?: boolean
  is_active?: boolean
}

/** The existing contact UPDATE trigger advances record_version; one touch per changed parent. */
export async function touchContactsForCompanyLinkChanges(
  trx: Executor,
  tenantId: string,
  contactIds: readonly string[]
): Promise<void> {
  for (const contactId of [...new Set(contactIds.map((id) => id.toLowerCase()))].sort()) {
    await sql`UPDATE public.contact SET updated_at = now()
      WHERE tenant_id = ${tenantId}::uuid AND id = ${contactId}::uuid`.execute(trx)
  }
}

export class ContactRelationWriteService {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly audit: RelationAudit = (executor, context, input) =>
      auditLogService.logMutation(executor as never, context, input)
  ) {}

  private context(request: FastifyRequest, tenantId: string): MutationContext {
    return resolveMutationContext(tenantId, getRequestActorContext(request))
  }

  private principalContext(principal: ContactRelationPrincipalContext): {
    tenantId: string
    userId: string
    context: MutationContext
  } {
    if (!principal.tenantId || !principal.principalId)
      throw new ContactRelationError('unauthorized')
    if (principal.tenantRole !== 'admin' && principal.tenantRole !== 'user')
      throw new ContactRelationError('forbidden')
    return {
      tenantId: principal.tenantId,
      userId: principal.principalId,
      context: resolveMutationContext(principal.tenantId, {
        ...principal.actorContext,
        tenantId: principal.tenantId,
        actorType: 'user',
        actorId: principal.principalId,
      }),
    }
  }

  /**
   * Locks the contacts in id order (no deadlock between two writers of the same pair) and
   * refuses a contact outside the tenant or in Trash (a trashed contact is read-only).
   */
  private async lockContacts(trx: Executor, tenantId: string, ids: string[]): Promise<void> {
    for (const id of [...new Set(ids.map((value) => value.toLowerCase()))].sort()) {
      const row = (
        await sql<{ id: string; deleted_at: Date | null }>`SELECT id, deleted_at
          FROM public.contact WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid
          FOR NO KEY UPDATE`.execute(trx)
      ).rows[0]
      if (!row) throw new ContactRelationError('not_found', 'Contact not found')
      if (row.deleted_at)
        throw new ContactRelationError('contact_in_trash', 'The contact is in Trash')
    }
  }

  // ── Recorded person relations ────────────────────────────────────────────────────────────────

  private async assertNoMirroredCollaborator(
    trx: Executor,
    tenantId: string,
    from: string,
    to: string,
    exceptId: string | null
  ): Promise<void> {
    // `collaborator` reads the same both ways; the unique index only covers one direction.
    const mirrored = (
      await sql<{ id: string }>`SELECT id FROM public.contact_relation
        WHERE tenant_id = ${tenantId}::uuid AND type = 'collaborator'
          AND contact_id = ${to}::uuid AND related_contact_id = ${from}::uuid
          AND (${exceptId}::uuid IS NULL OR id <> ${exceptId}::uuid)`.execute(trx)
    ).rows[0]
    if (mirrored)
      throw new ContactRelationError(
        'relation_exists',
        'These two people are already recorded as collaborators',
        mirrored.id
      )
  }

  async createContactRelation(
    request: FastifyRequest,
    input: ContactRelationCreateInput
  ): Promise<ContactRelationRow> {
    const { tenantId } = writer(request)
    if (input.contact_id.toLowerCase() === input.related_contact_id.toLowerCase())
      throw new ContactRelationError('self_relation', 'A person cannot be related to themselves')
    const context = this.context(request, tenantId)
    return this.db.transaction().execute(async (trx) => {
      await this.lockContacts(trx, tenantId, [input.contact_id, input.related_contact_id])
      if (input.type === 'collaborator')
        await this.assertNoMirroredCollaborator(
          trx,
          tenantId,
          input.contact_id,
          input.related_contact_id,
          null
        )
      let row: ContactRelationRow
      try {
        row = (
          await sql<ContactRelationRow>`INSERT INTO public.contact_relation
            (contact_id, related_contact_id, type, weight, notes, tenant_id)
            VALUES (${input.contact_id}::uuid, ${input.related_contact_id}::uuid, ${input.type},
              ${input.weight ?? null}, ${input.notes ?? null}, ${tenantId}::uuid)
            RETURNING ${contactRelationColumns}`.execute(trx)
        ).rows[0]!
      } catch (error) {
        if (isUniqueViolation(error))
          throw new ContactRelationError(
            'relation_exists',
            'This relationship is already recorded between these people'
          )
        throw error
      }
      await this.audit(trx, context, {
        action: 'create',
        entityType: 'contact_relation',
        entityId: row.id,
        parentEntityType: 'contact',
        parentEntityId: row.contact_id,
        revisions: [{ tableName: 'person_relation', recordPk: row.id, op: 'I', after: { ...row } }],
      })
      return row
    })
  }

  private async findContactRelation(trx: Executor, tenantId: string, id: string, lock: boolean) {
    const row = (
      await sql<ContactRelationRow>`SELECT ${contactRelationColumns} FROM public.contact_relation
        WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid
        ${lock ? sql`FOR UPDATE` : sql``}`.execute(trx)
    ).rows[0]
    if (!row) throw new ContactRelationError('not_found', 'Relationship not found')
    return row
  }

  /**
   * Locks both people before the edge (the order `createContactRelation` uses), then re-reads the
   * edge under lock; if it changed in between, the caller is told to reload.
   */
  private async lockContactRelation(trx: Executor, tenantId: string, id: string) {
    const seen = await this.findContactRelation(trx, tenantId, id, false)
    await this.lockContacts(trx, tenantId, [seen.contact_id, seen.related_contact_id])
    const locked = await this.findContactRelation(trx, tenantId, id, true)
    if (locked.version !== seen.version)
      throw new ContactRelationError('stale', 'The relationship changed; reload it')
    return locked
  }

  async updateContactRelation(
    request: FastifyRequest,
    relationId: string,
    input: ContactRelationUpdateInput
  ): Promise<ContactRelationRow> {
    const { tenantId } = writer(request)
    const context = this.context(request, tenantId)
    return this.db.transaction().execute(async (trx) => {
      const before = await this.lockContactRelation(trx, tenantId, relationId)
      if (input.expected_version !== undefined && input.expected_version !== before.version)
        throw new ContactRelationError('stale', 'The relationship changed; reload it')
      let from = before.contact_id
      let to = before.related_contact_id
      if (input.contact_id !== undefined && input.related_contact_id !== undefined) {
        const pair = [input.contact_id.toLowerCase(), input.related_contact_id.toLowerCase()]
        if (pair[0] === from.toLowerCase() && pair[1] === to.toLowerCase()) {
          // unchanged direction
        } else if (pair[0] === to.toLowerCase() && pair[1] === from.toLowerCase()) {
          ;[from, to] = [to, from]
        } else {
          throw new ContactRelationError(
            'pair_mismatch',
            'A relationship keeps its two people; record a new one instead'
          )
        }
      }
      const type = next(input.type, before.type)
      if (type === 'collaborator')
        await this.assertNoMirroredCollaborator(trx, tenantId, from, to, before.id)
      let row: ContactRelationRow
      try {
        row = (
          await sql<ContactRelationRow>`UPDATE public.contact_relation
            SET contact_id = ${from}::uuid, related_contact_id = ${to}::uuid, type = ${type},
              weight = ${next(input.weight, before.weight)},
              notes = ${next(input.notes, before.notes)}
            WHERE tenant_id = ${tenantId}::uuid AND id = ${before.id}::uuid
            RETURNING ${contactRelationColumns}`.execute(trx)
        ).rows[0]!
      } catch (error) {
        if (isUniqueViolation(error))
          throw new ContactRelationError(
            'relation_exists',
            'This relationship is already recorded between these people'
          )
        throw error
      }
      await this.audit(trx, context, {
        action: 'update',
        entityType: 'contact_relation',
        entityId: row.id,
        parentEntityType: 'contact',
        parentEntityId: row.contact_id,
        revisions: [
          {
            tableName: 'person_relation',
            recordPk: row.id,
            op: 'U',
            before: { ...before },
            after: { ...row },
          },
        ],
      })
      return row
    })
  }

  async deleteContactRelation(request: FastifyRequest, relationId: string): Promise<void> {
    const { tenantId } = writer(request)
    const context = this.context(request, tenantId)
    await this.db.transaction().execute(async (trx) => {
      const before = await this.lockContactRelation(trx, tenantId, relationId)
      await sql`DELETE FROM public.contact_relation
        WHERE tenant_id = ${tenantId}::uuid AND id = ${before.id}::uuid`.execute(trx)
      await this.audit(trx, context, {
        action: 'delete',
        entityType: 'contact_relation',
        entityId: before.id,
        parentEntityType: 'contact',
        parentEntityId: before.contact_id,
        revisions: [
          { tableName: 'person_relation', recordPk: before.id, op: 'D', before: { ...before } },
        ],
      })
    })
  }

  // ── Employment (person_company) ──────────────────────────────────────────────────────────────

  /** One primary company per person: clears the flag on this person's other links. */
  private async clearOtherPrimaryCompanies(
    trx: Executor,
    tenantId: string,
    contactId: string,
    keepId: string | null
  ): Promise<void> {
    await sql`UPDATE public.contact_company SET is_primary = false, updated_at = now()
      WHERE tenant_id = ${tenantId}::uuid AND contact_id = ${contactId}::uuid
        AND is_primary AND (${keepId}::uuid IS NULL OR id <> ${keepId}::uuid)`.execute(trx)
  }

  async assignCompany(
    request: FastifyRequest,
    contactId: string,
    input: CompanyAssignInput
  ): Promise<CompanyLinkRow> {
    const { tenantId } = writer(request)
    const context = this.context(request, tenantId)
    return this.writeCompanyAssignment(tenantId, context, contactId, input, false)
  }

  /**
   * Chat uses authenticated principal facts from TenantAccessService, not a fabricated request.
   * An already-current link is returned as the result so replaying the same durable tool step
   * cannot create or report a second company association.
   */
  async ensureCompanyForPrincipal(
    principal: ContactRelationPrincipalContext,
    contactId: string,
    input: CompanyAssignInput,
    options: { preserveOtherPrimary?: boolean } = {}
  ): Promise<CompanyLinkRow> {
    const { tenantId, context } = this.principalContext(principal)
    return this.writeCompanyAssignment(tenantId, context, contactId, input, true, options.preserveOtherPrimary)
  }

  private async writeCompanyAssignment(
    tenantId: string,
    context: MutationContext,
    contactId: string,
    input: CompanyAssignInput,
    returnExistingCurrent: boolean,
    preserveOtherPrimary = false
  ): Promise<CompanyLinkRow> {
    return this.db.transaction().execute(async (trx) => {
      await this.lockContacts(trx, tenantId, [contactId])
      // Evidence filling may choose the first primary, but never replace an owner's chosen
      // primary merely because it fills a role or adds another source-backed company. The
      // contact lock serializes this check with every other relation writer.
      if (preserveOtherPrimary && input.is_primary) {
        const otherPrimary = (await sql<{ id: string }>`SELECT id FROM public.contact_company
          WHERE tenant_id = ${tenantId}::uuid AND contact_id = ${contactId}::uuid
            AND is_current = true AND is_primary = true AND company_id <> ${input.company_id}::uuid`.execute(trx)).rows[0]
        if (otherPrimary) input = {...input, is_primary:false}
      }
      const company = (
        await sql<{ id: string }>`SELECT id FROM public.company
          WHERE tenant_id = ${tenantId}::uuid AND id = ${input.company_id}::uuid`.execute(trx)
      ).rows[0]
      if (!company) throw new ContactRelationError('not_found', 'Company not found')
      // Current link first: it is the one a conflict is about.
      const existing = (
        await sql<CompanyLinkRow>`SELECT ${companyLinkColumns}
          FROM public.contact_company WHERE tenant_id = ${tenantId}::uuid
          AND contact_id = ${contactId}::uuid AND company_id = ${input.company_id}::uuid
          ORDER BY is_current IS TRUE DESC, updated_at DESC, id
          LIMIT 1`.execute(trx)
      ).rows[0]
      if (existing && existing.is_current !== false && returnExistingCurrent) {
        if (!input.is_primary || existing.is_primary) return existing
        await this.clearOtherPrimaryCompanies(trx, tenantId, contactId, existing.id)
        const promoted = (
          await sql<CompanyLinkRow>`UPDATE public.contact_company
            SET is_primary = true, updated_at = now()
            WHERE tenant_id = ${tenantId}::uuid AND contact_id = ${contactId}::uuid
              AND id = ${existing.id}::uuid
            RETURNING ${companyLinkColumns}`.execute(trx)
        ).rows[0]!
        await this.auditCompanyUpdate(trx, context, existing, promoted)
        return promoted
      }
      if (existing && existing.is_current !== false)
        throw new ContactRelationError(
          'already_linked',
          'The company is already linked to this person',
          existing.id
        )
      // An ended employment stays as history; re-joining adds a new one once the history
      // migration (M8) is in, and is refused honestly before that.
      if (existing && !(await employmentHistoryReady(trx)))
        throw new ContactRelationError(
          'rejoin_needs_history',
          'This person worked at the company before; a second employment needs history support',
          existing.id
        )
      if (input.is_primary) await this.clearOtherPrimaryCompanies(trx, tenantId, contactId, null)
      let row: CompanyLinkRow
      try {
        row = (
          await sql<CompanyLinkRow>`INSERT INTO public.contact_company
            (contact_id, company_id, role_title, department, email, phone, is_primary, is_current,
              started_at, ended_at, tenant_id)
            VALUES (${contactId}::uuid, ${input.company_id}::uuid, ${input.role ?? null},
              ${input.department ?? null}, ${input.email ?? null}, ${input.phone ?? null},
              ${input.is_primary ?? false}, true, ${input.started_at ?? null}::date, NULL,
              ${tenantId}::uuid)
            RETURNING ${companyLinkColumns}`.execute(trx)
        ).rows[0]!
      } catch (error) {
        if (isUniqueViolation(error))
          throw new ContactRelationError(
            'already_linked',
            'The company is already linked to this person'
          )
        throw error
      }
      await touchContactsForCompanyLinkChanges(trx, tenantId, [contactId])
      await this.audit(trx, context, {
        action: 'create',
        entityType: 'contact_company',
        entityId: row.id,
        parentEntityType: 'contact',
        parentEntityId: contactId,
        revisions: [{ tableName: 'person_company', recordPk: row.id, op: 'I', after: { ...row } }],
      })
      return row
    })
  }

  private async lockCompanyLink(
    trx: Executor,
    tenantId: string,
    contactId: string,
    where: { linkId: string } | { companyId: string },
    expectedVersion?: string
  ) {
    await this.lockContacts(trx, tenantId, [contactId])
    const row = (
      await sql<CompanyLinkRow & { today: string }>`SELECT ${companyLinkColumns},
          current_date::text AS today
        FROM public.contact_company
        WHERE tenant_id = ${tenantId}::uuid AND contact_id = ${contactId}::uuid
          AND ${'linkId' in where ? sql`id = ${where.linkId}::uuid` : sql`company_id = ${where.companyId}::uuid`}
        FOR UPDATE`.execute(trx)
    ).rows[0]
    if (!row) throw new ContactRelationError('not_found', 'Company link not found')
    if (expectedVersion !== undefined && expectedVersion !== row.version)
      throw new ContactRelationError('stale', 'The company link changed; reload it')
    const { today, ...link } = row
    return { link: link as CompanyLinkRow, today }
  }

  private async auditCompanyUpdate(
    trx: Executor,
    context: MutationContext,
    before: CompanyLinkRow,
    after: CompanyLinkRow
  ) {
    await touchContactsForCompanyLinkChanges(trx, context.tenantId, [after.contact_id])
    await this.audit(trx, context, {
      action: 'update',
      entityType: 'contact_company',
      entityId: after.id,
      parentEntityType: 'contact',
      parentEntityId: after.contact_id,
      revisions: [
        {
          tableName: 'person_company',
          recordPk: after.id,
          op: 'U',
          before: { ...before },
          after: { ...after },
        },
      ],
    })
  }

  /** Edits one link in place: role, department, operational channel, period, primary. */
  async updateCompanyLink(
    request: FastifyRequest,
    contactId: string,
    linkId: string,
    input: CompanyLinkUpdateInput
  ): Promise<CompanyLinkRow> {
    const { tenantId } = writer(request)
    const context = this.context(request, tenantId)
    return this.writeCompanyLinkUpdate(tenantId, context, contactId, linkId, input)
  }

  /** Uses server-resolved principal authority and the same transaction as the request writer. */
  async updateCompanyLinkForPrincipal(
    principal: ContactRelationPrincipalContext,
    contactId: string,
    linkId: string,
    input: CompanyLinkUpdateInput
  ): Promise<CompanyLinkRow> {
    const { tenantId, context } = this.principalContext(principal)
    return this.writeCompanyLinkUpdate(tenantId, context, contactId, linkId, input, true)
  }

  private async writeCompanyLinkUpdate(
    tenantId: string,
    context: MutationContext,
    contactId: string,
    linkId: string,
    input: CompanyLinkUpdateInput,
    allowExactStateReplay = false
  ): Promise<CompanyLinkRow> {
    return this.db.transaction().execute(async (trx) => {
      const { link: before } = await this.lockCompanyLink(
        trx,
        tenantId,
        contactId,
        { linkId },
        allowExactStateReplay ? undefined : input.expected_version
      )
      if (before.is_current && input.ended_at != null)
        throw new ContactRelationError(
          'link_current',
          'End a current employment with the end action, which keeps it as history'
        )
      if (input.is_primary === true && !before.is_current)
        throw new ContactRelationError('link_ended', 'An ended employment cannot be primary')
      const startedAt = next(input.started_at, before.started_at)
      const endedAt = next(input.ended_at, before.ended_at)
      if (startedAt && endedAt && startedAt > endedAt)
        throw new ContactRelationError('invalid_period', 'The end lies before the start')
      const isPrimary = next(input.is_primary, before.is_primary)
      if (
        next(input.role, before.role) === before.role &&
        next(input.department, before.department) === before.department &&
        next(input.email, before.email) === before.email &&
        next(input.phone, before.phone) === before.phone &&
        startedAt === before.started_at &&
        endedAt === before.ended_at &&
        isPrimary === before.is_primary
      ) {
        // A version token alone does not request a state and cannot prove an exact replay.
        if (
          allowExactStateReplay &&
          input.expected_version !== undefined &&
          input.expected_version !== before.version &&
          ![
            input.role,
            input.department,
            input.email,
            input.phone,
            input.started_at,
            input.ended_at,
            input.is_primary,
          ].some((value) => value !== undefined)
        )
          throw new ContactRelationError('stale', 'The company link changed; reload it')
        return before
      }
      if (
        allowExactStateReplay &&
        input.expected_version !== undefined &&
        input.expected_version !== before.version
      )
        throw new ContactRelationError('stale', 'The company link changed; reload it')
      if (isPrimary && !before.is_primary)
        await this.clearOtherPrimaryCompanies(trx, tenantId, contactId, before.id)
      const row = (
        await sql<CompanyLinkRow>`UPDATE public.contact_company
          SET role_title = ${next(input.role, before.role)},
            department = ${next(input.department, before.department)},
            email = ${next(input.email, before.email)},
            phone = ${next(input.phone, before.phone)},
            started_at = ${startedAt}::date, ended_at = ${endedAt}::date,
            is_primary = ${isPrimary}, updated_at = now()
          WHERE tenant_id = ${tenantId}::uuid AND id = ${before.id}::uuid
          RETURNING ${companyLinkColumns}`.execute(trx)
      ).rows[0]!
      await this.auditCompanyUpdate(trx, context, before, row)
      return row
    })
  }

  /** The person left the company: the link stays as history, no longer current or primary. */
  async endCompanyLink(
    request: FastifyRequest,
    contactId: string,
    where: { linkId: string } | { companyId: string },
    input: { ended_at?: string; expected_version?: string } = {}
  ): Promise<CompanyLinkRow> {
    const { tenantId } = writer(request)
    const context = this.context(request, tenantId)
    return this.writeCompanyLinkEnd(tenantId, context, contactId, where, input)
  }

  /** Uses the existing end selector and optional date/version input, keeping the link as history. */
  async endCompanyLinkForPrincipal(
    principal: ContactRelationPrincipalContext,
    contactId: string,
    where: { linkId: string } | { companyId: string },
    input: { ended_at?: string; expected_version?: string } = {}
  ): Promise<CompanyLinkRow> {
    const { tenantId, context } = this.principalContext(principal)
    return this.writeCompanyLinkEnd(tenantId, context, contactId, where, input, true)
  }

  private async writeCompanyLinkEnd(
    tenantId: string,
    context: MutationContext,
    contactId: string,
    where: { linkId: string } | { companyId: string },
    input: { ended_at?: string; expected_version?: string },
    allowExactStateReplay = false
  ): Promise<CompanyLinkRow> {
    return this.db.transaction().execute(async (trx) => {
      const { link: before, today } = await this.lockCompanyLink(
        trx,
        tenantId,
        contactId,
        where,
        allowExactStateReplay ? undefined : input.expected_version
      )
      const endedAt = input.ended_at ?? today
      // Equality proves the requested state, not which actor or tool step reached it.
      if (
        allowExactStateReplay &&
        !before.is_current &&
        !before.is_primary &&
        before.ended_at === endedAt
      )
        return before
      if (
        allowExactStateReplay &&
        input.expected_version !== undefined &&
        input.expected_version !== before.version
      )
        throw new ContactRelationError('stale', 'The company link changed; reload it')
      if (!before.is_current)
        throw new ContactRelationError('link_ended', 'This employment has already ended')
      if (before.started_at && before.started_at > endedAt)
        throw new ContactRelationError('invalid_period', 'The end lies before the start')
      const row = (
        await sql<CompanyLinkRow>`UPDATE public.contact_company
          SET is_current = false, ended_at = ${endedAt}::date, is_primary = false,
            updated_at = now()
          WHERE tenant_id = ${tenantId}::uuid AND id = ${before.id}::uuid
          RETURNING ${companyLinkColumns}`.execute(trx)
      ).rows[0]!
      await this.auditCompanyUpdate(trx, context, before, row)
      return row
    })
  }

  /** Deletes a mistaken entry, history included. Ending is the action that keeps history. */
  async removeCompanyLink(request: FastifyRequest, contactId: string, linkId: string) {
    const { tenantId } = writer(request)
    const context = this.context(request, tenantId)
    await this.db.transaction().execute(async (trx) => {
      const { link: before } = await this.lockCompanyLink(trx, tenantId, contactId, { linkId })
      await sql`DELETE FROM public.contact_company
        WHERE tenant_id = ${tenantId}::uuid AND id = ${before.id}::uuid`.execute(trx)
      await touchContactsForCompanyLinkChanges(trx, tenantId, [contactId])
      await this.audit(trx, context, {
        action: 'delete',
        entityType: 'contact_company',
        entityId: before.id,
        parentEntityType: 'contact',
        parentEntityId: contactId,
        revisions: [
          { tableName: 'person_company', recordPk: before.id, op: 'D', before: { ...before } },
        ],
      })
    })
  }

  // ── Hats (person_hats) ───────────────────────────────────────────────────────────────────────

  private async clearOtherPrimaryHats(
    trx: Executor,
    tenantId: string,
    contactId: string,
    keepHatId: string | null
  ): Promise<void> {
    await sql`UPDATE public.contact_hats SET is_primary = false
      WHERE tenant_id = ${tenantId}::uuid AND contact_id = ${contactId}::uuid
        AND is_primary AND (${keepHatId}::uuid IS NULL OR hat_id <> ${keepHatId}::uuid)`.execute(
      trx
    )
  }

  private hatAudit(
    action: 'create' | 'update' | 'delete',
    contactId: string,
    hatId: string,
    before: HatLinkRow | null,
    after: HatLinkRow | null
  ): AuditInput {
    const recordPk = `${contactId}:${hatId}`
    return {
      action,
      entityType: 'contact_hat',
      entityId: recordPk,
      parentEntityType: 'contact',
      parentEntityId: contactId,
      revisions: [
        {
          tableName: 'person_hats',
          recordPk,
          op: action === 'create' ? 'I' : action === 'update' ? 'U' : 'D',
          ...(before ? { before: { ...before } } : {}),
          ...(after ? { after: { ...after } } : {}),
        },
      ],
    }
  }

  async assignHat(
    request: FastifyRequest,
    contactId: string,
    input: HatAssignInput
  ): Promise<HatLinkRow> {
    const { tenantId } = writer(request)
    const context = this.context(request, tenantId)
    return this.db.transaction().execute(async (trx) => {
      await this.lockContacts(trx, tenantId, [contactId])
      const hat = (
        await sql<{ id: string; is_system: boolean }>`SELECT id, is_system FROM public.hats
          WHERE tenant_id = ${tenantId}::uuid AND id = ${input.hat_id}::uuid`.execute(trx)
      ).rows[0]
      if (!hat) throw new ContactRelationError('not_found', 'Hat not found')
      if (hat.is_system)
        throw new ContactRelationError('system_hat', 'The system hat is not assigned by hand')
      if (input.is_primary) await this.clearOtherPrimaryHats(trx, tenantId, contactId, null)
      let row: HatLinkRow
      try {
        row = (
          await sql<HatLinkRow>`INSERT INTO public.contact_hats
            (contact_id, hat_id, role_in_context, tenant_id, is_primary, is_active)
            VALUES (${contactId}::uuid, ${input.hat_id}::uuid, ${input.role_in_context ?? null},
              ${tenantId}::uuid, ${input.is_primary ?? false}, true)
            RETURNING ${hatLinkColumns}`.execute(trx)
        ).rows[0]!
      } catch (error) {
        if (isUniqueViolation(error))
          throw new ContactRelationError(
            'already_linked',
            'The hat is already assigned to this person',
            input.hat_id
          )
        throw error
      }
      await this.audit(trx, context, this.hatAudit('create', contactId, input.hat_id, null, row))
      return row
    })
  }

  private async lockHatLink(trx: Executor, tenantId: string, contactId: string, hatId: string) {
    await this.lockContacts(trx, tenantId, [contactId])
    const row = (
      await sql<HatLinkRow>`SELECT ${hatLinkColumns} FROM public.contact_hats
        WHERE tenant_id = ${tenantId}::uuid AND contact_id = ${contactId}::uuid
          AND hat_id = ${hatId}::uuid
        FOR UPDATE`.execute(trx)
    ).rows[0]
    if (!row) throw new ContactRelationError('not_found', 'Hat assignment not found')
    return row
  }

  /** Role in context, primary (one per contact) and active; an inactive hat is never primary. */
  async updateHatLink(
    request: FastifyRequest,
    contactId: string,
    hatId: string,
    input: HatLinkUpdateInput
  ): Promise<HatLinkRow> {
    const { tenantId } = writer(request)
    const context = this.context(request, tenantId)
    return this.db.transaction().execute(async (trx) => {
      const before = await this.lockHatLink(trx, tenantId, contactId, hatId)
      const isActive = next(input.is_active, before.is_active)
      if (input.is_primary === true && !isActive)
        throw new ContactRelationError('inactive_primary', 'An inactive hat cannot be primary')
      const isPrimary = isActive ? next(input.is_primary, before.is_primary) : false
      if (isPrimary && !before.is_primary)
        await this.clearOtherPrimaryHats(trx, tenantId, contactId, hatId)
      const row = (
        await sql<HatLinkRow>`UPDATE public.contact_hats
          SET role_in_context = ${next(input.role_in_context, before.role_in_context)},
            is_primary = ${isPrimary}, is_active = ${isActive}
          WHERE tenant_id = ${tenantId}::uuid AND contact_id = ${contactId}::uuid
            AND hat_id = ${hatId}::uuid
          RETURNING ${hatLinkColumns}`.execute(trx)
      ).rows[0]!
      await this.audit(trx, context, this.hatAudit('update', contactId, hatId, before, row))
      return row
    })
  }

  /** Detaches the hat from this person only; the hat itself stays. */
  async removeHat(request: FastifyRequest, contactId: string, hatId: string): Promise<void> {
    const { tenantId } = writer(request)
    const context = this.context(request, tenantId)
    await this.db.transaction().execute(async (trx) => {
      const before = await this.lockHatLink(trx, tenantId, contactId, hatId)
      await sql`DELETE FROM public.contact_hats WHERE tenant_id = ${tenantId}::uuid
        AND contact_id = ${contactId}::uuid AND hat_id = ${hatId}::uuid`.execute(trx)
      await this.audit(trx, context, this.hatAudit('delete', contactId, hatId, before, null))
    })
  }

  // ── Legacy projects (person_project) ─────────────────────────────────────────────────────────

  /** Legacy project links are read and removed only; the table keeps no history. */
  async removeProject(request: FastifyRequest, contactId: string, projectId: string) {
    const { tenantId } = writer(request)
    const context = this.context(request, tenantId)
    await this.db.transaction().execute(async (trx) => {
      await this.lockContacts(trx, tenantId, [contactId])
      const before = (
        await sql<Record<string, unknown> & { id: string }>`SELECT id, contact_id, project_id, role,
            involvement, created_at
          FROM public.contact_project WHERE tenant_id = ${tenantId}::uuid
            AND contact_id = ${contactId}::uuid AND project_id = ${projectId}::uuid
          FOR UPDATE`.execute(trx)
      ).rows[0]
      if (!before) throw new ContactRelationError('not_found', 'Project assignment not found')
      await sql`DELETE FROM public.contact_project
        WHERE tenant_id = ${tenantId}::uuid AND id = ${before.id}::uuid`.execute(trx)
      await this.audit(trx, context, {
        action: 'delete',
        entityType: 'contact_project',
        entityId: before.id,
        parentEntityType: 'contact',
        parentEntityId: contactId,
        revisions: [{ tableName: 'person_project', recordPk: before.id, op: 'D', before }],
      })
    })
  }

  // ── Options for the assign forms ─────────────────────────────────────────────────────────────

  /**
   * Companies, hats or initiatives matching `q` by name, first `limit` alphabetically, with the
   * exact number of matches and this contact's existing link to each (so the form can say so
   * before saving). Archived initiatives are not offered: nobody joins one.
   */
  async options(
    request: FastifyRequest,
    contactId: string,
    input: { kind: 'company' | 'hat' | 'initiative'; q?: string; limit?: number }
  ): Promise<{
    kind: 'company' | 'hat' | 'initiative'
    items: ContactsRelationOption[]
    count: { value: number; relation: 'exact' }
  }> {
    const { tenantId } = reader(request)
    const contact = (
      await sql<{ id: string }>`SELECT id FROM public.contact
        WHERE tenant_id = ${tenantId}::uuid AND id = ${contactId}::uuid`.execute(this.db)
    ).rows[0]
    if (!contact) throw new ContactRelationError('not_found', 'Contact not found')
    const term = input.q?.trim() ?? ''
    const pattern = term ? `%${term.replace(/[\\%_]/g, (match) => `\\${match}`)}%` : null
    const limit = Math.max(1, Math.min(50, Math.trunc(input.limit ?? 20)))
    const rows =
      input.kind === 'company'
        ? await sql<OptionRow>`SELECT c.id::text AS id, c.name,
              nullif(concat_ws(' · ', nullif(btrim(c.industry), ''), nullif(btrim(c.website), '')), '')
                AS detail,
              pc.id::text AS relation_id,
              CASE WHEN pc.id IS NULL THEN NULL WHEN pc.is_current IS FALSE THEN 'ended'
                ELSE 'current' END AS state,
              count(*) OVER () AS total
            FROM public.company c
            -- With employment history a company can hold an ended and a current link; the
            -- option shows the current one, else the latest ended one.
            LEFT JOIN LATERAL (
              SELECT link.id, link.is_current FROM public.contact_company link
              WHERE link.company_id = c.id AND link.tenant_id = c.tenant_id
                AND link.contact_id = ${contactId}::uuid
              ORDER BY link.is_current IS TRUE DESC, link.updated_at DESC, link.id
              LIMIT 1
            ) pc ON true
            WHERE c.tenant_id = ${tenantId}::uuid
              AND (${pattern}::text IS NULL OR c.name ILIKE ${pattern}::text ESCAPE '\\')
            ORDER BY lower(c.name), c.id
            LIMIT ${limit}`.execute(this.db)
        : input.kind === 'initiative'
          ? await sql<OptionRow>`SELECT i.id::text AS id, i.name,
              nullif(btrim(i.definition), '') AS detail,
              s.initiative_id::text AS relation_id,
              CASE WHEN s.initiative_id IS NULL THEN NULL ELSE 'active' END AS state,
              count(*) OVER () AS total
            FROM public.initiative i
            LEFT JOIN public.initiative_stakeholder s ON s.initiative_id = i.id
              AND s.person_id = ${contactId}::uuid
            WHERE i.tenant_id = ${tenantId}::uuid AND i.archived_at IS NULL
              AND (${pattern}::text IS NULL OR i.name ILIKE ${pattern}::text ESCAPE '\\')
            ORDER BY lower(i.name), i.id
            LIMIT ${limit}`.execute(this.db)
          : await sql<OptionRow>`SELECT h.id::text AS id, h.name,
              nullif(btrim(h.description), '') AS detail,
              ph.hat_id::text AS relation_id,
              CASE WHEN ph.hat_id IS NULL THEN NULL WHEN ph.is_active THEN 'active'
                ELSE 'inactive' END AS state,
              count(*) OVER () AS total
            FROM public.hats h
            LEFT JOIN public.contact_hats ph ON ph.hat_id = h.id
              AND ph.tenant_id = h.tenant_id AND ph.contact_id = ${contactId}::uuid
            WHERE h.tenant_id = ${tenantId}::uuid AND h.is_system = false
              AND (${pattern}::text IS NULL OR h.name ILIKE ${pattern}::text ESCAPE '\\')
            ORDER BY lower(h.name), h.id
            LIMIT ${limit}`.execute(this.db)
    return {
      kind: input.kind,
      items: rows.rows.map((row) => ({
        id: row.id,
        name: row.name,
        detail: row.detail,
        link:
          row.relation_id && row.state ? { relation_id: row.relation_id, state: row.state } : null,
      })),
      count: { value: Number(rows.rows[0]?.total ?? 0), relation: 'exact' },
    }
  }
}

interface OptionRow {
  id: string
  name: string
  detail: string | null
  relation_id: string | null
  state: 'current' | 'ended' | 'active' | 'inactive' | null
  total: string | number
}

let shared: ContactRelationWriteService | null = null

/** The process-wide instance; created on first use so importing this module opens nothing. */
export function getContactRelationWriteService(): ContactRelationWriteService {
  shared ??= new ContactRelationWriteService()
  return shared
}
