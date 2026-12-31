import { compensateControlledWriteCanary } from './ControlledWriteCanaryCompensation'
import {
  ControlledWriteCanaryError,
  type ControlledWriteCanaryCommandIdentity,
  type ControlledWriteCanaryInput,
  type ControlledWriteCanaryMutationResult,
  type ControlledWriteCanaryPlan,
  type ControlledWriteCanaryPort,
  type ControlledWriteCanaryScope,
} from './ControlledWriteCanaryContracts'
import {
  assertControlledWriteCanaryLinkage,
  assertControlledWriteCanaryScope,
  exactControlledWriteCanaryRecord,
} from './ControlledWriteCanaryEvidence'

function commandIdentity(
  input: ControlledWriteCanaryInput,
  proposalId: string,
  commandId: string
): ControlledWriteCanaryCommandIdentity {
  return {
    tenantId: input.tenantId,
    actorId: input.actorId,
    activeHatId: input.activeHatId,
    proposalId,
    commandId,
  }
}

async function assertMutationLinkage(
  port: ControlledWriteCanaryPort,
  input: ControlledWriteCanaryInput,
  result: ControlledWriteCanaryMutationResult
): Promise<void> {
  assertControlledWriteCanaryLinkage(
    await port.verifyLinkage({
      tenantId: input.tenantId,
      proposalId: result.proposal_id,
      commandId: result.command_id,
    })
  )
}

async function createAndVerify(
  port: ControlledWriteCanaryPort,
  input: ControlledWriteCanaryInput,
  decisionId: string
): Promise<{ created: ControlledWriteCanaryMutationResult; externalRef: string }> {
  const prepared = await port.prepareAndConfirmMutation({
    ...input,
    title: input.runId,
    expectedDecisionId: decisionId,
    operation: 'create',
    targetExternalRef: null,
  })
  const created = await port.executeConfirmedMutation(
    commandIdentity(input, prepared.proposal_id, prepared.command_id)
  )
  if (created.status !== 'succeeded' || !created.provider_mutation_dispatched) {
    throw new ControlledWriteCanaryError(
      created.status === 'ambiguous' ? 'CANARY_CREATE_AMBIGUOUS' : 'CANARY_CREATE_FAILED',
      'Canary create did not produce one confirmed provider mutation.'
    )
  }
  await assertMutationLinkage(port, input, created)
  const record = exactControlledWriteCanaryRecord(
    await port.readByRunId({
      tenantId: input.tenantId,
      connectionId: input.connectionId,
      resourceKey: input.resourceKey,
      runId: input.runId,
      targetExternalRef: created.external_ref,
    }),
    input.runId
  )
  if (created.external_ref !== record.external_ref) {
    throw new ControlledWriteCanaryError(
      'CANARY_CREATE_READ_MISMATCH',
      'Created and read agenda event identities differ.'
    )
  }
  return { created, externalRef: record.external_ref }
}

async function assertIdempotentRetry(
  port: ControlledWriteCanaryPort,
  input: ControlledWriteCanaryInput,
  created: ControlledWriteCanaryMutationResult,
  externalRef: string
): Promise<void> {
  const retried = await port.retryExactCommand(
    commandIdentity(input, created.proposal_id, created.command_id)
  )
  const invalid =
    retried.status !== 'succeeded' ||
    !retried.replayed ||
    retried.provider_mutation_dispatched ||
    retried.external_ref !== externalRef
  if (invalid) {
    throw new ControlledWriteCanaryError(
      'CANARY_RETRY_NOT_IDEMPOTENT',
      'Exact retry did not replay the completed command without provider mutation.'
    )
  }
  await assertMutationLinkage(port, input, retried)
}

async function proveEmergencyDisable(
  port: ControlledWriteCanaryPort,
  input: ControlledWriteCanaryInput,
  externalRef: string,
  state: { currentDecisionId: string; rolloutChanged: boolean }
): Promise<void> {
  const probe = await port.prepareAndConfirmMutation({
    ...input,
    title: input.runId,
    expectedDecisionId: state.currentDecisionId,
    operation: 'delete',
    targetExternalRef: externalRef,
  })
  const disabled = await port.transitionRollout({
    tenantId: input.tenantId,
    actorId: input.actorId,
    capabilityId: input.capabilityId,
    capabilityVersion: input.capabilityVersion,
    expectedDecisionId: state.currentDecisionId,
    toStage: 'disabled',
    emergencyDisabled: true,
    scorecardId: null,
    runId: input.runId,
    phase: 'disable',
  })
  state.currentDecisionId = disabled.decision_id
  state.rolloutChanged = true
  if (!disabled.emergency_disabled) {
    throw new ControlledWriteCanaryError('CANARY_DISABLE_FAILED', 'Emergency disable failed.')
  }
  const blocked = await port.executeConfirmedMutation(
    commandIdentity(input, probe.proposal_id, probe.command_id)
  )
  if (blocked.status !== 'failed' || blocked.provider_mutation_dispatched) {
    throw new ControlledWriteCanaryError(
      'CANARY_DISABLE_DID_NOT_BLOCK',
      'Emergency disable did not block the confirmed command before provider dispatch.'
    )
  }
  exactControlledWriteCanaryRecord(
    await port.readByRunId({
      tenantId: input.tenantId,
      connectionId: input.connectionId,
      resourceKey: input.resourceKey,
      runId: input.runId,
      targetExternalRef: externalRef,
    }),
    input.runId
  )
}

export async function executeControlledWriteCanary(
  port: ControlledWriteCanaryPort,
  input: ControlledWriteCanaryInput,
  plan: ControlledWriteCanaryPlan
) {
  const scope: ControlledWriteCanaryScope = await port.assertScope(input)
  assertControlledWriteCanaryScope(input, scope)
  const rolloutState = {
    currentDecisionId: scope.rollout.decision_id,
    rolloutChanged: false,
  }
  let externalRef: string | null = null
  let created: ControlledWriteCanaryMutationResult | null = null
  let failure: unknown = null

  try {
    const result = await createAndVerify(port, input, rolloutState.currentDecisionId)
    created = result.created
    externalRef = result.externalRef
    await assertIdempotentRetry(port, input, created, externalRef)
    await proveEmergencyDisable(port, input, externalRef, rolloutState)
  } catch (error) {
    failure = error
  }

  let cleanup
  try {
    cleanup = await compensateControlledWriteCanary(port, input, scope, {
      currentDecisionId: rolloutState.currentDecisionId,
      rolloutChanged: rolloutState.rolloutChanged,
      externalRef,
      created,
    })
  } catch (cleanupError) {
    throw new ControlledWriteCanaryError(
      'CANARY_CLEANUP_FAILED',
      'Canary cleanup did not restore rollout state and remove the standalone event.',
      {
        original_error: failure instanceof Error ? failure.message : String(failure ?? ''),
        cleanup_error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
      }
    )
  }
  if (failure) throw failure
  if (!created || !cleanup.deleted || !cleanup.externalRef) {
    throw new ControlledWriteCanaryError(
      'CANARY_RESULT_INCOMPLETE',
      'The canary completed without a durable create and compensating delete result.'
    )
  }
  return {
    ...plan,
    mode: 'execute' as const,
    live_provider_mutation_executed: true,
    connection_id: input.connectionId,
    actor_id: input.actorId,
    created_proposal_id: created.proposal_id,
    deleted_proposal_id: cleanup.deleted.proposal_id,
    external_ref: cleanup.externalRef,
    final_decision_id: cleanup.currentDecisionId,
  }
}
