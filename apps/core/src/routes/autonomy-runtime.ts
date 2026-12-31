import { proposalSourceAccess } from '../services/ProposalAccess'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { autonomyRuntimeService } from '../services/AutonomyRuntimeService'
import { preparedFeedService } from '../services/PreparedFeedService'
import { BSenderLearningService } from '../services/BSenderLearningService'
import { autonomyLoopService } from '../services/AutonomyLoopService'
import { actionApprovalService } from '../services/ActionApprovalService'
import {
  buildActionApprovalPredictionCapture,
  type ActionApprovalPredictionSource,
} from '../services/DecisionObservationService'
import { enqueueActionApprovalPrediction } from '../queues'
import { getDatabase } from '../config/database'
import { sql } from 'kysely'
import { getRequestActorContext } from '../middleware/request-context'

const runtimeQuerySchema = z.object({
  hat_id: z.string().uuid(),
})

const runtimeHistoryQuerySchema = z.object({
  hat_id: z.string().uuid(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
})

const runtimeValidateBodySchema = z.object({
  hat_id: z.string().uuid(),
})

const runtimeSaveBodySchema = z.object({
  hat_id: z.string().uuid(),
  agent_id: z.string().uuid().nullable().optional(),
  autonomy: z
    .object({
      mode: z.enum(['off', 'propose', 'auto']).optional(),
      max_items_per_tick: z.number().int().min(1).max(200).optional(),
      tick_interval_sec: z.number().int().min(10).max(3600).optional(),
    })
    .optional(),
  policy: z
    .object({
      policy_id: z.string().uuid().nullable().optional(),
      name: z.string().min(1).max(200).optional().nullable(),
      allowed_tools: z.array(z.string().min(1)).optional(),
      data_scope: z.record(z.string(), z.any()).optional(),
      approval_rules: z.record(z.string(), z.any()).optional(),
      rate_limits: z.record(z.string(), z.any()).optional(),
    })
    .optional(),
  model: z
    .object({
      provider: z.string().min(1).max(80).optional().nullable(),
      model: z.string().min(1).max(160).optional().nullable(),
      temperature: z.number().min(0).max(2).optional().nullable(),
      max_output_tokens: z.number().int().min(1).max(32000).optional().nullable(),
    })
    .optional(),
})

const feedQuerySchema = z.object({
  hat_id: z.string().uuid().optional(),
  feed_state: z.enum(['ready', 'stale']).optional(),
  source_type: z.enum(['email_message', 'calendar_event', 'task', 'notes']).optional(),
  start_at_from: z.string().datetime().optional(),
  start_at_to: z.string().datetime().optional(),
  sort_by: z.enum(['priority', 'rank', 'urgency', 'importance', 'trust']).optional(),
  sort_dir: z.enum(['asc', 'desc']).optional(),
  reason_filters: z.string().optional(),
  reason_match: z.enum(['any', 'all']).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  include_stale: z
    .string()
    .optional()
    .transform((value) => value === '1' || value === 'true'),
  refresh: z
    .string()
    .optional()
    .transform((value) => value === '1' || value === 'true'),
})

const feedStateBodySchema = z.object({
  hat_id: z.string().uuid(),
  source_type: z.enum(['email_message', 'calendar_event', 'task', 'notes']),
  source_id: z.string().uuid(),
  state: z.enum(['new', 'seen', 'pinned', 'snoozed', 'done', 'ignored']),
  snooze_until: z.string().datetime().nullable().optional(),
})

const feedFeedbackBodySchema = z.object({
  hat_id: z.string().uuid(),
  source_type: z.enum(['email_message', 'calendar_event', 'task', 'notes']),
  source_id: z.string().uuid(),
  feedback_kind: z.enum(['override', 'thumbs_up', 'thumbs_down', 'note', 'reset']),
  overrides: z
    .object({
      rank: z.number().min(0).max(100).optional(),
      urgency: z.number().min(0).max(100).optional(),
      importance: z.number().min(0).max(100).optional(),
      trust: z.number().min(0).max(100).optional(),
    })
    .optional(),
  note: z.string().max(2000).nullable().optional(),
  context_json: z.record(z.string(), z.any()).optional(),
})

const feedFeedbackQuerySchema = z.object({
  hat_id: z.string().uuid(),
  source_type: z.enum(['email_message', 'calendar_event', 'task', 'notes']),
  source_id: z.string().uuid(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
})

const feedLearningEventsQuerySchema = z.object({
  hat_id: z.string().uuid().optional(),
  event_family: z.string().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  page: z.coerce.number().int().min(1).max(100000).optional(),
})

const feedLearningProfileQuerySchema = z.object({
  profile_type: z.enum(['feed_ranking', 'b_sender_weight']).default('feed_ranking'),
  hat_id: z.string().uuid(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
})

const feedLearningRetrainBodySchema = z.object({
  profile_type: z.enum(['feed_ranking', 'b_sender_weight']).default('feed_ranking'),
  hat_id: z.string().uuid(),
  min_events: z.number().int().min(1).max(1000).optional(),
  lookback_days: z.number().int().min(1).max(365).optional(),
  auto_activate: z.boolean().optional(),
})

const feedLearningActivateParamsSchema = z.object({
  id: z.string().uuid(),
})

const feedLearningActivateBodySchema = z.object({
  profile_type: z.enum(['feed_ranking', 'b_sender_weight']).default('feed_ranking'),
  hat_id: z.string().uuid(),
})

const approvalsQuerySchema = z.object({
  background_only: z.enum(['true', 'false']).optional(),
  hat_id: z.string().uuid().optional(),
  approval_id: z.string().uuid().optional(),
  status: z.enum(['pending', 'approved', 'rejected']).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
})

const approvalActionParamsSchema = z.object({
  actionLogId: z.string().uuid(),
})

const approvalApproveBodySchema = z.object({
  approval_revision_token: z.string().min(1),
  approval_source_hash: z.string().regex(/^[a-f0-9]{64}$/),
  comment: z.string().max(2000).optional(),
  modified_payload: z.record(z.string(), z.any()).optional(),
  execution_mode: z.enum(['execute_now', 'resume_only', 'record_only']).optional(),
})

const approvalRejectBodySchema = z.object({
  approval_revision_token: z.string().min(1),
  approval_source_hash: z.string().regex(/^[a-f0-9]{64}$/),
  comment: z.string().max(2000).optional(),
})

const autonomyActivateBodySchema = z.object({
  hat_id: z.string().uuid(),
  mode: z.enum(['off', 'propose', 'auto']),
})

const autonomyTickBodySchema = z.object({
  hat_id: z.string().uuid(),
  dry_run: z.boolean().optional(),
})

const autonomyRunsQuerySchema = z.object({
  hat_id: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
})

const runEventsParamsSchema = z.object({
  id: z.string().uuid(),
})

const runEventsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).optional(),
})

