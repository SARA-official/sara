import { z } from 'zod'
import { EmailMessageKindBackfillService } from '../services/EmailMessageKindBackfillService'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { OperationError } from '../utils/errors'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  PLATFORM_GATE_ADMIN_DENIAL,
  PLATFORM_GATE_UNAUTHENTICATED,
  assertPlatformAdmin,
  requireAuth,
} from '../middleware/auth'
import {
  getPlatformOperationsRegistry,
  summarizePlatformOperationsRegistry,
} from '../platform-operations/registry'
import type { PlatformOperationsRegistryResponse } from '../platform-operations/types'

export async function adminOperationsRoutes(fastify: FastifyInstance): Promise<void> {
  const backfill = new EmailMessageKindBackfillService()
  const paramsSchema = z.object({ tenantId: z.string().uuid() }).strict()
  const planSchema = z.object({ limit: z.coerce.number().int().min(1).max(1000).optional(),
    after_id: z.string().uuid().optional() }).strict()
  const batchSchema = z.object({ request_id: z.string().uuid(), reason: z.string().trim().min(3).max(1000),
    mode: z.enum(['metadata','direction']).default('metadata'),
    batch_size: z.number().int().min(1).max(1000).optional(), after_id: z.string().uuid().nullable().optional(),
    message_ids: z.array(z.string().uuid()).min(1).max(1000).optional() }).strict()
  const admittedTarget = (request: FastifyRequest, reply: FastifyReply) => {
    if (!assertPlatformAdmin(request, reply, { denial: PLATFORM_GATE_ADMIN_DENIAL,
      unauthenticated: PLATFORM_GATE_UNAUTHENTICATED })) return null
    const params = paramsSchema.safeParse(request.params)
    if (!params.success) { reply.status(400).send({ error: 'Der gewählte Mandant ist ungültig.' }); return null }
    return { tenantId: params.data.tenantId, actorId: request.user!.id }
  }
  const failBackfill = (request: FastifyRequest, reply: FastifyReply, error: unknown) => {
    if (error instanceof OperationError) return reply.status(error.statusCode).send({ error: error.message, code: error.code })
    request.log.error({ err: error }, 'Mail kind maintenance did not complete')
    return reply.status(500).send({ error: 'Der Mail-Abgleich wurde nicht abgeschlossen. Die Angaben zu dieser Anfrage bleiben unverändert.' })
  }
  const inTarget = <T>(actor: { tenantId: string; actorId: string }, work: () => T) =>
    runWithDatabaseTenantContext({ tenantId: actor.tenantId, userId: actor.actorId,
      tenantRole: 'platform_admin', isPlatformAdmin: true }, work)

  fastify.get('/api/admin/operations/mail-kinds/:tenantId/backfill', { preHandler: [requireAuth] },
    async (request, reply) => {
      const actor = admittedTarget(request, reply)
      if (!actor) return
      const parsed = planSchema.safeParse(request.query)
      if (!parsed.success) return reply.status(400).send({ error: 'Die Angaben zur Abgleichsseite sind ungültig.' })
      reply.header('Cache-Control','no-store')
      try { return reply.send(await inTarget(actor, () => backfill.plan({ ...actor,
        limit: parsed.data.limit, afterId: parsed.data.after_id }))) }
      catch (error) { return failBackfill(request, reply, error) }
    })
  fastify.post('/api/admin/operations/mail-kinds/:tenantId/backfill', { preHandler: [requireAuth] },
    async (request, reply) => {
      const actor = admittedTarget(request, reply)
      if (!actor) return
      const parsed = batchSchema.safeParse(request.body)
      if (!parsed.success) return reply.status(400).send({ error: 'Die Angaben zum Mail-Abgleich sind ungültig.' })
      reply.header('Cache-Control','no-store')
      try { return reply.send(await inTarget(actor, () => backfill.batch({ ...actor,
        requestId: parsed.data.request_id, reason: parsed.data.reason, mode: parsed.data.mode,
        batchSize: parsed.data.batch_size, afterId: parsed.data.after_id, messageIds: parsed.data.message_ids }))) }
      catch (error) { return failBackfill(request, reply, error) }
    })

  fastify.get(
    '/api/admin/operations/registry',
    {
      preHandler: [requireAuth],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const allowed = assertPlatformAdmin(request, reply, {
        denial: PLATFORM_GATE_ADMIN_DENIAL,
        unauthenticated: PLATFORM_GATE_UNAUTHENTICATED,
      })
      if (!allowed) return

      const entries = getPlatformOperationsRegistry()
      const response: PlatformOperationsRegistryResponse = {
        generated_at: new Date().toISOString(),
        version: 1,
        entries,
        summary: summarizePlatformOperationsRegistry(entries),
      }

      return reply.send(response)
    }
  )
}
