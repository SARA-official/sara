import type { UconnectorWriteOperationRole } from '../../services/uconnector/types'
import type { ConnectorContext } from '../../connectors/contracts'
import { UniversalConnectorService } from '../../services/uconnector/UniversalConnectorService'
import { CapabilityGraphSnapshotService } from '../capabilities/CapabilityGraphSnapshotService'
import {
  ToolBrokerWriteArtifactStore,
  type ToolBrokerWriteArtifactRepository,
} from './ToolBrokerWriteArtifactStore'
import { ToolBrokerWriteError } from './errors'
import {
  buildToolBrokerWriteCompensation,
  hashToolBrokerWriteValue,
  type ToolBrokerWriteActor,
} from './contracts'
import { ToolBrokerWriteProposalService } from './ToolBrokerWriteProposalService'
import {
  boundedPreviewValue,
  publicPreparation,
  sameCapabilityPreference,
  selectWriteCapabilities,
  sensitiveInputPaths,
  type ToolBrokerWriteCapabilityGraphPort,
  type ToolBrokerWriteConnectorPort,
} from './ToolBrokerUconnectorWriteResolutionSupport'

export type {
  ToolBrokerWriteCapabilityGraphPort,
  ToolBrokerWriteConnectorPort,
} from './ToolBrokerUconnectorWriteResolutionSupport'

export interface ToolBrokerUconnectorWriteOrigin {
  source: 'chat' | 'agent' | 'automation' | 'ui'
  requestedByUserId: string
  activeHatId: string
  createdBy: ToolBrokerWriteActor
  agentSessionId?: string | null
  agentSessionRunId?: string | null
  threadId?: string | null
  userMessageId?: string | null
  brokerRunId?: string | null
  toolSessionId?: string | null
  traceId?: string | null
  selectedRefs?: string[]
  evidenceRefs?: string[]
}

export interface ResolveToolBrokerUconnectorWriteInput {
  tenantId: string
  connectionId: string
  /** Required for generic connector writes; server-authenticated, never reconstructed from payload. */
  connectorContext?: ConnectorContext
  /** Exact tenant-scoped technical row paired with connectionId for generic writes. */
  legacyConnectionId?: string
  resourceKey: string
  operationRole: UconnectorWriteOperationRole
  capabilityId: string
  capabilityVersion: string
  intent: string
  knownFields: Record<string, unknown>
  recordId?: string | null
  targetExternalId?: string | null
  /** Server-provided reference to the successful proposal whose prior state should be restored. */
  restoreProposalId?: string
  origin: ToolBrokerUconnectorWriteOrigin
}

type DealStatus = 'open' | 'won' | 'lost'

function isDealStatus(value: unknown): value is DealStatus {
  return value === 'open' || value === 'won' || value === 'lost'
}

interface ConnectorDealRestoreSource {
  proposalId: string
  externalId: string
  appliedStatus: DealStatus
  previousStatus: DealStatus
}

export class ToolBrokerUconnectorWriteResolutionService {
  constructor(
    private readonly graph: ToolBrokerWriteCapabilityGraphPort = new CapabilityGraphSnapshotService() as ToolBrokerWriteCapabilityGraphPort,
    private readonly connector: ToolBrokerWriteConnectorPort = new UniversalConnectorService() as ToolBrokerWriteConnectorPort,
    private readonly proposals: Pick<
      ToolBrokerWriteProposalService,
      'createResolvedProposal'
    > = new ToolBrokerWriteProposalService(),
    private readonly artifacts?: Pick<ToolBrokerWriteArtifactRepository, 'get'>
  ) {}

