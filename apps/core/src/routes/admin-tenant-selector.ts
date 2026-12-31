import type { FastifyInstance } from 'fastify'
import {
  PLATFORM_GATE_ADMIN_DENIAL,
  PLATFORM_GATE_UNAUTHENTICATED,
  assertPlatformAdmin,
  requireAuth,
} from '../middleware/auth'
import { tenantService } from '../services/TenantService'

/** Minimal, platform-only projection for explicit Admin target selection. */
export async function adminTenantSelectorRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/admin/tenants/selector',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['admin'],
        summary: 'List minimal tenant targets for platform administration',
        response: {
          200: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'name'],
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const allowed = assertPlatformAdmin(request, reply, {
        denial: PLATFORM_GATE_ADMIN_DENIAL,
        unauthenticated: PLATFORM_GATE_UNAUTHENTICATED,
      })
      if (!allowed) return

      const tenants = await tenantService.list()
      return reply.send(tenants.map((tenant) => ({ id: tenant.id, name: tenant.name })))
    }
  )
}
