import { canReadRunContent, diagnosticEvent, runDiagnostics } from './run-diagnostics'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { WorkPlannerError, workPlannerService } from '../workplanner/WorkPlannerService'

const runParamsSchema = z.object({ id: z.string().uuid() }).strict()

function canAccessWorkPlannerRun(
  actor: { userId?: string | null; tenantRole?: string | null; isPlatformAdmin?: boolean },
  run: { requested_by: string | null }
): boolean {
  if (actor.isPlatformAdmin || actor.tenantRole === 'admin') return true
  return Boolean(actor.userId && run.requested_by && actor.userId === run.requested_by)
}

function errorResponse(error: unknown, restricted: boolean) {
  if (error instanceof WorkPlannerError && error.code === 'RUN_NOT_FOUND') {
    return { statusCode: 404, body: { error: { code: 'NOT_FOUND', message: 'Run not found' } } }
  }
  return {
    statusCode: 400,
    body: {
      error: {
        code: error instanceof WorkPlannerError ? error.code : 'WORKPLANNER_REQUEST_FAILED',
        message: !restricted && error instanceof Error ? error.message : 'WorkPlanner request failed.',
      },
    },
  }
}

export async function workPlannerRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/workplanner/runs/:id',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = runParamsSchema.parse(request.params)
      let restricted = !canReadRunContent(request)
      try {
        const access = await workPlannerService.getAccessRecord(tenantId, id)
        if (
          !access ||
          !canAccessWorkPlannerRun(
            {
              userId: request.user?.id,
              tenantRole: request.tenantRole ?? request.user?.tenant_role ?? null,
              isPlatformAdmin: Boolean(request.isPlatformAdmin),
            },
            access
          )
        ) {
          return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Run not found' } })
        }
        restricted = !canReadRunContent(request, access.requested_by)
        const run = await workPlannerService.getStatus(tenantId, id)
        return reply.send(!restricted
          ? run : runDiagnostics(run, access.error_json))
      } catch (error) {
        const response = errorResponse(error, restricted)
        return reply.status(response.statusCode).send(response.body)
      }
    }
  )

  fastify.get(
    '/api/workplanner/runs/:id/events',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = runParamsSchema.parse(request.params)
      let restricted = !canReadRunContent(request)
      try {
        const access = await workPlannerService.getAccessRecord(tenantId, id)
        if (
          !access ||
          !canAccessWorkPlannerRun(
            {
              userId: request.user?.id,
              tenantRole: request.tenantRole ?? request.user?.tenant_role ?? null,
              isPlatformAdmin: Boolean(request.isPlatformAdmin),
            },
            access
          )
        ) {
          return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Run not found' } })
        }
        restricted = !canReadRunContent(request, access.requested_by)
        const run = await workPlannerService.getStatus(tenantId, id)
        const events = run.events ?? []
        return reply.send(!restricted
          ? { events } : { events: events.map(diagnosticEvent), content_restricted: true })
      } catch (error) {
        const response = errorResponse(error, restricted)
        return reply.status(response.statusCode).send(response.body)
      }
    }
  )

  fastify.post(
    '/api/workplanner/runs/:id/cancel',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = runParamsSchema.parse(request.params)
      let restricted = !canReadRunContent(request)
      try {
        const access = await workPlannerService.getAccessRecord(tenantId, id)
        if (
          !access ||
          !canAccessWorkPlannerRun(
            {
              userId: request.user?.id,
              tenantRole: request.tenantRole ?? request.user?.tenant_role ?? null,
              isPlatformAdmin: Boolean(request.isPlatformAdmin),
            },
            access
          )
        ) {
          return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Run not found' } })
        }
        restricted = !canReadRunContent(request, access.requested_by)
        const run = await workPlannerService.requestCancellation(tenantId, id)
        return reply.send(!restricted
          ? run : runDiagnostics(run, access.error_json))
      } catch (error) {
        const response = errorResponse(error, restricted)
        return reply.status(response.statusCode).send(response.body)
      }
    }
  )
}
