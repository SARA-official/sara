import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { projectService } from '../services/ProjectService'

const workProjectQuerySchema = z
  .strictObject({
    page: z.coerce.number().int().positive().default(1),
    page_size: z.coerce.number().int().min(1).max(100).default(20),
    status: z.enum(['active', 'paused', 'completed', 'cancelled']).optional(),
  })
  .refine((query) => Number.isSafeInteger((query.page - 1) * query.page_size), {
    path: ['page'],
    message: 'Page offset is too large.',
  })

export async function workProjectsRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get('/', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId
    if (!tenantId) {
      return reply.code(401).send({ error: { code: 'UNAUTHORIZED' } })
    }

    const parsed = workProjectQuerySchema.safeParse(request.query)
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'Invalid Work Project query.' },
      })
    }

    return projectService.listWorkPage(tenantId, parsed.data)
  })
}
