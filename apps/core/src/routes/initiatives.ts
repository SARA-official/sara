import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { getRequestActorContext } from '../middleware/request-context'
import { coreEngine, type CoreEngineResult } from '../coreengine'
import { initiativeService } from '../services/InitiativeService'
import { OperationError } from '../utils/errors'
import { getDatabase } from '../config/database'
import {
  getInitiativeArchiveExecutionFailure,
  isVerifiedArchiveMutation,
  parseInitiativeArchiveRequest,
} from './initiativeArchiveHttpContract'
import { registerContactWireAliases } from './contactWireAliases'

const initiativeStatusSchema = z.enum(['active', 'paused', 'completed', 'archived'])
const initiativeTypeSchema = z.enum([
  'standard',
  'ongoing',
  'campaign',
  'transformation',
  'experiment',
])

const paramsSchema = z.object({
  id: z.string().uuid('Invalid initiative ID format'),
})

const listQuerySchema = z.object({
  hat_id: z.string().uuid('Invalid hat ID format').optional(),
  status: initiativeStatusSchema.optional(),
  owner_person_id: z.string().uuid('Invalid owner person ID format').optional(),
  strategic_theme_id: z.string().uuid('Invalid strategic theme ID format').optional(),
  tag_id: z.string().uuid('Invalid tag ID format').optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  paged: z.enum(['true', 'false']).optional(),
})

const createInitiativeSchema = z.object({
  hat_id: z.string().uuid('Invalid hat ID format'),
  name: z.string().trim().min(1, 'Name is required'),
  code: z.string().trim().min(1).max(120).optional().nullable(),
  definition: z.string().trim().optional().nullable(),
  type: initiativeTypeSchema.optional(),
  owner_person_id: z.string().uuid().optional().nullable(),
  lead_agent_id: z.string().uuid().optional().nullable(),
  strategic_theme_id: z.string().uuid().optional().nullable(),
  start_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .nullable(),
  target_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .nullable(),
  estimated_weeks: z.number().int().min(0).optional().nullable(),
  notes: z.string().trim().optional().nullable(),
  budget_planned: z.number().optional().nullable(),
  resource_alloc_pct: z.number().min(0).max(100).optional().nullable(),
  kpi_snapshot_json: z.record(z.string(), z.any()).optional().nullable(),
  end_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .nullable(),
  budget_external: z.number().optional().nullable(),
  budget_internal: z.number().optional().nullable(),
  budget_tokens: z.number().optional().nullable(),
  kpi_json: z.array(z.record(z.string(), z.any())).optional().nullable(),
  risk_level: z.string().trim().optional().nullable(),
  priority: z.number().int().optional().nullable(),
})

const updateInitiativeSchema = createInitiativeSchema.omit({ hat_id: true, name: true }).extend({
  hat_id: z.string().uuid('Invalid hat ID format').optional(),
  name: z.string().trim().min(1).optional(),
  status: initiativeStatusSchema.optional(),
})

function normalizeInitiativeBody(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object') {
    return {}
  }

  const candidate = body as Record<string, unknown>
  const normalized: Record<string, unknown> = {
    ...candidate,
  }

  // Backward compatibility: accept hatId as alias for hat_id.
  if (typeof normalized.hat_id !== 'string' && typeof candidate.hatId === 'string') {
    normalized.hat_id = candidate.hatId
  }

  return normalized
}

function extractFirstContactValue(raw: unknown): string | null {
  if (!raw) return null
  if (typeof raw === 'string') {
    const value = raw.trim()
    return value.length > 0 ? value : null
  }
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const value = extractFirstContactValue(entry)
      if (value) return value
    }
    return null
  }
  if (typeof raw === 'object') {
    const row = raw as Record<string, unknown>
    for (const key of ['value', 'email', 'address', 'raw', 'display']) {
      const candidate = row[key]
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return candidate.trim()
      }
    }
  }
  return null
}

function extractInitiativeId(result: CoreEngineResult): string | null {
  const fromLinks = result.links.find((link) => link.type === 'initiative')?.id
  if (fromLinks) {
    return fromLinks
  }
  const fromActions = result.system_actions.find(
    (action) => action.entity_type === 'initiative' && Boolean(action.entity_id)
  )
  return fromActions?.entity_id || null
}

function extractEntityId(
  result: CoreEngineResult,
  entityType: string,
  linkType?: string
): string | null {
  if (linkType) {
    const fromLinks = result.links.find((link) => link.type === linkType)?.id
    if (fromLinks) return fromLinks
  }
  const fromActions = result.system_actions.find(
    (action) => action.entity_type === entityType && Boolean(action.entity_id)
  )
  return fromActions?.entity_id || null
}

async function executeInitiativeIntent(params: {
  tenantId: string
  userId: string
  actorTraceId: string
  authenticatedTenantId: string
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
      traceId: params.actorTraceId,
      authenticatedTenantId: params.authenticatedTenantId,
      actorContext: params.actorContext,
    }
  )
}

