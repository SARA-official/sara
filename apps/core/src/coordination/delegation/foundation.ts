import { createHash } from 'node:crypto'

import {
  EMPLOYEE_DELEGATION_CONTRACT_VERSION,
  type DelegationCancellationPlan,
  type DelegationResultRoute,
  EmployeeDelegationError,
  type EmployeeDelegationEnvelope,
  type PrepareEmployeeDelegationInput,
  type PrepareEmployeeDelegationResult,
} from './contracts'
import {
  assertActiveEligibility,
  assertDelegationAuthorityNarrowing,
  assertDelegationLineage,
  assertDelegationPrincipal,
} from './policy'
import { strictCanonicalDelegationJson } from './request'

export function delegationIdempotencyFingerprint(envelope: EmployeeDelegationEnvelope): string {
  const immutableIntent = Object.fromEntries(
    Object.entries(envelope).filter(([key]) => key !== 'createdAt')
  )
  return createHash('sha256').update(strictCanonicalDelegationJson(immutableIntent)).digest('hex')
}

export function delegationResultRoute(envelope: EmployeeDelegationEnvelope): DelegationResultRoute {
  return {
    responsibleEmployeeId: envelope.identities.responsibleEmployeeId,
    requesterEmployeeId: envelope.identities.requesterEmployeeId,
    reviewerEmployeeId: envelope.identities.reviewerEmployeeId,
    responseOwnerEmployeeId: envelope.identities.responseOwnerEmployeeId,
    finalOutputEmployeeId: envelope.identities.responseOwnerEmployeeId,
  }
}

export function prepareEmployeeDelegation(
  input: PrepareEmployeeDelegationInput
): PrepareEmployeeDelegationResult {
  const { envelope } = input
  if (envelope.schemaVersion !== EMPLOYEE_DELEGATION_CONTRACT_VERSION) {
    throw new EmployeeDelegationError(
      'DELEGATION_CONTRACT_INVALID',
      'Unsupported employee delegation contract version.'
    )
  }
  assertDelegationPrincipal(input.context, envelope)

  const expectedWorkType = envelope.workKind === 'accountable_task' ? 'task' : 'ai_chore'
  if (envelope.lineage.delegatedWorkRef.type !== expectedWorkType) {
    throw new EmployeeDelegationError(
      'DELEGATION_CONTRACT_INVALID',
      'accountable_task must use task and background_chore must use ai_chore.'
    )
  }

  const identities = envelope.identities
  assertActiveEligibility(
    envelope.requesterEligibility,
    { tenantId: envelope.tenantId, employeeId: identities.requesterEmployeeId },
    'requester',
    { canDelegateWork: true }
  )
  assertActiveEligibility(
    envelope.responsibleEligibility,
    { tenantId: envelope.tenantId, employeeId: identities.responsibleEmployeeId },
    'responsible',
    { canReceiveDelegatedWork: true, capacityAvailable: true }
  )
  assertActiveEligibility(
    envelope.responseOwnerEligibility,
    { tenantId: envelope.tenantId, employeeId: identities.responseOwnerEmployeeId },
    'response owner'
  )
  if (identities.reviewerEmployeeId !== null) {
    assertActiveEligibility(
      envelope.reviewerEligibility,
      { tenantId: envelope.tenantId, employeeId: identities.reviewerEmployeeId },
      'reviewer',
      { conflictFreeForReview: true }
    )
  } else if (envelope.reviewerEligibility !== null) {
    throw new EmployeeDelegationError(
      'DELEGATION_CONTRACT_INVALID',
      'Reviewer eligibility must be null when no reviewer is assigned.'
    )
  }

  assertDelegationAuthorityNarrowing({
    delegated: envelope.authority,
    requester: input.requesterAuthority,
    responsible: envelope.responsibleEligibility.effectiveAuthority,
  })
  assertDelegationLineage(envelope, input.maxDepth)

  const fingerprint = delegationIdempotencyFingerprint(envelope)
  if (input.existingEnvelope !== null) {
    if (input.existingEnvelope.correlationId !== envelope.correlationId) {
      throw new EmployeeDelegationError(
        'DELEGATION_CORRELATION_MISMATCH',
        'An idempotent retry must preserve the exact correlation identity.'
      )
    }
    if (delegationIdempotencyFingerprint(input.existingEnvelope) !== fingerprint) {
      throw new EmployeeDelegationError(
        'DELEGATION_IDEMPOTENCY_CONFLICT',
        'The idempotency key is already bound to a different delegation envelope.'
      )
    }
    return {
      outcome: 'deduplicated',
      envelope: input.existingEnvelope,
      idempotencyFingerprint: fingerprint,
      resultRoute: delegationResultRoute(input.existingEnvelope),
    }
  }

  return {
    outcome: 'create',
    envelope,
    idempotencyFingerprint: fingerprint,
    resultRoute: delegationResultRoute(envelope),
  }
}

export function planDelegationCancellation(
  envelope: EmployeeDelegationEnvelope
): DelegationCancellationPlan {
  const recipients = [
    envelope.identities.requesterEmployeeId,
    envelope.identities.reviewerEmployeeId,
    envelope.identities.responseOwnerEmployeeId,
  ].filter((value): value is string => value !== null)
  return {
    delegationId: envelope.delegationId,
    delegatedWorkRef: envelope.lineage.delegatedWorkRef,
    cancelDelegatedWorkOnly: true,
    requesterRunTransition: 'none',
    cascadeToAncestorOrSiblingWork: false,
    returnPartialResultTo: [...new Set(recipients)],
  }
}
