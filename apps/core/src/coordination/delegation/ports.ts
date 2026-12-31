import type { DelegationTeamEligibilitySnapshot, EmployeeDelegationEnvelope } from './contracts'

/** Implementations must read the active authoritative Team Registry version, never cache/fallback. */
export interface ActiveTeamRegistryEligibilityPort {
  loadActiveEligibility(input: {
    tenantId: string
    employeeId: string
  }): Promise<DelegationTeamEligibilitySnapshot | null>
}

/** Later integration supplies canonical delegation history; this port owns no persistence. */
export interface ExistingDelegationSourcePort {
  findByRequesterIdempotencyKey(input: {
    tenantId: string
    requesterEmployeeId: string
    idempotencyKey: string
  }): Promise<EmployeeDelegationEnvelope | null>
  loadAncestorResponsibleEmployeeIds(input: {
    tenantId: string
    parentDelegationId: string | null
  }): Promise<readonly string[]>
}
