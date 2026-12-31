/**
 * Tenant Routes
 *
 * REST API endpoints for tenant CRUD operations
 * All routes require authentication
 */

import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { tenantService, toTenantSummary } from '../services/TenantService'
import { requireAuth, requirePlatformAdmin } from '../middleware/auth'
import { OperationError } from '../utils/errors'
import { tenantBootstrapService } from '../services/TenantBootstrapService'

// Validation schemas
const updateTenantSchema = z.object({
  name: z.string().min(1, 'Name is required').optional(),
  settings: z.record(z.string(), z.any()).default({}).optional(),
})

const paramsSchema = z.object({
  id: z.string().uuid('Invalid tenant ID format'),
})

const bootstrapTenantSchema = z.object({
  name: z.string().min(1, 'Name is required'),
  owner_email: z.string().email('Invalid owner email'),
  owner_role: z.literal('admin').default('admin'),
  dry_run: z.boolean().optional(),
})

export async function tenantRoutes(fastify: FastifyInstance) {
  // List tenants. Platform admins see all tenants; normal users only see memberships.
  fastify.get(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['tenants'],
        description: 'List tenants available to the authenticated user',
        response: {
          200: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                status: { type: 'string' },
                created_at: { type: 'string' },
                updated_at: { type: 'string' },
              },
            },
          },
        },
      },
    },
    async (request, _reply) => {
      const tenants = request.isPlatformAdmin
        ? await tenantService.listSummaries()
        : await tenantService.listSummariesForUser(request.user!.id)
      return tenants
    }
  )

  // Get current active tenant
  fastify.get(
    '/current',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['tenants'],
        description: 'Get current active tenant',
      },
    },
    async (request, reply) => {
      if (!request.tenantId) {
        return reply.status(400).send({ error: 'Active tenant is required' })
      }

      const tenant = await tenantService.getSummaryById(request.tenantId)
      if (!tenant) {
        return reply.status(404).send({
          error: {
            message: 'Tenant not found',
            code: 'NOT_FOUND',
          },
        })
      }

      return tenant
    }
  )

  // Bootstrap tenant
  fastify.post(
    '/bootstrap',
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['tenants'],
        description: 'Bootstrap a new tenant with an owner invitation and default runtime data',
      },
    },
    async (request, reply) => {
      const input = bootstrapTenantSchema.parse(request.body)

      try {
        if (input.dry_run === false) {
          return reply.status(410).send({
            error: {
              message: 'Tenant execution moved to /api/admin/tenants/bootstrap',
              code: 'LEGACY_TENANT_BOOTSTRAP_DISABLED',
            },
          })
        }
        reply.header('Cache-Control', 'no-store')
        return reply.send(
          await tenantBootstrapService.preview({
            name: input.name,
            ownerEmail: input.owner_email,
          })
        )
      } catch (error) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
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

  // Get tenant by ID
  fastify.get(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['tenants'],
        description: 'Get tenant by ID',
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
              name: { type: 'string' },
              status: { type: 'string' },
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
          403: {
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
      if (!request.isPlatformAdmin && id !== request.tenantId) {
        return reply.status(403).send({
          error: {
            message: 'Forbidden - Tenant is outside the authenticated scope',
            code: 'FORBIDDEN',
          },
        })
      }

      const tenant = await tenantService.getSummaryById(id)

      if (!tenant) {
        return reply.status(404).send({
          error: {
            message: 'Tenant not found',
            code: 'NOT_FOUND',
          },
        })
      }

      return tenant
    }
  )

  // Create tenant
  fastify.post(
    '/',
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['tenants'],
        description: 'Create a new tenant',
        body: {
          type: 'object',
          required: ['name'],
          properties: {
            name: { type: 'string', minLength: 1 },
            settings: { type: 'object' },
          },
        },
        response: {
          201: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              status: { type: 'string' },
              created_at: { type: 'string' },
              updated_at: { type: 'string' },
            },
          },
          410: {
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
      return reply.status(410).send({
        error: {
          message: 'Direct tenant creation is disabled; use the guarded platform bootstrap flow',
          code: 'DIRECT_TENANT_CREATE_DISABLED',
        },
      })
    }
  )

  // Update tenant
  fastify.patch(
    '/:id',
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['tenants'],
        description: 'Update tenant',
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
            settings: { type: 'object' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              status: { type: 'string' },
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
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const data = updateTenantSchema.parse(request.body)

      try {
        const tenant = await tenantService.update(id, data)
        return toTenantSummary(tenant)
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

  // Legacy raw deletion is intentionally disabled. Platform administrators must use the
  // guarded deletion-preview + deletion contract under /api/admin/tenants.
  fastify.delete(
    '/:id',
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['tenants'],
        description: 'Legacy tenant deletion endpoint (disabled)',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        response: {
          410: {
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
      paramsSchema.parse(request.params)
      return reply.status(410).send({
        error: {
          message: 'Use the guarded platform tenant deletion workflow',
          code: 'LEGACY_TENANT_DELETE_DISABLED',
        },
      })
    }
  )
}
