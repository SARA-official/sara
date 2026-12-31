import { FastifyInstance, FastifyRequest } from 'fastify'
import { z, ZodError } from 'zod'
import { requireAuth } from '../middleware/auth'
import { requireWorkspaceRuntimeDiagnostics } from '../middleware/settingsCapabilities'
import {
  ActivityEventCursorError,
  activityEventPayloadSchema,
  activityEventService,
  ActivityEventValidationError,
  deriveActivityEventQualityAttemptScope,
  type ActivityEventPayload,
} from '../services/ActivityEventService'

const batchSchema = z.object({
  events: z.array(activityEventPayloadSchema).min(1).max(50),
})

const debugQuerySchema = z.object({
  user_id: z.string().uuid().optional(),
  event_type: z.string().trim().min(1).max(120).optional(),
  object_type: z.string().trim().min(1).max(80).optional(),
  object_id: z.string().uuid().optional(),
  session_id: z.string().uuid().optional(),
  surface: z.string().trim().min(1).max(120).optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().trim().min(1).max(2_000).optional(),
})

function validationErrorPayload(error: unknown) {
  if (error instanceof ActivityEventValidationError) {
    return {
      ok: false,
      error_code: 'INVALID_EVENT_PAYLOAD',
      message: error.message,
      details: error.details,
    }
  }

  if (error instanceof ZodError) {
    const firstIssue = error.issues[0]
    return {
      ok: false,
      error_code: 'INVALID_EVENT_PAYLOAD',
      message: firstIssue?.message ?? 'Invalid activity event payload',
      details: {
        field: firstIssue?.path?.join('.') || null,
      },
    }
  }

  return {
    ok: false,
    error_code: 'INVALID_EVENT_PAYLOAD',
    message: error instanceof Error ? error.message : 'Invalid activity event payload',
    details: {},
  }
}

function getAuthScope(request: FastifyRequest) {
  const tenantId = request.tenantId || request.user?.tenant_id
  const userId = request.user?.id
  return { tenantId, userId }
}

function readClientEventId(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const candidate = (value as Record<string, unknown>).client_event_id
  const parsed = z.string().uuid().safeParse(candidate)
  return parsed.success ? parsed.data : null
}

async function recordInvalidAttempt(
  tenantId: string,
  userId: string,
  value: unknown
): Promise<void> {
  try {
    await activityEventService.recordInvalidEventAttempt({
      ...deriveActivityEventQualityAttemptScope({
        tenantId,
        workspaceId: tenantId,
        userId,
        payload: value,
      }),
      clientEventId: readClientEventId(value),
    })
  } catch (error) {
    console.error(
      '[ActivityEvent] Failed to record invalid attempt',
      error instanceof Error ? error.message : String(error)
    )
  }
}

export async function activityEventRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.post(
    '/api/activity-events',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['activity'],
        summary: 'Ingest one meaningful product activity event',
      },
    },
    async (request, reply) => {
      const { tenantId, userId } = getAuthScope(request)
      if (!tenantId || !userId) {
        return reply.status(401).send({ ok: false, error_code: 'UNAUTHORIZED' })
      }

      try {
        const normalized = activityEventService.normalizeApiPayload({
          payload: request.body as ActivityEventPayload,
          tenantId,
          userId,
        })
        const eventId = await activityEventService.emitActivityEvent(normalized)
        return reply.status(201).send({ ok: true, event_id: eventId })
      } catch (error) {
        if (error instanceof ActivityEventValidationError || error instanceof ZodError) {
          await recordInvalidAttempt(tenantId, userId, request.body)
        }
        return reply.status(400).send(validationErrorPayload(error))
      }
    }
  )

  fastify.post(
    '/api/activity-events/batch',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['activity'],
        summary: 'Ingest a batch of meaningful product activity events',
      },
    },
    async (request, reply) => {
      const { tenantId, userId } = getAuthScope(request)
      if (!tenantId || !userId) {
        return reply.status(401).send({ ok: false, error_code: 'UNAUTHORIZED' })
      }

      let parsed: z.infer<typeof batchSchema>
      try {
        parsed = batchSchema.parse(request.body || {})
      } catch (error) {
        if (error instanceof ZodError) {
          await recordInvalidAttempt(tenantId, userId, request.body)
        }
        return reply.status(400).send(validationErrorPayload(error))
      }

      const normalizedEvents = []
      for (const [index, event] of parsed.events.entries()) {
        try {
          normalizedEvents.push(
            activityEventService.normalizeApiPayload({
              payload: event,
              tenantId,
              userId,
            })
          )
        } catch (error) {
          if (error instanceof ActivityEventValidationError || error instanceof ZodError) {
            await recordInvalidAttempt(tenantId, userId, event)
          }
          const payload = validationErrorPayload(error)
          return reply.status(400).send({
            ...payload,
            error_code: 'INVALID_BATCH_EVENT',
            invalid_index: index,
          })
        }
      }

      const eventIds = await activityEventService.emitActivityEventBatch(normalizedEvents)

      return reply.status(201).send({ ok: true, event_ids: eventIds })
    }
  )

  fastify.get(
    '/api/activity-events/debug',
    {
      preHandler: [requireAuth, requireWorkspaceRuntimeDiagnostics],
      schema: {
        tags: ['activity'],
        summary: 'Inspect recent activity events for transparency and debugging',
      },
    },
    async (request, reply) => {
      const { tenantId } = getAuthScope(request)
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const parsedQuery = debugQuerySchema.safeParse(request.query || {})
      if (!parsedQuery.success) {
        return reply.status(400).send({
          error: 'Invalid activity event query',
          error_code: 'INVALID_ACTIVITY_EVENT_QUERY',
          details: parsedQuery.error.issues,
        })
      }
      const query = parsedQuery.data
      const from = query.from ? new Date(query.from) : undefined
      const to = query.to ? new Date(query.to) : undefined
      const filters = {
        tenantId,
        workspaceId: tenantId,
        userId: query.user_id,
        eventType: query.event_type,
        objectType: query.object_type,
        objectId: query.object_id,
        sessionId: query.session_id,
        surface: query.surface,
        from,
        to,
        limit: query.limit ?? 100,
        cursor: query.cursor,
      }

      let page
      try {
        page = await activityEventService.listEventsPage(filters)
      } catch (error) {
        if (error instanceof ActivityEventCursorError) {
          return reply.status(400).send({
            error: 'Invalid activity event cursor',
            error_code: 'INVALID_CURSOR',
          })
        }
        throw error
      }
      const quality = await activityEventService.getQualitySummary(filters)

      return reply.send({
        events: page.events,
        next_cursor: page.nextCursor,
        quality: Object.fromEntries(
          Object.entries(quality ?? {}).map(([key, value]) => [key, Number(value ?? 0)])
        ),
      })
    }
  )
}
