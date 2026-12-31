/**
 * Policy Routes
 *
 * REST API endpoints for policy CRUD operations
 * Pattern copied from agents.ts
 */

import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { policyService } from '../services/PolicyService'
import { requireAuth } from '../middleware/auth'
import { requireWorkspacePromptManage } from '../middleware/settingsCapabilities'
import { OperationError } from '../utils/errors'
import { emitTeamRewired } from '../coreengine/registry/teamRegistry'

// Custom UUID validator that accepts database IDs
const relaxedUuid = (message: string = 'Invalid ID format') =>
  z
    .string()
    .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, message)

const dataScopeSchema = z
  .object({
    projects: z.array(z.string()).default([]),
    companies: z.array(z.string()).default([]),
    contacts: z.array(z.string()).default([]),
  })
  .catchall(z.array(z.string()))
  .default({ projects: [], companies: [], contacts: [] })

// Validation schemas
const createPolicySchema = z.object({
  tenant_id: relaxedUuid('Invalid tenant ID format').optional(),
  name: z.string().min(1, 'Name is required'),
  description: z.string().optional(),
  allowed_tools: z.array(z.string()).default([]),
  data_scope: dataScopeSchema,
  approval_rules: z.record(z.string(), z.any()).default({}),
  rate_limits: z.record(z.string(), z.number()).default({}),
})

const updatePolicySchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  allowed_tools: z.array(z.string()).optional(),
  data_scope: dataScopeSchema.optional(),
  approval_rules: z.record(z.string(), z.any()).optional(),
  rate_limits: z.record(z.string(), z.number()).optional(),
})

const paramsSchema = z.object({
  id: z.string().uuid('Invalid policy ID format'),
})

const listQuerySchema = z.object({
  tenant_id: z.string().optional(),
})

export async function policyRoutes(fastify: FastifyInstance) {
  // List all policies
  fastify.get(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['policies'],
        description: 'List all policies for a tenant',
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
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
                name: { type: 'string' },
                description: { type: 'string', nullable: true },
                allowed_tools: { type: 'array' },
                data_scope: { type: 'object' },
                approval_rules: { type: 'object' },
                rate_limits: { type: 'object' },
                type: { type: 'string', nullable: true },
                is_default: { type: 'boolean' },
                is_system: { type: 'boolean' },
                created_at: { type: 'string' },
                updated_at: { type: 'string' },
              },
            },
          },
          400: {
            type: 'object',
            properties: {
              error: { type: 'string' },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { tenant_id } = listQuerySchema.parse(request.query)
      const tenantId = request.tenantId || tenant_id || ''

      if (!tenantId) {
        return reply.status(400).send({
          error: 'tenant_id is required (from query string or auth token)',
        })
      }

      const policies = await policyService.list(tenantId)
      return policies
    }
  )

  // Get policy by ID
  fastify.get(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['policies'],
        description: 'Get policy by ID',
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
              name: { type: 'string' },
              description: { type: 'string', nullable: true },
              allowed_tools: { type: 'array' },
              data_scope: { type: 'object' },
              approval_rules: { type: 'object' },
              rate_limits: { type: 'object' },
              type: { type: 'string', nullable: true },
              is_default: { type: 'boolean' },
              is_system: { type: 'boolean' },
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
          401: {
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
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'UNAUTHORIZED',
          },
        })
      }
      const policy = await policyService.getByIdForTenant(id, tenantId)

      if (!policy) {
        return reply.status(404).send({
          error: {
            message: 'Policy not found',
            code: 'NOT_FOUND',
          },
        })
      }

      return policy
    }
  )

  // Create policy
  fastify.post(
    '/',
    {
      preHandler: [requireAuth, requireWorkspacePromptManage],
      schema: {
        tags: ['policies'],
        description: 'Create a new policy',
        body: {
          type: 'object',
          required: ['name'],
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
            name: { type: 'string', minLength: 1 },
            description: { type: 'string' },
            allowed_tools: { type: 'array', items: { type: 'string' } },
            data_scope: {
              type: 'object',
              properties: {
                projects: { type: 'array', items: { type: 'string' } },
                companies: { type: 'array', items: { type: 'string' } },
                contacts: { type: 'array', items: { type: 'string' } },
              },
            },
            approval_rules: { type: 'object' },
            rate_limits: { type: 'object' },
          },
        },
        response: {
          201: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              tenant_id: { type: 'string' },
              name: { type: 'string' },
              description: { type: 'string', nullable: true },
              allowed_tools: { type: 'array' },
              data_scope: { type: 'object' },
              approval_rules: { type: 'object' },
              rate_limits: { type: 'object' },
              created_at: { type: 'string' },
              updated_at: { type: 'string' },
            },
          },
          401: {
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
        },
      },
    },
    async (request, reply) => {
      const data = createPolicySchema.parse(request.body)
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'UNAUTHORIZED',
          },
        })
      }
      const policy = await policyService.create({
        ...data,
        tenant_id: tenantId,
        description: data.description ?? null,
      })
      await emitTeamRewired({
        tenant_id: policy.tenant_id,
        reason: 'policy.updated',
        changed_entities: ['ai_policy'],
      })
      return reply.status(201).send(policy)
    }
  )

  // Update policy
  fastify.patch(
    '/:id',
    {
      preHandler: [requireAuth, requireWorkspacePromptManage],
      schema: {
        tags: ['policies'],
        description: 'Update policy',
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
            name: { type: 'string', minLength: 1 },
            description: { type: 'string' },
            allowed_tools: { type: 'array', items: { type: 'string' } },
            data_scope: {
              type: 'object',
              properties: {
                projects: { type: 'array', items: { type: 'string' } },
                companies: { type: 'array', items: { type: 'string' } },
                contacts: { type: 'array', items: { type: 'string' } },
              },
            },
            approval_rules: { type: 'object' },
            rate_limits: { type: 'object' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              tenant_id: { type: 'string' },
              name: { type: 'string' },
              description: { type: 'string', nullable: true },
              allowed_tools: { type: 'array' },
              data_scope: { type: 'object' },
              approval_rules: { type: 'object' },
              rate_limits: { type: 'object' },
              type: { type: 'string', nullable: true },
              is_default: { type: 'boolean' },
              is_system: { type: 'boolean' },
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
          401: {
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
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const data = updatePolicySchema.parse(request.body)
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'UNAUTHORIZED',
          },
        })
      }

      try {
        const policy = await policyService.update(id, tenantId, data)
        await emitTeamRewired({
          tenant_id: policy.tenant_id,
          reason: 'policy.updated',
          changed_entities: ['ai_policy'],
        })
        return policy
      } catch (error: any) {
        if (error instanceof OperationError && error.code === 'NOT_FOUND') {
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

  // Delete policy
  fastify.delete(
    '/:id',
    {
      preHandler: [requireAuth, requireWorkspacePromptManage],
      schema: {
        tags: ['policies'],
        description: 'Delete policy',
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
            description: 'Policy deleted successfully',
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
          401: {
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
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'UNAUTHORIZED',
          },
        })
      }

      try {
        const existing = await policyService.getByIdForTenant(id, tenantId)
        await policyService.delete(id, tenantId)
        if (existing?.tenant_id) {
          await emitTeamRewired({
            tenant_id: existing.tenant_id,
            reason: 'policy.updated',
            changed_entities: ['ai_policy'],
          })
        }
        return reply.status(204).send()
      } catch (error: any) {
        if (error instanceof OperationError && error.code === 'NOT_FOUND') {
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
