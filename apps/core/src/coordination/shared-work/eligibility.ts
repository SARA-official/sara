import type {
  SharedWorkBlockingReason,
  SharedWorkDiscoverCandidate,
  SharedWorkEligibilityInput,
  SharedWorkEligibilityReason,
  SharedWorkEligibilityExplain,
} from './contracts'

function hasRoutingMatch(required: readonly string[], allowed: readonly string[]): boolean {
  return required.length === 0 || required.some((key) => allowed.includes(key))
}

export function explainSharedWorkEligibility(
  input: SharedWorkEligibilityInput
): SharedWorkEligibilityExplain {
  const reasons: SharedWorkEligibilityReason[] = []
  const blockers: SharedWorkBlockingReason[] = []
  const { context, membership, task } = input

  if (context.subprocessId !== null) blockers.push('SUBPROCESS_PROHIBITED')
  if (context.tenantId !== task.tenantId || context.tenantId !== membership.tenantId) {
    blockers.push('TENANT_MISMATCH')
  }
  if (
    membership.employeeId !== context.employeeId ||
    membership.agentStatus !== 'active' ||
    !membership.membershipEnabled
  ) {
    blockers.push('TEAM_MEMBERSHIP_INACTIVE')
  } else {
    reasons.push('TEAM_MEMBER')
  }
  if (membership.teamConfigVersion !== input.expectedTeamConfigVersion) {
    blockers.push('TEAM_VERSION_STALE')
  }

  const operationAllowed =
    input.operation === 'discover'
      ? membership.mandate.canDiscoverTeamWork
      : input.operation === 'claim' || input.operation === 'accept_delegation'
        ? membership.mandate.canClaimTeamWork
        : membership.mandate.canReleaseTeamWork
  if (!operationAllowed) {
    blockers.push(
      input.operation === 'discover'
        ? 'DISCOVERY_NOT_AUTHORIZED'
        : input.operation === 'claim' || input.operation === 'accept_delegation'
          ? 'CLAIM_NOT_AUTHORIZED'
          : 'RELEASE_NOT_AUTHORIZED'
    )
  }

  const capacityAvailable =
    membership.capacity.available &&
    (membership.capacity.maximumActiveWork === null ||
      membership.capacity.activeWorkCount < membership.capacity.maximumActiveWork)
  if (input.operation === 'discover') {
    // Discovery reports current workload/capacity as data; it does not silently hide eligible
    // tasks when the member is at the admission ceiling. Claim remains the capacity owner.
    if (capacityAvailable) reasons.push('CAPACITY_AVAILABLE')
  } else if (!capacityAvailable) {
    blockers.push('CAPACITY_UNAVAILABLE')
  } else {
    reasons.push('CAPACITY_AVAILABLE')
  }
  if (!hasRoutingMatch(task.routingKeys, membership.mandate.routingKeys)) {
    blockers.push('MANDATE_MISMATCH')
  } else {
    reasons.push('MANDATE_MATCH')
  }
  if (task.reviewerEmployeeId === context.employeeId) {
    blockers.push('REVIEW_SEPARATION_CONFLICT')
  } else {
    reasons.push('REVIEW_SEPARATION_CLEAR')
  }
  const delegatedTaskAcceptance =
    input.operation === 'accept_delegation' ||
    (input.operation === 'discover' && input.expectedDelegationId !== undefined)
  if (delegatedTaskAcceptance) {
    if (
      !input.expectedDelegationId ||
      task.delegationId !== input.expectedDelegationId ||
      task.delegationResponsibleEmployeeId !== context.employeeId ||
      task.assignmentMode !== 'explicit' ||
      task.assignedEmployeeId !== context.employeeId ||
      task.assignedUserProfileId !== null
    ) {
      blockers.push('DELEGATION_NOT_OWNED')
    }
  } else if (task.assignmentMode !== 'team_queue') {
    blockers.push('NOT_TEAM_QUEUE')
  }
  if (task.state !== 'active') blockers.push('TASK_NOT_ACTIVE')
  if (task.blocked) blockers.push('TASK_BLOCKED')
  if (!delegatedTaskAcceptance && task.assignedEmployeeId !== null) {
    blockers.push('TASK_ALREADY_ASSIGNED')
  }
  if (
    task.updatedAt !== input.expectedTaskUpdatedAt ||
    task.version !== input.expectedTaskVersion
  ) {
    blockers.push('TASK_VERSION_STALE')
  }

  return {
    taskRef: task.taskRef,
    eligible: blockers.length === 0,
    eligibilityReasons: [...new Set(reasons)].sort(),
    blockingReasons: [...new Set(blockers)].sort(),
    evaluatedTeamConfigVersion: membership.teamConfigVersion,
    evaluatedTaskVersion: task.version,
  }
}

/** Deterministic filtering only. Candidate order does not choose an owner or claim work. */
export function discoverSharedWorkCandidate(
  input: SharedWorkEligibilityInput
): SharedWorkDiscoverCandidate | null {
  const acceptsOwnedDelegation =
    input.task.assignmentMode === 'explicit' &&
    input.task.assignedEmployeeId === input.context.employeeId &&
    input.task.assignedUserProfileId === null &&
    input.task.delegationId !== null &&
    input.task.delegationId !== undefined &&
    input.task.delegationResponsibleEmployeeId === input.context.employeeId
  const explain = explainSharedWorkEligibility({
    ...input,
    operation: 'discover',
    ...(acceptsOwnedDelegation ? { expectedDelegationId: input.task.delegationId! } : {}),
  })
  if (!explain.eligible) return null
  return {
    ...explain,
    ...(acceptsOwnedDelegation ? { delegationId: input.task.delegationId! } : {}),
    routingKeys: [...input.task.routingKeys],
    priority: input.task.priority,
    dueAt: input.task.dueAt,
    expectedUpdatedAt: input.task.updatedAt,
    expectedVersion: input.task.version,
  }
}
