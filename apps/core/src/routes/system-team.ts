import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAdminHook, requireAuth } from '../middleware/auth'
import { emitTeamRewired, getTeamStatus } from '../coreengine/registry/teamRegistry'

const manualRewireSchema = z.object({
  reason: z.string().min(1).default('manual_trigger'),
  changed_entities: z.array(z.string()).optional(),
})

export async function systemTeamRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/api/system/team/status',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['system'],
        description: 'Get active team registry status for tenant',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const status = await getTeamStatus(tenantId)
      return reply.send(status)
    }
  )

  fastify.post(
    '/api/system/team/rewire',
    {
      // ops-manual tool: see docs/agent/manual-operation-routes.md
      preHandler: [requireAdminHook],
      schema: {
        tags: ['system'],
        description: 'Manual registry rewire/invalidation trigger',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const body = manualRewireSchema.parse(request.body || {})
      await emitTeamRewired({
        tenant_id: tenantId,
        reason: body.reason,
        changed_entities: body.changed_entities,
      })

      const status = await getTeamStatus(tenantId)
      return reply.send(status)
    }
  )
}
