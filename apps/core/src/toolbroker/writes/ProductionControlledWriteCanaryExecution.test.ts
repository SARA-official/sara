import { describe, expect, it, vi } from 'vitest'
import {
  getDatabaseTenantContext,
  runWithDatabaseTenantContext,
} from '../../services/DatabaseTenantContext'
import { withAuthorizedControlledWriteCanaryContext } from './ProductionControlledWriteCanaryExecution'

const identity = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  actorId: '22222222-2222-4222-8222-222222222222',
  activeHatId: '33333333-3333-4333-8333-333333333333',
}

describe('withAuthorizedControlledWriteCanaryContext', () => {
  it('verifies identity in bootstrap context and runs service creation inside the derived RLS context', async () => {
    const authorizedContext = {
      tenantId: identity.tenantId,
      userId: identity.actorId,
      tenantRole: 'admin',
      isPlatformAdmin: false,
    }
    const authorize = vi.fn(async () => {
      expect(getDatabaseTenantContext()).toEqual({
        tenantId: identity.tenantId,
        userId: identity.actorId,
        tenantRole: null,
        isPlatformAdmin: false,
      })
      return authorizedContext
    })
    const createAndRun = vi.fn(async () => {
      expect(getDatabaseTenantContext()).toEqual(authorizedContext)
      return 'context-bound'
    })

    await expect(
      withAuthorizedControlledWriteCanaryContext(
        identity,
        { authorize, runWithDatabaseTenantContext },
        createAndRun
      )
    ).resolves.toBe('context-bound')
    expect(authorize).toHaveBeenCalledWith(identity)
    expect(createAndRun).toHaveBeenCalledOnce()
  })
})
