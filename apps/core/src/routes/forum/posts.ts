/**
 * Post Routes
 *
 * REST API endpoints for forum post operations
 */

import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { postService, forumService } from '../../services/forum/ForumService'
import { requireAuth } from '../../middleware/auth'

// Validation schemas
const createPostSchema = z.object({
  tenant_id: z.string().min(1, 'Tenant ID is required'),
  thread_id: z.string().min(1, 'Thread ID is required'),
  parent_id: z.string().nullable().optional(),
  author_id: z.string().min(1, 'Author ID is required'),
  author_type: z.enum(['user', 'agent']).default('user'),
  content: z.string().min(1, 'Content is required').max(50000, 'Content too long'),
  metadata: z.record(z.string(), z.any()).optional(),
})

const updatePostSchema = z.object({
  content: z.string().min(1).max(50000).optional(),
  metadata: z.record(z.string(), z.any()).optional(),
})

const paramsSchema = z.object({
  id: z.string().uuid('Invalid post ID format'),
})

const listQuerySchema = z.object({
  thread_id: z.string().min(1, 'Thread ID is required'),
  tenant_id: z.string().min(1).optional(),
  page: z.coerce.number().min(1).default(1),
  limit: z.coerce.number().min(1).max(100).default(20),
  sort_by: z.enum(['created_at', 'like_count']).default('created_at'),
  sort_order: z.enum(['asc', 'desc']).default('asc'),
})

export async function postRoutes(fastify: FastifyInstance) {
  // List posts in a thread
  fastify.get(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['forum', 'posts'],
        description: 'List posts in a thread',
        querystring: {
          type: 'object',
          properties: {
            thread_id: { type: 'string' },
            tenant_id: { type: 'string' },
            page: { type: 'number', minimum: 1, default: 1 },
            limit: { type: 'number', minimum: 1, maximum: 100, default: 20 },
            sort_by: { type: 'string', enum: ['created_at', 'like_count'], default: 'created_at' },
            sort_order: { type: 'string', enum: ['asc', 'desc'], default: 'asc' },
          },
          required: ['thread_id'],
        },
        response: {
          200: {
            type: 'object',
            properties: {
              posts: { type: 'array' },
              total: { type: 'number' },
              page: { type: 'number' },
              limit: { type: 'number' },
              totalPages: { type: 'number' },
            },
          },
        },
      },
    },
    async (request, _reply) => {
      const parsed = listQuerySchema.parse(request.query)
      // Transform snake_case to camelCase for service
      const params = {
        threadId: parsed.thread_id,
        tenantId: parsed.tenant_id,
        page: parsed.page,
        limit: parsed.limit,
        sortBy: parsed.sort_by,
        sortOrder: parsed.sort_order,
      }
      const result = await postService.list(params)
      return result
    }
  )

  // Create post (reply to thread)
  fastify.post(
    '/',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const data = createPostSchema.parse(request.body)
      const post = await postService.create({
        ...data,
        parent_id: data.parent_id ?? null,
        metadata: data.metadata ?? {},
      })
      return reply.status(201).send(post)
    }
  )

  // Get post by ID
  fastify.get(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['forum', 'posts'],
        description: 'Get post by ID',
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
            tenant_id: { type: 'string' },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const { tenant_id } = request.query as { tenant_id?: string }

      const post = tenant_id
        ? await postService.getByIdAndTenant(id, tenant_id)
        : await postService.getById(id)

      if (!post) {
        return reply.status(404).send({
          error: {
            message: 'Post not found',
            code: 'NOT_FOUND',
          },
        })
      }

      return post
    }
  )

  // Get replies to a post
  fastify.get(
    '/:id/replies',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['forum', 'posts'],
        description: 'Get replies to a post',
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
            tenant_id: { type: 'string' },
          },
          required: ['tenant_id'],
        },
      },
    },
    async (request, _reply) => {
      const { id } = paramsSchema.parse(request.params)
      const { tenant_id } = request.query as { tenant_id: string }

      const replies = await postService.getReplies(id, tenant_id)
      return replies
    }
  )

  // Update post
  fastify.patch(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['forum', 'posts'],
        description: 'Update post',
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
            tenant_id: { type: 'string' },
          },
          required: ['tenant_id'],
        },
        body: {
          type: 'object',
          properties: {
            content: { type: 'string', minLength: 1, maxLength: 50000 },
            metadata: { type: 'object' },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const { tenant_id } = request.query as { tenant_id: string }
      const data = updatePostSchema.parse(request.body)

      try {
        const post = await forumService.updatePost(id, tenant_id, data)
        return post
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

  // Delete post
  fastify.delete(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['forum', 'posts'],
        description: 'Delete post',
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
            tenant_id: { type: 'string' },
          },
          required: ['tenant_id'],
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const { tenant_id } = request.query as { tenant_id: string }

      try {
        await forumService.softDeletePost(id, tenant_id)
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
}
