import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { getCoreRuntimeMetrics } from '../coreengine/metrics/runtimeMetrics'

const querySchema = z.object({
  days: z.coerce.number().int().min(1).max(90).optional(),
})

export async function coreEngineMetricsRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/api/coreengine/metrics',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['coreengine'],
        description: 'Get CoreEngine runtime metrics for the authenticated tenant.',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(400).send({
          error: {
            message: 'tenant_id is required',
            code: 'MISSING_TENANT',
          },
        })
      }

      const query = querySchema.parse(request.query)
      const rows = await getCoreRuntimeMetrics({
        tenantId,
        days: query.days,
      })

      return {
        tenant_id: tenantId,
        days: query.days ?? 30,
        metrics: rows,
      }
    }
  )
}
