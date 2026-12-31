import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { teamConfigService } from '../services/TeamConfigService'
import { OperationError } from '../utils/errors'

const teamConfigParamsSchema = z.object({
  id: z.string().uuid(),
})

const createDraftSchema = z.object({
  source_team_config_id: z.string().uuid().nullable().optional(),
})

const updateDraftSchema = z.object({
  members: z
    .array(
      z.object({
        agent_id: z.string().uuid(),
        is_enabled: z.boolean().optional(),
        sort_order: z.number().int().optional(),
      })
    )
    .optional(),
  routing: z
    .array(
      z.object({
        route_key: z.string().min(1),
        agent_id: z.string().uuid(),
        constraints_json: z.unknown().optional(),
      })
    )
    .optional(),
})

export async function teamConfigRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['team-config'],
        description: 'List team configs for tenant',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const rows = await teamConfigService.list(tenantId)
      return reply.send(rows)
    }
  )

  fastify.post(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['team-config'],
        description: 'Create a draft team config',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const body = createDraftSchema.parse(request.body || {})
      const created = await teamConfigService.createDraft({
        tenant_id: tenantId,
        created_by: userId,
        source_team_config_id: body.source_team_config_id ?? null,
      })

      return reply.status(201).send(created)
    }
  )

  fastify.get(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['team-config'],
        description: 'Get a team config by id',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const { id } = teamConfigParamsSchema.parse(request.params)
      const config = await teamConfigService.getById(tenantId, id)

      if (!config) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Team config not found',
          },
        })
      }

      return reply.send(config)
    }
  )

  fastify.patch(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['team-config'],
        description: 'Update draft members/routing for a team config',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const { id } = teamConfigParamsSchema.parse(request.params)
      const body = updateDraftSchema.parse(request.body || {})

      try {
        const updated = await teamConfigService.updateDraft(tenantId, id, body)
        return reply.send(updated)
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

  fastify.post(
    '/:id/activate',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['team-config'],
        description: 'Activate team config version for tenant',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const { id } = teamConfigParamsSchema.parse(request.params)

      try {
        const activated = await teamConfigService.activate(tenantId, id)
        return reply.send({
          activated,
          migration_plan: {
            requires_confirmation: false,
            actions: [],
            stats: {
              total_actions: 0,
            },
          },
        })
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
