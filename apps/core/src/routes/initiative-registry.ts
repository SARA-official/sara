import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { getDatabase } from '../config/database'
import { requireAuth } from '../middleware/auth'
import { coreEngine } from '../coreengine'
import { getRequestActorContext } from '../middleware/request-context'

const tagCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  color: z.string().trim().max(40).optional().nullable(),
})

const strategyThemeCreateSchema = z.object({
  name: z.string().trim().min(1).max(160),
  sort_order: z.number().int().optional(),
})

const metricCreateSchema = z.object({
  key: z.string().trim().min(1).max(160),
  label: z.string().trim().min(1).max(200),
  unit: z.string().trim().max(60).optional().nullable(),
  value_type: z.string().trim().min(1).max(60),
  source: z.string().trim().max(120).optional().nullable(),
})

const tagUpdateSchema = tagCreateSchema.extend({
  tag_id: z.string().uuid(),
})

const strategyThemeUpdateSchema = z.object({
  strategy_theme_id: z.string().uuid(),
  name: z.string().trim().min(1).max(160).optional(),
  sort_order: z.number().int().optional(),
})

const metricUpdateSchema = z.object({
  metric_id: z.string().uuid(),
  key: z.string().trim().min(1).max(160).optional(),
  label: z.string().trim().min(1).max(200).optional(),
  unit: z.string().trim().max(60).optional().nullable(),
  value_type: z.string().trim().min(1).max(60).optional(),
  source: z.string().trim().max(120).optional().nullable(),
})

const metricDeleteParamsSchema = z.object({
  metricId: z.string().uuid(),
})

async function executeIntent(params: {
  tenantId: string
  userId: string
  traceId: string
  authenticatedTenantId: string
  actorContext: ReturnType<typeof getRequestActorContext>
  intent: Record<string, unknown>
}) {
  return coreEngine.execute(
    {
      source: 'ui',
      lane: 'execution',
      tenant_id: params.tenantId,
      actor: { type: 'user', id: params.userId },
      raw_intent: params.intent,
    },
    {
      traceId: params.traceId,
      authenticatedTenantId: params.authenticatedTenantId,
      actorContext: params.actorContext,
    }
  )
}

