import {
  CONTROLLED_WRITE_CANARY_PREFIX,
  CONTROLLED_WRITE_CANARY_RESOURCE,
  ControlledWriteCanaryError,
  type ControlledWriteCanaryInput,
  type ControlledWriteCanaryLinkage,
  type ControlledWriteCanaryRecord,
  type ControlledWriteCanaryScope,
} from './ControlledWriteCanaryContracts'

export function assertControlledWriteCanaryInput(input: ControlledWriteCanaryInput): void {
  if (input.resourceKey !== CONTROLLED_WRITE_CANARY_RESOURCE) {
    throw new ControlledWriteCanaryError(
      'CANARY_RESOURCE_NOT_AGENDA',
      `The controlled-write canary is restricted to ${CONTROLLED_WRITE_CANARY_RESOURCE}.`
    )
  }
  if (!input.runId.startsWith(`${CONTROLLED_WRITE_CANARY_PREFIX}-`) || input.runId.length > 160) {
    throw new ControlledWriteCanaryError(
      'CANARY_RUN_ID_INVALID',
      `Canary run ids must start with ${CONTROLLED_WRITE_CANARY_PREFIX}- and be at most 160 characters.`
    )
  }
  const identifiers = {
    tenantId: input.tenantId,
    actorId: input.actorId,
    activeHatId: input.activeHatId,
    connectionId: input.connectionId,
    capabilityId: input.capabilityId,
    capabilityVersion: input.capabilityVersion,
    expectedDecisionId: input.expectedDecisionId,
    providerKey: input.providerKey,
  }
  for (const [field, value] of Object.entries(identifiers)) {
    if (!value.trim() || value.length > 200) {
      throw new ControlledWriteCanaryError(
        'CANARY_INPUT_INVALID',
        `${field} is required and bounded.`
      )
    }
  }
  const startsAt = Date.parse(input.startsAt)
  const endsAt = Date.parse(input.endsAt)
  if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt) || endsAt <= startsAt) {
    throw new ControlledWriteCanaryError(
      'CANARY_TIME_WINDOW_INVALID',
      'The standalone event requires an exact increasing ISO time window.'
    )
  }
  if (endsAt - startsAt > 30 * 60_000) {
    throw new ControlledWriteCanaryError(
      'CANARY_TIME_WINDOW_TOO_LARGE',
      'The standalone event duration is limited to 30 minutes.'
    )
  }
}

export function assertControlledWriteCanaryScope(
  input: ControlledWriteCanaryInput,
  scope: ControlledWriteCanaryScope
): void {
  const mismatched =
    scope.tenant_id !== input.tenantId ||
    scope.actor_id !== input.actorId ||
    scope.active_hat_id !== input.activeHatId ||
    scope.connection_id !== input.connectionId ||
    scope.provider_key !== input.providerKey ||
    scope.resource_key !== input.resourceKey ||
    scope.capability.id !== input.capabilityId ||
    scope.capability.version !== input.capabilityVersion ||
    scope.capability.risk !== 'governed_write' ||
    !scope.capability.operations.includes('create') ||
    !scope.capability.operations.includes('delete') ||
    scope.rollout.decision_id !== input.expectedDecisionId ||
    scope.rollout.emergency_disabled
  if (mismatched) {
    throw new ControlledWriteCanaryError(
      'CANARY_SCOPE_MISMATCH',
      'The exact explicit canary scope is not currently executable.'
    )
  }
}

export function exactControlledWriteCanaryRecord(
  records: ControlledWriteCanaryRecord[],
  runId: string
): ControlledWriteCanaryRecord {
  const matching = records.filter((record) => record.title === runId)
  const record = matching[0]
  if (matching.length !== 1 || !record) {
    throw new ControlledWriteCanaryError(
      'CANARY_RECONCILIATION_AMBIGUOUS',
      'The canary run id did not resolve to exactly one standalone agenda event.',
      { match_count: matching.length }
    )
  }
  return record
}

export function assertControlledWriteCanaryLinkage(linkage: ControlledWriteCanaryLinkage): void {
  if (!linkage.valid || !linkage.audit_id || !linkage.action_log_id) {
    throw new ControlledWriteCanaryError(
      'CANARY_AUDIT_LINKAGE_INVALID',
      'Proposal, command, write audit, and CoreEngine action log are not durably linked.'
    )
  }
}