export async function initiativeRoutes(fastify: FastifyInstance) {
  registerContactWireAliases(fastify)
  const db = getDatabase()
  const goalCreateSchema = z.object({
    title: z.string().trim().min(1),
    status: initiativeStatusSchema.optional(),
    priority: z.number().int().min(1).max(5).optional().nullable(),
    start_date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .nullable(),
    end_date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .nullable(),
    metric_id: z.string().uuid(),
    target_value: z.number().min(0),
    notes: z.string().trim().optional().nullable(),
  })
  const goalUpdateSchema = goalCreateSchema.partial()
  const deliverableCreateSchema = z.object({
    title: z.string().trim().min(1),
    description: z.string().trim().optional().nullable(),
    status: z.enum(['planned', 'in_progress', 'done', 'blocked']).optional(),
    due_date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .nullable(),
    owner_person_id: z.string().uuid().optional().nullable(),
    owner_agent_id: z.string().uuid().optional().nullable(),
    sort_order: z.number().int().min(0).optional(),
  })
  const deliverableUpdateSchema = deliverableCreateSchema.partial()
  const stakeholderCreateSchema = z.object({
    person_id: z.string().uuid().optional().nullable(),
    agent_id: z.string().uuid().optional().nullable(),
    role: z.string().trim().optional().nullable(),
    influence: z.number().int().min(1).max(5).optional().nullable(),
    note: z.string().trim().optional().nullable(),
  })
  const dependencyCreateSchema = z.object({
    depends_on_initiative_id: z.string().uuid(),
    dependency_type: z.enum(['blocks', 'related', 'requires']).optional(),
    note: z.string().trim().optional().nullable(),
  })
  const contextNoteCreateSchema = z.object({
    title: z.string().trim().max(200).optional().nullable(),
    content: z.string().trim().min(1).max(20000),
    is_private: z.boolean().optional(),
  })
  const contextNoteUpdateSchema = z
    .object({
      title: z.string().trim().max(200).optional().nullable(),
      content: z.string().trim().min(1).max(20000).optional(),
      is_private: z.boolean().optional(),
    })
    .refine((value) => Object.keys(value).length > 0, 'At least one field must be provided')
  const contextNoteReorderSchema = z.object({
    ordered_ids: z.array(z.string().uuid()).max(500),
  })
  const tagsSetSchema = z.object({
    tag_ids: z.array(z.string().uuid()).max(200),
  })

  async function assertInitiativeForTenantOrThrow(initiativeId: string, tenantId: string) {
    const initiative = await initiativeService.getByIdForTenant(initiativeId, tenantId)
    if (!initiative) {
      throw new OperationError('Initiative not found', 'NOT_FOUND', 404)
    }
    return initiative
  }

  fastify.get(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['initiatives'],
        description: 'List initiatives',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const query = listQuerySchema.parse(request.query)
      const limit = query.limit ?? 50
      const offset = query.offset ?? 0
      const paged = query.paged === 'true'
      const initiatives = await initiativeService.list({
        tenantId,
        hatId: query.hat_id,
        status: query.status,
        ownerContactId: query.owner_person_id,
        strategicThemeId: query.strategic_theme_id,
        tagId: query.tag_id,
        limit: paged ? limit + 1 : limit,
        offset,
      })
      if (!paged) return initiatives

      const hasMore = initiatives.length > limit
      return {
        items: initiatives.slice(0, limit),
        limit,
        offset,
        has_more: hasMore,
        next_offset: hasMore ? offset + limit : null,
      }
    }
  )

  fastify.get(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['initiatives'],
        description: 'Get initiative by ID',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const { id } = paramsSchema.parse(request.params)
      const initiative = await initiativeService.getByIdForTenant(id, tenantId)
      if (!initiative) {
        return reply.status(404).send({
          error: {
            message: 'Initiative not found',
            code: 'NOT_FOUND',
          },
        })
      }
      return initiative
    }
  )

  fastify.post(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['initiatives'],
        description: 'Create initiative',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const parsed = createInitiativeSchema.safeParse(normalizeInitiativeBody(request.body))
      if (!parsed.success) {
        return reply.status(400).send({
          error: {
            message: parsed.error.issues[0]?.message || 'Invalid initiative payload',
            code: 'VALIDATION_ERROR',
            details: parsed.error.issues,
          },
        })
      }
      const data = parsed.data
      const actorContext = getRequestActorContext(request, 'api')

      try {
        const result = await executeInitiativeIntent({
          tenantId,
          userId,
          actorTraceId: actorContext.traceId,
          authenticatedTenantId: tenantId,
          actorContext,
          intent: {
            intent: 'initiative.create',
            payload: data,
          },
        })

        if (result.execution.status === 'error') {
          return reply.status(400).send({
            error: {
              message: result.errors[0]?.message || 'Failed to create initiative',
              code: result.errors[0]?.code || 'CREATE_ERROR',
            },
            trace_id: result.trace_id,
          })
        }

        const initiativeId = extractInitiativeId(result)
        if (!initiativeId) {
          return reply.status(500).send({
            error: {
              message: 'Initiative creation completed but result did not include initiative id',
              code: 'MISSING_ENTITY_ID',
            },
            trace_id: result.trace_id,
          })
        }

        const initiative = await initiativeService.getByIdForTenant(initiativeId, tenantId)
        if (!initiative) {
          return reply.status(404).send({
            error: {
              message: 'Created initiative not found',
              code: 'NOT_FOUND',
            },
            trace_id: result.trace_id,
          })
        }

        return reply.status(201).send(initiative)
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
        tags: ['initiatives'],
        description: 'Update initiative',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const { id } = paramsSchema.parse(request.params)
      const parsed = updateInitiativeSchema.safeParse(normalizeInitiativeBody(request.body))
      if (!parsed.success) {
        return reply.status(400).send({
          error: {
            message: parsed.error.issues[0]?.message || 'Invalid initiative payload',
            code: 'VALIDATION_ERROR',
            details: parsed.error.issues,
          },
        })
      }
      const data = parsed.data
      const actorContext = getRequestActorContext(request, 'api')

      try {
        await assertInitiativeForTenantOrThrow(id, tenantId)

        const result = await executeInitiativeIntent({
          tenantId,
          userId,
          actorTraceId: actorContext.traceId,
          authenticatedTenantId: tenantId,
          actorContext,
          intent: {
            intent: 'initiative.update',
            payload: {
              initiative_id: id,
              ...data,
            },
          },
        })

        if (result.execution.status === 'error') {
          return reply.status(400).send({
            error: {
              message: result.errors[0]?.message || 'Failed to update initiative',
              code: result.errors[0]?.code || 'UPDATE_ERROR',
            },
            trace_id: result.trace_id,
          })
        }

        const initiative = await initiativeService.getByIdForTenant(id, tenantId)
        if (!initiative) {
          return reply.status(404).send({
            error: {
              message: 'Initiative not found',
              code: 'NOT_FOUND',
            },
            trace_id: result.trace_id,
          })
        }

        return initiative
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

  fastify.post(
    '/:id/archive',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['initiatives'],
        description: 'Archive initiative',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const { id } = paramsSchema.parse(request.params)

      if (!(await initiativeService.getByIdForTenant(id, tenantId))) {
        return reply.status(404).send({
          error: {
            message: 'Initiative not found',
            code: 'NOT_FOUND',
          },
        })
      }

      const parsed = parseInitiativeArchiveRequest(request.body)
      if (!parsed.success) {
        return reply.status(parsed.failure.statusCode).send(parsed.failure.body)
      }

      const baseActorContext = getRequestActorContext(request, 'ui')
      const actorContext = {
        ...baseActorContext,
        actorType: 'user' as const,
        actorId: userId,
        tenantId,
        source: 'ui',
      }
      const expectedUpdatedAt = new Date(parsed.data.expected_updated_at)

      const result = await executeInitiativeIntent({
        tenantId,
        userId,
        actorTraceId: actorContext.traceId,
        authenticatedTenantId: tenantId,
        actorContext,
        intent: {
          intent: 'initiative.archive',
          payload: {
            initiative_id: id,
            confirmed: true,
            expected_updated_at: parsed.data.expected_updated_at,
          },
        },
      })
      const executionFailure = getInitiativeArchiveExecutionFailure(result)
      if (executionFailure) {
        return reply.status(executionFailure.statusCode).send(executionFailure.body)
      }

      const initiative = await initiativeService.getByIdForTenant(id, tenantId)
      if (
        !isVerifiedArchiveMutation({
          result,
          expectedUpdatedAt,
          initiative,
        })
      ) {
        return reply.status(409).send({
          error: {
            message: 'Initiative archive could not be verified.',
            code: 'ARCHIVE_NOT_EXECUTED',
          },
          trace_id: result.trace_id,
        })
      }

      return reply.status(200).send({
        initiative,
        trace_id: result.trace_id,
      })
    }
  )

  fastify.post(
    '/:id/restore',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['initiatives'],
        description: 'Restore initiative',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const { id } = paramsSchema.parse(request.params)
      const actorContext = getRequestActorContext(request, 'api')

      if (!(await initiativeService.getByIdForTenant(id, tenantId))) {
        return reply.status(404).send({
          error: {
            message: 'Initiative not found',
            code: 'NOT_FOUND',
          },
        })
      }

      const result = await executeInitiativeIntent({
        tenantId,
        userId,
        actorTraceId: actorContext.traceId,
        authenticatedTenantId: tenantId,
        actorContext,
        intent: {
          intent: 'initiative.restore',
          payload: { initiative_id: id },
        },
      })

      if (result.execution.status === 'error') {
        return reply.status(400).send({
          error: {
            message: result.errors[0]?.message || 'Failed to restore initiative',
            code: result.errors[0]?.code || 'RESTORE_ERROR',
          },
          trace_id: result.trace_id,
        })
      }

      const initiative = await initiativeService.getByIdForTenant(id, tenantId)
      return initiative
    }
  )

  fastify.post(
    '/:id/complete',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['initiatives'],
        description: 'Complete initiative',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const { id } = paramsSchema.parse(request.params)
      const body = z.object({ force: z.boolean().optional() }).parse(request.body ?? {})
      const actorContext = getRequestActorContext(request, 'api')

      if (!(await initiativeService.getByIdForTenant(id, tenantId))) {
        return reply.status(404).send({
          error: {
            message: 'Initiative not found',
            code: 'NOT_FOUND',
          },
        })
      }

      const result = await executeInitiativeIntent({
        tenantId,
        userId,
        actorTraceId: actorContext.traceId,
        authenticatedTenantId: tenantId,
        actorContext,
        intent: {
          intent: 'initiative.complete',
          payload: { initiative_id: id, force: body.force },
        },
      })

      if (result.execution.status === 'error') {
        return reply.status(400).send({
          error: {
            message: result.errors[0]?.message || 'Failed to complete initiative',
            code: result.errors[0]?.code || 'COMPLETE_ERROR',
          },
          trace_id: result.trace_id,
        })
      }

      const initiative = await initiativeService.getByIdForTenant(id, tenantId)
      return initiative
    }
  )

  fastify.get(
    '/:id/goals',
    {
      preHandler: [requireAuth],
      schema: { tags: ['initiatives'], description: 'List initiative goals' },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = paramsSchema.parse(request.params)
      await assertInitiativeForTenantOrThrow(id, tenantId)

      const goals = await db
        .selectFrom('initiative_goal')
        .leftJoin(
          'initiative_goal_current',
          'initiative_goal_current.goal_id',
          'initiative_goal.id'
        )
        .leftJoin('metric_registry', 'metric_registry.id', 'initiative_goal.metric_id')
        .select([
          'initiative_goal.id',
          'initiative_goal.title',
          'initiative_goal.status',
          'initiative_goal.priority',
          'initiative_goal.start_date',
          'initiative_goal.end_date',
          'initiative_goal.metric_id',
          'initiative_goal.target_value',
          'initiative_goal.notes',
          'initiative_goal.created_at',
          'initiative_goal.updated_at',
          'initiative_goal_current.current_value',
          'initiative_goal_current.updated_at as current_updated_at',
          'metric_registry.key as metric_key',
          'metric_registry.label as metric_label',
          'metric_registry.unit as metric_unit',
        ])
        .where('initiative_goal.tenant_id', '=', tenantId)
        .where('initiative_goal.initiative_id', '=', id)
        .where('initiative_goal.archived_at', 'is', null)
        .orderBy('initiative_goal.created_at', 'desc')
        .execute()

      return goals.map((row) => {
        const current = Number(row.current_value ?? 0)
        const target = Number(row.target_value ?? 0)
        const progress_pct = target > 0 ? Math.max(0, Math.min(100, (current / target) * 100)) : 0
        return { ...row, progress_pct }
      })
    }
  )

  fastify.post(
    '/:id/goals',
    {
      preHandler: [requireAuth],
      schema: { tags: ['initiatives'], description: 'Create initiative goal' },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = paramsSchema.parse(request.params)
      const body = goalCreateSchema.parse(request.body)
      await assertInitiativeForTenantOrThrow(id, tenantId)
      const actorContext = getRequestActorContext(request, 'api')
      const result = await executeInitiativeIntent({
        tenantId,
        userId,
        actorTraceId: actorContext.traceId,
        authenticatedTenantId: tenantId,
        actorContext,
        intent: { intent: 'initiative.goal.create', payload: { initiative_id: id, ...body } },
      })
      if (result.execution.status === 'error') {
        return reply.status(400).send({
          error: {
            message: result.errors[0]?.message || 'Failed to create goal',
            code: result.errors[0]?.code || 'GOAL_CREATE_ERROR',
          },
          trace_id: result.trace_id,
        })
      }
      const goalId = extractEntityId(result, 'initiative_goal')
      if (!goalId) return reply.status(201).send({ ok: true, trace_id: result.trace_id })
      const goal = await db
        .selectFrom('initiative_goal')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', goalId)
        .executeTakeFirst()
      return reply.status(201).send(goal ?? { ok: true, trace_id: result.trace_id })
    }
  )

  fastify.patch(
    '/:id/goals',
    {
      preHandler: [requireAuth],
      schema: { tags: ['initiatives'], description: 'Update initiative goal' },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = paramsSchema.parse(request.params)
      const body = z
        .object({ goal_id: z.string().uuid() })
        .merge(goalUpdateSchema)
        .parse(request.body)
      await assertInitiativeForTenantOrThrow(id, tenantId)
      const actorContext = getRequestActorContext(request, 'api')
      const result = await executeInitiativeIntent({
        tenantId,
        userId,
        actorTraceId: actorContext.traceId,
        authenticatedTenantId: tenantId,
        actorContext,
        intent: {
          intent: 'initiative.goal.update',
          payload: { initiative_id: id, ...body },
        },
      })
      if (result.execution.status === 'error') {
        return reply.status(400).send({
          error: {
            message: result.errors[0]?.message || 'Failed to update goal',
            code: result.errors[0]?.code || 'GOAL_UPDATE_ERROR',
          },
          trace_id: result.trace_id,
        })
      }
      const updated = await db
        .selectFrom('initiative_goal')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', body.goal_id)
        .executeTakeFirst()
      return updated ?? { ok: true, trace_id: result.trace_id }
    }
  )

  fastify.post(
    '/:id/goals/:goalId/archive',
    {
      preHandler: [requireAuth],
      schema: { tags: ['initiatives'], description: 'Archive initiative goal' },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id, goalId } = z
        .object({ id: z.string().uuid(), goalId: z.string().uuid() })
        .parse(request.params)
      await assertInitiativeForTenantOrThrow(id, tenantId)
      const actorContext = getRequestActorContext(request, 'api')
      const result = await executeInitiativeIntent({
        tenantId,
        userId,
        actorTraceId: actorContext.traceId,
        authenticatedTenantId: tenantId,
        actorContext,
        intent: {
          intent: 'initiative.goal.archive',
          payload: { initiative_id: id, goal_id: goalId },
        },
      })
      if (result.execution.status === 'error') {
        return reply.status(400).send({
          error: {
            message: result.errors[0]?.message || 'Failed to archive goal',
            code: result.errors[0]?.code || 'GOAL_ARCHIVE_ERROR',
          },
          trace_id: result.trace_id,
        })
      }
      return { ok: true, trace_id: result.trace_id }
    }
  )

  fastify.post(
    '/goals/:goalId/current-value',
    {
      preHandler: [requireAuth],
      schema: { tags: ['initiatives'], description: 'Set goal current value' },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const { goalId } = z.object({ goalId: z.string().uuid() }).parse(request.params)
      const body = z.object({ current_value: z.number().min(0) }).parse(request.body)
      const actorContext = getRequestActorContext(request, 'api')
      const result = await executeInitiativeIntent({
        tenantId,
        userId,
        actorTraceId: actorContext.traceId,
        authenticatedTenantId: tenantId,
        actorContext,
        intent: {
          intent: 'initiative.goal.set_current_value',
          payload: { goal_id: goalId, current_value: body.current_value },
        },
      })
      if (result.execution.status === 'error') {
        return reply.status(400).send({
          error: {
            message: result.errors[0]?.message || 'Failed to set goal current value',
            code: result.errors[0]?.code || 'GOAL_CURRENT_VALUE_ERROR',
          },
          trace_id: result.trace_id,
        })
      }
      return { ok: true, trace_id: result.trace_id }
    }
  )

  fastify.get(
    '/:id/deliverables',
    {
      preHandler: [requireAuth],
      schema: { tags: ['initiatives'], description: 'List deliverables' },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = paramsSchema.parse(request.params)
      await assertInitiativeForTenantOrThrow(id, tenantId)

      return db
        .selectFrom('initiative_deliverable')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('initiative_id', '=', id)
        .orderBy('sort_order', 'asc')
        .execute()
    }
  )

  fastify.post(
    '/:id/deliverables',
    {
      preHandler: [requireAuth],
      schema: { tags: ['initiatives'], description: 'Create deliverable' },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = paramsSchema.parse(request.params)
      const body = deliverableCreateSchema.parse(request.body)
      await assertInitiativeForTenantOrThrow(id, tenantId)
      const actorContext = getRequestActorContext(request, 'api')
      const result = await executeInitiativeIntent({
        tenantId,
        userId,
        actorTraceId: actorContext.traceId,
        authenticatedTenantId: tenantId,
        actorContext,
        intent: {
          intent: 'initiative.deliverable.create',
          payload: { initiative_id: id, ...body },
        },
      })
      if (result.execution.status === 'error') {
        return reply.status(400).send({
          error: {
            message: result.errors[0]?.message || 'Failed to create deliverable',
            code: result.errors[0]?.code || 'DELIVERABLE_CREATE_ERROR',
          },
          trace_id: result.trace_id,
        })
      }
      const deliverableId = extractEntityId(result, 'initiative_deliverable')
      if (!deliverableId) return reply.status(201).send({ ok: true, trace_id: result.trace_id })
      const created = await db
        .selectFrom('initiative_deliverable')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', deliverableId)
        .executeTakeFirst()
      return reply.status(201).send(created ?? { ok: true, trace_id: result.trace_id })
    }
  )

  fastify.patch(
    '/:id/deliverables',
    {
      preHandler: [requireAuth],
      schema: { tags: ['initiatives'], description: 'Update deliverable' },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = paramsSchema.parse(request.params)
      const body = z
        .object({ deliverable_id: z.string().uuid() })
        .merge(deliverableUpdateSchema)
        .parse(request.body)
      await assertInitiativeForTenantOrThrow(id, tenantId)
      const actorContext = getRequestActorContext(request, 'api')
      const result = await executeInitiativeIntent({
        tenantId,
        userId,
        actorTraceId: actorContext.traceId,
        authenticatedTenantId: tenantId,
        actorContext,
        intent: {
          intent: 'initiative.deliverable.update',
          payload: { initiative_id: id, ...body },
        },
      })
      if (result.execution.status === 'error') {
        return reply.status(400).send({
          error: {
            message: result.errors[0]?.message || 'Failed to update deliverable',
            code: result.errors[0]?.code || 'DELIVERABLE_UPDATE_ERROR',
          },
          trace_id: result.trace_id,
        })
      }
      const updated = await db
        .selectFrom('initiative_deliverable')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', body.deliverable_id)
        .executeTakeFirst()
      return updated ?? { ok: true, trace_id: result.trace_id }
    }
  )

  fastify.delete(
    '/:id/deliverables',
    {
      preHandler: [requireAuth],
      schema: { tags: ['initiatives'], description: 'Delete deliverable' },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = paramsSchema.parse(request.params)
      const { deliverable_id } = z
        .object({ deliverable_id: z.string().uuid() })
        .parse(request.query)
      await assertInitiativeForTenantOrThrow(id, tenantId)
      const actorContext = getRequestActorContext(request, 'api')
      const result = await executeInitiativeIntent({
        tenantId,
        userId,
        actorTraceId: actorContext.traceId,
        authenticatedTenantId: tenantId,
        actorContext,
        intent: {
          intent: 'initiative.deliverable.delete',
          payload: { initiative_id: id, deliverable_id },
        },
      })
      if (result.execution.status === 'error') {
        return reply.status(400).send({
          error: {
            message: result.errors[0]?.message || 'Failed to delete deliverable',
            code: result.errors[0]?.code || 'DELIVERABLE_DELETE_ERROR',
          },
          trace_id: result.trace_id,
        })
      }
      return { ok: true, trace_id: result.trace_id }
    }
  )

  fastify.post(
    '/:id/deliverables/reorder',
    {
      preHandler: [requireAuth],
      schema: { tags: ['initiatives'], description: 'Reorder deliverables' },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = paramsSchema.parse(request.params)
      const body = z
        .object({ ordered_ids: z.array(z.string().uuid()).max(500) })
        .parse(request.body)
      await assertInitiativeForTenantOrThrow(id, tenantId)
      const actorContext = getRequestActorContext(request, 'api')
      const result = await executeInitiativeIntent({
        tenantId,
        userId,
        actorTraceId: actorContext.traceId,
        authenticatedTenantId: tenantId,
        actorContext,
        intent: {
          intent: 'initiative.deliverable.reorder',
          payload: { initiative_id: id, ordered_ids: body.ordered_ids },
        },
      })
      if (result.execution.status === 'error') {
        return reply.status(400).send({
          error: {
            message: result.errors[0]?.message || 'Failed to reorder deliverables',
            code: result.errors[0]?.code || 'DELIVERABLE_REORDER_ERROR',
          },
          trace_id: result.trace_id,
        })
      }
      return { ok: true, trace_id: result.trace_id }
    }
  )

  fastify.get(
    '/:id/stakeholders',
    {
      preHandler: [requireAuth],
      schema: { tags: ['initiatives'], description: 'List stakeholders' },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = paramsSchema.parse(request.params)
      await assertInitiativeForTenantOrThrow(id, tenantId)
      const rows = await db
        .selectFrom('initiative_stakeholder as s')
        .leftJoin('contact as c', 'c.id', 's.person_id')
        .selectAll('s')
        .select([
          'c.first_name as person_first_name',
          'c.last_name as person_last_name',
          'c.contacts as person_contacts',
        ])
        .where('s.initiative_id', '=', id)
        .execute()

      return rows.map((row) => {
        const contacts = (row.person_contacts || {}) as Record<string, unknown>
        const directEmail =
          typeof contacts.email === 'string' && contacts.email.trim().length > 0
            ? contacts.email.trim()
            : null
        const fallbackEmail = extractFirstContactValue(contacts.emails)
        const contactEmail = directEmail || fallbackEmail || null
        const fullName = [row.person_first_name, row.person_last_name]
          .map((part) => (typeof part === 'string' ? part.trim() : ''))
          .filter(Boolean)
          .join(' ')

        return {
          initiative_id: row.initiative_id,
          person_id: row.person_id,
          agent_id: row.agent_id,
          role: row.role,
          influence: row.influence,
          note: row.note,
          person_name: fullName || null,
          person_email: contactEmail,
        }
      })
    }
  )

  fastify.post(
    '/:id/stakeholders',
    {
      preHandler: [requireAuth],
      schema: { tags: ['initiatives'], description: 'Set stakeholders' },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = paramsSchema.parse(request.params)
      const body = z
        .object({ items: z.array(stakeholderCreateSchema).max(500) })
        .parse(request.body)
      await assertInitiativeForTenantOrThrow(id, tenantId)
      const actorContext = getRequestActorContext(request, 'api')
      const result = await executeInitiativeIntent({
        tenantId,
        userId,
        actorTraceId: actorContext.traceId,
        authenticatedTenantId: tenantId,
        actorContext,
        intent: {
          intent: 'initiative.stakeholders.set',
          payload: { initiative_id: id, items: body.items },
        },
      })
      if (result.execution.status === 'error') {
        return reply.status(400).send({
          error: {
            message: result.errors[0]?.message || 'Failed to set stakeholders',
            code: result.errors[0]?.code || 'STAKEHOLDERS_SET_ERROR',
          },
          trace_id: result.trace_id,
        })
      }
      return { ok: true, trace_id: result.trace_id }
    }
  )

  fastify.get(
    '/:id/dependencies',
    {
      preHandler: [requireAuth],
      schema: { tags: ['initiatives'], description: 'List dependencies' },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = paramsSchema.parse(request.params)
      await assertInitiativeForTenantOrThrow(id, tenantId)
      return db
        .selectFrom('initiative_dependency')
        .innerJoin(
          'initiative as depends_on',
          'depends_on.id',
          'initiative_dependency.depends_on_initiative_id'
        )
        .select([
          'initiative_dependency.initiative_id',
          'initiative_dependency.depends_on_initiative_id',
          'initiative_dependency.dependency_type',
          'initiative_dependency.note',
          'initiative_dependency.created_at',
          'depends_on.name as depends_on_name',
          'depends_on.status as depends_on_status',
        ])
        .where('initiative_dependency.tenant_id', '=', tenantId)
        .where('initiative_dependency.initiative_id', '=', id)
        .execute()
    }
  )

  fastify.post(
    '/:id/dependencies',
    {
      preHandler: [requireAuth],
      schema: { tags: ['initiatives'], description: 'Set dependencies' },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = paramsSchema.parse(request.params)
      const body = z.object({ items: z.array(dependencyCreateSchema).max(500) }).parse(request.body)
      await assertInitiativeForTenantOrThrow(id, tenantId)
      const actorContext = getRequestActorContext(request, 'api')
      const result = await executeInitiativeIntent({
        tenantId,
        userId,
        actorTraceId: actorContext.traceId,
        authenticatedTenantId: tenantId,
        actorContext,
        intent: {
          intent: 'initiative.dependencies.set',
          payload: { initiative_id: id, items: body.items },
        },
      })
      if (result.execution.status === 'error') {
        return reply.status(400).send({
          error: {
            message: result.errors[0]?.message || 'Failed to set dependencies',
            code: result.errors[0]?.code || 'DEPENDENCIES_SET_ERROR',
          },
          trace_id: result.trace_id,
        })
      }
      return { ok: true, trace_id: result.trace_id }
    }
  )

  fastify.get(
    '/:id/context-notes',
    {
      preHandler: [requireAuth],
      schema: { tags: ['initiatives'], description: 'List initiative context notes' },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = paramsSchema.parse(request.params)
      await assertInitiativeForTenantOrThrow(id, tenantId)

      return db
        .selectFrom('initiative_context_note')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('initiative_id', '=', id)
        .orderBy('sort_order', 'asc')
        .orderBy('created_at', 'asc')
        .execute()
    }
  )

  fastify.post(
    '/:id/context-notes',
    {
      preHandler: [requireAuth],
      schema: { tags: ['initiatives'], description: 'Create initiative context note' },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = paramsSchema.parse(request.params)
      const body = contextNoteCreateSchema.parse(request.body)
      const initiative = await assertInitiativeForTenantOrThrow(id, tenantId)

      const last = await db
        .selectFrom('initiative_context_note')
        .select(['id', 'sort_order'])
        .where('tenant_id', '=', tenantId)
        .where('initiative_id', '=', id)
        .orderBy('sort_order', 'desc')
        .orderBy('created_at', 'desc')
        .executeTakeFirst()

      const created = await db
        .insertInto('initiative_context_note')
        .values({
          id: crypto.randomUUID(),
          initiative_id: id,
          tenant_id: tenantId,
          hat_id: initiative.hat_id,
          title: body.title?.trim() || null,
          content: body.content.trim(),
          is_private: body.is_private ?? false,
          sort_order: typeof last?.sort_order === 'number' ? last.sort_order + 1 : 0,
          created_by: userId,
          created_at: new Date(),
          updated_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow()

      return reply.status(201).send(created)
    }
  )

  fastify.patch(
    '/:id/context-notes/:noteId',
    {
      preHandler: [requireAuth],
      schema: { tags: ['initiatives'], description: 'Update initiative context note' },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id, noteId } = z
        .object({ id: z.string().uuid(), noteId: z.string().uuid() })
        .parse(request.params)
      const body = contextNoteUpdateSchema.parse(request.body)
      await assertInitiativeForTenantOrThrow(id, tenantId)

      const updated = await db
        .updateTable('initiative_context_note')
        .set({
          ...(body.title !== undefined ? { title: body.title?.trim() || null } : {}),
          ...(body.content !== undefined ? { content: body.content.trim() } : {}),
          ...(body.is_private !== undefined ? { is_private: body.is_private } : {}),
          updated_at: new Date(),
        })
        .where('id', '=', noteId)
        .where('tenant_id', '=', tenantId)
        .where('initiative_id', '=', id)
        .returningAll()
        .executeTakeFirst()

      if (!updated) {
        return reply.status(404).send({
          error: {
            message: 'Context note not found',
            code: 'NOT_FOUND',
          },
        })
      }

      return updated
    }
  )

  fastify.delete(
    '/:id/context-notes/:noteId',
    {
      preHandler: [requireAuth],
      schema: { tags: ['initiatives'], description: 'Delete initiative context note' },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id, noteId } = z
        .object({ id: z.string().uuid(), noteId: z.string().uuid() })
        .parse(request.params)
      await assertInitiativeForTenantOrThrow(id, tenantId)

      const deleted = await db
        .deleteFrom('initiative_context_note')
        .where('id', '=', noteId)
        .where('tenant_id', '=', tenantId)
        .where('initiative_id', '=', id)
        .returning(['id'])
        .executeTakeFirst()

      if (!deleted) {
        return reply.status(404).send({
          error: {
            message: 'Context note not found',
            code: 'NOT_FOUND',
          },
        })
      }

      return { ok: true }
    }
  )

  fastify.post(
    '/:id/context-notes/reorder',
    {
      preHandler: [requireAuth],
      schema: { tags: ['initiatives'], description: 'Reorder initiative context notes' },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = paramsSchema.parse(request.params)
      const body = contextNoteReorderSchema.parse(request.body)
      await assertInitiativeForTenantOrThrow(id, tenantId)

      const existingRows = await db
        .selectFrom('initiative_context_note')
        .select(['id', 'sort_order'])
        .where('tenant_id', '=', tenantId)
        .where('initiative_id', '=', id)
        .orderBy('sort_order', 'asc')
        .orderBy('created_at', 'asc')
        .execute()

      const existingIds = new Set(existingRows.map((row) => row.id))
      const dedupedInput: string[] = []
      const seen = new Set<string>()
      for (const noteId of body.ordered_ids) {
        if (!existingIds.has(noteId) || seen.has(noteId)) continue
        dedupedInput.push(noteId)
        seen.add(noteId)
      }
      const missingIds = existingRows.map((row) => row.id).filter((noteId) => !seen.has(noteId))
      const finalOrder = [...dedupedInput, ...missingIds]

      await db.transaction().execute(async (trx) => {
        for (let index = 0; index < finalOrder.length; index += 1) {
          await trx
            .updateTable('initiative_context_note')
            .set({ sort_order: index, updated_at: new Date() })
            .where('id', '=', finalOrder[index])
            .where('tenant_id', '=', tenantId)
            .where('initiative_id', '=', id)
            .execute()
        }
      })

      return { ok: true }
    }
  )

  fastify.get(
    '/:id/tags',
    {
      preHandler: [requireAuth],
      schema: { tags: ['initiatives'], description: 'List initiative tags' },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = paramsSchema.parse(request.params)
      await assertInitiativeForTenantOrThrow(id, tenantId)
      return db
        .selectFrom('initiative_tag')
        .innerJoin('tag', 'tag.id', 'initiative_tag.tag_id')
        .select(['tag.id', 'tag.name', 'tag.color', 'tag.created_at'])
        .where('initiative_tag.initiative_id', '=', id)
        .where('tag.tenant_id', '=', tenantId)
        .orderBy('tag.name', 'asc')
        .execute()
    }
  )

  fastify.post(
    '/:id/tags',
    {
      preHandler: [requireAuth],
      schema: { tags: ['initiatives'], description: 'Set initiative tags' },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = paramsSchema.parse(request.params)
      const body = tagsSetSchema.parse(request.body)
      await assertInitiativeForTenantOrThrow(id, tenantId)
      const actorContext = getRequestActorContext(request, 'api')
      const result = await executeInitiativeIntent({
        tenantId,
        userId,
        actorTraceId: actorContext.traceId,
        authenticatedTenantId: tenantId,
        actorContext,
        intent: {
          intent: 'initiative.tags.set',
          payload: { initiative_id: id, tag_ids: body.tag_ids },
        },
      })
      if (result.execution.status === 'error') {
        return reply.status(400).send({
          error: {
            message: result.errors[0]?.message || 'Failed to set tags',
            code: result.errors[0]?.code || 'TAGS_SET_ERROR',
          },
          trace_id: result.trace_id,
        })
      }
      return { ok: true, trace_id: result.trace_id }
    }
  )
}
