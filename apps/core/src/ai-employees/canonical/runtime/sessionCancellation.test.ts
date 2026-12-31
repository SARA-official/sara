import { describe, expect, it } from 'vitest'
import { canCancelAgentSession, isAgentSessionCancellationTerminal } from './sessionCancellation'

const tenantA = '11111111-1111-4111-8111-111111111111'
const tenantB = '22222222-2222-4222-8222-222222222222'
const ownerUserId = '33333333-3333-4333-8333-333333333333'
const otherUserId = '44444444-4444-4444-8444-444444444444'

describe('agent session cancellation authorization', () => {
  it('allows only the exact source owner for a member request', () => {
    expect(
      canCancelAgentSession({
        actorUserId: ownerUserId,
        authenticatedTenantId: tenantA,
        sessionTenantId: tenantA,
        tenantAdmin: false,
        sourceOwnerUserId: ownerUserId,
      })
    ).toBe(true)

    expect(
      canCancelAgentSession({
        actorUserId: otherUserId,
        authenticatedTenantId: tenantA,
        sessionTenantId: tenantA,
        tenantAdmin: false,
        sourceOwnerUserId: ownerUserId,
      })
    ).toBe(false)
  })

  it('allows a tenant admin to stop another member in the same tenant only', () => {
    expect(
      canCancelAgentSession({
        actorUserId: otherUserId,
        authenticatedTenantId: tenantA,
        sessionTenantId: tenantA,
        tenantAdmin: true,
        sourceOwnerUserId: ownerUserId,
      })
    ).toBe(true)

    expect(
      canCancelAgentSession({
        actorUserId: otherUserId,
        authenticatedTenantId: tenantA,
        sessionTenantId: tenantB,
        tenantAdmin: true,
        sourceOwnerUserId: ownerUserId,
      })
    ).toBe(false)
  })

  it('fails closed when the source has no proven human owner', () => {
    expect(
      canCancelAgentSession({
        actorUserId: ownerUserId,
        authenticatedTenantId: tenantA,
        sessionTenantId: tenantA,
        tenantAdmin: false,
        sourceOwnerUserId: null,
      })
    ).toBe(false)
  })

  it('keeps cancelled waiting and run-backed sessions out of compatibility re-entry', () => {
    expect(isAgentSessionCancellationTerminal({ status: 'cancelled', decisionState: null })).toBe(
      true
    )
    expect(
      isAgentSessionCancellationTerminal({ status: 'active', decisionState: 'cancelled_by_user' })
    ).toBe(true)
    expect(isAgentSessionCancellationTerminal({ status: 'active', decisionState: null })).toBe(
      false
    )
  })
})
