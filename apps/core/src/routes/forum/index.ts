/**
 * Forum Routes
 *
 * Main registration file for forum-related routes
 */

import { FastifyInstance } from 'fastify'
import { threadRoutes } from './threads'
import { postRoutes } from './posts'
import { reactionRoutes } from './reactions'
import { requireAuth } from '../../middleware/auth'

export async function forumRoutes(fastify: FastifyInstance) {
  // Register thread routes
  await fastify.register(threadRoutes, { prefix: '/threads' })

  // Register post routes
  await fastify.register(postRoutes, { prefix: '/posts' })

  // Register reaction routes
  await fastify.register(reactionRoutes, { prefix: '/reactions' })

  // Forum stats endpoint
  fastify.get(
    '/stats',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['forum'],
        description: 'Get forum statistics',
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string' },
          },
          required: [],
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(400).send({ error: 'Active tenant is required' })
      }

      try {
        const { forumService } = await import('../../services/forum/ForumService')
        const stats = await forumService.getStats(tenantId)
        return stats
      } catch (error: any) {
        request.log.error(error)
        return reply.status(500).send({
          error: {
            message: 'Failed to get forum stats',
            code: 'INTERNAL_ERROR',
          },
        })
      }
    }
  )
}
