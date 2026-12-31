import type { StoredToolBrokerWriteBundle } from './ToolBrokerWriteArtifactStore'
import {
  ControlledWriteCanaryError,
  type ControlledWriteCanaryCommandIdentity,
  type ControlledWriteCanaryIdentity,
  type ControlledWriteCanaryPort,
  type ControlledWriteCanaryPreparedMutation,
  type ControlledWriteCanaryScope,
} from './ControlledWriteCanaryContracts'
import { readControlledWriteCanaryRecords } from './ControlledWriteCanaryProviderRead'
import type { ProductionControlledWriteCanaryDependencies } from './ProductionControlledWriteCanaryContracts'
import {
  controlledWriteCanaryCommandResult,
  controlledWriteCanaryRolloutState,
} from './ControlledWriteCanaryMutationProjection'

export type { ProductionControlledWriteCanaryDependencies } from './ProductionControlledWriteCanaryContracts'

export class ProductionControlledWriteCanaryPort implements ControlledWriteCanaryPort {
  constructor(private readonly dependencies: ProductionControlledWriteCanaryDependencies) {}

  async assertScope(input: ControlledWriteCanaryIdentity): Promise<ControlledWriteCanaryScope> {
    await this.dependencies.authorization.authorize({
      tenantId: input.tenantId,
      actorId: input.actorId,
      activeHatId: input.activeHatId,
    })
    const [connections, resources, graph, decision] = await Promise.all([
      this.dependencies.connector.listConnections(input.tenantId),
      this.dependencies.connector.listResources(input.tenantId, input.connectionId),
      this.dependencies.graph.getCurrentSnapshot(input.tenantId),
      this.dependencies.rollout.getCurrentAppliedDecision(
        input.tenantId,
        input.capabilityId,
        input.capabilityVersion
      ),
    ])
    const connection = connections.find((candidate) => candidate.id === input.connectionId)
    const resource = resources.find((candidate) => candidate.resource_key === input.resourceKey)
    const capability = graph.snapshot.capabilities.find(
      (candidate) =>
        candidate.available &&
        candidate.card.id === input.capabilityId &&
        candidate.card.version === input.capabilityVersion &&
        candidate.connection?.id === input.connectionId &&
        candidate.resource?.resource_key === input.resourceKey
    )
    if (!connection || !resource || !capability || !decision || !connection.write_access.enabled) {
      throw new ControlledWriteCanaryError(
        'CANARY_SCOPE_MISMATCH',
        'The explicit connection, resource, capability, rollout, or write authorization is unavailable.'
      )
    }
    if (
      capability.card.risk !== 'governed_write' ||
      !capability.card.operations.includes('create') ||
      !capability.card.operations.includes('delete') ||
      !capability.supported_operations?.includes('create') ||
      !capability.supported_operations.includes('delete')
    ) {
      throw new ControlledWriteCanaryError(
        'CANARY_SCOPE_MISMATCH',
        'The explicit capability does not declare governed create and delete operations.'
      )
    }
    if (connection.hat_ids.length > 0 && !connection.hat_ids.includes(input.activeHatId)) {
      throw new ControlledWriteCanaryError(
        'CANARY_SCOPE_MISMATCH',
        'The active hat is not assigned.'
      )
    }
    return {
      tenant_id: input.tenantId,
      actor_id: input.actorId,
      active_hat_id: input.activeHatId,
      connection_id: input.connectionId,
      provider_key: input.providerKey,
      resource_key: input.resourceKey,
      capability: {
        id: capability.card.id,
        version: capability.card.version,
        operations: capability.card.operations,
        risk: capability.card.risk,
      },
      rollout: controlledWriteCanaryRolloutState(decision),
    }
  }

