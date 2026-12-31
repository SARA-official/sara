import { describe, expect, it, vi } from 'vitest'

import { getDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import type { TenantContext } from '../../services/TenantAccessService'
import { runWithAuthorizedFallbackRetirementOperator } from './FallbackRetirementOperatorAuthorization'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'

function tenantAccess(context: TenantContext) {
  return {
    resolveTenantContext: vi.fn(async () => {
      expect(getDatabaseTenantContext()).toEqual({
        tenantId: TENANT_ID,
        userId: USER_ID,
        tenantRole: 'user',
        isPlatformAdmin: false,
      })
      return context
    }),
  }
}

const authorizationInput = { tenantId: TENANT_ID, userId: USER_ID }

describe('runWithAuthorizedFallbackRetirementOperator', () => {
  it('runs a decision under the verified current tenant-admin context', async () => {
    const access = tenantAccess({
      tenantId: TENANT_ID,
      tenantRole: 'admin',
      isPlatformAdmin: false,
      memberships: [{ tenant_id: TENANT_ID, tenant_name: 'Tenant', role: 'admin' }],
    })

    const result = await runWithAuthorizedFallbackRetirementOperator(
      authorizationInput,
      access,
      async () => getDatabaseTenantContext()
    )

    expect(result).toEqual({
      tenantId: TENANT_ID,
      userId: USER_ID,
      tenantRole: 'admin',
      isPlatformAdmin: false,
    })
    expect(access.resolveTenantContext).toHaveBeenCalledWith({
      userId: USER_ID,
      requestedTenantId: TENANT_ID,
    })
  })

  it('runs a decision under a verified platform-admin context', async () => {
    const access = tenantAccess({
      tenantId: TENANT_ID,
      tenantRole: 'viewer',
      isPlatformAdmin: true,
      memberships: [{ tenant_id: TENANT_ID, tenant_name: 'Tenant', role: 'viewer' }],
    })

    const result = await runWithAuthorizedFallbackRetirementOperator(
      authorizationInput,
      access,
      async () => getDatabaseTenantContext()
    )

    expect(result).toMatchObject({
      tenantId: TENANT_ID,
      userId: USER_ID,
      tenantRole: 'platform_admin',
      isPlatformAdmin: true,
    })
  })

  it('rejects an ordinary tenant member before running the decision', async () => {
    const operation = vi.fn(async () => 'not-called')
    const access = tenantAccess({
      tenantId: TENANT_ID,
      tenantRole: 'user',
      isPlatformAdmin: false,
      memberships: [{ tenant_id: TENANT_ID, tenant_name: 'Tenant', role: 'user' }],
    })

    await expect(
      runWithAuthorizedFallbackRetirementOperator(authorizationInput, access, operation)
    ).rejects.toMatchObject({ code: 'INVALID_EXECUTION_CONTEXT' })
    expect(operation).not.toHaveBeenCalled()
  })

  it('rejects a resolved context for a different tenant', async () => {
    const operation = vi.fn(async () => 'not-called')
    const access = tenantAccess({
      tenantId: OTHER_TENANT_ID,
      tenantRole: 'admin',
      isPlatformAdmin: false,
      memberships: [{ tenant_id: OTHER_TENANT_ID, tenant_name: 'Other', role: 'admin' }],
    })

    await expect(
      runWithAuthorizedFallbackRetirementOperator(authorizationInput, access, operation)
    ).rejects.toMatchObject({ code: 'INVALID_EXECUTION_CONTEXT' })
    expect(operation).not.toHaveBeenCalled()
  })
})
