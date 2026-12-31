export class ProviderDiscoveryBusyError extends Error {
  readonly code = 'PROVIDER_DISCOVERY_BUSY'
  constructor() {
    super('Too many provider discovery requests are already running for this tenant')
    this.name = 'ProviderDiscoveryBusyError'
  }
}

const activeByTenant = new Map<string, number>()
const MAX_ACTIVE_PER_TENANT = 2

export async function withProviderDiscoverySlot<T>(
  tenantId: string,
  task: () => Promise<T>
): Promise<T> {
  const active = activeByTenant.get(tenantId) ?? 0
  if (active >= MAX_ACTIVE_PER_TENANT) throw new ProviderDiscoveryBusyError()
  activeByTenant.set(tenantId, active + 1)
  try {
    return await task()
  } finally {
    const remaining = (activeByTenant.get(tenantId) ?? 1) - 1
    if (remaining <= 0) activeByTenant.delete(tenantId)
    else activeByTenant.set(tenantId, remaining)
  }
}

export function activeProviderDiscoveryCountForTests(tenantId: string): number {
  return activeByTenant.get(tenantId) ?? 0
}
