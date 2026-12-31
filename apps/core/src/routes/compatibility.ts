import { CANONICAL_APPLICATION_ROUTES, COMPATIBILITY_ROUTE_ALIASES } from '@sara/contracts'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'

import { requireAuth, requirePlatformAdmin } from '../middleware/auth'
import {
  compatibilityTelemetryService,
  CompatibilityTelemetryValidationError,
} from '../services/CompatibilityTelemetryService'

const sourceIds = COMPATIBILITY_ROUTE_ALIASES.map((entry) => entry.id) as [string, ...string[]]
const targetIds = CANONICAL_APPLICATION_ROUTES.map((entry) => entry.id) as [string, ...string[]]
const eventSchema = z
  .object({
    source_kind: z.literal('route'),
    source_id: z.enum(sourceIds),
    target_id: z.enum(targetIds),
    result: z.enum(['redirected', 'served', 'rejected', 'not_found']),
    failure_code: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{1,79}$/u)
      .nullable()
      .optional(),
  })
  .strict()

const summaryQuerySchema = z
  .object({
    from: z.coerce.date(),
    to: z.coerce.date(),
  })
  .refine((value) => value.to > value.from, { message: 'to must be after from' })

function requestClientVersion(request: FastifyRequest): string {
  const value = request.headers['x-sara-client-version']
  if (typeof value === 'string' && value.trim().length > 0) return value.trim().slice(0, 80)
  return (process.env.SARA_BUILD_COMMIT || process.env.GIT_COMMIT || 'unknown').slice(0, 80)
}

export async function compatibilityRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.post(
    '/api/compatibility/events',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Compatibility'],
        summary: 'Record content-free use of a registered compatibility entrypoint',
      },
    },
    async (request, reply) => {
      const actorUserId = request.user?.id ?? null
      const tenantId = request.tenantId ?? request.user?.tenant_id ?? null
      if (!actorUserId || !tenantId) {
        return reply.status(400).send({
          error: 'Active tenant is required',
          code: 'ACTIVE_TENANT_REQUIRED',
        })
      }
      try {
        const body = eventSchema.parse(request.body)
        const eventId = await compatibilityTelemetryService.record({
          tenantId,
          actorUserId,
          sourceKind: body.source_kind,
          sourceId: body.source_id,
          targetId: body.target_id,
          clientVersion: requestClientVersion(request),
          result: body.result,
          failureCode: body.failure_code,
          requestId: request.id,
        })
        return reply.status(201).send({ ok: true, event_id: eventId })
      } catch (error) {
        if (error instanceof z.ZodError || error instanceof CompatibilityTelemetryValidationError) {
          return reply.status(400).send({
            error: 'Invalid compatibility event',
            code: 'INVALID_COMPATIBILITY_EVENT',
          })
        }
        request.log.error({ error }, 'Compatibility event write failed')
        return reply.status(500).send({
          error: 'Compatibility event write failed',
          code: 'COMPATIBILITY_EVENT_WRITE_FAILED',
        })
      }
    }
  )

  fastify.get(
    '/api/admin/compatibility/summary',
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['Admin', 'Compatibility'],
        summary: 'Read content-free compatibility use aggregates',
      },
    },
    async (request, reply) => {
      const query = summaryQuerySchema.safeParse(request.query)
      if (!query.success) {
        return reply.status(400).send({
          error: 'Invalid compatibility summary range',
          code: 'INVALID_COMPATIBILITY_RANGE',
        })
      }
      const maximumRangeMs = 366 * 24 * 60 * 60 * 1000
      if (query.data.to.getTime() - query.data.from.getTime() > maximumRangeMs) {
        return reply.status(400).send({
          error: 'Compatibility summary range is too large',
          code: 'COMPATIBILITY_RANGE_TOO_LARGE',
        })
      }
      return reply.send(await compatibilityTelemetryService.summarize(query.data))
    }
  )
}
