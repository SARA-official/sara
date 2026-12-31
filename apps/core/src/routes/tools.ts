import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { describeTool, getMyCapabilities, searchToolDirectory } from '../middleware/resolveTools'

const searchQuerySchema = z.object({
  q: z.string().min(1),
  limit: z.coerce.number().int().min(1).max(20).optional(),
  categories: z
    .string()
    .optional()
    .transform((value) =>
      value
        ? value
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean)
        : undefined
    ),
})

const describeParamsSchema = z.object({
  toolKey: z.string().min(1),
})

const capabilitiesQuerySchema = z.object({
  mode: z.enum(['talk', 'command']).optional(),
  principal_type: z.enum(['human', 'agent', 'system']).optional(),
  principal_id: z.string().uuid().optional(),
  hat_id: z.string().uuid().optional(),
})

export async function toolDirectoryRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/api/tools/search',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['tools'],
        description: 'Search tool directory for discoverable tools',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const query = searchQuerySchema.parse(request.query)
      const results = await searchToolDirectory({
        tenant_id: tenantId,
        query: query.q,
        categories: query.categories,
        limit: query.limit,
      })
      return reply.send({ results })
    }
  )

  fastify.get(
    '/api/tools/:toolKey/describe',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['tools'],
        description: 'Describe one tool with effective allow/deny for active principal',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const { toolKey } = describeParamsSchema.parse(request.params)
      const details = await describeTool({
        tenant_id: tenantId,
        principal_type: 'human',
        principal_id: userId,
        tool_key: toolKey,
      })

      if (!details) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Tool not found',
          },
        })
      }

      return reply.send(details)
    }
  )

  fastify.get(
    '/api/tools/capabilities',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['tools'],
        description: 'Return effective capabilities for active principal',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const query = capabilitiesQuerySchema.parse(request.query)
      const principalType = query.principal_type ?? 'human'
      const principalId = query.principal_id ?? userId

      if (principalType === 'human' && principalId !== userId) {
        return reply.status(403).send({
          error: {
            code: 'FORBIDDEN',
            message: 'human principal_id must match authenticated user',
          },
        })
      }

      const snapshot = await getMyCapabilities({
        tenant_id: tenantId,
        principal_type: principalType,
        principal_id: principalId,
        hat_id: query.hat_id ?? null,
        mode: query.mode ?? 'talk',
      })
      return reply.send(snapshot)
    }
  )
}
