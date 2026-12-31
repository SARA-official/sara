import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { CompanionService } from '../services/CompanionService'
import { CompanionContextNotice } from '../services/CompanionContextNotice'
import { OperationError } from '../utils/errors'

function actor(request: FastifyRequest) {
  const tenantId = request.tenantId, userId = request.user?.id
  if (!tenantId || !userId) throw new OperationError('Unauthorized', 'UNAUTHORIZED', 401)
  return { tenantId, userId }
}
export async function companionRoutes(fastify: FastifyInstance) {
  const companion = new CompanionService(), context = new CompanionContextNotice()
  const handle = async (reply: FastifyReply, operation: () => Promise<unknown>) => {
    try { return await operation() }
    catch (error) {
      if (error instanceof z.ZodError) return reply.status(400).send({ code: 'COMPANION_INPUT_INVALID' })
      if (error instanceof OperationError) return reply.status(error.statusCode).send({ code: error.code })
      throw error
    }
  }
  fastify.get('/api/companion', { preHandler: [requireAuth] }, async (request, reply) =>
    handle(reply, () => {
      const { tenantId, userId } = actor(request)
      return companion.getOrInitialize(tenantId, userId)
    }))
  fastify.post('/api/companion/context', { preHandler: [requireAuth] }, async (request, reply) =>
    handle(reply, () => {
      const { tenantId, userId } = actor(request)
      return context.append(tenantId, userId, request.body)
    }))
}
