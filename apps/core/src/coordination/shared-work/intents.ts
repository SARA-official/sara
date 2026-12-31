import type {
  SharedWorkActorContext,
  SharedWorkBlockingReason,
  SharedWorkClaimResult,
  SharedWorkClaimSelection,
  SharedWorkEligibilityInput,
  SharedWorkRecoveryPlan,
  SharedWorkReleaseResult,
  SharedWorkReleaseSelection,
  SharedWorkTaskSnapshot,
} from './contracts'
import { explainSharedWorkEligibility } from './eligibility'

export function evaluateSharedWorkClaim(input: {
  readonly selection: SharedWorkClaimSelection
  readonly eligibility: Omit<SharedWorkEligibilityInput, 'operation'>
}): SharedWorkClaimResult {
  const { selection, eligibility } = input
  if (selection.taskRef !== eligibility.task.taskRef) {
    return {
      outcome: 'rejected',
      code: 'CLAIM_CONFLICT',
      taskRef: selection.taskRef,
      blockingReasons: ['TASK_REF_MISMATCH'],
    }
  }
  if (eligibility.context.principalType !== 'agent' || eligibility.context.subprocessId !== null) {
    return {
      outcome: 'rejected',
      code: 'CLAIM_FORBIDDEN',
      taskRef: selection.taskRef,
      blockingReasons:
        eligibility.context.subprocessId !== null
          ? ['SUBPROCESS_PROHIBITED']
          : ['CLAIM_NOT_AUTHORIZED'],
    }
  }
  if (selection.candidateDelegationId !== undefined) {
    const explain = explainSharedWorkEligibility({
      ...eligibility,
      operation: 'accept_delegation',
      expectedDelegationId: selection.candidateDelegationId,
      expectedTaskUpdatedAt: selection.expectedUpdatedAt,
      expectedTaskVersion: selection.expectedVersion,
      expectedTeamConfigVersion: selection.expectedTeamConfigVersion,
    })
    if (!explain.eligible) {
      const conflict = explain.blockingReasons.includes('TASK_VERSION_STALE')
      return {
        outcome: 'rejected',
        code: conflict ? 'CLAIM_CONFLICT' : 'CLAIM_INELIGIBLE',
        taskRef: selection.taskRef,
        blockingReasons: explain.blockingReasons,
      }
    }
    return {
      outcome: 'delegation_accepted',
      code: 'CLAIMED',
      taskRef: selection.taskRef,
      assignedEmployeeId: eligibility.context.employeeId,
      delegationId: selection.candidateDelegationId,
      expectedVersion: selection.expectedVersion,
    }
  }
  const explain = explainSharedWorkEligibility({
    ...eligibility,
    operation: 'claim',
    expectedTaskUpdatedAt: selection.expectedUpdatedAt,
    expectedTaskVersion: selection.expectedVersion,
    expectedTeamConfigVersion: selection.expectedTeamConfigVersion,
  })
  if (!explain.eligible) {
    const conflict = explain.blockingReasons.some((reason) =>
      ['TASK_ALREADY_ASSIGNED', 'TASK_VERSION_STALE'].includes(reason)
    )
    return {
      outcome: 'rejected',
      code: conflict ? 'CLAIM_CONFLICT' : 'CLAIM_INELIGIBLE',
      taskRef: selection.taskRef,
      blockingReasons: explain.blockingReasons,
    }
  }
  return {
    outcome: 'claimed',
    code: 'CLAIMED',
    taskRef: selection.taskRef,
    assignedEmployeeId: eligibility.context.employeeId,
    assignmentSource: 'self_claim',
    expectedVersion: selection.expectedVersion,
  }
}

export function evaluateSharedWorkRelease(input: {
  readonly context: SharedWorkActorContext
  readonly selection: SharedWorkReleaseSelection
  readonly task: SharedWorkTaskSnapshot
  readonly membershipCanRelease: boolean
  readonly protectedAssignmentReleaseAllowed?: boolean
}): SharedWorkReleaseResult {
  // A voluntary model release owns only a self-claim. Explicit/delegated work requires its own
  // policy-governed transition; recovery can release or escalate but never assigns a successor.
  const protectedAssignment = input.task.assignmentSource !== 'self_claim'
  const blockingReasons: SharedWorkBlockingReason[] = []
  if (input.selection.taskRef !== input.task.taskRef) {
    return {
      outcome: 'rejected',
      code: 'RELEASE_CONFLICT',
      taskRef: input.selection.taskRef,
      blockingReasons: ['TASK_REF_MISMATCH'],
    }
  }
  if (input.context.tenantId !== input.task.tenantId) {
    return {
      outcome: 'rejected',
      code: 'RELEASE_FORBIDDEN',
      taskRef: input.selection.taskRef,
      blockingReasons: ['TENANT_MISMATCH'],
    }
  }
  if (input.context.subprocessId !== null) {
    blockingReasons.push('SUBPROCESS_PROHIBITED')
  }
  if (input.context.principalType !== 'agent') blockingReasons.push('RELEASE_NOT_AUTHORIZED')
  if (!input.membershipCanRelease) blockingReasons.push('RELEASE_NOT_AUTHORIZED')
  if (
    input.task.assignedEmployeeId !== input.context.employeeId ||
    input.task.updatedAt !== input.selection.expectedUpdatedAt ||
    input.task.version !== input.selection.expectedVersion
  ) {
    return {
      outcome: 'rejected',
      code: 'RELEASE_CONFLICT',
      taskRef: input.selection.taskRef,
      blockingReasons: ['TASK_VERSION_STALE'],
    }
  }
  if (protectedAssignment && input.protectedAssignmentReleaseAllowed !== true) {
    blockingReasons.push('ASSIGNMENT_PROTECTED')
  }
  if (blockingReasons.length > 0) {
    return {
      outcome: 'rejected',
      code: 'RELEASE_FORBIDDEN',
      taskRef: input.selection.taskRef,
      blockingReasons,
    }
  }
  return {
    outcome: 'released',
    code: 'RELEASED',
    taskRef: input.selection.taskRef,
    preservedPartialRefs: [...input.selection.preservedPartialRefs],
  }
}

/** Recovery can relinquish ownership or ask an authority for help; it cannot select a successor. */
export function planSharedWorkRecovery(input: {
  readonly taskRef: SharedWorkRecoveryPlan['taskRef']
  readonly safeToRelease: boolean
  readonly reasonRef: `${string}:${string}`
  readonly preservedPartialRefs: readonly `${string}:${string}`[]
}): SharedWorkRecoveryPlan {
  return {
    disposition: input.safeToRelease ? 'release' : 'escalate',
    taskRef: input.taskRef,
    reasonRef: input.reasonRef,
    preservedPartialRefs: [...input.preservedPartialRefs],
  }
}
