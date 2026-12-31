import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { getDatabase } from '../config/database'
import { requireAuth } from '../middleware/auth'

const relaxedUuid = (message: string = 'Invalid ID format') =>
  z
    .string()
    .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, message)

const listTimelineQuerySchema = z.object({
  tenant_id: relaxedUuid('Invalid tenant ID format').optional(),
  hat_id: relaxedUuid('Invalid hat ID format').optional(),
  event_type: z.string().min(1).optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
})

export async function timelineRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/timeline',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['timeline'],
        description: 'List business timeline events with tenant/hat/date filters',
      },
    },
    async (request, reply) => {
      const query = listTimelineQuerySchema.parse(request.query || {})
      const authTenantId = request.user?.tenant_id || request.tenantId
      const tenantId = query.tenant_id || authTenantId

      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      if (authTenantId && tenantId !== authTenantId) {
        return reply.status(403).send({ error: 'Forbidden' })
      }

      let dbQuery = getDatabase()
        .selectFrom('timeline_event')
        .selectAll()
        .where('tenant_id', '=', tenantId)

      if (query.hat_id) {
        dbQuery = dbQuery.where('hat_id', '=', query.hat_id)
      }
      if (query.event_type) {
        dbQuery = dbQuery.where('event_type', '=', query.event_type)
      }
      if (query.from) {
        dbQuery = dbQuery.where('occurred_at', '>=', new Date(query.from))
      }
      if (query.to) {
        dbQuery = dbQuery.where('occurred_at', '<=', new Date(query.to))
      }

      if (query.cursor) {
        const cursorDate = new Date(query.cursor)
        if (!Number.isNaN(cursorDate.getTime())) {
          dbQuery = dbQuery.where('occurred_at', '<', cursorDate)
        }
      }

      const events = await dbQuery
        .orderBy('occurred_at', 'desc')
        .orderBy('created_at', 'desc')
        .limit(query.limit ?? 50)
        .execute()

      return reply.send(events)
    }
  )
}
