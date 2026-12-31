import { describe, expect, it, vi } from 'vitest'
import { ControlledWriteCanaryIdentityAuthorizationService } from './ProductionControlledWriteCanaryAuthorization'

const identity = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  actorId: '22222222-2222-4222-8222-222222222222',
  activeHatId: '33333333-3333-4333-8333-333333333333',
}

function store(result: {
  tenant_role: 'admin' | 'user' | 'viewer' | null
  hat_available: boolean
}) {
  return { lookupIdentity: vi.fn(async () => result) }
}

describe('ControlledWriteCanaryIdentityAuthorizationService', () => {
  it('rejects an actor without a current membership or platform-admin grant for the tenant', async () => {
    const authorization = new ControlledWriteCanaryIdentityAuthorizationService(
      store({ tenant_role: null, hat_available: false })
    )

    await expect(authorization.authorize(identity)).rejects.toMatchObject({
      code: 'CANARY_ACTOR_UNAUTHORIZED',
    })
  })

  it('rejects a hat that does not belong to the actor tenant', async () => {
    const authorization = new ControlledWriteCanaryIdentityAuthorizationService(
      store({ tenant_role: 'admin', hat_available: false })
    )

    await expect(authorization.authorize(identity)).rejects.toMatchObject({
      code: 'CANARY_HAT_UNAUTHORIZED',
    })
  })

  it('returns only the server-derived tenant role and platform-admin state', async () => {
    const authorization = new ControlledWriteCanaryIdentityAuthorizationService(
      store({ tenant_role: 'user', hat_available: true })
    )

    await expect(authorization.authorize(identity)).resolves.toEqual({
      tenantId: identity.tenantId,
      userId: identity.actorId,
      tenantRole: 'user',
      isPlatformAdmin: false,
    })
  })
})
