import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { getDatabase } from '../config/database'
import { requireAuth } from '../middleware/auth'
import {
  ContactScopeError,
  resolveAuthorizedContactScope,
} from '../services/contacts/read/scope/AuthorizedContactScope'
import { ContactTaskReader } from '../services/contacts/work/task-reader'
import { ContactProposalReader } from '../services/contacts/work/proposal-reader'

const paramsSchema = z.strictObject({ id: z.string().uuid() })
const querySchema = z.strictObject({
  source: z.enum(['tasks', 'proposals']).default('tasks'),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
})

export interface ContactWorkReadOptions {
  tasks?: Pick<ContactTaskReader, 'read'>
  proposals?: Pick<ContactProposalReader, 'read'>
  scope?: typeof resolveAuthorizedContactScope
}

/** Contact work is a read adapter; task and proposal writes remain with their owners. */
export async function contactWorkReadRoutes(
  server: FastifyInstance,
  options: ContactWorkReadOptions = {}
): Promise<void> {
  const db = getDatabase()
  const tasks = options.tasks ?? new ContactTaskReader(db)
  const proposals = options.proposals ?? new ContactProposalReader()
  const scope = options.scope ?? resolveAuthorizedContactScope
  server.get('/:id/work', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params)
    const query = querySchema.safeParse(request.query)
    if (!params.success || !query.success) return reply.code(400).send({ error: 'invalid_query' })
    try {
      const authorized = await scope(db, request, params.data.id)
      const { source, limit, offset } = query.data
      const result =
        source === 'tasks'
          ? await tasks.read(authorized.tenantId, authorized.contactId, limit, offset)
          : await proposals.read(authorized.tenantId, authorized.contactId, limit, offset, authorized.principalId)
      return {
        source,
        items: result.items,
        total: result.total,
        next_offset: result.nextOffset ?? null,
        coverage: { quality: result.quality, sources: [source] },
      }
    } catch (error) {
      if (error instanceof ContactScopeError)
        return reply
          .code(error.code === 'not_found' ? 404 : error.code === 'unauthorized' ? 401 : 403)
          .send({ error: error.code })
      request.log.error({ error }, 'Contact work read failed')
      return reply.code(500).send({ error: 'work_unavailable' })
    }
  })
}