  async prepareAndConfirmMutation(
    input: Parameters<ControlledWriteCanaryPort['prepareAndConfirmMutation']>[0]
  ): Promise<ControlledWriteCanaryPreparedMutation> {
    const create = input.operation === 'create'
    const resolved = await this.dependencies.resolver.resolve({
      tenantId: input.tenantId,
      connectionId: input.connectionId,
      resourceKey: input.resourceKey,
      operationRole: input.operation,
      capabilityId: input.capabilityId,
      capabilityVersion: input.capabilityVersion,
      intent: create
        ? `Create standalone agenda event ${input.runId}.`
        : `Delete standalone agenda event ${input.runId}.`,
      knownFields: create
        ? {
            title: input.title,
            label: input.title,
            subject: input.title,
            start_at: input.startsAt,
            end_at: input.endsAt,
            datep: Math.floor(Date.parse(input.startsAt) / 1_000),
            datef: Math.floor(Date.parse(input.endsAt) / 1_000),
          }
        : {},
      targetExternalId: input.targetExternalRef,
      origin: {
        source: 'ui',
        requestedByUserId: input.actorId,
        activeHatId: input.activeHatId,
        createdBy: { type: 'human', id: input.actorId },
        selectedRefs: [`canary:${input.runId}`],
        evidenceRefs: [],
      },
    })
    if (resolved.status !== 'awaiting_confirmation' || !resolved.proposal) {
      throw new ControlledWriteCanaryError(
        'CANARY_PREPARATION_FAILED',
        'Write proposal needs input.'
      )
    }
    const confirmed = await this.dependencies.proposals.confirm({
      tenantId: input.tenantId,
      proposalId: resolved.proposal.id,
      expectedProposalHash: resolved.proposal.proposal_hash,
      confirmedBy: { type: 'human', id: input.actorId },
    })
    if (!confirmed.command_id) {
      throw new ControlledWriteCanaryError('CANARY_CONFIRMATION_FAILED', 'No command was created.')
    }
    return { proposal_id: confirmed.proposal.id, command_id: confirmed.command_id }
  }

  async executeConfirmedMutation(input: ControlledWriteCanaryCommandIdentity) {
    const bundle = await this.requiredBundle(input.tenantId, input.proposalId, input.commandId)
    await this.executeCore(input, bundle)
    const finalized = await this.requiredBundle(input.tenantId, input.proposalId, input.commandId)
    const linkage = await this.verifyLinkage(input)
    return controlledWriteCanaryCommandResult(finalized, linkage.external_ref, false)
  }

  async retryExactCommand(input: ControlledWriteCanaryCommandIdentity) {
    const before = await this.requiredBundle(input.tenantId, input.proposalId, input.commandId)
    if (before.command?.status !== 'succeeded') {
      throw new ControlledWriteCanaryError(
        'CANARY_RETRY_INVALID',
        'Only succeeded commands replay.'
      )
    }
    await this.executeCore(input, before)
    const after = await this.requiredBundle(input.tenantId, input.proposalId, input.commandId)
    if (after.command?.action_log_id !== before.command.action_log_id) {
      throw new ControlledWriteCanaryError(
        'CANARY_RETRY_INVALID',
        'Exact replay changed action log.'
      )
    }
    const linkage = await this.verifyLinkage(input)
    return controlledWriteCanaryCommandResult(after, linkage.external_ref, true)
  }

  verifyLinkage(input: { tenantId: string; proposalId: string; commandId: string }) {
    return this.dependencies.audit.verify(input)
  }

  readByRunId(input: Parameters<ControlledWriteCanaryPort['readByRunId']>[0]) {
    return readControlledWriteCanaryRecords(this.dependencies.connector, input)
  }

  async transitionRollout(input: Parameters<ControlledWriteCanaryPort['transitionRollout']>[0]) {
    const result = await this.dependencies.rollout.requestDecision({
      tenantId: input.tenantId,
      capabilityId: input.capabilityId,
      capabilityVersion: input.capabilityVersion,
      idempotencyKey: `controlled-write-canary:${input.runId}:${input.phase}`,
      toStage: input.toStage,
      reason: `Controlled-write canary ${input.phase} for ${input.runId}.`,
      decidedBy: input.actorId,
      scorecardId: input.scorecardId,
      emergencyDisabled: input.emergencyDisabled,
      expectedDecisionId: input.expectedDecisionId,
    })
    return controlledWriteCanaryRolloutState(result.decision)
  }

  private async requiredBundle(tenantId: string, proposalId: string, commandId: string) {
    const bundle = await this.dependencies.artifacts.get(tenantId, proposalId)
    if (!bundle || bundle.command?.id !== commandId) {
      throw new ControlledWriteCanaryError('CANARY_COMMAND_MISSING', 'Exact command is missing.')
    }
    return bundle
  }

  private executeCore(
    input: ControlledWriteCanaryCommandIdentity,
    bundle: StoredToolBrokerWriteBundle
  ) {
    return this.dependencies.core.execute(
      {
        source: 'ui',
        lane: 'execution',
        tenant_id: input.tenantId,
        principal_type: 'human',
        principal_id: input.actorId,
        active_hat_id: input.activeHatId,
        idempotency_key: `tool-broker-write:${input.proposalId}:${input.commandId}`,
        raw_intent: {
          intent: 'proposals.execute',
          payload: {
            proposal_id: input.proposalId,
            execution_kind: 'tool_broker_controlled_write',
            expected_proposal_hash: bundle.proposal.proposal_hash,
            expected_command_id: input.commandId,
          },
        },
      },
      { authenticatedTenantId: input.tenantId }
    )
  }
}
