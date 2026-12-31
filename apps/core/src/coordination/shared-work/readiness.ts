/**
 * Readiness is a pure composition of trusted observations.
 * It does not load state, grant authority, or activate any Shared Work path.
 */
export type SharedWorkReadinessObservation = true | false | 'unknown'

export const SHARED_WORK_READINESS_PREREQUISITES = {
  discover: ['team_membership', 'task_snapshot', 'tenant_context'] as const,
  claim: ['team_membership', 'task_snapshot', 'tenant_context', 'claim_transaction'] as const,
  release: ['team_membership', 'task_snapshot', 'tenant_context', 'release_transaction'] as const,
} as const

export type SharedWorkOperation = keyof typeof SHARED_WORK_READINESS_PREREQUISITES
export type SharedWorkReadinessPrerequisite =
  (typeof SHARED_WORK_READINESS_PREREQUISITES)[SharedWorkOperation][number]

export type SharedWorkReadinessBlockedReason =
  | `MISSING_PREREQUISITE:${SharedWorkReadinessPrerequisite}`
  | `UNKNOWN_PREREQUISITE:${SharedWorkReadinessPrerequisite}`
  | `UNREADY_PREREQUISITE:${SharedWorkReadinessPrerequisite}`

export interface SharedWorkReadinessResult {
  readonly operation: SharedWorkOperation
  readonly ready: boolean
  readonly prerequisites: readonly SharedWorkReadinessPrerequisite[]
  readonly blockedReasons: readonly SharedWorkReadinessBlockedReason[]
}

/**
 * Compose only the prerequisites for one operation. Missing and unknown
 * observations are distinct fail-closed outcomes; neither is treated as ready.
 */
export function composeSharedWorkReadiness(
  operation: SharedWorkOperation,
  observations: Readonly<
    Partial<Record<SharedWorkReadinessPrerequisite, SharedWorkReadinessObservation>>
  >
): SharedWorkReadinessResult {
  const prerequisites = SHARED_WORK_READINESS_PREREQUISITES[operation]
  const blockedReasons: SharedWorkReadinessBlockedReason[] = []
  for (const prerequisite of prerequisites) {
    const observation = observations[prerequisite]
    if (observation === undefined) {
      blockedReasons.push(`MISSING_PREREQUISITE:${prerequisite}`)
    } else if (observation === 'unknown') {
      blockedReasons.push(`UNKNOWN_PREREQUISITE:${prerequisite}`)
    } else if (!observation) {
      blockedReasons.push(`UNREADY_PREREQUISITE:${prerequisite}`)
    }
  }

  return {
    operation,
    ready: blockedReasons.length === 0,
    prerequisites,
    blockedReasons,
  }
}
