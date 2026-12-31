import type {
  ActiveTeamMembershipInput,
  SharedWorkActorContext,
  SharedWorkClaimResult,
  SharedWorkClaimSelection,
  SharedWorkReleaseResult,
  SharedWorkReleaseSelection,
  SharedWorkTaskSnapshot,
} from './contracts'
import type { SharedWorkResponsibilityBinding } from './responsibility'

export interface SharedWorkLockedTaskRepositoryPort {
  /** Must obtain a database row lock for the exact tenant/task pair. */
  lockTaskForAssignment(input: {
    tenantId: string
    taskRef: string
  }): Promise<SharedWorkTaskSnapshot | null>
  /** Must compare both version and updatedAt and affect exactly one locked row. */
  assignSelfClaimWithOcc(input: {
    tenantId: string
    taskRef: string
    employeeId: string
    expectedVersion: number
    expectedUpdatedAt: string
  }): Promise<'assigned' | 'conflict'>
  releaseAssignmentWithOcc(input: {
    tenantId: string
    taskRef: string
    employeeId: string
    expectedVersion: number
    expectedUpdatedAt: string
    preservedPartialRefs: readonly string[]
  }): Promise<'released' | 'conflict'>
}

export interface SharedWorkActiveTeamRepositoryPort {
  loadActiveMembership(input: {
    tenantId: string
    employeeId: string
  }): Promise<ActiveTeamMembershipInput | null>
}

/** Read-only handoff from the existing shared-work authority into coordination projections. */
export interface SharedWorkResponsibilityReadPort {
  loadTaskResponsibility(input: {
    tenantId: string
    taskRef: `task:${string}`
  }): Promise<SharedWorkResponsibilityBinding | null>
}

export interface SharedWorkTransactionPorts {
  readonly tasks: SharedWorkLockedTaskRepositoryPort
  readonly team: SharedWorkActiveTeamRepositoryPort
}

export interface SharedWorkTransactionPort {
  withSerializableTransaction<T>(
    work: (ports: SharedWorkTransactionPorts) => Promise<T>
  ): Promise<T>
}

/** Productive integration must enter this port through CoreEngine; this is only its typed seam. */
export interface SharedWorkAtomicActionPort {
  claim(input: {
    context: SharedWorkActorContext
    selection: SharedWorkClaimSelection
  }): Promise<SharedWorkClaimResult>
  release(input: {
    context: SharedWorkActorContext
    selection: SharedWorkReleaseSelection
  }): Promise<SharedWorkReleaseResult>
}
