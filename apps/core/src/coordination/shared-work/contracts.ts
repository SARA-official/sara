export const SHARED_WORK_CLAIM_INTENT = 'agent_coordination.work.claim' as const
export const SHARED_WORK_CLAIM_ACTION = 'work.claim' as const
export const SHARED_WORK_RELEASE_INTENT = 'agent_coordination.work.release' as const
export const SHARED_WORK_RELEASE_ACTION = 'work.release' as const

export type SharedWorkRef = `task:${string}`
export type AssignmentSource = 'explicit' | 'delegated' | 'self_claim'

export interface ActiveTeamMembershipInput {
  readonly source: 'authoritative_team_registry'
  readonly tenantId: string
  readonly employeeId: string
  readonly agentStatus: 'active' | 'disabled' | 'archived'
  readonly membershipEnabled: boolean
  readonly teamConfigId: string
  readonly teamConfigVersion: number
  readonly teamConfigHash: string
  readonly capacity: {
    readonly available: boolean
    readonly activeWorkCount: number
    /** Null means the shared-work contract has no configured admission ceiling. */
    readonly maximumActiveWork: number | null
  }
  readonly mandate: {
    readonly routingKeys: readonly string[]
    readonly canDiscoverTeamWork: boolean
    readonly canClaimTeamWork: boolean
    readonly canReleaseTeamWork: boolean
  }
}

export interface SharedWorkTaskSnapshot {
  readonly tenantId: string
  readonly taskRef: SharedWorkRef
  readonly assignmentMode: 'explicit' | 'team_queue'
  readonly assignedEmployeeId: string | null
  readonly assignedUserProfileId?: string | null
  readonly assignmentSource: AssignmentSource
  readonly delegationId?: string | null
  readonly delegationResponsibleEmployeeId?: string | null
  readonly state: 'active' | 'completed' | 'cancelled'
  readonly blocked: boolean
  readonly routingKeys: readonly string[]
  readonly priority: number
  readonly dueAt: string | null
  readonly updatedAt: string
  readonly version: number
  readonly reviewerEmployeeId: string | null
}

export interface SharedWorkActorContext {
  readonly tenantId: string
  readonly employeeId: string
  readonly principalType: 'agent' | 'system'
  readonly subprocessId: string | null
}

export const SHARED_WORK_ELIGIBILITY_REASONS = [
  'TEAM_MEMBER',
  'CAPACITY_AVAILABLE',
  'MANDATE_MATCH',
  'REVIEW_SEPARATION_CLEAR',
] as const

export const SHARED_WORK_BLOCKING_REASONS = [
  'TENANT_MISMATCH',
  'TEAM_MEMBERSHIP_INACTIVE',
  'TEAM_VERSION_STALE',
  'DISCOVERY_NOT_AUTHORIZED',
  'CLAIM_NOT_AUTHORIZED',
  'RELEASE_NOT_AUTHORIZED',
  'CAPACITY_UNAVAILABLE',
  'MANDATE_MISMATCH',
  'REVIEW_SEPARATION_CONFLICT',
  'NOT_TEAM_QUEUE',
  'TASK_NOT_ACTIVE',
  'TASK_BLOCKED',
  'TASK_ALREADY_ASSIGNED',
  'DELEGATION_NOT_OWNED',
  'TASK_REF_MISMATCH',
  'TASK_VERSION_STALE',
  'SUBPROCESS_PROHIBITED',
  'ASSIGNMENT_PROTECTED',
] as const

export type SharedWorkEligibilityReason = (typeof SHARED_WORK_ELIGIBILITY_REASONS)[number]
export type SharedWorkBlockingReason = (typeof SHARED_WORK_BLOCKING_REASONS)[number]

