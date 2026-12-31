import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { requireWorkspaceLabsAccess } from '../middleware/settingsCapabilities'
import { routingWorkbenchService } from '../services/RoutingWorkbenchService'
import { resolveLabsTenantId } from './labs-tenant-context'

const recordSearchQuerySchema = z.object({
  elementType: z.string().min(1),
  q: z.string().optional(),
  limit: z.coerce.number().int().positive().max(50).optional(),
})

const recordBulkBodySchema = z.object({
  elementType: z.string().min(1),
  ids: z.array(z.string().min(1)).min(1).max(50),
})

const targetSchema = z
  .object({
    type: z.string().optional(),
    ref: z.string().optional(),
    mode_support: z.array(z.string()).optional(),
    mutation_risk: z.string().optional(),
  })
  .passthrough()

const dryRunBodySchema = z.object({
  route_ref: z.string().min(1),
  element_type: z.string().min(1),
  record_ids: z.array(z.string().min(1)).min(1).max(50),
  expression: z.string().default(''),
  decision_config: z
    .object({
      condition_expression: z.string().optional(),
      true_target: targetSchema.nullable().optional(),
      false_target: targetSchema.nullable().optional(),
    })
    .nullable()
    .optional(),
  target_config: targetSchema.nullable().optional(),
  sample_config: z.record(z.string(), z.unknown()).nullable().optional(),
  mode: z.enum(['dry-run', 'preview']).default('dry-run'),
  skill_id: z.string().uuid().nullable().optional(),
})

const skillBodySchema = z.object({
  key: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullable().optional(),
  module: z.string().min(1),
  route_ref: z.string().min(1),
  element_type: z.string().min(1),
  expression: z.string().default(''),
  expression_ast: z.record(z.string(), z.unknown()).nullable().optional(),
  decision_config: z.record(z.string(), z.unknown()).nullable().optional(),
  target_config: z.record(z.string(), z.unknown()).nullable().optional(),
  sample_config: z.record(z.string(), z.unknown()).nullable().optional(),
})

const skillParamsSchema = z.object({
  id: z.string().uuid(),
})

function getTenantId(request: any): string {
  const tenantId = resolveLabsTenantId(request)
  if (!tenantId) {
    throw new Error('Unauthorized')
  }
  return tenantId
}

export async function routingWorkbenchRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.addHook('preHandler', requireWorkspaceLabsAccess)

  fastify.get(
    '/api/system/routing-workbench/routes',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['system'],
        description: 'Return routing workbench route catalog and supported element types',
      },
    },
    async (request, reply) => {
      try {
        getTenantId(request)
        return reply.send(await routingWorkbenchService.getCatalog())
      } catch (error) {
        return reply.status(400).send({
          error:
            error instanceof Error ? error.message : 'Failed to load routing workbench catalog',
        })
      }
    }
  )

  fastify.get(
    '/api/system/routing-workbench/records/search',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['system'],
        description: 'Search candidate records for routing workbench sampling',
      },
    },
    async (request, reply) => {
      try {
        const tenantId = getTenantId(request)
        const query = recordSearchQuerySchema.parse(request.query || {})
        const items = await routingWorkbenchService.searchRecords({
          tenantId,
          isPlatformAdmin: Boolean(request.isPlatformAdmin || request.user?.is_platform_admin),
          userId: request.user?.id ?? null,
          elementType: query.elementType,
          q: query.q,
          limit: query.limit,
        })
        return reply.send({ items })
      } catch (error) {
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to search records',
        })
      }
    }
  )

  fastify.post(
    '/api/system/routing-workbench/records/bulk',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['system'],
        description: 'Fetch workbench records in bulk by ids',
      },
    },
    async (request, reply) => {
      try {
        const tenantId = getTenantId(request)
        const body = recordBulkBodySchema.parse(request.body || {})
        const items = await routingWorkbenchService.bulkRecords({
          tenantId,
          isPlatformAdmin: Boolean(request.isPlatformAdmin || request.user?.is_platform_admin),
          userId: request.user?.id ?? null,
          elementType: body.elementType,
          ids: body.ids,
        })
        return reply.send({ items })
      } catch (error) {
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to fetch records',
        })
      }
    }
  )

  fastify.post(
    '/api/system/routing-workbench/dry-run',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['system'],
        description: 'Run deterministic routing workbench dry-run across selected rows',
      },
    },
    async (request, reply) => {
      try {
        const tenantId = getTenantId(request)
        const body = dryRunBodySchema.parse(request.body || {})
        const result = await routingWorkbenchService.dryRun({
          tenantId,
          isPlatformAdmin: Boolean(request.isPlatformAdmin || request.user?.is_platform_admin),
          userId: request.user?.id ?? null,
          routeRef: body.route_ref,
          elementType: body.element_type,
          recordIds: body.record_ids,
          expression: body.expression,
          decisionConfig: body.decision_config ?? null,
          targetConfig: body.target_config ?? null,
          sampleConfig: body.sample_config ?? null,
          mode: body.mode,
          skillId: body.skill_id ?? null,
        })
        return reply.send(result)
      } catch (error) {
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to run dry-run',
        })
      }
    }
  )

  fastify.get(
    '/api/system/routing-workbench/skills',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['system'],
        description: 'List active saved routing workbench skills',
      },
    },
    async (request, reply) => {
      try {
        const tenantId = getTenantId(request)
        const skills = await routingWorkbenchService.listSkills(tenantId)
        return reply.send({ skills })
      } catch (error) {
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to list skills',
        })
      }
    }
  )

  fastify.get(
    '/api/system/routing-workbench/skills/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['system'],
        description: 'Get one saved routing workbench skill version',
      },
    },
    async (request, reply) => {
      try {
        const tenantId = getTenantId(request)
        const params = skillParamsSchema.parse(request.params)
        const skill = await routingWorkbenchService.getSkill(tenantId, params.id)
        if (!skill) {
          return reply.status(404).send({ error: 'Skill not found' })
        }
        return reply.send({ skill })
      } catch (error) {
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to load skill',
        })
      }
    }
  )

  fastify.post(
    '/api/system/routing-workbench/skills',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['system'],
        description: 'Create a new routing workbench skill',
      },
    },
    async (request, reply) => {
      try {
        const tenantId = getTenantId(request)
        const body = skillBodySchema.parse(request.body || {})
        const skill = await routingWorkbenchService.createSkill(
          tenantId,
          request.user?.id ?? null,
          body
        )
        return reply.send({ skill })
      } catch (error) {
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to create skill',
        })
      }
    }
  )

  fastify.patch(
    '/api/system/routing-workbench/skills/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['system'],
        description: 'Create a new immutable version of an existing routing workbench skill',
      },
    },
    async (request, reply) => {
      try {
        const tenantId = getTenantId(request)
        const params = skillParamsSchema.parse(request.params)
        const body = skillBodySchema.parse(request.body || {})
        const skill = await routingWorkbenchService.updateSkill(
          tenantId,
          request.user?.id ?? null,
          params.id,
          body
        )
        return reply.send({ skill })
      } catch (error) {
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to update skill',
        })
      }
    }
  )
}
