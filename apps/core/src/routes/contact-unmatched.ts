import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { getRequestActorContext } from '../middleware/request-context'
import { contactCandidateService } from '../services/contacts/candidates/service'

const querySchema = z.object({
  status: z.enum(['pending', 'linked', 'classified', 'ignored', 'all']).default('pending'),
  page: z.coerce.number().int().positive().default(1),
  page_size: z.coerce.number().int().min(1).max(100).default(50),
  q: z.string().max(200).optional(),
})
const decisionSchema = z.object({
  request_id: z.string().min(1).max(160),
  expected_version: z.number().int().nonnegative(),
  decision: z.enum(['create', 'link', 'classify', 'ignore', 'reopen']),
  contact_id: z.string().uuid().nullable().default(null),
  classification: z.enum(['company_mailbox', 'system_sender', 'other_non_person']).optional(),
  first_name: z.string().trim().min(1).max(160).optional(),
  last_name: z.string().trim().min(1).max(160).optional(),
  /** Confirms re-creating an address whose contact was purged; a trashed one is restored instead. */
  recreate_deleted: z.boolean().optional(),
})

export async function contactUnmatchedRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get('/api/contacts/unmatched', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId || request.user?.tenant_id
    const actorId = request.user?.id
    if (!tenantId || !actorId) return reply.status(401).send({ error: 'Unauthorized' })
    const query = querySchema.parse(request.query)
    return contactCandidateService.list({
      tenantId,
      actorId,
      status: query.status,
      page: query.page,
      pageSize: query.page_size,
      search: query.q,
    })
  })

  fastify.post(
    '/api/contacts/unmatched/:addressRef/decision',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const actorId = request.user?.id
      if (!tenantId || !actorId) return reply.status(401).send({ error: 'Unauthorized' })
      const params = z.object({ addressRef: z.string().min(1).max(120) }).parse(request.params)
      const body = decisionSchema.parse(request.body)
      return contactCandidateService.decide({
        tenantId,
        actorId,
        addressRef: params.addressRef,
        requestId: body.request_id,
        expectedVersion: body.expected_version,
        decision: body.decision,
        contactId: body.contact_id,
        firstName: body.first_name,
        lastName: body.last_name,
        classification: body.classification,
        recreateDeleted: body.recreate_deleted === true,
        actorContext: getRequestActorContext(request, 'api'),
      })
    }
  )
}
