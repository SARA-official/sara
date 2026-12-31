export function resolveIntegrationRequestTenant(request: {
  tenantId?: string | null
  user?: { tenant_id?: string | null } | null
}): string | null {
  return request.tenantId || request.user?.tenant_id || null
}
