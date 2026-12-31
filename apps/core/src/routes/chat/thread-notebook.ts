import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { getDatabase } from '../../config/database'
import { requireAuth } from '../../middleware/auth'
import { ChatNoteAccessError, ChatNoteService } from '../../services/atomic-units/ChatNoteService'

/** Notes per notebook page when the caller names no `limit` (one reader page; the response reports the rest). */
export const CHAT_NOTEBOOK_PAGE_DEFAULT_LIMIT = 100

/** Notebook transport belongs to the canonical chat-thread route, never /notes. */
export function registerChatNotebookRoutes(fastify: FastifyInstance) {
  fastify.get('/:id/notebook', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId, userId = request.user?.id
    if (!tenantId || !userId) return reply.code(401).send({ error: 'Unauthorized' })
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params)
    const query = z.object({
      limit: z.coerce.number().int().min(1).max(100).default(CHAT_NOTEBOOK_PAGE_DEFAULT_LIMIT),
      after: z.string().max(300).regex(/^(?:[a-f0-9]{64}|acu2\.[a-f0-9]{64}\.[0-9]+\.[0-9]+(?:\.[a-f0-9]{64})?)$/i).optional(),
    }).safeParse(request.query ?? {})
    if (!query.success) return reply.code(400).send({ error: 'Invalid notebook page request' })
    try {
      return await new ChatNoteService(getDatabase()).readCurrent({
        tenantId, userId, threadId: id, limit: query.data.limit, after: query.data.after })
    }
    catch (error) {
      if (error instanceof ChatNoteAccessError) return reply.code(404).send({ error: 'Not found', code: error.code })
      throw error
    }
  })
  fastify.delete('/:id/notebook/:unitId', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId, userId = request.user?.id
    if (!tenantId || !userId) return reply.code(401).send({ error: 'Unauthorized' })
    const { id, unitId } = z.object({ id: z.string().uuid(), unitId: z.string().uuid() }).parse(request.params)
    const body = z.object({ request_id: z.string().uuid().optional() }).parse(request.body ?? {})
    try { return await new ChatNoteService(getDatabase()).deleteLine({ tenantId, userId, threadId: id, unitId,
      requestId: body.request_id ?? randomUUID() }) }
    catch (error) {
      if (error instanceof ChatNoteAccessError) return reply.code(404).send({ error: 'Not found', code: error.code })
      throw error
    }
  })

}
