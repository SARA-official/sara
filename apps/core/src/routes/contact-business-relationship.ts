import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { OperationError } from '../utils/errors'
import { requireContactWriter } from '../services/contacts/identity/access'
import { BusinessRelationshipWriteSchema, ContactBusinessRelationshipService } from '../services/contacts/relations/ContactBusinessRelationshipService'

const paramsSchema = z.object({ id: z.string().uuid() })

/** Registered inside the existing contacts route prefix. */
export function contactBusinessRelationshipRoutes(server: FastifyInstance) {
  const service = new ContactBusinessRelationshipService()
  server.get('/:id/business-relationship', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params)
    if (!params.success) return reply.code(400).send({ error: { code: 'INVALID_QUERY' } })
    try { return await service.read(request, params.data.id) }
    catch (error) {
      if (error instanceof OperationError)
        return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } })
      throw error
    }
  })
  server.patch('/:id/business-relationship', { preHandler: [requireAuth, requireContactWriter] }, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params)
    const body = BusinessRelationshipWriteSchema.safeParse(request.body)
    if (!params.success || !body.success) return reply.code(400).send({ error: { code: 'INVALID_QUERY' } })
    try { return await service.write(request, params.data.id, body.data) }
    catch (error) {
      if (error instanceof OperationError)
        return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } })
      throw error
    }
  })
}
