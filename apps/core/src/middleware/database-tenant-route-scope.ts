import type { FastifyInstance } from 'fastify'
import {
  getDatabaseTenantAccessFacts,
  getDatabaseTenantContext,
  runWithDatabaseTenantContext,
  type DatabaseTenantContext,
} from '../services/DatabaseTenantContext'
import { tenantAccessService, type TenantAccessFacts } from '../services/TenantAccessService'
import { hasPlatformDatabaseAuthority, requirePlatformAdmin, requirePlatformOperator } from './auth'

function hasPlatformDatabaseHook(hook: unknown): boolean {
  const hooks = Array.isArray(hook) ? hook : [hook]
  return hooks.some((handler) => handler === requirePlatformAdmin || handler === requirePlatformOperator)
}

export function registerDatabaseTenantRouteScope(server: FastifyInstance): void {
  server.addHook('onRoute', (routeOptions) => {
    if (hasPlatformDatabaseHook(routeOptions.preHandler) || hasPlatformDatabaseHook(routeOptions.onRequest)) {
      routeOptions.config = { ...routeOptions.config, saraPlatformDatabaseAuthority: true }
    }

    const originalHandler = routeOptions.handler
    if (!originalHandler) {
      return
    }

    routeOptions.handler = async function databaseTenantScopedHandler(request, reply) {
      const inherited = getDatabaseTenantContext()
      const userId = request.user?.id ?? null
      // One authority per request: facts an entrance hook laid are reused. Without them this
      // scope resolves once (the service cache makes repeat requests cheap) and nothing else in
      // the request has to ask again.
      const inheritedFacts = userId ? getDatabaseTenantAccessFacts(userId) : null
      let accessFacts: TenantAccessFacts | null = inheritedFacts
      if (!accessFacts && userId) {
        const resolutionContext: DatabaseTenantContext = {
          tenantId: request.tenantId ?? inherited?.tenantId ?? null,
          userId,
          tenantRole: request.tenantRole ?? inherited?.tenantRole ?? null,
          isPlatformAdmin: hasPlatformDatabaseAuthority(request),
        }
        const resolved = await runWithDatabaseTenantContext(resolutionContext, () =>
          tenantAccessService.resolveTenantContext({
            userId,
            requestedTenantId: request.tenantId ?? null,
            fallbackTenantId: request.user?.tenant_id ?? null,
          })
        )
        accessFacts = {
          isPlatformAdmin: resolved.isPlatformAdmin,
          memberships: resolved.memberships.map((membership) => ({ ...membership })),
        }
      }

      const context: DatabaseTenantContext = {
        tenantId: request.tenantId ?? inherited?.tenantId ?? null,
        userId,
        tenantRole: request.tenantRole ?? inherited?.tenantRole ?? null,
        isPlatformAdmin: hasPlatformDatabaseAuthority(request),
        accessFacts,
      }
      return runWithDatabaseTenantContext(context, () => originalHandler.call(this, request, reply))
    }
  })
}