  private async resolveRestoreSource(
    input: ResolveToolBrokerUconnectorWriteInput
  ): Promise<ConnectorDealRestoreSource> {
    const proposalId = input.restoreProposalId
    if (!proposalId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(proposalId)) {
      throw new ToolBrokerWriteError(
        'WRITE_RESTORE_PROPOSAL_UNAVAILABLE',
        'A successful owned connector Deal proposal is required for restoration.'
      )
    }
    // Read this source artifact once. It is an input to a new proposal, never a recursion path.
    const source = await (this.artifacts ?? new ToolBrokerWriteArtifactStore()).get(input.tenantId, proposalId)
    const unavailable = () => new ToolBrokerWriteError(
      'WRITE_RESTORE_PROPOSAL_UNAVAILABLE',
      'A successful owned connector Deal proposal is required for restoration.'
    )
    if (!source || source.proposal.tenant_id !== input.tenantId ||
        source.proposal.id !== proposalId ||
        source.command?.tenant_id !== input.tenantId ||
        source.command?.proposal_id !== proposalId ||
        source.proposal.status !== 'succeeded' || source.command?.status !== 'succeeded') {
      throw unavailable()
    }
    const mechanics = source.mechanics
    const origin = source.proposal.origin
    const compensation = source.proposal.preconditions.compensation
    const compensationRecord = compensation !== null && typeof compensation === 'object' && !Array.isArray(compensation)
      ? compensation as Record<string, unknown>
      : null
    const previousValues = compensationRecord?.previous_values
    const previousStatus = previousValues !== null && typeof previousValues === 'object' && !Array.isArray(previousValues)
      ? (previousValues as Record<string, unknown>).status
      : null
    const sourceParameters = source.proposal.parameters ?? {}
    const sourceKnownFields = sourceParameters.known_fields
    const sourceStatus = sourceKnownFields !== null && typeof sourceKnownFields === 'object' && !Array.isArray(sourceKnownFields)
      ? (sourceKnownFields as Record<string, unknown>).status
      : null
    if (
      mechanics.kind !== 'connector_binding' ||
      !mechanics.preimage ||
      source.proposal.target.provider_key !== 'pipedrive' ||
      source.proposal.capability.id !== 'crm.deal.update' ||
      source.proposal.capability.version !== '1.0.0' ||
      source.proposal.target.action_key !== 'deal.update' ||
      !['deal', 'deals'].includes(source.proposal.target.resource_key) ||
      sourceParameters.operation_role !== 'update' ||
      !isDealStatus(sourceStatus) ||
      !isDealStatus(mechanics.parameters.status) ||
      sourceStatus !== mechanics.parameters.status ||
      sourceParameters.target_ref !== mechanics.external_target.external_id ||
      source.proposal.target.connection_id !== input.connectionId ||
      mechanics.connection_id !== input.connectionId ||
      mechanics.legacy_connection_id !== input.legacyConnectionId ||
      source.proposal.capability.id !== input.capabilityId ||
      source.proposal.capability.version !== input.capabilityVersion ||
      source.proposal.target.resource_key !== input.resourceKey ||
      origin.requested_by_user_id !== input.origin.requestedByUserId ||
      origin.active_hat_id !== input.origin.activeHatId ||
      source.proposal.confirmed_by?.type !== 'human' ||
      source.proposal.confirmed_by.id !== input.origin.requestedByUserId ||
      compensationRecord?.strategy !== 'restore_previous_state' ||
      !isDealStatus(previousStatus) ||
      previousStatus !== mechanics.preimage.values.status ||
      compensationRecord.remote_preimage_hash !== mechanics.preimage.remote_hash
    ) {
      throw unavailable()
    }
    return {
      proposalId: source.proposal.id,
      externalId: mechanics.external_target.external_id,
      appliedStatus: mechanics.parameters.status,
      previousStatus,
    }
  }

