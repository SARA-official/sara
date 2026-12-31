/**
 * Interaction Routes
 *
 * REST API endpoints for interaction stream operations
 */

import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { interactionService } from '../services/InteractionService'
import { requireAuth } from '../middleware/auth'
import { OperationError } from '../utils/errors'

// Validation schemas
const createInteractionSchema = z
  .object({
    tenant_id: z.string().uuid('Invalid tenant ID format').optional(),
    contact_id: z.string().uuid('Invalid person ID format').nullable(),
    project_id: z.string().uuid('Invalid project ID format').nullable(),
    hat_id: z.string().uuid('Invalid hat ID format').nullable().optional(),
    channel: z.enum(['email', 'whatsapp', 'linkedin', 'calendar', 'other']),
    direction: z.enum(['inbound', 'outbound']),
    content: z.string().nullable(),
    metadata: z.record(z.string(), z.unknown()).default({}),
    timestamp: z
      .string()
      .datetime()
      .default(() => new Date().toISOString()),
  })
  .transform((data) => ({
    tenant_id: data.tenant_id ?? '',
    contact_id: data.contact_id ?? null,
    project_id: data.project_id ?? null,
    hat_id: data.hat_id ?? null,
    channel: data.channel,
    direction: data.direction,
    content: data.content,
    metadata: data.metadata,
    timestamp: new Date(data.timestamp),
  }))

const updateInteractionSchema = z
  .object({
    contact_id: z.string().uuid('Invalid person ID format').nullable().optional(),
    project_id: z.string().uuid('Invalid project ID format').nullable().optional(),
    hat_id: z.string().uuid('Invalid hat ID format').nullable().optional(),
    channel: z.enum(['email', 'whatsapp', 'linkedin', 'calendar', 'other']).optional(),
    direction: z.enum(['inbound', 'outbound']).optional(),
    content: z.string().nullable().optional(),
    metadata: z.record(z.string(), z.unknown()).default({}).optional(),
    timestamp: z.string().datetime().optional(),
  })
  .transform((data) => {
    const result: Record<string, any> = {}
    if (data.contact_id !== undefined) result.contact_id = data.contact_id
    if (data.project_id !== undefined) result.project_id = data.project_id
    if (data.hat_id !== undefined) result.hat_id = data.hat_id
    if (data.channel !== undefined) result.channel = data.channel
    if (data.direction !== undefined) result.direction = data.direction
    if (data.content !== undefined) result.content = data.content
    if (data.metadata !== undefined) result.metadata = data.metadata
    if (data.timestamp !== undefined) result.timestamp = new Date(data.timestamp)
    return result
  })

const paramsSchema = z.object({
  id: z.string().uuid('Invalid interaction ID format'),
})

const listQuerySchema = z.object({
  tenant_id: z.string().uuid('Invalid tenant ID format').optional(),
  contact_id: z.string().uuid('Invalid person ID format').optional(),
  project_id: z.string().uuid('Invalid project ID format').optional(),
  hat_id: z.string().uuid('Invalid hat ID format').optional(),
  channel: z.enum(['email', 'whatsapp', 'linkedin', 'calendar', 'other']).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
  offset: z.coerce.number().int().min(0).optional().default(0),
})

