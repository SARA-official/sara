import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { taskslabService } from '../services/TasksLabService'

const paramsSchema = z.object({
  agentId: z.string().uuid(),
})

const policyBodySchema = z.object({
  name: z.string().min(1),
  enabled: z.boolean(),
  role_mode: z.string().min(1),
  autonomy_level: z.string().min(1),
  readiness_rules_json: z.record(z.string(), z.unknown()),
  followup_rules_json: z.record(z.string(), z.unknown()),
  collaboration_rules_json: z.record(z.string(), z.unknown()),
  action_rules_json: z.record(z.string(), z.unknown()),
  prompt_overlay: z.string().nullable().optional(),
})

const previewQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).optional(),
})

export async function taskslabRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/system/taskslab/policies/:agentId',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['system'],
        description: 'Get effective TasksLab policy for one AI employee',
      },
    },
    async (request, reply) => {
      try {
        const tenantId = request.tenantId || request.user?.tenant_id
        const { agentId } = paramsSchema.parse(request.params)
        if (!tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        return reply.send(await taskslabService.getPolicy(tenantId, agentId))
      } catch (error) {
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to load TasksLab policy',
        })
      }
    }
  )

  fastify.put(
    '/api/system/taskslab/policies/:agentId',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['system'],
        description: 'Create or update TasksLab policy for one AI employee',
      },
    },
    async (request, reply) => {
      try {
        const tenantId = request.tenantId || request.user?.tenant_id
        const userId = request.user?.id || null
        const { agentId } = paramsSchema.parse(request.params)
        const body = policyBodySchema.parse(request.body || {})
        if (!tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        return reply.send({
          policy: await taskslabService.upsertPolicy(tenantId, agentId, userId, {
            ...body,
            prompt_overlay: body.prompt_overlay ?? null,
          }),
        })
      } catch (error) {
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to save TasksLab policy',
        })
      }
    }
  )

  fastify.get(
    '/api/system/taskslab/preview/:agentId',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['system'],
        description: 'Preview how one AI employee would handle currently assigned tasks',
      },
    },
    async (request, reply) => {
      try {
        const tenantId = request.tenantId || request.user?.tenant_id
        const { agentId } = paramsSchema.parse(request.params)
        const query = previewQuerySchema.parse(request.query || {})
        if (!tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        return reply.send(await taskslabService.preview(tenantId, agentId, query.limit ?? 20))
      } catch (error) {
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to preview TasksLab policy',
        })
      }
    }
  )

  fastify.get(
    '/api/system/taskslab/connections/:agentId',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['system'],
        description: 'Get task connection summary for one AI employee',
      },
    },
    async (request, reply) => {
      try {
        const tenantId = request.tenantId || request.user?.tenant_id
        const { agentId } = paramsSchema.parse(request.params)
        if (!tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        return reply.send(await taskslabService.getConnections(tenantId, agentId))
      } catch (error) {
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to load TasksLab connections',
        })
      }
    }
  )
}
