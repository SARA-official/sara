import { FastifyInstance } from 'fastify'
import { requireAuth } from '../middleware/auth'
import { tenantService } from '../services/TenantService'

const ACTIVE_WORKSPACE_COOKIE = 'sara.active-workspace'
const ACTIVE_WORKSPACE_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365

function activeWorkspaceCookie(userId: string, tenantId: string): string {
  const value = encodeURIComponent(`v1:${userId}:${tenantId}`)
  // This is intentionally readable by the existing browser workspace selector: switching the
  // active workspace must replace the hint without introducing a second server write route.
  return `${ACTIVE_WORKSPACE_COOKIE}=${value}; Path=/; Max-Age=${ACTIVE_WORKSPACE_COOKIE_MAX_AGE_SECONDS}; SameSite=Lax; Secure`
}

export async function meRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['me'],
        description: 'Get authenticated user, active tenant, and tenant memberships',
      },
    },
    async (request, reply) => {
      const activeTenant = request.tenantId
        ? await tenantService.getSummaryById(request.tenantId)
        : null
      const memberships = request.tenantMemberships ?? []
      if (
        activeTenant?.status === 'active' &&
        memberships.length === 1 &&
        memberships[0]?.tenant_id === activeTenant.id
      ) {
        reply.header('Set-Cookie', activeWorkspaceCookie(request.user!.id, activeTenant.id))
      }

      return {
        user: {
          id: request.user!.id,
          email: request.user!.email,
          role: request.tenantRole ?? null,
          is_platform_admin: Boolean(request.isPlatformAdmin),
        },
        current_tenant: activeTenant,
        memberships,
        platform_admin: Boolean(request.isPlatformAdmin),
      }
    }
  )
}
