import type { FastifyRequest } from 'fastify'
import { sql, type Kysely, type Transaction } from 'kysely'
import { z } from 'zod'
import { getDatabase, type Database } from '../../../config/database'
import { getRequestActorContext } from '../../../middleware/request-context'
import { OperationError } from '../../../utils/errors'
import { auditLogService } from '../../logging/AuditLogService'
import { resolveMutationContext, type RequestActorContext } from '../../logging/types'
import { canWriteContacts } from '../identity/access'

export const BusinessRelationshipSchema = z.enum(['customer', 'supplier', 'partner', 'private', 'unclear'])
export const BusinessRelationshipWriteSchema = z.strictObject({
  business_relationship: BusinessRelationshipSchema.nullable(),
  expected_version: z.number().int().nonnegative(),
})
type Relationship = z.infer<typeof BusinessRelationshipSchema> | null
type RelationshipRow = {
  business_relationship: Relationship
  record_version: number
  deleted_at: Date | null
  merged: boolean
}

/** Native M10 field; no labels, text classification or second copy in contact metadata. */
export class ContactBusinessRelationshipService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  private scope(request: FastifyRequest) {
    if (!request.tenantId || !request.user?.id)
      throw new OperationError('Authentication required', 'AUTH_REQUIRED', 401)
    return { tenantId: request.tenantId, principalId: request.user.id }
  }

  private async row(executor: Kysely<Database> | Transaction<Database>, tenantId: string, id: string, lock = false) {
    const result = await sql<RelationshipRow>`
      SELECT c.business_relationship, c.record_version, c.deleted_at,
        EXISTS (SELECT 1 FROM contact_merge_redirect r
          WHERE r.tenant_id=c.tenant_id AND r.source_id=c.id) AS merged
      FROM contact c WHERE c.tenant_id=${tenantId}::uuid AND c.id=${id}::uuid
      ${lock ? sql`FOR UPDATE OF c` : sql``}
    `.execute(executor)
    const row = result.rows[0]
    if (!row) throw new OperationError('Contact not found', 'NOT_FOUND', 404)
    return row
  }

  private present(request: FastifyRequest, row: RelationshipRow) {
    const { tenantId, principalId } = this.scope(request)
    return {
      scope: { tenant_id: tenantId, principal_id: principalId },
      business_relationship: row.business_relationship,
      record_version: row.record_version,
      can_write: canWriteContacts(request) && row.deleted_at === null && !row.merged,
    }
  }

  async read(request: FastifyRequest, id: string) {
    const { tenantId } = this.scope(request)
    return this.present(request, await this.row(this.db, tenantId, id))
  }

  async write(request: FastifyRequest, id: string, input: z.infer<typeof BusinessRelationshipWriteSchema>) {
    const { tenantId } = this.scope(request)
    if (!canWriteContacts(request)) throw new OperationError('Contact is read-only', 'FORBIDDEN', 403)
    return this.present(request, await this.store(tenantId, id, input, getRequestActorContext(request, 'contacts.business_relationship')))
  }

  /** The write of the page, for a caller that has checked the role itself. */
  async store(tenantId: string, id: string, input: z.infer<typeof BusinessRelationshipWriteSchema>, actor: RequestActorContext): Promise<RelationshipRow> {
    return this.db.transaction().execute(async (trx) => {
      const before = await this.row(trx, tenantId, id, true)
      if (before.deleted_at) throw new OperationError('Contact is in the trash', 'CONTACT_IN_TRASH', 409)
      if (before.merged) throw new OperationError('Contact has been merged', 'VERSION_CONFLICT', 409)
      if (before.record_version !== input.expected_version)
        throw new OperationError('Contact changed; reload before saving', 'VERSION_CONFLICT', 409)
      if (before.business_relationship === input.business_relationship) return before
      await sql`UPDATE contact SET business_relationship=${input.business_relationship}, updated_at=now()
        WHERE tenant_id=${tenantId}::uuid AND id=${id}::uuid`.execute(trx)
      const after = await this.row(trx, tenantId, id)
      await auditLogService.logMutation(trx,
        resolveMutationContext(tenantId, actor), {
          action: 'update', entityType: 'contact', entityId: id,
          revisions: [{ tableName: 'contact', recordPk: id, op: 'U',
            before: { business_relationship: before.business_relationship },
            after: { business_relationship: after.business_relationship } }],
        })
      return after
    })
  }
}
