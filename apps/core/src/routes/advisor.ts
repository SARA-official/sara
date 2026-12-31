import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { advisorService } from '../services/AdvisorService'
import { OperationError } from '../utils/errors'

const consultSchema = z.object({
  hat_id: z.string().uuid().nullable().optional(),
  run_id: z.string().uuid().optional(),
  question: z.string().trim().min(1),
  context_refs: z.array(z.object({ type: z.string().min(1), id: z.string().min(1) })).optional(),
  output_mode: z.enum(['recommendation', 'estimates', 'plan_proposal']).optional(),
})

export async function advisorRoutes(fastify: FastifyInstance) {
  fastify.post(
    '/api/advisor/consult',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['advisor'],
        description: 'Advisor lane consult (read-only)',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(400).send({
          error: {
            code: 'MISSING_TENANT',
            message: 'tenant_id is required',
          },
        })
      }

      const body = consultSchema.parse(request.body || {})
      try {
        const result = await advisorService.consult({
          tenantId, userId,
          question: body.question,
          hatId: body.hat_id ?? null,
          runId: body.run_id,
          contextRefs: body.context_refs,
          outputMode: body.output_mode,
        })
        return reply.send(result)
      } catch (error) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              code: error.code,
              message: error.message,
            },
          })
        }
        throw error
      }
    }
  )
}
