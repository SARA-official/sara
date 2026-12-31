import {
  DEFAULT_MAX_DELEGATION_DEPTH,
  type DelegationAuthority,
  type DelegationBudget,
  type DelegationTeamEligibilitySnapshot,
  EmployeeDelegationError,
  type EmployeeDelegationEnvelope,
  type EmployeeDelegationMutationContext,
} from './contracts'
import { normalizeLegacyToolName } from '../../ai-employees/canonical/legacy-tool-names'

const budgetKeys = ['inputTokens', 'outputTokens', 'toolCalls', 'costMicros'] as const

function isSubset(candidate: readonly string[], available: readonly string[]): boolean {
  const availableSet = new Set(available)
  return candidate.every((value) => availableSet.has(value))
}

function assertUnique(values: readonly string[], field: string): void {
  if (new Set(values).size !== values.length) {
    throw new EmployeeDelegationError(
      'DELEGATION_CONTRACT_INVALID',
      `${field} must contain unique values.`
    )
  }
}

export function assertDelegationPrincipal(
  context: EmployeeDelegationMutationContext,
  envelope: EmployeeDelegationEnvelope
): void {
  if (context.subprocessId !== null) {
    throw new EmployeeDelegationError(
      'DELEGATION_SUBPROCESS_PROHIBITED',
      'A subprocess can never delegate employee work.'
    )
  }
  if (
    context.principalType !== 'agent' ||
    context.tenantId !== envelope.tenantId ||
    context.actorEmployeeId !== envelope.identities.requesterEmployeeId
  ) {
    throw new EmployeeDelegationError(
      'DELEGATION_PRINCIPAL_MISMATCH',
      'The authoritative actor must be the same-tenant requester employee.'
    )
  }
}

export function assertActiveEligibility(
  snapshot: DelegationTeamEligibilitySnapshot | null,
  expected: { tenantId: string; employeeId: string },
  role: string,
  requirements: {
    canDelegateWork?: boolean
    canReceiveDelegatedWork?: boolean
    capacityAvailable?: boolean
    conflictFreeForReview?: boolean
  } = {}
): asserts snapshot is DelegationTeamEligibilitySnapshot {
  const valid =
    snapshot !== null &&
    snapshot.source === 'authoritative_team_registry' &&
    snapshot.tenantId === expected.tenantId &&
    snapshot.employeeId === expected.employeeId &&
    snapshot.agentStatus === 'active' &&
    snapshot.membershipEnabled &&
    (!requirements.canDelegateWork || snapshot.canDelegateWork) &&
    (!requirements.canReceiveDelegatedWork || snapshot.canReceiveDelegatedWork) &&
    (!requirements.capacityAvailable || snapshot.capacityAvailable) &&
    (!requirements.conflictFreeForReview || snapshot.conflictFreeForReview) &&
    snapshot.teamConfigId.length > 0 &&
    Number.isInteger(snapshot.teamConfigVersion) &&
    snapshot.teamConfigVersion > 0 &&
    snapshot.teamConfigHash.length > 0

  if (!valid) {
    throw new EmployeeDelegationError(
      'DELEGATION_EMPLOYEE_INELIGIBLE',
      `${role} must be eligible in the active authoritative same-tenant Team Registry.`
    )
  }
}

export function assertDelegationAuthorityNarrowing(input: {
  delegated: DelegationAuthority
  requester: DelegationAuthority
  responsible: DelegationAuthority
}): void {
  for (const [field, delegated, requester, responsible] of [
    [
      'mandateScopes',
      input.delegated.mandateScopes,
      input.requester.mandateScopes,
      input.responsible.mandateScopes,
    ],
    [
      'allowedTools',
      input.delegated.allowedTools,
      input.requester.allowedTools,
      input.responsible.allowedTools,
    ],
    [
      'dataScopes',
      input.delegated.dataScopes,
      input.requester.dataScopes,
      input.responsible.dataScopes,
    ],
    [
      'writeScopes',
      input.delegated.writeScopes,
      input.requester.writeScopes,
      input.responsible.writeScopes,
    ],
  ] as const) {
    assertUnique(delegated, `authority.${field}`)
    // PPW-101: mandate comparisons resolve historical tool names to canonical ones on BOTH sides,
    // so stored envelopes keep working and a legacy entry can never read as scope widening.
    const comparable =
      field === 'allowedTools'
        ? ([delegated, requester, responsible] as const).map((list) =>
            list.map((value) => normalizeLegacyToolName(String(value)))
          )
        : ([delegated, requester, responsible] as const)
    const [comparableDelegated, comparableRequester, comparableResponsible] = comparable
    if (
      !isSubset(comparableDelegated, comparableRequester) ||
      !isSubset(comparableDelegated, comparableResponsible)
    ) {
      throw new EmployeeDelegationError(
        'DELEGATION_SCOPE_WIDENING',
        `Delegated ${field} must be a subset of requester and responsible employee authority.`
      )
    }
  }

  const denied = new Set(
    input.delegated.deniedTools.map((tool) => normalizeLegacyToolName(String(tool)))
  )
  if (
    input.delegated.allowedTools.some((tool) => denied.has(normalizeLegacyToolName(String(tool))))
  ) {
    throw new EmployeeDelegationError(
      'DELEGATION_SCOPE_WIDENING',
      'A denied tool cannot remain in delegated allowed tools.'
    )
  }
  if (
    budgetKeys.some(
      (key) =>
        input.delegated.budget[key] > input.requester.budget[key] ||
        input.delegated.budget[key] > input.responsible.budget[key]
    )
  ) {
    throw new EmployeeDelegationError(
      'DELEGATION_BUDGET_EXCEEDED',
      'Delegated budget must not exceed requester or responsible employee authority.'
    )
  }
}

export function narrowDelegationBudget(input: {
  requested: DelegationBudget
  requesterCeiling: DelegationBudget
  responsibleCeiling: DelegationBudget
}): DelegationBudget {
  return Object.fromEntries(
    budgetKeys.map((key) => [
      key,
      Math.min(input.requested[key], input.requesterCeiling[key], input.responsibleCeiling[key]),
    ])
  ) as unknown as DelegationBudget
}

export function assertDelegationLineage(
  envelope: EmployeeDelegationEnvelope,
  maxDepth = DEFAULT_MAX_DELEGATION_DEPTH
): void {
  const effectiveMaxDepth = Math.max(0, Math.trunc(maxDepth))
  if (envelope.lineage.depth < 1 || envelope.lineage.depth > effectiveMaxDepth) {
    throw new EmployeeDelegationError(
      'DELEGATION_DEPTH_EXCEEDED',
      `Delegation depth exceeds the configured maximum of ${effectiveMaxDepth}.`
    )
  }
  const { responsibleEmployeeId } = envelope.identities
  const ancestors = envelope.lineage.ancestorResponsibleEmployeeIds
  if (new Set(ancestors).size !== ancestors.length || ancestors.includes(responsibleEmployeeId)) {
    throw new EmployeeDelegationError(
      'DELEGATION_CYCLE_DETECTED',
      'Responsible employee must not repeat an ancestor in the same delegation root.'
    )
  }
}
