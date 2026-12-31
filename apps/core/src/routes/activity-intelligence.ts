import { FastifyInstance, FastifyRequest } from 'fastify'
import {
  CompanyPulseResponseSchema,
  DAILY_METRICS_HISTORICAL_BACKLOG_UNAVAILABLE,
  isActivityDestinationType,
} from '@sara/contracts'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { requireWorkspaceRuntimeDiagnostics } from '../middleware/settingsCapabilities'
import { activityIntelligenceService } from '../services/ActivityIntelligenceService'
import { objectRelationshipService } from '../services/ObjectRelationshipService'
import { sprintService } from '../services/SprintService'
import { taskSupportService } from '../services/TaskSupportService'

function getAuthScope(request: FastifyRequest) {
  const tenantId = request.tenantId || request.user?.tenant_id
  const userId = request.user?.id ?? null
  return { tenantId, userId }
}

const objectQuerySchema = z.object({
  object_type: z.string().min(1),
  object_id: z.string().uuid(),
  depth: z.coerce.number().int().min(1).max(2).optional(),
})

const objectBehaviorQuerySchema = z.strictObject({
  object_type: z.string().refine(isActivityDestinationType),
  object_id: z.string().uuid(),
})

const metricsQuerySchema = z.strictObject({
  user_id: z.string().uuid().optional(),
  from: z.string().datetime(),
  to: z.string().datetime(),
  timezone: z.string().min(1).max(80).optional(),
})

const recentsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(20).optional().default(8),
  offset: z.coerce.number().int().min(0).optional().default(0),
  /** Comma separated destination types; all when absent. */
  types: z.string().max(200).optional(),
  /** The owner's own screen asks for mail destinations too. */
  mail: z.enum(['1']).optional(),
})

const supportLevelQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(20).optional().default(8),
})

const companyPulseQuerySchema = z.strictObject({
  window_days: z.coerce.number().int().min(1).max(30).optional().default(14),
  link_limit: z.coerce.number().int().min(1).max(10).optional().default(5),
})

