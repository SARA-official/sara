import type { FastifyRequest } from 'fastify'

/**
 * Labs handlers must consume the tenant selected and authorized by the request
 * context. The legacy user tenant is only a compatibility fallback for callers
 * that predate multi-workspace selection.
 */
export function resolveLabsTenantId(
  request: Pick<FastifyRequest, 'tenantId' | 'user'>
): string | null {
  return request.tenantId ?? request.user?.tenant_id ?? null
}
