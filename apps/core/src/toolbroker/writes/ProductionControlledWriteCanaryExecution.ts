import type { DatabaseTenantContext } from '../../services/DatabaseTenantContext'
import type {
  ControlledWriteCanaryAuthorizationInput,
  ControlledWriteCanaryIdentityAuthorizationPort,
} from './ProductionControlledWriteCanaryAuthorization'

export interface ControlledWriteCanaryContextDependencies extends ControlledWriteCanaryIdentityAuthorizationPort {
  runWithDatabaseTenantContext<T>(context: DatabaseTenantContext, operation: () => T): T
}

export async function withAuthorizedControlledWriteCanaryContext<T>(
  identity: ControlledWriteCanaryAuthorizationInput,
  dependencies: ControlledWriteCanaryContextDependencies,
  createAndRun: () => Promise<T>
): Promise<T> {
  const authorizedContext = await dependencies.runWithDatabaseTenantContext(
    {
      tenantId: identity.tenantId,
      userId: identity.actorId,
      tenantRole: null,
      isPlatformAdmin: false,
    },
    () => dependencies.authorize(identity)
  )
  return dependencies.runWithDatabaseTenantContext(authorizedContext, createAndRun)
}