const runReplayParamsSchema = z.object({
  id: z.string().uuid(),
})

const autonomyProposalsQuerySchema = z.object({
  hat_id: z.string().uuid().optional(),
  status: z
    .enum(['draft', 'proposed', 'accepted', 'rejected', 'executed', 'cancelled', 'failed'])
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
})

const autonomyLearningsQuerySchema = z.object({
  hat_id: z.string().uuid().optional(),
  status: z.enum(['proposed', 'applied', 'discarded']).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
})

const learningActionParamsSchema = z.object({
  id: z.string().uuid(),
})

const learningApproveBodySchema = z.object({
  publish_to_forum: z.boolean().optional(),
})

export async function autonomyRuntimeRoutes(fastify: FastifyInstance): Promise<void> {
  const db = getDatabase()
  fastify.get(
    '/api/runtime/effective',
    {
      preHandler: [requireAuth],
      schema: { tags: ['agents'], description: 'Resolve effective autonomy runtime config' },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const query = runtimeQuerySchema.parse(request.query || {})
      const result = await autonomyRuntimeService.recomputeEffectiveConfig({
        tenantId,
        userId,
        hatId: query.hat_id,
      })
      return reply.send(result)
    }
  )

  fastify.post(
    '/api/runtime/effective/validate',
    {
      preHandler: [requireAuth],
      schema: { tags: ['agents'], description: 'Validate effective autonomy runtime config' },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const body = runtimeValidateBodySchema.parse(request.body || {})
      const result = await autonomyRuntimeService.validateEffectiveConfig({
        tenantId,
        userId,
        hatId: body.hat_id,
      })
      return reply.send(result)
    }
  )

  fastify.get(
    '/api/runtime/effective/history',
    {
      preHandler: [requireAuth],
      schema: { tags: ['agents'], description: 'List runtime binding change history for a hat' },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const query = runtimeHistoryQuerySchema.parse(request.query || {})
      const result = await autonomyRuntimeService.listBindingHistory({
        tenantId,
        hatId: query.hat_id,
        limit: query.limit,
      })
      return reply.send(result)
    }
  )

  fastify.patch(
    '/api/runtime/effective',
    {
      preHandler: [requireAuth],
      schema: { tags: ['agents'], description: 'Save autonomy runtime bindings' },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const body = runtimeSaveBodySchema.parse(request.body || {})
      const actorContext = getRequestActorContext(request, 'runtime.ui')
      const result = await autonomyRuntimeService.saveBindings({
        tenantId,
        userId,
        payload: body,
        actorContext,
      })
      return reply.send(result)
    }
  )

  fastify.get(
    '/api/feed',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['agents'],
        description: 'List prepared unified feed (hat-scoped or all hats)',
      },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const query = feedQuerySchema.parse(request.query || {})
      let reasonFilters: Array<{ key: string; value?: string }> = []
      if (query.reason_filters) {
        try {
          const parsed = JSON.parse(query.reason_filters)
          if (Array.isArray(parsed)) {
            reasonFilters = parsed
              .filter((item) => item && typeof item === 'object')
              .map((item) => {
                const obj = item as Record<string, unknown>
                const key = String(obj.key || '').trim()
                const value =
                  Object.prototype.hasOwnProperty.call(obj, 'value') && obj.value !== undefined
                    ? String(obj.value ?? '')
                    : undefined
                return { key, value }
              })
              .filter((item) => item.key.length > 0)
              .slice(0, 50)
          }
        } catch {
          reasonFilters = []
        }
      }
      if (query.start_at_from && query.start_at_to) {
        const from = new Date(query.start_at_from)
        const to = new Date(query.start_at_to)
        if (from.getTime() > to.getTime()) {
          return reply.status(400).send({ error: 'start_at_from must be before start_at_to' })
        }
      }
      const hatIds = query.hat_id
        ? [query.hat_id]
        : (
            await db.selectFrom('hats').select('id').where('tenant_id', '=', tenantId).execute()
          ).map((row) => row.id)

      if (query.refresh) {
        for (const hatId of hatIds) {
          await preparedFeedService.compile({
            tenantId,
            userId,
            hatId,
            limit: query.limit ? query.limit * 2 : undefined,
          })
        }
      }
      const items = await preparedFeedService.list({
        tenantId,
        userId,
        hatId: query.hat_id,
        includeStale: query.include_stale,
        feedState: query.feed_state,
        sourceType: query.source_type,
        startAtFrom: query.start_at_from ? new Date(query.start_at_from) : undefined,
        startAtTo: query.start_at_to ? new Date(query.start_at_to) : undefined,
        sortBy: query.sort_by,
        sortDir: query.sort_dir,
        reasonFilters,
        reasonMatch: query.reason_match,
        limit: query.limit,
      })
      const diagnostics = await preparedFeedService.diagnostics({
        tenantId,
        userId,
        hatId: query.hat_id,
        sourceType: query.source_type,
      })
      return reply.send({
        items,
        count: items.length,
        generated_at: new Date().toISOString(),
        diagnostics,
      })
    }
  )

  fastify.patch(
    '/api/feed/item-state',
    {
      preHandler: [requireAuth],
      schema: { tags: ['agents'], description: 'Update prepared feed item user state' },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const body = feedStateBodySchema.parse(request.body || {})
      await preparedFeedService.setUserState({
        tenantId,
        userId,
        hatId: body.hat_id,
        sourceType: body.source_type,
        sourceId: body.source_id,
        state: body.state,
        snoozeUntil: body.snooze_until ? new Date(body.snooze_until) : null,
      })
      return reply.send({ success: true })
    }
  )

  fastify.patch(
    '/api/feed/item-feedback',
    {
      preHandler: [requireAuth],
      schema: { tags: ['agents'], description: 'Save feed item score feedback and overrides' },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const body = feedFeedbackBodySchema.parse(request.body || {})
      try {
        const result = await preparedFeedService.writeFeedback({
          tenantId,
          userId,
          hatId: body.hat_id,
          sourceType: body.source_type,
          sourceId: body.source_id,
          feedbackKind: body.feedback_kind,
          overrides: body.overrides,
          note: body.note ?? null,
          contextJson: body.context_json,
        })
        return reply.send(result)
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to save feed feedback'
        const status = message.includes('not found') ? 404 : 400
        return reply.status(status).send({ error: message })
      }
    }
  )

  fastify.get(
    '/api/feed/item-feedback',
    {
      preHandler: [requireAuth],
      schema: { tags: ['agents'], description: 'List feed item feedback history' },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const query = feedFeedbackQuerySchema.parse(request.query || {})
      const items = await preparedFeedService.listFeedbackHistory({
        tenantId,
        userId,
        hatId: query.hat_id,
        sourceType: query.source_type,
        sourceId: query.source_id,
        limit: query.limit,
      })
      return reply.send({ items, count: items.length })
    }
  )

  fastify.get(
    '/api/feed/learning/events',
    {
      preHandler: [requireAuth],
      schema: { tags: ['agents'], description: 'List feed learning events (debug transparency)' },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const query = feedLearningEventsQuerySchema.parse(request.query || {})
      const items = await preparedFeedService.listLearningEvents({
        tenantId,
        userId: request.user?.id,
        hatId: query.hat_id,
        eventFamily: query.event_family,
        limit: query.limit,
        page: query.page,
      })
      return reply.send(items)
    }
  )

  fastify.get(
    '/api/feed/learning/profile',
    {
      preHandler: [requireAuth],
      schema: { tags: ['agents'], description: 'Get active and recent feed learning profiles' },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const query = feedLearningProfileQuerySchema.parse(request.query || {})
      if (query.profile_type === 'b_sender_weight') {
        const userId = request.user?.id
        if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
        const profiles = await new BSenderLearningService(getDatabase()).profiles(
          { tenantId, userId },
          query.hat_id
        )
        return reply.send({
          active_profile: profiles.find((p) => p.status === 'active') ?? null,
          profiles,
          count: profiles.length,
        })
      }
      const [activeProfile, profiles] = await Promise.all([
        preparedFeedService.getActiveLearningProfile({
          tenantId,
          hatId: query.hat_id,
        }),
        preparedFeedService.listLearningProfiles({
          tenantId,
          hatId: query.hat_id,
          limit: query.limit,
        }),
      ])
      return reply.send({
        active_profile: activeProfile,
        profiles,
        count: profiles.length,
      })
    }
  )

  fastify.post(
    '/api/feed/learning/retrain',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['agents'],
        description: 'Retrain feed learning profile from feed/proposal learning events',
      },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const body = feedLearningRetrainBodySchema.parse(request.body || {})
      try {
        if (body.profile_type === 'b_sender_weight') {
          const profile = await new BSenderLearningService(getDatabase()).retrain(
            { tenantId, userId },
            body.hat_id,
            body.auto_activate ?? false
          )
          return reply.send({
            profile,
            activated: profile.status === 'active',
            source_event_count: profile.source_event_count,
          })
        }
        const result = await preparedFeedService.retrainLearningProfile({
          tenantId,
          userId,
          hatId: body.hat_id,
          minEvents: body.min_events,
          lookbackDays: body.lookback_days,
          autoActivate: body.auto_activate ?? true,
        })
        return reply.send(result)
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Failed to retrain learning profile'
        return reply.status(400).send({ error: message })
      }
    }
  )

  fastify.post(
    '/api/feed/learning/profile/:id/activate',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['agents'],
        description: 'Activate a specific feed learning profile version',
      },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const params = feedLearningActivateParamsSchema.parse(request.params || {})
      const body = feedLearningActivateBodySchema.parse(request.body || {})
      try {
        if (body.profile_type === 'b_sender_weight') {
          const userId = request.user?.id
          if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
          const profile = await new BSenderLearningService(getDatabase()).activate(
            { tenantId, userId },
            body.hat_id,
            params.id
          )
          return reply.send({ success: true, profile })
        }
        const profile = await preparedFeedService.activateLearningProfile({
          tenantId,
          hatId: body.hat_id,
          profileId: params.id,
        })
        return reply.send({ success: true, profile })
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Failed to activate learning profile'
        const status = message.includes('not found') ? 404 : 400
        return reply.status(status).send({ error: message })
      }
    }
  )

  fastify.post(
    '/api/autonomy/activate',
    {
      preHandler: [requireAuth],
      schema: { tags: ['agents'], description: 'Activate autonomy mode for hat after validation' },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const body = autonomyActivateBodySchema.parse(request.body || {})
      const actorContext = getRequestActorContext(request, 'runtime.activate')
      const validation = await autonomyRuntimeService.validateEffectiveConfig({
        tenantId,
        userId,
        hatId: body.hat_id,
      })
      if (!validation.ok) {
        return reply.status(400).send({
          error: 'Activation blocked by failing gates',
          gates: validation.gates,
          warnings: validation.warnings,
        })
      }
      const result = await autonomyRuntimeService.saveBindings({
        tenantId,
        userId,
        payload: {
          hat_id: body.hat_id,
          autonomy: {
            mode: body.mode,
          },
        },
        actorContext,
      })
      return reply.send({
        success: true,
        mode: body.mode,
        ...result,
      })
    }
  )

  fastify.post(
    '/api/autonomy/tick',
    {
      preHandler: [requireAuth],
      schema: { tags: ['agents'], description: 'Run one autonomy tick for hat' },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const body = autonomyTickBodySchema.parse(request.body || {})
      const result = await autonomyLoopService.tick({
        tenantId,
        userId,
        hatId: body.hat_id,
        dryRun: body.dry_run,
      })
      return reply.send(result)
    }
  )

  fastify.get(
    '/api/autonomy/runs',
    {
      preHandler: [requireAuth],
      schema: { tags: ['agents'], description: 'List autonomy runs' },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const query = autonomyRunsQuerySchema.parse(request.query || {})
      const runs = await autonomyLoopService.listRuns({
        tenantId, userId,
        canReadDiagnostics: request.tenantRole === 'admin',
        hatId: query.hat_id,
        limit: query.limit,
      })
      return reply.send({ runs })
    }
  )

  fastify.get(
    '/api/autonomy/runs/:id/events',
    {
      preHandler: [requireAuth],
      schema: { tags: ['agents'], description: 'List events for autonomy run' },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const params = runEventsParamsSchema.parse(request.params || {})
      const query = runEventsQuerySchema.parse(request.query || {})
      const events = await autonomyLoopService.getRunEvents({
        tenantId, userId,
        canReadDiagnostics: request.tenantRole === 'admin',
        runId: params.id,
        limit: query.limit,
      })
      return reply.send({ events })
    }
  )

  fastify.post(
    '/api/autonomy/runs/:id/replay',
    {
      preHandler: [requireAuth],
      schema: { tags: ['agents'], description: 'Replay autonomy run using stored input snapshot' },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const params = runReplayParamsSchema.parse(request.params || {})
      const result = await autonomyLoopService.replayRun({
        tenantId,
        userId,
        runId: params.id,
      })
      return reply.send(result)
    }
  )

  fastify.get(
    '/api/approvals',
    {
      preHandler: [requireAuth],
      schema: { tags: ['agents'], description: 'List pending/approved/rejected action approvals' },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const query = approvalsQuerySchema.parse(request.query || {})
      if (query.approval_id && !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const approvals = await actionApprovalService.listApprovals({
        tenantId,
        userId,
        hatId: query.hat_id,
        actionLogId: query.approval_id,
        status: query.status,
        limit: query.limit,
        backgroundOnly: query.background_only === 'true',
      })
      if (
        (query.status ?? 'pending') === 'pending' &&
        query.approval_id &&
        userId &&
        approvals[0]
      ) {
        try {
          const capture = buildActionApprovalPredictionCapture({
            tenantId,
            userId,
            action: approvals[0] as unknown as ActionApprovalPredictionSource,
          })
          await enqueueActionApprovalPrediction({
            tenantId: capture.tenantId,
            userId: capture.userId,
            actionLogId: capture.actionLogId,
            expectedRevision: capture.expectedRevision,
            expectedSourceHash: capture.expectedSourceHash,
          })
        } catch (error) {
          // Targeted reads and direct owner choices remain available when optional prediction cannot queue.
          console.warn('action_approval_prediction_enqueue_degraded', {
            marker: 'action_approval_prediction_enqueue_degraded',
            actionLogId: query.approval_id,
            tenantId,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
      return reply.send({ approvals })
    }
  )

  fastify.post(
    '/api/approvals/:actionLogId/approve',
    {
      preHandler: [requireAuth],
      schema: { tags: ['agents'], description: 'Approve and execute pending action' },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const params = approvalActionParamsSchema.parse(request.params || {})
      const body = approvalApproveBodySchema.parse(request.body || {})
      const result = await actionApprovalService.approveAction({
        tenantId,
        userId,
        actionLogId: params.actionLogId,
        expectedRevision: body.approval_revision_token,
        expectedSourceHash: body.approval_source_hash,
        modifiedPayload: body.modified_payload,
        comment: body.comment,
        executionMode: body.execution_mode,
      })
      return reply.send(result)
    }
  )

  fastify.post(
    '/api/approvals/:actionLogId/reject',
    {
      preHandler: [requireAuth],
      schema: { tags: ['agents'], description: 'Reject pending action approval' },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const params = approvalActionParamsSchema.parse(request.params || {})
      const body = approvalRejectBodySchema.parse(request.body || {})
      await actionApprovalService.rejectAction({
        tenantId,
        userId,
        actionLogId: params.actionLogId,
        expectedRevision: body.approval_revision_token,
        expectedSourceHash: body.approval_source_hash,
        comment: body.comment,
      })
      return reply.send({ success: true })
    }
  )

  fastify.get(
    '/api/autonomy/proposals',
    {
      preHandler: [requireAuth],
      schema: { tags: ['agents'], description: 'List autonomy proposals' },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const query = autonomyProposalsQuerySchema.parse(request.query || {})
      const limit = query.limit ?? 100
      let queryBuilder = db
        .selectFrom('ai_proposal')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where(sql<boolean>`performance_metrics->>'source_feature' = 'autonomy'`)
        .where(proposalSourceAccess(request.user?.id))
        .orderBy('created_at', 'desc')
        .limit(limit)
      if (query.hat_id) {
        queryBuilder = queryBuilder.where('hat_id', '=', query.hat_id)
      }
      if (query.status) {
        queryBuilder = queryBuilder.where('status', '=', query.status)
      }
      const proposals = await queryBuilder.execute()
      return reply.send({ proposals })
    }
  )

  fastify.get(
    '/api/autonomy/learnings',
    {
      preHandler: [requireAuth],
      schema: { tags: ['agents'], description: 'List autonomy learning candidates' },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const query = autonomyLearningsQuerySchema.parse(request.query || {})
      const learnings = await autonomyLoopService.listLearnings({
        tenantId,
        hatId: query.hat_id,
        status: query.status,
        limit: query.limit,
      })
      return reply.send({ learnings })
    }
  )

  fastify.post(
    '/api/autonomy/learnings/:id/approve',
    {
      preHandler: [requireAuth],
      schema: { tags: ['agents'], description: 'Approve autonomy learning candidate' },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const params = learningActionParamsSchema.parse(request.params || {})
      const body = learningApproveBodySchema.parse(request.body || {})
      const result = await autonomyLoopService.approveLearning({
        tenantId,
        userId,
        proposalId: params.id,
        publishToForum: body.publish_to_forum,
      })
      return reply.send(result)
    }
  )

  fastify.post(
    '/api/autonomy/learnings/:id/reject',
    {
      preHandler: [requireAuth],
      schema: { tags: ['agents'], description: 'Reject autonomy learning candidate' },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const params = learningActionParamsSchema.parse(request.params || {})
      await autonomyLoopService.rejectLearning({
        tenantId,
        proposalId: params.id,
      })
      return reply.send({ success: true })
    }
  )
}
