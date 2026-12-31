import {
  ControlledWriteCanaryError,
  type ControlledWriteCanaryInput,
  type ControlledWriteCanaryMutationResult,
  type ControlledWriteCanaryPort,
  type ControlledWriteCanaryScope,
} from './ControlledWriteCanaryContracts'
import {
  assertControlledWriteCanaryLinkage,
  exactControlledWriteCanaryRecord,
} from './ControlledWriteCanaryEvidence'

export interface ControlledWriteCanaryCleanupState {
  currentDecisionId: string
  rolloutChanged: boolean
  externalRef: string | null
  created: ControlledWriteCanaryMutationResult | null
}

export interface ControlledWriteCanaryCleanupResult {
  currentDecisionId: string
  externalRef: string | null
  deleted: ControlledWriteCanaryMutationResult | null
}

export async function compensateControlledWriteCanary(
  port: ControlledWriteCanaryPort,
  input: ControlledWriteCanaryInput,
  scope: ControlledWriteCanaryScope,
  state: ControlledWriteCanaryCleanupState
): Promise<ControlledWriteCanaryCleanupResult> {
  let currentDecisionId = state.currentDecisionId
  let externalRef = state.externalRef
  if (state.rolloutChanged) {
    const restored = await port.transitionRollout({
      tenantId: input.tenantId,
      actorId: input.actorId,
      capabilityId: input.capabilityId,
      capabilityVersion: input.capabilityVersion,
      expectedDecisionId: currentDecisionId,
      toStage: scope.rollout.stage,
      emergencyDisabled: scope.rollout.emergency_disabled,
      scorecardId: scope.rollout.scorecard_id,
      runId: input.runId,
      phase: 'restore',
    })
    currentDecisionId = restored.decision_id
  }
  if (!externalRef) {
    const records = await port.readByRunId({
      tenantId: input.tenantId,
      connectionId: input.connectionId,
      resourceKey: input.resourceKey,
      runId: input.runId,
      targetExternalRef: state.created?.external_ref ?? null,
    })
    if (records.length > 0)
      externalRef = exactControlledWriteCanaryRecord(records, input.runId).external_ref
  }
  if (!externalRef) return { currentDecisionId, externalRef: null, deleted: null }

  const prepared = await port.prepareAndConfirmMutation({
    ...input,
    title: input.runId,
    expectedDecisionId: currentDecisionId,
    operation: 'delete',
    targetExternalRef: externalRef,
  })
  const deleted = await port.executeConfirmedMutation({
    tenantId: input.tenantId,
    actorId: input.actorId,
    activeHatId: input.activeHatId,
    proposalId: prepared.proposal_id,
    commandId: prepared.command_id,
  })
  if (deleted.status !== 'succeeded' || !deleted.provider_mutation_dispatched) {
    throw new ControlledWriteCanaryError(
      'CANARY_COMPENSATION_FAILED',
      'The standalone agenda event could not be deleted safely.'
    )
  }
  assertControlledWriteCanaryLinkage(
    await port.verifyLinkage({
      tenantId: input.tenantId,
      proposalId: deleted.proposal_id,
      commandId: deleted.command_id,
    })
  )
  const remaining = await port.readByRunId({
    tenantId: input.tenantId,
    connectionId: input.connectionId,
    resourceKey: input.resourceKey,
    runId: input.runId,
    targetExternalRef: externalRef,
  })
  if (remaining.some((record) => record.title === input.runId)) {
    throw new ControlledWriteCanaryError(
      'CANARY_DELETE_NOT_VERIFIED',
      'The standalone agenda event still exists after compensation.'
    )
  }
  return { currentDecisionId, externalRef, deleted }
}
