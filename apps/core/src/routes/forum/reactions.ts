/**
 * Reaction Routes
 *
 * REST API endpoints for forum reaction operations
 */

import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { reactionService, forumService } from '../../services/forum/ForumService'
import { requireAuth } from '../../middleware/auth'

// Validation schemas
const createReactionSchema = z.object({
  tenant_id: z.string().min(1, 'Tenant ID is required'),
  user_id: z.string().min(1, 'User ID is required'),
  target_type: z.enum(['thread', 'post']),
  target_id: z.string().min(1, 'Target ID is required'),
  emoji: z.string().min(1, 'Emoji is required').max(50, 'Emoji too long'),
})

const paramsSchema = z.object({
  id: z.string().uuid('Invalid reaction ID format'),
})

const targetQuerySchema = z.object({
  target_type: z.enum(['thread', 'post']),
  target_id: z.string().min(1, 'Target ID is required'),
  tenant_id: z.string().min(1, 'Tenant ID is required'),
})

export async function reactionRoutes(fastify: FastifyInstance) {
  // Toggle reaction (add if not exists, remove if exists)
  fastify.post(
    '/toggle',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const data = createReactionSchema.parse(request.body)
      const result = await reactionService.toggle(data)

      if (result) {
        return reply.status(200).send(result)
      } else {
        return reply.status(204).send()
      }
    }
  )

  // Create reaction
  fastify.post(
    '/',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const data = createReactionSchema.parse(request.body)

      try {
        const reaction = await reactionService.create(data)
        return reply.status(201).send(reaction)
      } catch (error: any) {
        if (error.code === 'REACTION_EXISTS') {
          return reply.status(409).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        throw error
      }
    }
  )

  // Get reactions for a target
  fastify.get(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['forum', 'reactions'],
        description: 'Get all reactions for a target (thread or post)',
        querystring: {
          type: 'object',
          properties: {
            target_type: { type: 'string', enum: ['thread', 'post'] },
            target_id: { type: 'string' },
            tenant_id: { type: 'string' },
          },
          required: ['target_type', 'target_id', 'tenant_id'],
        },
        response: {
          200: {
            type: 'object',
            properties: {
              target_type: { type: 'string' },
              target_id: { type: 'string' },
              reactions: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    emoji: { type: 'string' },
                    count: { type: 'number' },
                    users: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          id: { type: 'string' },
                          name: { type: 'string' },
                          avatar_url: { type: 'string' },
                        },
                      },
                    },
                  },
                },
              },
              total_count: { type: 'number' },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const parsed = targetQuerySchema.parse(request.query)
      // Transform snake_case to camelCase for service (tenantId)
      const result = await reactionService.getByTarget(
        parsed.target_type,
        parsed.target_id,
        parsed.tenant_id
      )
      return result
    }
  )

  // Get reaction by ID
  fastify.get(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['forum', 'reactions'],
        description: 'Get reaction by ID',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)

      // Note: This endpoint might not be very useful since reactions are toggle-based
      // Keeping it for completeness
      const reaction = await reactionService['db']
        .selectFrom('forum_reaction')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst()

      if (!reaction) {
        return reply.status(404).send({
          error: {
            message: 'Reaction not found',
            code: 'NOT_FOUND',
          },
        })
      }

      return reaction
    }
  )

  // Delete reaction
  fastify.delete(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['forum', 'reactions'],
        description: 'Delete a reaction',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
        querystring: {
          type: 'object',
          properties: {
            user_id: { type: 'string' },
            tenant_id: { type: 'string' },
          },
          required: ['user_id', 'tenant_id'],
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const { user_id, tenant_id } = request.query as { user_id: string; tenant_id: string }

      try {
        await reactionService.delete(id, user_id, tenant_id)
        return reply.status(204).send()
      } catch (error: any) {
        if (error.code === 'NOT_FOUND') {
          return reply.status(404).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        throw error
      }
    }
  )

  // Get user's reaction on a target
  fastify.get(
    '/user/:userId/target',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['forum', 'reactions'],
        description: "Get user's reaction on a specific target",
        params: {
          type: 'object',
          properties: {
            userId: { type: 'string' },
          },
          required: ['userId'],
        },
        querystring: {
          type: 'object',
          properties: {
            target_type: { type: 'string', enum: ['thread', 'post'] },
            target_id: { type: 'string' },
            tenant_id: { type: 'string' },
          },
          required: ['target_type', 'target_id', 'tenant_id'],
        },
      },
    },
    async (request, reply) => {
      const { userId } = request.params as { userId: string }
      const { target_type, target_id, tenant_id } = request.query as {
        target_type: 'thread' | 'post'
        target_id: string
        tenant_id: string
      }

      const reaction = await reactionService.getUserReaction(
        userId,
        target_type,
        target_id,
        tenant_id
      )

      if (!reaction) {
        return reply.status(404).send({
          error: {
            message: 'Reaction not found',
            code: 'NOT_FOUND',
          },
        })
      }

      return reaction
    }
  )

  // Check if user has reacted with specific emoji
  fastify.get(
    '/user/:userId/has-reacted',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['forum', 'reactions'],
        description: 'Check if user has reacted to target with specific emoji',
        params: {
          type: 'object',
          properties: {
            userId: { type: 'string' },
          },
          required: ['userId'],
        },
        querystring: {
          type: 'object',
          properties: {
            target_type: { type: 'string', enum: ['thread', 'post'] },
            target_id: { type: 'string' },
            emoji: { type: 'string' },
            tenant_id: { type: 'string' },
          },
          required: ['target_type', 'target_id', 'emoji', 'tenant_id'],
        },
        response: {
          200: {
            type: 'object',
            properties: {
              has_reacted: { type: 'boolean' },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { userId } = request.params as { userId: string }
      const { target_type, target_id, emoji, tenant_id } = request.query as {
        target_type: 'thread' | 'post'
        target_id: string
        emoji: string
        tenant_id: string
      }

      const hasReacted = await reactionService.hasUserReacted(
        userId,
        target_type,
        target_id,
        emoji,
        tenant_id
      )

      return { has_reacted: hasReacted }
    }
  )
}