export async function activityIntelligenceRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/activity-intelligence/recents',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { tenantId, userId } = getAuthScope(request)
      if (!tenantId || !userId) {
        return reply.status(401).send({ ok: false, error_code: 'UNAUTHORIZED' })
      }

      const query = recentsQuerySchema.parse(request.query || {})
      const types = query.types?.split(',').filter(isActivityDestinationType)
      const page = await activityIntelligenceService.getRecentsPage({
        tenantId,
        workspaceId: tenantId,
        userId,
        limit: query.limit,
        offset: query.offset,
        types,
        includeMail: query.mail === '1',
      })
      return reply.send(page)
    }
  )

  fastify.get(
    '/api/activity-intelligence/company-pulse',
    { preHandler: [requireAuth, requireWorkspaceRuntimeDiagnostics] },
    async (request, reply) => {
      const { tenantId, userId } = getAuthScope(request)
      if (!tenantId || !userId) {
        return reply.status(401).send({ ok: false, error_code: 'UNAUTHORIZED' })
      }

      const parsed = companyPulseQuerySchema.safeParse(request.query || {})
      if (!parsed.success) {
        return reply.status(400).send({ ok: false, error_code: 'INVALID_QUERY' })
      }

      const pulse = await activityIntelligenceService.getCompanyPulse({
        tenantId,
        workspaceId: tenantId,
        userId,
        windowDays: parsed.data.window_days,
        linkLimit: parsed.data.link_limit,
      })
      return reply.send(CompanyPulseResponseSchema.parse(pulse))
    }
  )

  fastify.get(
    '/api/activity-intelligence/support-level',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { tenantId } = getAuthScope(request)
      if (!tenantId) {
        return reply.status(401).send({ ok: false, error_code: 'UNAUTHORIZED' })
      }

      const query = supportLevelQuerySchema.parse(request.query || {})
      const overview = await taskSupportService.getSupportOverview({
        tenantId,
        limit: query.limit,
      })
      return reply.send({ ok: true, ...overview })
    }
  )

  fastify.get(
    '/api/activity-intelligence/object-graph',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { tenantId, userId } = getAuthScope(request)
      if (!tenantId || !userId) {
        return reply.status(401).send({ ok: false, error_code: 'UNAUTHORIZED' })
      }

      const query = objectQuerySchema.parse(request.query || {})
      const graph = await objectRelationshipService.getObjectContextGraph(
        tenantId,
        userId,
        query.object_type,
        query.object_id,
        query.depth ?? 1,
        tenantId
      )
      return reply.send({ ok: true, graph })
    }
  )

  fastify.get(
    '/api/activity-intelligence/object-behavior',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { tenantId, userId } = getAuthScope(request)
      if (!tenantId || !userId) {
        return reply.status(401).send({ ok: false, error_code: 'UNAUTHORIZED' })
      }

      const parsed = objectBehaviorQuerySchema.safeParse(request.query || {})
      if (!parsed.success) {
        return reply.status(400).send({ ok: false, error_code: 'INVALID_QUERY' })
      }
      const profile = await activityIntelligenceService.getObjectBehavior(
        tenantId,
        parsed.data.object_type,
        parsed.data.object_id,
        userId,
        tenantId
      )
      return reply.send({
        ok: true,
        state: profile ? 'available' : 'unavailable',
        reason: profile ? null : 'PROJECTION_UNAVAILABLE_OR_PROCESSING',
        profile: profile ?? null,
      })
    }
  )

  fastify.get(
    '/api/activity-intelligence/daily-metrics',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { tenantId, userId } = getAuthScope(request)
      if (!tenantId || !userId) {
        return reply.status(401).send({ ok: false, error_code: 'UNAUTHORIZED' })
      }

      const parsed = metricsQuerySchema.safeParse(request.query || {})
      if (!parsed.success) {
        return reply.status(400).send({ ok: false, error_code: 'INVALID_QUERY' })
      }
      if (parsed.data.user_id && parsed.data.user_id !== userId) {
        return reply.status(403).send({ ok: false, error_code: 'FORBIDDEN' })
      }
      const from = new Date(parsed.data.from)
      const to = new Date(parsed.data.to)
      const metrics = await activityIntelligenceService.getDailyMetrics(
        tenantId,
        userId,
        from,
        to,
        tenantId
      )

      return reply.send({
        ok: true,
        state: metrics.length ? 'available' : 'unavailable',
        reason: metrics.length ? null : 'PROJECTION_UNAVAILABLE_OR_PROCESSING',
        historical_backlog: DAILY_METRICS_HISTORICAL_BACKLOG_UNAVAILABLE,
        metrics,
      })
    }
  )

  fastify.get(
    '/api/activity-intelligence/tasks/:taskId/support',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { tenantId } = getAuthScope(request)
      if (!tenantId) return reply.status(401).send({ ok: false, error_code: 'UNAUTHORIZED' })
      const params = z.object({ taskId: z.string().uuid() }).parse(request.params || {})
      const state = await taskSupportService.getFrictionStateForTask(tenantId, params.taskId)
      if (!state) return reply.status(404).send({ ok: false, error_code: 'TASK_NOT_FOUND' })
      return reply.send({ ok: true, state })
    }
  )

  fastify.post(
    '/api/activity-intelligence/tasks/:taskId/friction',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { tenantId, userId } = getAuthScope(request)
      if (!tenantId || !userId) {
        return reply.status(401).send({ ok: false, error_code: 'UNAUTHORIZED' })
      }
      const params = z.object({ taskId: z.string().uuid() }).parse(request.params || {})
      const body = z
        .object({
          reason: z.string().min(1),
          details: z.string().nullable().optional(),
        })
        .parse(request.body || {})
      const result = await taskSupportService.updateTaskFrictionReason({
        tenantId,
        userId,
        taskId: params.taskId,
        reason: body.reason,
        details: body.details ?? null,
        source: 'user_explicit',
      })
      return reply.send({ ok: true, ...result })
    }
  )

  fastify.post(
    '/api/activity-intelligence/tasks/:taskId/support-level',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { tenantId, userId } = getAuthScope(request)
      if (!tenantId || !userId) {
        return reply.status(401).send({ ok: false, error_code: 'UNAUTHORIZED' })
      }
      const params = z.object({ taskId: z.string().uuid() }).parse(request.params || {})
      const body = z
        .object({
          support_level: z.number().int().min(0).max(5),
          reason: z.string().nullable().optional(),
        })
        .parse(request.body || {})
      const result = await taskSupportService.updateTaskSupportLevel({
        tenantId,
        userId,
        taskId: params.taskId,
        supportLevel: body.support_level,
        source: 'user_explicit',
        reason: body.reason ?? null,
      })
      return reply.send({ ok: true, ...result })
    }
  )

  fastify.post(
    '/api/activity-intelligence/sprints',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { tenantId, userId } = getAuthScope(request)
      if (!tenantId) return reply.status(401).send({ ok: false, error_code: 'UNAUTHORIZED' })
      const body = z
        .object({
          title: z.string().min(1).max(240),
          hat_id: z.string().uuid().nullable().optional(),
          initiative_id: z.string().uuid().nullable().optional(),
          goal_id: z.string().uuid().nullable().optional(),
          milestone_id: z.string().uuid().nullable().optional(),
          primary_object_type: z.string().nullable().optional(),
          primary_object_id: z.string().uuid().nullable().optional(),
          sprint_type: z.string().optional(),
          planned_duration_minutes: z.number().int().positive().nullable().optional(),
          support_mode: z.string().nullable().optional(),
          energy_before: z.string().nullable().optional(),
          metadata: z.record(z.string(), z.unknown()).optional(),
        })
        .parse(request.body || {})
      const sprint = await sprintService.createSprint({
        tenantId,
        userId,
        hatId: body.hat_id ?? null,
        initiativeId: body.initiative_id ?? null,
        goalId: body.goal_id ?? null,
        milestoneId: body.milestone_id ?? null,
        primaryObjectType: body.primary_object_type ?? null,
        primaryObjectId: body.primary_object_id ?? null,
        title: body.title,
        sprintType: body.sprint_type,
        plannedDurationMinutes: body.planned_duration_minutes ?? null,
        supportMode: body.support_mode ?? null,
        energyBefore: body.energy_before ?? null,
        metadata: body.metadata ?? {},
      })
      return reply.status(201).send({ ok: true, sprint })
    }
  )
}
