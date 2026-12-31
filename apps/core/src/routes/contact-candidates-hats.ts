import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { hatContactCandidateReadService } from '../services/contacts/candidates/hat-candidates'

/**
 * `GET /api/contacts/hat-candidates` — the hat-scoped sent-contact candidates of the tenant, read
 * for the Contacts review surface. Decisions keep their owner: accept, reject, merge and name
 * edits stay on `/api/hats/:id/sent-contact-candidates/*`.
 */
const querySchema = z.object({
  status: z.enum(['pending', 'accepted', 'rejected', 'merged', 'all']).default('pending'),
  page: z.coerce.number().int().positive().default(1),
  page_size: z.coerce.number().int().min(1).max(100).default(25),
  q: z.string().max(200).optional(),
  hat_id: z.string().uuid().optional(),
})

export async function contactHatCandidateRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/contacts/hat-candidates',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const actorId = request.user?.id
      if (!tenantId || !actorId) return reply.status(401).send({ error: 'Unauthorized' })
      const parsed = querySchema.safeParse(request.query ?? {})
      if (!parsed.success)
        return reply.status(400).send({
          error: {
            code: 'INVALID_QUERY',
            message: 'Unknown status, page or hat in the hat-candidate query',
          },
        })
      const query = parsed.data
      return hatContactCandidateReadService.list({
        tenantId,
        actorId,
        status: query.status,
        page: query.page,
        pageSize: query.page_size,
        search: query.q,
        hatId: query.hat_id,
      })
    }
  )
}
