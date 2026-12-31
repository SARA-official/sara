import { createHash } from 'node:crypto'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { canWriteRelations } from '../relations/ContactRelationshipsReadService'

/**
 * Contact writes need a writing tenant role, `admin` or `user`: the rule Core enforces on contact
 * relation, label assignment and merge writes. The detail read derives its capability from it.
 */
export const canWriteContacts = canWriteRelations

export interface ContactDetailAccess {
  /** `canWriteContacts(request)`: false = the principal's role only reads. */
  canWrite: boolean
  /** The principal's tenant role, part of the detail's permission revision. */
  tenantRole: string | null
}

/** The access the detail read reports, from the authenticated request only. */
export function contactDetailAccess(request: FastifyRequest): ContactDetailAccess {
  return {
    canWrite: canWriteContacts(request),
    tenantRole: request.tenantRole ?? request.user?.tenant_role ?? null,
  }
}

export const CONTACT_WRITE_FORBIDDEN_MESSAGE =
  'Your role in this workspace can only read contacts; changing them needs the user or admin role'

/**
 * The one answer to a contact write the principal's role may not make: 403 in the contacts error
 * envelope (`ContactsV2ErrorSchema`), whichever contract the caller asked for.
 */
export function contactWriteForbidden(requestId: string) {
  return {
    error: {
      code: 'FORBIDDEN' as const,
      message: CONTACT_WRITE_FORBIDDEN_MESSAGE,
      request_id: requestId,
    },
  }
}

/**
 * `preHandler` after `requireAuth` on every shared (non-personal) contact write: a principal
 * whose tenant role only reads (`viewer`, or a platform admin outside their own tenants) is
 * refused before the handler reads or writes anything. Personal writes (favourites, list
 * preferences, the principal's own drafts) do not use it.
 */
export async function requireContactWriter(request: FastifyRequest, reply: FastifyReply) {
  if (canWriteContacts(request)) return
  return reply.code(403).send(contactWriteForbidden(request.id))
}

/**
 * What the detail's permission depends on: the tenant, the principal and their tenant role. A
 * role change is a permission change the client must notice; a record edit is not.
 */
export function detailPermissionRevision(
  tenantId: string,
  principalId: string,
  tenantRole: string | null
): string {
  return createHash('sha256')
    .update(JSON.stringify(['contact-detail', tenantId, principalId, tenantRole ?? 'none']))
    .digest('hex')
}