export async function interactionRoutes(fastify: FastifyInstance) {
  // List interactions
  fastify.get(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['interactions'],
        description: 'List interactions with optional filters',
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
            contact_id: { type: 'string', format: 'uuid' },
            project_id: { type: 'string', format: 'uuid' },
            hat_id: { type: 'string', format: 'uuid' },
            channel: {
              type: 'string',
              enum: ['email', 'whatsapp', 'linkedin', 'calendar', 'other'],
            },
            limit: { type: 'number', minimum: 1, maximum: 100, default: 50 },
            offset: { type: 'number', minimum: 0, default: 0 },
          },
        },
        response: {
          200: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                tenant_id: { type: 'string' },
                contact_id: { type: 'string', nullable: true },
                project_id: { type: 'string', nullable: true },
                hat_id: { type: 'string', nullable: true },
                channel: { type: 'string' },
                direction: { type: 'string' },
                content: { type: 'string', nullable: true },
                metadata: { type: 'object' },
                timestamp: { type: 'string' },
                created_at: { type: 'string' },
                updated_at: { type: 'string' },
              },
            },
          },
          401: { type: 'object', properties: { error: { type: 'string' } } },
        },
      },
    },
    async (request, reply) => {
      const filters = listQuerySchema.parse(request.query)
      const tenantId = request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const interactions = await interactionService.list({
        tenantId,
        contactId: filters.contact_id,
        projectId: filters.project_id,
        hatId: filters.hat_id,
        channel: filters.channel,
        limit: filters.limit,
        offset: filters.offset,
      })
      return interactions
    }
  )

  // Get interaction by ID
  fastify.get(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['interactions'],
        description: 'Get interaction by ID',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        response: {
          200: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              tenant_id: { type: 'string' },
              contact_id: { type: 'string', nullable: true },
              project_id: { type: 'string', nullable: true },
              channel: { type: 'string' },
              direction: { type: 'string' },
              content: { type: 'string', nullable: true },
              metadata: { type: 'object' },
              timestamp: { type: 'string' },
              created_at: { type: 'string' },
              updated_at: { type: 'string' },
            },
          },
          404: {
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  message: { type: 'string' },
                  code: { type: 'string' },
                },
              },
            },
          },
          401: { type: 'object', properties: { error: { type: 'string' } } },
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const interaction = await interactionService.getById(id, tenantId)

      if (!interaction) {
        return reply.status(404).send({
          error: {
            message: 'Interaction not found',
            code: 'NOT_FOUND',
          },
        })
      }

      return interaction
    }
  )

  // Create interaction
  fastify.post(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['interactions'],
        description: 'Create a new interaction',
        body: {
          type: 'object',
          required: ['channel', 'direction'],
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
            contact_id: { type: 'string', format: 'uuid', nullable: true },
            project_id: { type: 'string', format: 'uuid', nullable: true },
            hat_id: { type: 'string', format: 'uuid', nullable: true },
            channel: {
              type: 'string',
              enum: ['email', 'whatsapp', 'linkedin', 'calendar', 'other'],
            },
            direction: { type: 'string', enum: ['inbound', 'outbound'] },
            content: { type: 'string', nullable: true },
            metadata: { type: 'object' },
            timestamp: { type: 'string', format: 'date-time' },
          },
        },
        response: {
          201: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              tenant_id: { type: 'string' },
              contact_id: { type: 'string', nullable: true },
              project_id: { type: 'string', nullable: true },
              hat_id: { type: 'string', nullable: true },
              channel: { type: 'string' },
              direction: { type: 'string' },
              content: { type: 'string', nullable: true },
              metadata: { type: 'object' },
              timestamp: { type: 'string' },
              created_at: { type: 'string' },
              updated_at: { type: 'string' },
            },
          },
          401: { type: 'object', properties: { error: { type: 'string' } } },
        },
      },
    },
    async (request, reply) => {
      const data = createInteractionSchema.parse(request.body)
      const tenantId = request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const interaction = await interactionService.create({ ...data, tenant_id: tenantId })
      return reply.status(201).send(interaction)
    }
  )

  // Update interaction
  fastify.patch(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['interactions'],
        description: 'Update interaction',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        body: {
          type: 'object',
          properties: {
            contact_id: { type: 'string', format: 'uuid', nullable: true },
            project_id: { type: 'string', format: 'uuid', nullable: true },
            hat_id: { type: 'string', format: 'uuid', nullable: true },
            channel: {
              type: 'string',
              enum: ['email', 'whatsapp', 'linkedin', 'calendar', 'other'],
            },
            direction: { type: 'string', enum: ['inbound', 'outbound'] },
            content: { type: 'string', nullable: true },
            metadata: { type: 'object' },
            timestamp: { type: 'string', format: 'date-time' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              tenant_id: { type: 'string' },
              contact_id: { type: 'string', nullable: true },
              project_id: { type: 'string', nullable: true },
              hat_id: { type: 'string', nullable: true },
              channel: { type: 'string' },
              direction: { type: 'string' },
              content: { type: 'string', nullable: true },
              metadata: { type: 'object' },
              timestamp: { type: 'string' },
              created_at: { type: 'string' },
              updated_at: { type: 'string' },
            },
          },
          404: {
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  message: { type: 'string' },
                  code: { type: 'string' },
                },
              },
            },
          },
          401: { type: 'object', properties: { error: { type: 'string' } } },
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const data = updateInteractionSchema.parse(request.body)
      const tenantId = request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })

      try {
        const interaction = await interactionService.update(id, tenantId, data)
        return interaction
      } catch (error) {
        if (error instanceof OperationError) {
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

  // Delete interaction
  fastify.delete(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['interactions'],
        description: 'Delete interaction',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        response: {
          204: {
            type: 'null',
            description: 'Interaction deleted successfully',
          },
          404: {
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  message: { type: 'string' },
                  code: { type: 'string' },
                },
              },
            },
          },
          401: { type: 'object', properties: { error: { type: 'string' } } },
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })

      try {
        await interactionService.delete(id, tenantId)
        return reply.status(204).send()
      } catch (error) {
        if (error instanceof OperationError) {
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