  async resolve(input: ResolveToolBrokerUconnectorWriteInput) {
    const intent = input.intent.trim()
    if (!intent) {
      throw new ToolBrokerWriteError(
        'WRITE_INTENT_REQUIRED',
        'A semantic write intent is required.'
      )
    }
    const restoreRequested = input.restoreProposalId !== undefined
    const restoration = restoreRequested
      ? await this.resolveRestoreSource(input)
      : null
    if (restoreRequested && (
      input.knownFields == null || Object.keys(input.knownFields).length !== 0 ||
      input.recordId != null || input.targetExternalId != null
    )) {
      throw new ToolBrokerWriteError(
        'WRITE_RESTORE_PROPOSAL_UNAVAILABLE',
        'A restoration proposal must derive its target and prior value from the stored proposal.'
      )
    }
    const knownFields = restoration
      ? { status: restoration.previousStatus }
      : input.knownFields
    const targetExternalId = restoration?.externalId ?? input.targetExternalId
    const recordId = restoration ? null : input.recordId
    if (input.operationRole === 'delete' && !input.recordId && !input.targetExternalId) {
      throw new ToolBrokerWriteError(
        'WRITE_TARGET_REQUIRED',
        'Deletion requires an exact uConnector record id or external target id.'
      )
    }
    const rejectedSensitiveFields = sensitiveInputPaths(knownFields)
    if (rejectedSensitiveFields.length > 0) {
      throw new ToolBrokerWriteError(
        'WRITE_SENSITIVE_INPUT_UNSUPPORTED',
        'Credential-shaped fields cannot be stored in a controlled-write proposal.',
        { fields: rejectedSensitiveFields.slice(0, 20) }
      )
    }
    const isConnectorDealUpdate =
      input.capabilityId === 'crm.deal.update' &&
      input.capabilityVersion === '1.0.0' &&
      input.operationRole === 'update' &&
      (input.resourceKey === 'deal' || input.resourceKey === 'deals')
    if (restoreRequested && !isConnectorDealUpdate) {
      throw new ToolBrokerWriteError(
        'WRITE_RESTORE_PROPOSAL_UNAVAILABLE',
        'Only a stored Pipedrive Deal status proposal can be restored.'
      )
    }
    const externalId = targetExternalId?.trim() ?? ''
    if (isConnectorDealUpdate) {
      if (
        recordId ||
        !externalId ||
        externalId.length > 500 ||
        externalId === '.' ||
        externalId === '..' ||
        /[\\/?#\u0000-\u001f\u007f]/.test(externalId)
      ) {
        throw new ToolBrokerWriteError(
          'WRITE_TARGET_REQUIRED',
          'The connector Deal update requires one exact external target id.'
        )
      }
      const context = input.connectorContext
      const contextUserId = context?.principal.kind === 'human'
        ? context.principal.id
        : context?.principal.on_behalf_of_user_id ?? null
      if (
        !context ||
        context.tenant_id !== input.tenantId ||
        !input.legacyConnectionId || !input.origin.agentSessionId ||
        contextUserId !== input.origin.requestedByUserId ||
        context.principal.kind !== input.origin.createdBy.type ||
        context.principal.id !== input.origin.createdBy.id ||
        context.hat_id !== input.origin.activeHatId ||
        (input.origin.traceId !== undefined && input.origin.traceId !== null &&
          input.origin.traceId !== context.trace_id) ||
        context.server_run_lineage_id !== (input.origin.agentSessionRunId ?? null)
      ) {
        throw new ToolBrokerWriteError(
          'WRITE_AUTHORITY_CONTEXT_INVALID',
          'The authenticated connector write context does not match its proposal origin.'
        )
      }
      if (
        Object.keys(knownFields).length !== 1 ||
        !['open', 'won', 'lost'].includes(String(knownFields.status))
      ) {
        throw new ToolBrokerWriteError(
          'WRITE_INPUT_UNSUPPORTED',
          'The connector Deal update accepts only one supported status value.'
        )
      }
    }
    const graph = await this.graph.getCurrentSnapshot(input.tenantId)
    const capabilities = selectWriteCapabilities(graph.snapshot.capabilities, {
      connectionId: input.connectionId,
      resourceKey: input.resourceKey,
      capabilityId: input.capabilityId,
      capabilityVersion: input.capabilityVersion,
      operationRole: input.operationRole,
    })
    const [capability, alternate] = capabilities
    if (!capability) {
      throw new ToolBrokerWriteError(
        'WRITE_CAPABILITY_UNAVAILABLE',
        'No available semantic capability matches this connection and resource.'
      )
    }
    if (alternate && sameCapabilityPreference(capability, alternate)) {
      throw new ToolBrokerWriteError(
        'WRITE_CAPABILITY_AMBIGUOUS',
        'More than one governed semantic capability matches this external resource.',
        { capability_ids: capabilities.map((candidate) => candidate.card.id).sort() }
      )
    }
    if (isConnectorDealUpdate) {
      const context = input.connectorContext!
      const status = knownFields.status as DealStatus
      const prepared = await this.connector.prepareConnectorDealStatusUpdate({
        context,
        connectionId: input.connectionId,
        legacyConnectionId: input.legacyConnectionId!,
        sessionId: input.origin.agentSessionId!,
        externalId,
        status,
      })
      const mechanics = prepared.binding
      if (
        mechanics.connection_id !== input.connectionId ||
        mechanics.legacy_connection_id !== input.legacyConnectionId ||
        mechanics.capability.id !== capability.card.id ||
        mechanics.capability.version !== capability.card.version ||
        mechanics.external_target.external_id !== externalId ||
        mechanics.parameters.status !== status
      ) {
        throw new ToolBrokerWriteError(
          'WRITE_MECHANICS_MISMATCH',
          'The prepared connector update does not match the exact selected capability and target.'
        )
      }
      if (!mechanics.preimage) {
        throw new ToolBrokerWriteError(
          'WRITE_PREIMAGE_REQUIRED',
          'The connector Deal status must be read and hashed before a proposal can be created.'
        )
      }
      if (restoration && mechanics.preimage.values.status !== restoration.appliedStatus) {
        throw new ToolBrokerWriteError(
          'WRITE_REVALIDATION_FAILED',
          'The Deal status changed after the original proposal succeeded; restoration was not proposed.',
          { issues: [{ code: 'TARGET_RECORD_CHANGED', field: 'target_record', message: 'The current status no longer matches the successful source proposal.' }] }
        )
      }
      const origin = {
        source: input.origin.source,
        requested_by_user_id: input.origin.requestedByUserId,
        active_hat_id: input.origin.activeHatId,
        agent_session_id: input.origin.agentSessionId ?? null,
        agent_session_run_id: input.origin.agentSessionRunId ?? null,
        thread_id: input.origin.threadId ?? null,
        user_message_id: input.origin.userMessageId ?? null,
        broker_run_id: input.origin.brokerRunId ?? null,
        tool_session_id: input.origin.toolSessionId ?? null,
        trace_id: input.origin.traceId ?? context.trace_id,
        intent_text: intent,
        selected_refs: input.origin.selectedRefs ?? [],
        evidence_refs: input.origin.evidenceRefs ?? [],
      }
      const semanticFingerprint = hashToolBrokerWriteValue({
        capability: { id: capability.card.id, version: capability.card.version },
        target: {
          connection_id: input.connectionId,
          resource_key: input.resourceKey,
          operation_role: 'update',
          record_id: null,
          target_external_id: mechanics.external_target.external_id,
        },
        known_fields: { status },
        origin: {
          source: origin.source,
          requested_by_user_id: origin.requested_by_user_id,
          active_hat_id: origin.active_hat_id,
          thread_id: origin.thread_id,
          user_message_id: origin.user_message_id,
        },
        preimage: mechanics.preimage,
        ...(restoration ? { compensates_proposal_id: restoration.proposalId } : {}),
      })
      const affectedRefs = Array.from(new Set([
        ...(input.origin.selectedRefs ?? []),
        `external:deal:${mechanics.external_target.external_id}`,
      ]))
      if (affectedRefs.length > 50) {
        throw new ToolBrokerWriteError(
          'WRITE_INPUT_UNSUPPORTED',
          'The connector write preview has more affected references than can be stored completely.'
        )
      }
      const created = await this.proposals.createResolvedProposal({
        semantic: {
          tenant_id: input.tenantId,
          created_by: input.origin.createdBy,
          origin,
          capability: {
            id: capability.card.id,
            version: capability.card.version,
            graph_snapshot_id: graph.reference.id,
            graph_hash: graph.reference.graph_hash,
          },
          target: {
            provider_key: capability.card.provider,
            connection_id: input.connectionId,
            resource_key: input.resourceKey,
            action_key: 'deal.update',
          },
          risk: 'external',
          parameters: {
            intent,
            operation_role: 'update',
            known_fields: { status },
            target_ref: mechanics.external_target.external_id,
            ...(restoration ? { compensates_proposal_id: restoration.proposalId } : {}),
          },
          preconditions: {
            expected_decision_id: capability.rollout.decision_id,
            expected_write_authorization_revision: mechanics.write_authorization_revision,
            compensation: buildToolBrokerWriteCompensation('deal.update', {
              status: mechanics.preimage.values.status,
              remote_hash: mechanics.preimage.remote_hash,
            }),
            target_ref: mechanics.external_target.external_id,
            ...(restoration ? { compensates_proposal_id: restoration.proposalId } : {}),
          },
          preview: {
            summary: prepared.preview.summary,
            changes: [{ field: 'status', before: mechanics.preimage.values.status, after: status }],
            warnings: prepared.preview.warnings,
            affected_refs: affectedRefs,
          },
          idempotency_key: `controlled-write:${semanticFingerprint}`,
          expires_in_seconds: 5 * 60,
        },
        mechanics,
      })
      return {
        status: 'awaiting_confirmation' as const,
        proposal: created.proposal,
        command_id: created.command_id,
        preparation: {
          operation_role: 'update' as const,
          can_prepare: true,
          missing_fields: [],
          field_evidence: [],
          warnings: prepared.preview.warnings,
        },
        external_write_executed: false,
      }
    }
    const prepared = await this.connector.proposeWritePayload(
      input.tenantId,
      input.connectionId,
      input.resourceKey,
      {
        operation_role: input.operationRole,
        intent,
        record_id: recordId ?? null,
        target_external_id: targetExternalId ?? null,
        known_fields: knownFields,
      }
    )
    const publicPreview = publicPreparation(prepared)
    if (!prepared.can_preview) {
      return {
        status: 'needs_input' as const,
        proposal: null,
        preparation: publicPreview,
        external_write_executed: false,
      }
    }

    const mechanics = await this.connector.resolveGovernedWriteMechanics(
      input.tenantId,
      input.connectionId,
      input.resourceKey,
      {
        operation_role: input.operationRole,
        record_id: input.recordId ?? null,
        target_external_id: input.targetExternalId ?? null,
        payload_json: prepared.payload_json,
      }
    )
    const origin = {
      source: input.origin.source,
      requested_by_user_id: input.origin.requestedByUserId,
      active_hat_id: input.origin.activeHatId,
      agent_session_id: input.origin.agentSessionId ?? null,
      agent_session_run_id: input.origin.agentSessionRunId ?? null,
      thread_id: input.origin.threadId ?? null,
      user_message_id: input.origin.userMessageId ?? null,
      broker_run_id: input.origin.brokerRunId ?? null,
      tool_session_id: input.origin.toolSessionId ?? null,
      trace_id: input.origin.traceId ?? null,
      intent_text: intent,
      selected_refs: input.origin.selectedRefs ?? [],
      evidence_refs: input.origin.evidenceRefs ?? [],
    }
    const semanticFingerprint = hashToolBrokerWriteValue({
      capability: { id: capability.card.id, version: capability.card.version },
      target: {
        connection_id: input.connectionId,
        resource_key: input.resourceKey,
        operation_role: input.operationRole,
        record_id: input.recordId ?? null,
        target_external_id: input.targetExternalId ?? null,
      },
      known_fields: input.knownFields,
      origin: {
        source: origin.source,
        requested_by_user_id: origin.requested_by_user_id,
        active_hat_id: origin.active_hat_id,
        thread_id: origin.thread_id,
        user_message_id: origin.user_message_id,
      },
    })
    const created = await this.proposals.createResolvedProposal({
      semantic: {
        tenant_id: input.tenantId,
        created_by: input.origin.createdBy,
        origin,
        capability: {
          id: capability.card.id,
          version: capability.card.version,
          graph_snapshot_id: graph.reference.id,
          graph_hash: graph.reference.graph_hash,
        },
        target: {
          provider_key: capability.card.provider,
          connection_id: input.connectionId,
          resource_key: input.resourceKey,
          action_key: `${input.resourceKey}.${input.operationRole}`,
        },
        risk: input.operationRole === 'delete' ? 'destructive' : 'external',
        parameters: {
          intent,
          operation_role: input.operationRole,
          known_fields: input.knownFields,
          target_ref: input.recordId ?? input.targetExternalId ?? null,
        },
        preconditions: {
          expected_decision_id: capability.rollout.decision_id,
          expected_write_authorization_revision: mechanics.write_authorization_revision,
          compensation: buildToolBrokerWriteCompensation(mechanics.operation_role),
          target_ref: input.recordId ?? input.targetExternalId ?? null,
        },
        preview: {
          summary: intent,
          changes: Object.entries(input.knownFields)
            .sort(([left], [right]) => left.localeCompare(right))
            .slice(0, 50)
            .map(([field, value]) => ({ field, after: boundedPreviewValue(value, field) })),
          warnings: prepared.risk.reasons.slice(0, 20),
          affected_refs: Array.from(
            new Set([
              ...(input.origin.selectedRefs ?? []),
              ...(input.recordId ? [`uconnector_record:${input.recordId}`] : []),
              ...(input.targetExternalId
                ? [`external:${input.resourceKey}:${input.targetExternalId}`]
                : []),
            ])
          ).slice(0, 50),
        },
        idempotency_key: `controlled-write:${semanticFingerprint}`,
        expires_in_seconds: 5 * 60,
      },
      mechanics,
    })

    return {
      status: 'awaiting_confirmation' as const,
      proposal: created.proposal,
      command_id: created.command_id,
      preparation: publicPreview,
      external_write_executed: false,
    }
  }
}
