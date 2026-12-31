import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { getRequestActorContext } from '../middleware/request-context'
import { coreEngine, type CoreEngineResult } from '../coreengine'
import { getDatabase } from '../config/database'
import { initiativeService } from '../services/InitiativeService'
import { getOrCreateUnassignedHatId } from '../services/hat-context'
import { OperationError } from '../utils/errors'

const projectStatusSchema = z.enum(['planning', 'active', 'on_hold', 'completed', 'cancelled'])

const createProjectSchema = z.object({
  tenant_id: z.string().uuid('Invalid tenant ID format').optional(),
  name: z.string().min(1, 'Name is required'),
  hat_id: z.string().uuid('Invalid hat ID format').optional().nullable(),
  description: z.string().optional().nullable(),
  status: projectStatusSchema.default('planning'),
  start_date: z.string().datetime().optional().nullable(),
  target_end_date: z.string().datetime().optional().nullable(),
  actual_end_date: z.string().datetime().optional().nullable(),
})

const updateProjectSchema = z.object({
  name: z.string().min(1, 'Name is required').optional(),
  hat_id: z.string().uuid('Invalid hat ID format').optional().nullable(),
  description: z.string().optional().nullable(),
  status: projectStatusSchema.optional(),
  start_date: z.string().datetime().optional().nullable(),
  target_end_date: z.string().datetime().optional().nullable(),
  actual_end_date: z.string().datetime().optional().nullable(),
})

const paramsSchema = z.object({
  id: z.string().uuid('Invalid project ID format'),
})

const listQuerySchema = z.object({
  tenant_id: z.string().nullable().optional(),
  status: projectStatusSchema.optional(),
})

function projectStatusToInitiativeStatus(status?: z.infer<typeof projectStatusSchema>) {
  if (!status) return undefined
  if (status === 'on_hold') return 'paused'
  if (status === 'cancelled') return 'archived'
  if (status === 'completed') return 'completed'
  return 'active'
}

function initiativeStatusToProjectStatus(status: string): z.infer<typeof projectStatusSchema> {
  if (status === 'paused') return 'on_hold'
  if (status === 'archived') return 'cancelled'
  if (status === 'completed') return 'completed'
  return 'active'
}

function toDateOnly(value?: string | null): string | null | undefined {
  if (typeof value === 'undefined') return undefined
  if (!value) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return date.toISOString().slice(0, 10)
}

function mapInitiativeToProject(initiative: any) {
  return {
    id: initiative.id,
    tenant_id: initiative.tenant_id,
    name: initiative.name,
    hat_id: initiative.hat_id,
    description: initiative.definition ?? null,
    goal: null,
    status: initiativeStatusToProjectStatus(initiative.status),
    priority: initiative.priority === null ? 'medium' : String(initiative.priority),
    metadata: {
      initiative_type: initiative.type,
      kpi_json: initiative.kpi_json ?? [],
      risk_level: initiative.risk_level ?? null,
      budget_external: initiative.budget_external ?? null,
      budget_internal: initiative.budget_internal ?? null,
      budget_tokens: initiative.budget_tokens ?? null,
    },
    company_id: null,
    start_date: initiative.start_date ? `${initiative.start_date}T00:00:00.000Z` : null,
    target_end_date: initiative.end_date ? `${initiative.end_date}T00:00:00.000Z` : null,
    actual_end_date:
      initiative.status === 'completed' && initiative.end_date
        ? `${initiative.end_date}T00:00:00.000Z`
        : null,
    created_at: initiative.created_at,
    updated_at: initiative.updated_at,
    deleted_at: initiative.archived_at,
  }
}

function extractInitiativeId(result: CoreEngineResult): string | null {
  const fromLinks = result.links.find((link) => link.type === 'initiative')?.id
  if (fromLinks) return fromLinks
  const fromActions = result.system_actions.find(
    (action) => action.entity_type === 'initiative' && Boolean(action.entity_id)
  )
  return fromActions?.entity_id || null
}

async function runCoreIntent(params: {
  tenantId: string
  userId: string
  traceId: string
  actorContext: ReturnType<typeof getRequestActorContext>
  intent: Record<string, unknown>
}) {
  return coreEngine.execute(
    {
      source: 'ui',
      lane: 'execution',
      tenant_id: params.tenantId,
      actor: {
        type: 'user',
        id: params.userId,
      },
      raw_intent: params.intent,
    },
    {
      traceId: params.traceId,
      authenticatedTenantId: params.tenantId,
      actorContext: params.actorContext,
    }
  )
}