export async function initiativeRegistryRoutes(fastify: FastifyInstance) {
  const db = getDatabase()

  fastify.get('/tags', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId
    if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
    return db
      .selectFrom('tag')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .orderBy('name', 'asc')
      .execute()
  })

  fastify.post('/tags', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId
    const userId = request.user?.id
    if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
    const body = tagCreateSchema.parse(request.body)
    const actorContext = getRequestActorContext(request, 'api')
    const result = await executeIntent({
      tenantId,
      userId,
      traceId: actorContext.traceId,
      authenticatedTenantId: tenantId,
      actorContext,
      intent: { intent: 'tag.create', payload: body },
    })
    if (result.execution.status === 'error') {
      return reply.status(400).send({
        error: {
          message: result.errors[0]?.message || 'Failed to create tag',
          code: result.errors[0]?.code || 'TAG_CREATE_ERROR',
        },
      })
    }
    return reply.status(201).send({ ok: true, trace_id: result.trace_id })
  })

  fastify.patch('/tags', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId
    const userId = request.user?.id
    if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
    const body = tagUpdateSchema.parse(request.body)
    const actorContext = getRequestActorContext(request, 'api')
    const result = await executeIntent({
      tenantId,
      userId,
      traceId: actorContext.traceId,
      authenticatedTenantId: tenantId,
      actorContext,
      intent: { intent: 'tag.rename', payload: body },
    })
    if (result.execution.status === 'error') {
      return reply.status(400).send({
        error: {
          message: result.errors[0]?.message || 'Failed to update tag',
          code: result.errors[0]?.code || 'TAG_UPDATE_ERROR',
        },
      })
    }
    return { ok: true, trace_id: result.trace_id }
  })

  fastify.delete('/tags/:tagId', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId
    const userId = request.user?.id
    if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
    const { tagId } = z.object({ tagId: z.string().uuid() }).parse(request.params)
    const actorContext = getRequestActorContext(request, 'api')
    const result = await executeIntent({
      tenantId,
      userId,
      traceId: actorContext.traceId,
      authenticatedTenantId: tenantId,
      actorContext,
      intent: { intent: 'tag.delete', payload: { tag_id: tagId } },
    })
    if (result.execution.status === 'error') {
      return reply.status(400).send({
        error: {
          message: result.errors[0]?.message || 'Failed to delete tag',
          code: result.errors[0]?.code || 'TAG_DELETE_ERROR',
        },
      })
    }
    return { ok: true, trace_id: result.trace_id }
  })

  fastify.get('/strategy-themes', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId
    if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
    return db
      .selectFrom('strategy_theme')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .orderBy('sort_order', 'asc')
      .orderBy('name', 'asc')
      .execute()
  })

  fastify.post('/strategy-themes', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId
    const userId = request.user?.id
    if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
    const body = strategyThemeCreateSchema.parse(request.body)
    const actorContext = getRequestActorContext(request, 'api')
    const result = await executeIntent({
      tenantId,
      userId,
      traceId: actorContext.traceId,
      authenticatedTenantId: tenantId,
      actorContext,
      intent: { intent: 'strategy_theme.create', payload: body },
    })
    if (result.execution.status === 'error') {
      return reply.status(400).send({
        error: {
          message: result.errors[0]?.message || 'Failed to create strategy theme',
          code: result.errors[0]?.code || 'STRATEGY_THEME_CREATE_ERROR',
        },
      })
    }
    return reply.status(201).send({ ok: true, trace_id: result.trace_id })
  })

  fastify.patch('/strategy-themes', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId
    const userId = request.user?.id
    if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
    const body = strategyThemeUpdateSchema.parse(request.body)
    const actorContext = getRequestActorContext(request, 'api')
    const result = await executeIntent({
      tenantId,
      userId,
      traceId: actorContext.traceId,
      authenticatedTenantId: tenantId,
      actorContext,
      intent: { intent: 'strategy_theme.update', payload: body },
    })
    if (result.execution.status === 'error') {
      return reply.status(400).send({
        error: {
          message: result.errors[0]?.message || 'Failed to update strategy theme',
          code: result.errors[0]?.code || 'STRATEGY_THEME_UPDATE_ERROR',
        },
      })
    }
    return { ok: true, trace_id: result.trace_id }
  })

  fastify.delete(
    '/strategy-themes/:themeId',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const { themeId } = z.object({ themeId: z.string().uuid() }).parse(request.params)
      const actorContext = getRequestActorContext(request, 'api')
      const result = await executeIntent({
        tenantId,
        userId,
        traceId: actorContext.traceId,
        authenticatedTenantId: tenantId,
        actorContext,
        intent: { intent: 'strategy_theme.delete', payload: { strategy_theme_id: themeId } },
      })
      if (result.execution.status === 'error') {
        return reply.status(400).send({
          error: {
            message: result.errors[0]?.message || 'Failed to delete strategy theme',
            code: result.errors[0]?.code || 'STRATEGY_THEME_DELETE_ERROR',
          },
        })
      }
      return { ok: true, trace_id: result.trace_id }
    }
  )

  fastify.get('/metric-registry', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId
    if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
    return db
      .selectFrom('metric_registry')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .orderBy('label', 'asc')
      .execute()
  })

  fastify.post('/metric-registry', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId
    const userId = request.user?.id
    if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
    const body = metricCreateSchema.parse(request.body)
    const actorContext = getRequestActorContext(request, 'api')
    const result = await executeIntent({
      tenantId,
      userId,
      traceId: actorContext.traceId,
      authenticatedTenantId: tenantId,
      actorContext,
      intent: { intent: 'metric_registry.create', payload: body },
    })
    if (result.execution.status === 'error') {
      return reply.status(400).send({
        error: {
          message: result.errors[0]?.message || 'Failed to create metric',
          code: result.errors[0]?.code || 'METRIC_CREATE_ERROR',
        },
      })
    }
    return reply.status(201).send({ ok: true, trace_id: result.trace_id })
  })

  fastify.patch('/metric-registry', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId
    const userId = request.user?.id
    if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
    const body = metricUpdateSchema.parse(request.body)
    const actorContext = getRequestActorContext(request, 'api')
    const result = await executeIntent({
      tenantId,
      userId,
      traceId: actorContext.traceId,
      authenticatedTenantId: tenantId,
      actorContext,
      intent: { intent: 'metric_registry.update', payload: body },
    })
    if (result.execution.status === 'error') {
      return reply.status(400).send({
        error: {
          message: result.errors[0]?.message || 'Failed to update metric',
          code: result.errors[0]?.code || 'METRIC_UPDATE_ERROR',
        },
      })
    }
    return { ok: true, trace_id: result.trace_id }
  })

  fastify.delete(
    '/metric-registry/:metricId',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const { metricId } = metricDeleteParamsSchema.parse(request.params)
      const actorContext = getRequestActorContext(request, 'api')
      const result = await executeIntent({
        tenantId,
        userId,
        traceId: actorContext.traceId,
        authenticatedTenantId: tenantId,
        actorContext,
        intent: { intent: 'metric_registry.delete', payload: { metric_id: metricId } },
      })
      if (result.execution.status === 'error') {
        return reply.status(400).send({
          error: {
            message: result.errors[0]?.message || 'Failed to delete metric',
            code: result.errors[0]?.code || 'METRIC_DELETE_ERROR',
          },
        })
      }
      return { ok: true, trace_id: result.trace_id }
    }
  )
}
