import {
  getDatabaseTenantAccessFacts,
  runWithDatabaseTenantContext,
} from '../../services/DatabaseTenantContext'
import { TenantAccessError, tenantAccessService } from '../../services/TenantAccessService'

import type { ActorTenantAccessPort } from './resolution-service'

/**
 * Re-checks, at every session resolution, that the session's actor still has access to the
 * session's tenant — through the same `TenantAccessService` the authenticated product routes use,
 * so removing a membership revokes every UI session of that actor in that tenant (after the access
 * cache TTL at the latest, immediately where the membership path invalidates it).
 *
 * The check runs inside a scope that carries the actor's access facts whenever the request already
 * resolved them; then it reads no membership again. A request that enters without them resolves
 * them here once, and the check's own work uses those facts.
 */
export class TenantAccessServiceActorAccess implements ActorTenantAccessPort {
  async resolve(input: { readonly actorId: string; readonly tenantId: string }) {
    try {
      const context = await runWithDatabaseTenantContext(
        {
          tenantId: input.tenantId,
          userId: input.actorId,
          tenantRole: 'user',
          isPlatformAdmin: false,
          // Facts laid by the request's admission; never from a session or job
          // payload. `null` means this scope must read them once itself.
          accessFacts: getDatabaseTenantAccessFacts(input.actorId),
        },
        () =>
          tenantAccessService.resolveTenantContext({
            userId: input.actorId,
            requestedTenantId: input.tenantId,
          })
      )
      if (context.tenantId !== input.tenantId) return { kind: 'denied' } as const
      return { kind: 'member', tenantRole: context.tenantRole ?? null } as const
    } catch (error) {
      if (
        error instanceof TenantAccessError &&
        (error.statusCode === 403 || error.statusCode === 404)
      ) {
        return { kind: 'denied' } as const
      }
      return { kind: 'unavailable', code: 'TENANT_ACCESS_UNAVAILABLE' } as const
    }
  }
}
