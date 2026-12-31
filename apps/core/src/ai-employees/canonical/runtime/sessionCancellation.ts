export interface AgentSessionCancellationAuthorizationInput {
  actorUserId: string
  authenticatedTenantId: string
  sessionTenantId: string
  tenantAdmin: boolean
  sourceOwnerUserId: string | null
}

/**
 * A session may be stopped by its exact human source owner or by an administrator of the same
 * authenticated tenant. A tenant mismatch always denies, including for platform administrators.
 */
export function canCancelAgentSession(input: AgentSessionCancellationAuthorizationInput): boolean {
  if (input.authenticatedTenantId !== input.sessionTenantId) return false
  if (input.tenantAdmin) return true
  return Boolean(input.actorUserId && input.sourceOwnerUserId === input.actorUserId)
}

/** Used at the direct-process compatibility seam before a cancelled row can re-enter the loop. */
export function isAgentSessionCancellationTerminal(input: {
  status: string
  decisionState: string | null
}): boolean {
  return input.status === 'cancelled' || input.decisionState === 'cancelled_by_user'
}
