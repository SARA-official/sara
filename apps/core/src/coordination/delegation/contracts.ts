export const EMPLOYEE_DELEGATION_CONTRACT_VERSION = 'agent_work_delegation.v1' as const
export const EMPLOYEE_DELEGATION_INTENT = 'agent_coordination.work.delegate' as const
export const EMPLOYEE_DELEGATION_ACTION = 'work.delegate' as const
export const DEFAULT_MAX_DELEGATION_DEPTH = 3

export type DelegatedWorkKind = 'accountable_task' | 'background_chore'
export type DelegatedWorkObjectType = 'task' | 'ai_chore'

export interface DelegatedObjectRef {
  readonly type: DelegatedWorkObjectType
  readonly id: string
}

export interface DelegationExplicitRef {
  readonly refType: string
  readonly refId: string
  readonly versionRef: string | null
}

export interface DelegationBudget {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly toolCalls: number
  readonly costMicros: number
}

export interface DelegationAuthority {
  readonly mandateScopes: readonly string[]
  readonly allowedTools: readonly string[]
  readonly deniedTools: readonly string[]
  readonly dataScopes: readonly string[]
  readonly writeScopes: readonly string[]
  readonly budget: DelegationBudget
}

/** Snapshot of the active authoritative Team Registry version used for the decision. */
export interface DelegationTeamEligibilitySnapshot {
  readonly source: 'authoritative_team_registry'
  readonly tenantId: string
  readonly employeeId: string
  readonly agentStatus: 'active' | 'disabled' | 'archived'
  readonly membershipEnabled: boolean
  readonly canDelegateWork: boolean
  readonly canReceiveDelegatedWork: boolean
  readonly capacityAvailable: boolean
  readonly conflictFreeForReview: boolean
  readonly teamConfigId: string
  readonly teamConfigVersion: number
  readonly teamConfigHash: string
  readonly effectiveAuthority: DelegationAuthority
}

export interface DelegationIdentityContract {
  readonly requesterEmployeeId: string
  readonly responsibleEmployeeId: string
  readonly reviewerEmployeeId: string | null
  readonly responseOwnerEmployeeId: string
}

export interface DelegationLineageContract {
  readonly rootWorkRef: DelegatedObjectRef
  readonly parentWorkRef: DelegatedObjectRef
  readonly delegatedWorkRef: DelegatedObjectRef
  readonly rootDelegationId: string
  readonly parentDelegationId: string | null
  /** First delegation from root is depth 1. */
  readonly depth: number
  readonly ancestorResponsibleEmployeeIds: readonly string[]
}

/**
 * Immutable accountability and routing contract. Work status stays owned by task/ai_chore.
 * Communication is deliberately absent: a mailbox message cannot grant this authority.
 */
export interface EmployeeDelegationEnvelope {
  readonly schemaVersion: typeof EMPLOYEE_DELEGATION_CONTRACT_VERSION
  readonly delegationId: string
  readonly tenantId: string
  readonly workKind: DelegatedWorkKind
  readonly identities: DelegationIdentityContract
  readonly lineage: DelegationLineageContract
  readonly objective: string
  readonly definitionOfDone: readonly string[]
  readonly expectedOutputSchema: Readonly<Record<string, unknown>>
  readonly contextRefs: readonly DelegationExplicitRef[]
  readonly evidenceRefs: readonly DelegationExplicitRef[]
  readonly authority: DelegationAuthority
  readonly requesterEligibility: DelegationTeamEligibilitySnapshot
  readonly responsibleEligibility: DelegationTeamEligibilitySnapshot
  readonly reviewerEligibility: DelegationTeamEligibilitySnapshot | null
  readonly responseOwnerEligibility: DelegationTeamEligibilitySnapshot
  readonly deadlineAt: string
  readonly idempotencyKey: string
  readonly correlationId: string
  readonly createdAt: string
}

export interface EmployeeDelegationMutationContext {
  readonly tenantId: string
  readonly actorEmployeeId: string
  readonly principalType: 'agent'
  readonly subprocessId: string | null
}

export interface PrepareEmployeeDelegationInput {
  readonly context: EmployeeDelegationMutationContext
  readonly envelope: EmployeeDelegationEnvelope
  readonly requesterAuthority: DelegationAuthority
  readonly existingEnvelope: EmployeeDelegationEnvelope | null
  readonly maxDepth?: number
}

export type PrepareEmployeeDelegationResult =
  | {
      readonly outcome: 'create'
      readonly envelope: EmployeeDelegationEnvelope
      readonly idempotencyFingerprint: string
      readonly resultRoute: DelegationResultRoute
    }
  | {
      readonly outcome: 'deduplicated'
      readonly envelope: EmployeeDelegationEnvelope
      readonly idempotencyFingerprint: string
      readonly resultRoute: DelegationResultRoute
    }

export interface DelegationResultRoute {
  readonly responsibleEmployeeId: string
  readonly requesterEmployeeId: string
  readonly reviewerEmployeeId: string | null
  readonly responseOwnerEmployeeId: string
  readonly finalOutputEmployeeId: string
}

export interface DelegationCancellationPlan {
  readonly delegationId: string
  readonly delegatedWorkRef: DelegatedObjectRef
  readonly cancelDelegatedWorkOnly: true
  readonly requesterRunTransition: 'none'
  readonly cascadeToAncestorOrSiblingWork: false
  readonly returnPartialResultTo: readonly string[]
}

export type DelegationRejectionCode =
  | 'DELEGATION_CONTRACT_INVALID'
  | 'DELEGATION_PRINCIPAL_MISMATCH'
  | 'DELEGATION_SUBPROCESS_PROHIBITED'
  | 'DELEGATION_EMPLOYEE_INELIGIBLE'
  | 'DELEGATION_SCOPE_WIDENING'
  | 'DELEGATION_BUDGET_EXCEEDED'
  | 'DELEGATION_CYCLE_DETECTED'
  | 'DELEGATION_DEPTH_EXCEEDED'
  | 'DELEGATION_IDEMPOTENCY_CONFLICT'
  | 'DELEGATION_CORRELATION_MISMATCH'

export class EmployeeDelegationError extends Error {
  constructor(
    readonly code: DelegationRejectionCode,
    message: string
  ) {
    super(message)
    this.name = 'EmployeeDelegationError'
  }
}
