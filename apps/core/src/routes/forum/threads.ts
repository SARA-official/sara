/**
 * Thread Routes
 *
 * REST API endpoints for forum thread operations
 */

import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { threadService, forumService } from '../../services/forum/ForumService'
import { requireAuth } from '../../middleware/auth'

// Validation schemas
const createThreadSchema = z.object({
  tenant_id: z.string().min(1, 'Tenant ID is required'),
  scope_type: z.enum(['global', 'project', 'company', 'contact', 'task']),
  scope_id: z.string().nullable(),
  category_id: z.string().nullable().optional(),
  author_id: z.string().min(1, 'Author ID is required'),
  author_type: z.enum(['user', 'agent']).default('user'),
  title: z.string().min(1, 'Title is required').max(500, 'Title too long'),
  content: z.string().min(1, 'Content is required').max(50000, 'Content too long'),
  tags: z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.any()).optional(),
})

const updateThreadSchema = z.object({
  title: z.string().min(1).max(500).optional(),
  content: z.string().min(1).max(50000).optional(),
  tags: z.array(z.string()).optional(),
  is_pinned: z.boolean().optional(),
  is_locked: z.boolean().optional(),
  status: z.enum(['active', 'archived', 'deleted']).optional(),
  category_id: z.string().nullable().optional(),
  metadata: z.record(z.string(), z.any()).optional(),
})

const paramsSchema = z.object({
  id: z.string().min(1, 'ID is required'),
})

const listQuerySchema = z.object({
  tenant_id: z.string().min(1, 'Tenant ID is required'),
  scope_type: z.enum(['global', 'project', 'company', 'contact', 'task']).optional(),
  scope_id: z.string().nullable().optional(),
  category_id: z.string().optional(),
  author_id: z.string().optional(),
  search: z.string().optional(),
  status: z.enum(['active', 'archived', 'deleted']).optional(),
  page: z.coerce.number().min(1).default(1),
  limit: z.coerce.number().min(1).max(100).default(20),
  sort_by: z
    .enum(['created_at', 'last_activity_at', 'reply_count', 'like_count'])
    .default('last_activity_at'),
  sort_order: z.enum(['asc', 'desc']).default('desc'),
})

export async function threadRoutes(fastify: FastifyInstance) {
  // List threads
  fastify.get(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['forum', 'threads'],
        description: 'List forum threads with filtering and pagination',
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string' },
            scope_type: {
              type: 'string',
              enum: ['global', 'project', 'company', 'contact', 'task'],
            },
            scope_id: { type: 'string', nullable: true },
            category_id: { type: 'string' },
            author_id: { type: 'string' },
            search: { type: 'string' },
            status: { type: 'string', enum: ['active', 'archived', 'deleted'] },
            page: { type: 'number', minimum: 1, default: 1 },
            limit: { type: 'number', minimum: 1, maximum: 100, default: 20 },
            sort_by: {
              type: 'string',
              enum: ['created_at', 'last_activity_at', 'reply_count', 'like_count'],
              default: 'last_activity_at',
            },
            sort_order: { type: 'string', enum: ['asc', 'desc'], default: 'desc' },
          },
          required: ['tenant_id'],
        },
        response: {
          200: {
            type: 'object',
            properties: {
              threads: { type: 'array' },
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
        tenantId: parsed.tenant_id,
        scopeType: parsed.scope_type,
        scopeId: parsed.scope_id,
        categoryId: parsed.category_id,
        authorId: parsed.author_id,
        search: parsed.search,
        status: parsed.status,
        page: parsed.page,
        limit: parsed.limit,
        sortBy: parsed.sort_by,
        sortOrder: parsed.sort_order,
      }
      const result = await threadService.list(params)
      return result
    }
  )

  // Create thread
  fastify.post(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['forum', 'threads'],
        description: 'Create a new forum thread',
        body: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string' },
            scope_type: {
              type: 'string',
              enum: ['global', 'project', 'company', 'contact', 'task'],
            },
            scope_id: { type: 'string', nullable: true },
            category_id: { type: 'string', nullable: true },
            author_id: { type: 'string' },
            author_type: { type: 'string', enum: ['user', 'agent'], default: 'user' },
            title: { type: 'string', minLength: 1, maxLength: 500 },
            content: { type: 'string', minLength: 1, maxLength: 50000 },
            tags: { type: 'array', items: { type: 'string' } },
            metadata: { type: 'object' },
          },
          required: ['tenant_id', 'scope_type', 'author_id', 'title', 'content'],
        },
        response: {
          201: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              tenant_id: { type: 'string' },
              scope_type: { type: 'string' },
              scope_id: { type: 'string', nullable: true },
              title: { type: 'string' },
              content: { type: 'string' },
              created_at: { type: 'string' },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const data = createThreadSchema.parse(request.body)
      const thread = await threadService.create({
        ...data,
        category_id: data.category_id ?? null,
        tags: data.tags ?? [],
        metadata: data.metadata ?? {},
      })
      return reply.status(201).send(thread)
    }
  )

  // IMPORTANT: Specific routes must come before :id route

  // Get thread with posts
  fastify.get(
    '/:id/details',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['forum', 'threads'],
        description: 'Get thread with posts and reactions',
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
            page: { type: 'number', minimum: 1, default: 1 },
            limit: { type: 'number', minimum: 1, maximum: 100, default: 20 },
          },
          required: ['tenant_id'],
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const {
        tenant_id,
        page = 1,
        limit = 20,
      } = request.query as {
        tenant_id: string
        page?: number
        limit?: number
      }

      try {
        const result = await forumService.getThreadWithPosts(id, tenant_id, page, limit)
        return result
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

  // Toggle thread pinned
  fastify.patch(
    '/:id/toggle-pinned',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['forum', 'threads'],
        description: 'Toggle thread pinned status',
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
        const thread = await forumService.toggleThreadPinned(id, tenant_id)
        return thread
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

  // Toggle thread locked
  fastify.patch(
    '/:id/toggle-locked',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['forum', 'threads'],
        description: 'Toggle thread locked status',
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
        const thread = await forumService.toggleThreadLocked(id, tenant_id)
        return thread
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

  // Get thread by ID
  fastify.get(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['forum', 'threads'],
        description: 'Get thread by ID',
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

      const thread = await threadService.getById(id)
      if (!thread) {
        return reply.status(404).send({
          error: {
            message: 'Thread not found',
            code: 'NOT_FOUND',
          },
        })
      }

      return thread
    }
  )

  // Update thread
  fastify.patch(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['forum', 'threads'],
        description: 'Update thread',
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
            title: { type: 'string', minLength: 1, maxLength: 500 },
            content: { type: 'string', minLength: 1, maxLength: 50000 },
            tags: { type: 'array', items: { type: 'string' } },
            is_pinned: { type: 'boolean' },
            is_locked: { type: 'boolean' },
            status: { type: 'string', enum: ['active', 'archived', 'deleted'] },
            category_id: { type: 'string', nullable: true },
            metadata: { type: 'object' },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const { tenant_id } = request.query as { tenant_id: string }
      const data = updateThreadSchema.parse(request.body)

      try {
        const thread = await forumService.updateThread(id, tenant_id, data)
        return thread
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

  // Delete thread
  fastify.delete(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['forum', 'threads'],
        description: 'Delete thread',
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
        await forumService.softDeleteThread(id, tenant_id)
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
