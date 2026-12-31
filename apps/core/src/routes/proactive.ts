import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { NotificationService } from '../services/NotificationService'
import { requireAuth } from '../middleware/auth'
import { ProactiveService, proactivePatchSchema } from '../services/ProactiveService'
import { OperationError } from '../utils/errors'

function actor(request: FastifyRequest) {
  const tenantId = request.tenantId || request.user?.tenant_id,
    userId = request.user?.id
  if (!tenantId || !userId) throw new OperationError('Unauthorized', 'UNAUTHORIZED', 401)
  return { tenantId, userId }
}
const updateSchema = z
  .object({ expected_revision: z.number().int().nonnegative(), patch: proactivePatchSchema })
  .strict()
export async function proactiveRoutes(fastify: FastifyInstance) {
  const service = new ProactiveService()
  // A page retries quietly; only a persistent failed read creates one Bell item per episode.
  const failedReads = new Map<string, { count: number; attemptId: string; notificationQueued: boolean }>()
  const handle = async (operation: () => Promise<unknown>, reply: FastifyReply) => {
    try {
      return await operation()
    } catch (error) {
      if (error instanceof z.ZodError)
        return reply
          .status(400)
          .send({ code: 'PROACTIVE_INPUT_INVALID', error: 'Invalid Proactive input.' })
      if (error instanceof OperationError)
        return reply.status(error.statusCode).send({ code: error.code, error: error.message })
      throw error
    }
  }
  fastify.get('/api/users/proactive', { preHandler: [requireAuth] }, async (request, reply) =>
    handle(async () => {
      const { tenantId, userId } = actor(request)
      const key = `${tenantId}:${userId}`
      try {
        const result = await service.getOrInitialize(tenantId, userId)
        failedReads.delete(key)
        return result
      } catch (error) {
        const episode = failedReads.get(key) ?? { count: 0, attemptId: randomUUID(), notificationQueued: false }
        episode.count += 1
        failedReads.set(key, episode)
        let notificationQueued = episode.notificationQueued
        if (episode.count === 3) {
          try { notificationQueued = await new NotificationService().notifyProactiveReadFailed({ tenantId, userId, attemptId: episode.attemptId }) }
          catch { request.log.warn('Could not queue persistent Proactive read-failure notification') }
          episode.notificationQueued = notificationQueued
        }
        return reply.status(error instanceof OperationError ? error.statusCode : 503).send({
          code: error instanceof OperationError ? error.code : 'PROACTIVE_UNAVAILABLE', notification_queued: notificationQueued,
        })
      }
    }, reply)
  )
  fastify.patch('/api/users/proactive', { preHandler: [requireAuth] }, async (request, reply) =>
    handle(async () => {
      const { tenantId, userId } = actor(request)
      try {
        const input = updateSchema.parse(request.body)
        return await service.updateSettings(tenantId, userId, input.expected_revision, input.patch)
      } catch (error) {
        const overflow = error instanceof z.ZodError ? error.issues.find(issue =>
          issue.code === 'custom' && typeof issue.params?.max_bytes === 'number' &&
          ['system_prompt', 'wake_prompt'].includes(String(issue.path[1]))) : undefined
        const code = overflow ? 'PROACTIVE_PROMPT_TOO_LARGE' : error instanceof z.ZodError
          ? 'PROACTIVE_INPUT_INVALID' : error instanceof OperationError ? error.code : 'PROACTIVE_UNAVAILABLE'
        const status = error instanceof z.ZodError ? 400 : error instanceof OperationError ? error.statusCode : 500
        const facts = overflow && overflow.code === 'custom'
          ? { reason: 'overLimit', field: String(overflow.path[1]),
            max_bytes: overflow.params!.max_bytes as number, actual_bytes: overflow.params!.actual_bytes as number }
          : { reason: code === 'PROACTIVE_STALE_REVISION' ? 'conflict' : status === 401 ? 'unauthorized'
            : status === 403 ? 'forbidden' : status === 400 ? 'invalid' : 'failed' }
        let notificationQueued = false
        try {
          notificationQueued = await new NotificationService().notifyProactiveSettingsSaveFailed({
            tenantId, userId, attemptId: randomUUID(), facts,
          })
        } catch {
          // Delivery failure must not replace the original settings error.
          request.log.warn({ code }, 'Could not queue Proactive save-failure notification')
        }
        return reply.status(status).send({ code, error: status >= 500 ? 'Proactive save could not be confirmed.' : 'Proactive settings were not saved.',
          details: facts, notification_queued: notificationQueued })
      }
    }, reply)
  )
  fastify.post(
    '/api/users/proactive/pause',
    { preHandler: [requireAuth] },
    async (request, reply) =>
      handle(async () => {
        const { tenantId, userId } = actor(request)
        const input = z
          .object({ expected_revision: z.number().int().nonnegative() })
          .strict()
          .parse(request.body)
        return service.updateSettings(tenantId, userId, input.expected_revision, { enabled: false })
      }, reply)
  )
  fastify.post('/api/users/proactive/wake', { preHandler: [requireAuth] }, async (request, reply) =>
    handle(async () => {
      const { tenantId, userId } = actor(request)
      const input = z
        .object({ request_key: z.string().min(1).max(160) })
        .strict()
        .parse(request.body)
      return service.admitManualWake(tenantId, userId, input.request_key)
    }, reply)
  )
  fastify.post('/api/users/proactive/reset', { preHandler: [requireAuth] }, async (request, reply) =>
    handle(async () => {
      const { tenantId, userId } = actor(request)
      const input = z.object({ expected_revision: z.number().int().nonnegative() }).strict().parse(request.body)
      return service.resetSession(tenantId, userId, input.expected_revision)
    }, reply)
  )
  fastify.get(
    '/api/users/proactive/history',
    { preHandler: [requireAuth] },
    async (request, reply) =>
      handle(async () => {
        const { tenantId, userId } = actor(request)
        const input = z
          .object({
            cursor: z.string().max(512).optional(),
            limit: z.coerce.number().int().min(1).max(100).default(20),
          })
          .strict()
          .parse(request.query)
        return service.getHistory(tenantId, userId, input.cursor, input.limit)
      }, reply)
  )
}