export interface SharedWorkEligibilityInput {
  readonly context: SharedWorkActorContext
  readonly membership: ActiveTeamMembershipInput
  readonly task: SharedWorkTaskSnapshot
  readonly operation: 'discover' | 'claim' | 'accept_delegation' | 'release'
  readonly expectedTeamConfigVersion: number
  readonly expectedTaskUpdatedAt: string
  readonly expectedTaskVersion: number
  readonly expectedDelegationId?: string
}

export interface SharedWorkEligibilityExplain {
  readonly taskRef: SharedWorkRef
  readonly eligible: boolean
  readonly eligibilityReasons: readonly SharedWorkEligibilityReason[]
  readonly blockingReasons: readonly SharedWorkBlockingReason[]
  readonly evaluatedTeamConfigVersion: number
  readonly evaluatedTaskVersion: number
}

export interface SharedWorkDiscoverCandidate extends SharedWorkEligibilityExplain {
  /** Present only for a currently assigned Task delegated to this employee. */
  readonly delegationId?: string
  readonly routingKeys: readonly string[]
  readonly priority: number
  readonly dueAt: string | null
  readonly expectedUpdatedAt: string
  readonly expectedVersion: number
}

export interface SharedWorkClaimSelection {
  readonly intent: typeof SHARED_WORK_CLAIM_INTENT
  readonly action: typeof SHARED_WORK_CLAIM_ACTION
  readonly taskRef: SharedWorkRef
  readonly expectedUpdatedAt: string
  readonly expectedVersion: number
  readonly expectedTeamConfigVersion: number
  /** Exact delegation identity copied from this employee's current discovery candidate. */
  readonly candidateDelegationId?: string
}

export interface SharedWorkReleaseSelection {
  readonly intent: typeof SHARED_WORK_RELEASE_INTENT
  readonly action: typeof SHARED_WORK_RELEASE_ACTION
  readonly taskRef: SharedWorkRef
  readonly expectedUpdatedAt: string
  readonly expectedVersion: number
  readonly expectedTeamConfigVersion: number
  readonly reasonRef: `${string}:${string}`
  readonly preservedPartialRefs: readonly `${string}:${string}`[]
}

export type SharedWorkClaimResult =
  | {
      readonly outcome: 'claimed'
      readonly code: 'CLAIMED'
      readonly taskRef: SharedWorkRef
      readonly assignedEmployeeId: string
      readonly assignmentSource: 'self_claim'
      readonly expectedVersion: number
    }
  | {
      readonly outcome: 'delegation_accepted'
      readonly code: 'CLAIMED'
      readonly taskRef: SharedWorkRef
      readonly assignedEmployeeId: string
      readonly delegationId: string
      readonly expectedVersion: number
    }
  | {
      readonly outcome: 'rejected'
      readonly code: 'CLAIM_CONFLICT' | 'CLAIM_INELIGIBLE' | 'CLAIM_FORBIDDEN'
      readonly taskRef: SharedWorkRef
      readonly blockingReasons: readonly SharedWorkBlockingReason[]
    }

export type SharedWorkReleaseResult =
  | {
      readonly outcome: 'released'
      readonly code: 'RELEASED'
      readonly taskRef: SharedWorkRef
      readonly preservedPartialRefs: readonly `${string}:${string}`[]
    }
  | {
      readonly outcome: 'rejected'
      readonly code: 'RELEASE_CONFLICT' | 'RELEASE_FORBIDDEN'
      readonly taskRef: SharedWorkRef
      readonly blockingReasons: readonly SharedWorkBlockingReason[]
    }

export type SharedWorkRecoveryPlan =
  | {
      readonly disposition: 'release'
      readonly taskRef: SharedWorkRef
      readonly reasonRef: `${string}:${string}`
      readonly preservedPartialRefs: readonly `${string}:${string}`[]
    }
  | {
      readonly disposition: 'escalate'
      readonly taskRef: SharedWorkRef
      readonly reasonRef: `${string}:${string}`
      readonly preservedPartialRefs: readonly `${string}:${string}`[]
    }