export async function projectRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['projects'],
        description: 'List projects (compatibility alias to initiatives)',
      },
    },
    async (request, reply) => {
      const { status } = listQuerySchema.parse(request.query)
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const initiatives = await initiativeService.list({
        tenantId,
        status: projectStatusToInitiativeStatus(status) as any,
        limit: 200,
      })
      return initiatives.map(mapInitiativeToProject)
    }
  )

  fastify.get(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['projects'],
        description: 'Get project by ID (compatibility alias to initiatives)',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const initiative = await initiativeService.getByIdForTenant(id, tenantId)
      if (!initiative) {
        return reply.status(404).send({
          error: {
            message: 'Project not found',
            code: 'NOT_FOUND',
          },
        })
      }
      return mapInitiativeToProject(initiative)
    }
  )

  fastify.post(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['projects'],
        description: 'Create project (compatibility alias to initiatives)',
      },
    },
    async (request, reply) => {
      const data = createProjectSchema.parse(request.body)
      const actorContext = getRequestActorContext(request, 'api')
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const resolvedHatId =
        data.hat_id ?? (await getOrCreateUnassignedHatId(getDatabase(), tenantId))

      try {
        const result = await runCoreIntent({
          tenantId,
          userId,
          traceId: actorContext.traceId,
          actorContext,
          intent: {
            intent: 'initiative.create',
            payload: {
              hat_id: resolvedHatId,
              name: data.name,
              definition: data.description ?? null,
              status: projectStatusToInitiativeStatus(data.status),
              start_date: toDateOnly(data.start_date),
              end_date: toDateOnly(data.target_end_date),
              type: 'standard',
            },
          },
        })

        if (result.execution.status === 'error') {
          return reply.status(400).send({
            error: {
              message: result.errors[0]?.message || 'Failed to create project',
              code: result.errors[0]?.code || 'CREATE_ERROR',
            },
            trace_id: result.trace_id,
          })
        }

        const initiativeId = extractInitiativeId(result)
        if (!initiativeId) {
          return reply.status(500).send({
            error: {
              message: 'Creation succeeded but no entity id was returned',
              code: 'MISSING_ENTITY_ID',
            },
            trace_id: result.trace_id,
          })
        }

        const initiative = await initiativeService.getByIdForTenant(initiativeId, tenantId)
        if (!initiative) {
          return reply.status(404).send({
            error: {
              message: 'Created project not found',
              code: 'NOT_FOUND',
            },
            trace_id: result.trace_id,
          })
        }

        return reply.status(201).send(mapInitiativeToProject(initiative))
      } catch (error) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        throw error
      }
    }
  )

  fastify.patch(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['projects'],
        description: 'Update project (compatibility alias to initiatives)',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const data = updateProjectSchema.parse(request.body)
      const actorContext = getRequestActorContext(request, 'api')
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      try {
        const existing = await initiativeService.getByIdForTenant(id, tenantId)
        if (!existing) {
          return reply.status(404).send({
            error: {
              message: 'Project not found',
              code: 'NOT_FOUND',
            },
          })
        }

        const result = await runCoreIntent({
          tenantId,
          userId,
          traceId: actorContext.traceId,
          actorContext,
          intent: {
            intent: 'initiative.update',
            payload: {
              initiative_id: id,
              hat_id: data.hat_id ?? undefined,
              name: data.name,
              definition: data.description,
              status: projectStatusToInitiativeStatus(data.status),
              start_date: toDateOnly(data.start_date),
              end_date: toDateOnly(data.target_end_date ?? data.actual_end_date),
            },
          },
        })

        if (result.execution.status === 'error') {
          return reply.status(400).send({
            error: {
              message: result.errors[0]?.message || 'Failed to update project',
              code: result.errors[0]?.code || 'UPDATE_ERROR',
            },
            trace_id: result.trace_id,
          })
        }

        const initiative = await initiativeService.getByIdForTenant(id, tenantId)
        if (!initiative) {
          return reply.status(404).send({
            error: {
              message: 'Project not found',
              code: 'NOT_FOUND',
            },
            trace_id: result.trace_id,
          })
        }

        return mapInitiativeToProject(initiative)
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        throw error
      }
    }
  )

  fastify.delete(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['projects'],
        description: 'Archive project (compatibility alias to initiatives)',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const actorContext = getRequestActorContext(request, 'api')
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const existing = await initiativeService.getByIdForTenant(id, tenantId)
      if (!existing) {
        return reply.status(404).send({
          error: {
            message: 'Project not found',
            code: 'NOT_FOUND',
          },
        })
      }

      request.log.warn(
        {
          event: 'compatibility_api_rejected',
          source_id: 'api.projects.delete',
          target_id: 'api.initiatives.archive',
          request_id: request.id,
          capability_class: 'authenticated_workspace_user',
        },
        'Legacy project delete rejected; use canonical initiative archive'
      )
      return reply.status(409).send({
        error: {
          message: 'Project deletion moved to the confirmed initiative archive operation.',
          code: 'PROJECT_DELETE_COMPATIBILITY_ONLY',
        },
        canonical: {
          method: 'POST',
          path: `/api/initiatives/${id}/archive`,
          required_body: {
            confirmed: true,
            expected_updated_at: existing.updated_at.toISOString(),
          },
        },
        trace_id: actorContext.traceId,
      })
    }
  )
}
