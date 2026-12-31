import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { ContactScopeError } from '../services/contacts/read/scope/AuthorizedContactScope'
import {
  ContactDocumentsReadService,
  DocumentScopeError,
} from '../services/contacts/relations/ContactDocumentsReadService'
import {
  ContactRelationshipsReadService,
  RelationshipCursorError,
} from '../services/contacts/relations/ContactRelationshipsReadService'

const paramsSchema = z.strictObject({ id: z.string().uuid() })
const querySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().min(1).max(512).optional(),
})
const documentQuerySchema = z.strictObject({
  scope: z.enum(['all', 'contact', 'initiative']).optional(),
  initiativeId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
  cursor: z.string().min(1).max(512).optional(),
})

export async function contactRelationsReadRoutes(server: FastifyInstance): Promise<void> {
  const reader = new ContactRelationshipsReadService()
  server.get('/:id/relationships', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params)
    const query = querySchema.safeParse(request.query)
    if (!params.success || !query.success) return reply.code(400).send({ error: 'invalid_query' })
    if (!request.tenantId || !request.user?.id)
      return reply.code(401).send({ error: 'unauthorized' })
    try {
      return await reader.read(request, params.data.id, query.data)
    } catch (error) {
      if (error instanceof ContactScopeError) {
        return reply
          .code(error.code === 'not_found' ? 404 : error.code === 'unauthorized' ? 401 : 403)
          .send({ error: error.code })
      }
      if (error instanceof RelationshipCursorError)
        return reply.code(400).send({ error: error.message })
      request.log.error({ error }, 'Contact relationships read failed')
      return reply.code(500).send({ error: 'relationships_unavailable' })
    }
  })

  const documents = new ContactDocumentsReadService()
  server.get('/:id/documents', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params)
    const query = documentQuerySchema.safeParse(request.query)
    if (!params.success || !query.success) return reply.code(400).send({ error: 'invalid_query' })
    if (!request.tenantId || !request.user?.id)
      return reply.code(401).send({ error: 'unauthorized' })
    try {
      return await documents.read(request, params.data.id, query.data)
    } catch (error) {
      if (error instanceof ContactScopeError)
        return reply
          .code(error.code === 'not_found' ? 404 : error.code === 'unauthorized' ? 401 : 403)
          .send({ error: error.code })
      if (
        error instanceof DocumentScopeError ||
        (error instanceof Error && error.message.startsWith('Invalid cursor'))
      )
        return reply.code(400).send({ error: error.message })
      request.log.error({ error }, 'Contact documents read failed')
      return reply.code(500).send({ error: 'documents_unavailable' })
    }
  })
}
