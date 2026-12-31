import {
  runWithDatabaseTenantContext,
  type DatabaseTenantContext,
} from '../../services/DatabaseTenantContext'
import type { TenantContext } from '../../services/TenantAccessService'
import { ToolBrokerError } from '../errors/ToolBrokerError'

export interface FallbackRetirementTenantAccess {
  resolveTenantContext(input: {
    readonly userId: string
    readonly requestedTenantId: string
  }): Promise<TenantContext>
}

export interface FallbackRetirementOperatorInput {
  readonly tenantId: string
  readonly userId: string
}

function unauthorized(): ToolBrokerError {
  return new ToolBrokerError({
    code: 'INVALID_EXECUTION_CONTEXT',
    message: 'Fallback retirement decisions require a current tenant admin or platform admin.',
    retryable: false,
  })
}

function verifiedContext(
  input: FallbackRetirementOperatorInput,
  resolved: TenantContext
): DatabaseTenantContext {
  const exactTenant = resolved.tenantId === input.tenantId
  const tenantAdmin = exactTenant && resolved.tenantRole === 'admin'
  const platformAdmin = exactTenant && resolved.isPlatformAdmin
  if (!tenantAdmin && !platformAdmin) throw unauthorized()
  return {
    tenantId: input.tenantId,
    userId: input.userId,
    tenantRole: platformAdmin ? 'platform_admin' : 'admin',
    isPlatformAdmin: platformAdmin,
  }
}

export async function runWithAuthorizedFallbackRetirementOperator<T>(
  input: FallbackRetirementOperatorInput,
  tenantAccess: FallbackRetirementTenantAccess,
  operation: () => Promise<T>
): Promise<T> {
  const resolved = await runWithDatabaseTenantContext(
    {
      tenantId: input.tenantId,
      userId: input.userId,
      tenantRole: 'user',
      isPlatformAdmin: false,
    },
    () =>
      tenantAccess.resolveTenantContext({
        userId: input.userId,
        requestedTenantId: input.tenantId,
      })
  )
  return runWithDatabaseTenantContext(verifiedContext(input, resolved), operation)
}
