import type {
  CapabilityProducerAvailability,
  ClaimCandidateProjectionSource,
  DelegatedWorkProjectionSource,
  EmployeeProjectionSource,
  MailboxMessageProjectionSource,
  SubprocessProjectionSource,
  TaskCoordinationProjectionSource,
  TeamReadAuthorizationContext,
} from './contracts'
import type { SharedWorkResponsibilityMandate } from '../shared-work'

export type TeamReadSubject =
  | { readonly kind: 'team_overview' }
  | { readonly kind: 'employee_mailbox'; readonly employeeId: string }
  | { readonly kind: 'task_coordination'; readonly taskId: string }
  | { readonly kind: 'task_responsibility'; readonly taskId: string }
  | { readonly kind: 'subprocess'; readonly subprocessId: string }
  | { readonly kind: 'claim_explanation'; readonly employeeId: string }

export interface TeamReadAuthorizationPort {
  canRead(
    input: TeamReadAuthorizationContext & { readonly subject: TeamReadSubject }
  ): Promise<boolean>
}

/** Narrow persisted mandate source for the canonical Task responsibility read. */
export interface TaskResponsibilityMandateReadPort {
  loadTaskResponsibilityMandate(input: {
    readonly tenantId: string
    readonly taskId: string
  }): Promise<{
    readonly taskExists: boolean
    readonly mandate: SharedWorkResponsibilityMandate | null
  }>
}

export interface TeamOverviewProjectionSources {
  readonly employees: readonly EmployeeProjectionSource[]
  readonly delegatedWork: readonly DelegatedWorkProjectionSource[]
  readonly subprocesses: readonly SubprocessProjectionSource[]
  /** Exact echo of the requested cursor; guards adapters that accidentally ignore reconnect state. */
  readonly appliedCursor: string | null
  readonly nextCursor: string | null
}

export interface BoundedProjectionSourcePage<T> {
  readonly items: readonly T[]
  readonly appliedCursor: string | null
  readonly nextCursor: string | null
}

export interface SubprocessDetailProjectionSources {
  readonly sources: readonly SubprocessProjectionSource[]
  readonly subprocessRef: string
  readonly requesterEmployeeId: string
  readonly responseOwnerEmployeeId: string
}

/**
 * Read-only adapters for canonical stores. Every method receives the authenticated tenant selected
 * by server middleware. Productive adapters must repeat tenant predicates/RLS; the service never
 * accepts a tenant selector from route params or query strings.
 */
export interface TeamReadModelSourcePort {
  loadOverview(input: {
    readonly tenantId: string
    readonly page: { readonly limit: number; readonly cursor: string | null }
    readonly relatedLimitPerEmployee: number
  }): Promise<TeamOverviewProjectionSources>
  loadMailbox(input: {
    readonly tenantId: string
    readonly employeeId: string
    readonly page: { readonly limit: number; readonly cursor: string | null }
  }): Promise<BoundedProjectionSourcePage<MailboxMessageProjectionSource> | null>
  loadTaskCoordination(input: {
    readonly tenantId: string
    readonly taskId: string
  }): Promise<TaskCoordinationProjectionSource | null>
  loadSubprocess(input: {
    readonly tenantId: string
    readonly subprocessId: string
  }): Promise<SubprocessDetailProjectionSources | null>
  loadClaimCandidates(input: {
    readonly tenantId: string
    readonly employeeId: string
    readonly page: { readonly limit: number; readonly cursor: string | null }
  }): Promise<BoundedProjectionSourcePage<ClaimCandidateProjectionSource> | null>
}

/** Server-derived readiness only. Reserved types, fixtures, or client flags are not producers. */
export interface TeamCapabilityReadPort {
  loadProducerAvailability(input: {
    readonly tenantId: string
  }): Promise<readonly CapabilityProducerAvailability[]>
}
