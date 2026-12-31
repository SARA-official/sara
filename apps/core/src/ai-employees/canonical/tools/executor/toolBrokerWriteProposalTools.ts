import { UniversalConnectorService } from '../../../../services/uconnector/UniversalConnectorService'
import type {
  UconnectorConnection,
  UconnectorResource,
  UconnectorResourceOperation,
} from '../../../../services/uconnector/types'
import { CapabilityGraphSnapshotService } from '../../../../toolbroker/capabilities/CapabilityGraphSnapshotService'
import { ToolBrokerUconnectorWriteResolutionService } from '../../../../toolbroker/writes/ToolBrokerUconnectorWriteResolutionService'
import { ToolBrokerWriteArtifactStore } from '../../../../toolbroker/writes/ToolBrokerWriteArtifactStore'
import { ToolBrokerWriteProposalService } from '../../../../toolbroker/writes/ToolBrokerWriteProposalService'
import { GOVERNED_UCONNECTOR_WRITE_CAPABILITY_ID, GOVERNED_UCONNECTOR_WRITE_CAPABILITY_VERSION, pipedriveDealStatusUpdateOperation } from '../../../../toolbroker/capabilities/GovernedWriteCapabilityCard'
import { ToolBrokerWriteError } from '../../../../toolbroker/writes/errors'
import {
  formatStructuredError,
  formatStructuredErrorWithDerivedRecovery,
  resultPayloadString,
  validationError,
} from './errors'
import type { CanonicalAgentExecutorContext, Db } from './shared'

interface ProposalToolPayload {
  intent: string
  connection: {
    connection_id?: string
    connection_name?: string
  }
  resource: {
    resource_key?: string
    resource_name?: string
  }
  operation: {
    role: 'create' | 'update' | 'comment' | 'delete'
    action?: string
  }
  known_fields?: Record<string, unknown>
  target?: {
    record_id?: string
    external_id?: string
    record_ref?: string
  }
  evidence_refs?: string[]
}

interface ProposalResolutionPort {
  resolve(input: Parameters<ToolBrokerUconnectorWriteResolutionService['resolve']>[0]): Promise<any>
}

interface ProposalConnectorPort {
  listConnections(tenantId: string): Promise<UconnectorConnection[]>
  listResources(tenantId: string, connectionId: string): Promise<UconnectorResource[]>
}

export interface ToolBrokerWriteProposalExecutorDependencies {
  connector?: ProposalConnectorPort
  resolver?: ProposalResolutionPort
}

function normalizeSelector(value: string): string {
  return value.trim().toLocaleLowerCase('en-US').replace(/\s+/g, ' ')
}

function selectionError(input: {
  code: 'NOT_FOUND' | 'AMBIGUOUS_MATCH'
  message: string
  selector: string
  candidates: Array<{ id: string; name: string }>
}): string {
  return formatStructuredError({
    error_code: input.code,
    message: input.message,
    detected: {
      selector: input.selector,
      candidates: input.candidates.slice(0, 20),
    },
    runtime_retryable: false,
    planner_retryable: true,
  })
}

async function resolveConnection(
  connector: ProposalConnectorPort,
  tenantId: string,
  selector: ProposalToolPayload['connection']
): Promise<UconnectorConnection | string> {
  const connections = await connector.listConnections(tenantId)
  const candidates = connections.map((connection) => ({
    id: connection.id,
    name: connection.display_name,
  }))

  if (selector.connection_id) {
    return (
      connections.find((connection) => connection.id === selector.connection_id) ??
      selectionError({
        code: 'NOT_FOUND',
        message: 'The selected uConnector connection is not available for this tenant.',
        selector: selector.connection_id,
        candidates,
      })
    )
  }

  const requested = normalizeSelector(selector.connection_name ?? '')
  const matches = connections.filter(
    (connection) => normalizeSelector(connection.display_name) === requested
  )
  if (matches.length === 1) return matches[0]!
  return selectionError({
    code: matches.length > 1 ? 'AMBIGUOUS_MATCH' : 'NOT_FOUND',
    message:
      matches.length > 1
        ? 'The connection selector matched more than one connected system.'
        : 'No connected system matched the exact connection selector.',
    selector: selector.connection_name ?? '',
    candidates,
  })
}

async function resolveResource(
  connector: ProposalConnectorPort,
  tenantId: string,
  connectionId: string,
  selector: ProposalToolPayload['resource']
): Promise<UconnectorResource | string> {
  const resources = await connector.listResources(tenantId, connectionId)
  const candidates = resources.map((resource) => ({
    id: resource.resource_key,
    name: resource.display_name,
  }))

  if (selector.resource_key) {
    return (
      resources.find((resource) => resource.resource_key === selector.resource_key) ??
      selectionError({
        code: 'NOT_FOUND',
        message: 'The selected uConnector resource is not available for this connection.',
        selector: selector.resource_key,
        candidates,
      })
    )
  }

  const requested = normalizeSelector(selector.resource_name ?? '')
  const matches = resources.filter(
    (resource) =>
      normalizeSelector(resource.display_name) === requested ||
      normalizeSelector(resource.resource_key) === requested
  )
  if (matches.length === 1) return matches[0]!
  return selectionError({
    code: matches.length > 1 ? 'AMBIGUOUS_MATCH' : 'NOT_FOUND',
    message:
      matches.length > 1
        ? 'The resource selector matched more than one external resource.'
        : 'No external resource matched the exact resource selector.',
    selector: selector.resource_name ?? '',
    candidates,
  })
}

function isPinnedDealUpdate(connection: UconnectorConnection, resource: UconnectorResource, role: ProposalToolPayload['operation']['role']): boolean {
  return connection.connector_key === 'pipedrive' &&
    Boolean(connection.canonical_account_id && connection.connector_definition_revision_id) &&
    ['deal', 'deals'].includes(resource.resource_key) && role === 'update'
}

/** Resolve the same connection, resource and operation role as proposal dispatch, without preparing a write. */
export async function resolveProposalOperationEvidence(
  db: Db, tenantId: string, args: unknown
): Promise<UconnectorResourceOperation | undefined> {
  const { connection: connectionSelector, resource: resourceSelector, operation } = args as ProposalToolPayload
  const connector = new UniversalConnectorService(db)
  const connection = await resolveConnection(connector, tenantId, connectionSelector)
  if (typeof connection === 'string') return undefined
  const resource = await resolveResource(connector, tenantId, connection.id, resourceSelector)
  if (typeof resource === 'string') return undefined

  let method: string
  let path: string
  if (isPinnedDealUpdate(connection, resource, operation.role)) {
    // The pinned path is compiled against this server-owned operation, independent of legacy activation.
    method = pipedriveDealStatusUpdateOperation.method
    path = pipedriveDealStatusUpdateOperation.path
  } else {
    const activation = await connector.getResourceActivation(tenantId, connection.id, resource.resource_key)
    const bindings = activation?.operation_bindings.filter(binding => binding.operation_role === operation.role)
    if (bindings?.length !== 1) return undefined
    const binding = bindings[0]!
    method = binding.method
    path = binding.path_template
  }
  const matches = resource.operations_json.filter(candidate =>
    candidate.method.toUpperCase() === method.toUpperCase() && candidate.path === path
  )
  return matches.length === 1 ? matches[0] : undefined
}

function resolveTarget(
  target: ProposalToolPayload['target'] | undefined,
  resourceKey: string,
  pinnedPipedriveDealUpdate = false
):
  | { recordId: string | null; targetExternalId: string | null; selectedRefs: string[]; restoreProposalId?: string }
  | { error: string } {
  if (!target) return { recordId: null, targetExternalId: null, selectedRefs: [] }
  if (target.record_id) {
    return {
      recordId: target.record_id,
      targetExternalId: null,
      selectedRefs: [`uconnector_record:${target.record_id}`],
    }
  }
  if (target.external_id) {
    return {
      recordId: null,
      targetExternalId: target.external_id,
      selectedRefs: [`external:${resourceKey}:${target.external_id}`],
    }
  }

  const recordRef = target.record_ref ?? ''
  const restoreMatch = /^tool_broker_write_proposal:([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i.exec(recordRef)
  if (restoreMatch) {
    return { recordId: null, targetExternalId: null, selectedRefs: [recordRef], restoreProposalId: restoreMatch[1]!.toLowerCase() }
  }
  const internalMatch = /^uconnector_record:([0-9a-f-]{36})$/i.exec(recordRef)
  if (internalMatch) {
    return { recordId: internalMatch[1]!, targetExternalId: null, selectedRefs: [recordRef] }
  }
  // Semantic reads issue this exact encoded carrier; accept it only for the reviewed pinned operation.
  const semanticDealPrefix = 'pipedrive:deal:'
  if (pinnedPipedriveDealUpdate && recordRef.startsWith(semanticDealPrefix)) {
    const encodedId = recordRef.slice(semanticDealPrefix.length)
    try {
      const externalId = decodeURIComponent(encodedId)
      if (externalId && encodeURIComponent(externalId) === encodedId) {
        return { recordId: null, targetExternalId: externalId,
          selectedRefs: [recordRef, `external:${resourceKey}:${externalId}`] }
      }
    } catch { /* Malformed references remain validation errors. */ }
  }
  const externalPrefix = `external:${resourceKey}:`
  if (recordRef.startsWith(externalPrefix) && recordRef.length > externalPrefix.length) {
    return {
      recordId: null,
      targetExternalId: recordRef.slice(externalPrefix.length),
      selectedRefs: [recordRef],
    }
  }
  return {
    error: validationError(
      'target.record_ref must be an exact uconnector_record:<uuid>, external:<resource_key>:<external_id>, tool_broker_write_proposal:<uuid> restoration reference, or an issued semantic Deal reference for a pinned Pipedrive update.'
    ),
  }
}

function publicPreparation(value: unknown): Record<string, unknown> {
  const preparation = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  return {
    operation_role: preparation.operation_role ?? null,
    can_prepare: preparation.can_prepare === true,
    missing_fields: Array.isArray(preparation.missing_fields)
      ? preparation.missing_fields.slice(0, 50)
      : [],
    field_evidence: Array.isArray(preparation.field_evidence)
      ? preparation.field_evidence.slice(0, 50)
      : [],
    warnings: Array.isArray(preparation.warnings) ? preparation.warnings.slice(0, 20) : [],
  }
}

function publicProposal(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object') return null
  const proposal = value as Record<string, any>
  return {
    id: proposal.id,
    schema: proposal.schema,
    status: proposal.status,
    risk: proposal.risk,
    capability: proposal.capability
      ? { id: proposal.capability.id, version: proposal.capability.version }
      : null,
    target: proposal.target
      ? {
          provider_key: proposal.target.provider_key,
          resource_key: proposal.target.resource_key,
          action_key: proposal.target.action_key,
        }
      : null,
    preview: proposal.preview ?? null,
    created_at: proposal.created_at,
    expires_at: proposal.expires_at,
  }
}

function proposalResolutionError(error: ToolBrokerWriteError): string {
  if (error.code === 'WRITE_RESTORE_PROPOSAL_UNAVAILABLE') {
    return formatStructuredError({
      error_code: 'POLICY_DENIED',
      message: 'Restoration requires your successful Deal status proposal from the same connection and Hat, with a stored previous state. Failed or ambiguous writes require reconciliation.',
      detected: { write_code: error.code },
      runtime_retryable: false,
      planner_retryable: false,
    })
  }
  if (error.code === 'WRITE_REVALIDATION_FAILED' && Array.isArray(error.details?.issues) &&
      error.details.issues.some((issue) => issue && typeof issue === 'object' && (issue as Record<string, unknown>).code === 'TARGET_RECORD_CHANGED')) {
    return formatStructuredError({
      error_code: 'POLICY_DENIED',
      message: 'The Deal changed after the successful source proposal. Review its current state before proposing another change.',
      detected: { write_code: error.code, reason_code: 'TARGET_RECORD_CHANGED' },
      runtime_retryable: false,
      planner_retryable: false,
    })
  }
  if (error.code === 'WRITE_CAPABILITY_AMBIGUOUS') {
    return formatStructuredErrorWithDerivedRecovery({
      error_code: 'AMBIGUOUS_MATCH',
      message: error.message,
      detected: { write_code: error.code, ...(error.details ?? {}) },
      recovery_code: 'governed_write_capability_selection_required',
      runtime_retryable: false,
      planner_retryable: true,
    })
  }
  if (error.code === 'WRITE_CAPABILITY_UNAVAILABLE') {
    return formatStructuredErrorWithDerivedRecovery({
      error_code: 'POLICY_DENIED',
      message: error.message,
      detected: { write_code: error.code },
      recovery_code: 'governed_write_access_verification_required',
      runtime_retryable: false,
      planner_retryable: false,
    })
  }
  if (error.code === 'WRITE_SENSITIVE_INPUT_UNSUPPORTED') {
    return validationError(error.message, {
      write_code: error.code,
      fields: Array.isArray(error.details?.fields) ? error.details.fields.slice(0, 20) : [],
    })
  }
  if (error.code === 'WRITE_TARGET_REQUIRED') {
    return validationError(error.message, { write_code: error.code })
  }
  return formatStructuredError({
    error_code: 'EXECUTION_ERROR',
    message: 'The controlled-write proposal could not be prepared safely.',
    detected: { write_code: error.code },
    runtime_retryable: false,
    planner_retryable: true,
  })
}

export async function executeCanonicalAgentToolBrokerWriteProposalTool(
  ctx: CanonicalAgentExecutorContext,
  dependencies: ToolBrokerWriteProposalExecutorDependencies = {}
): Promise<string | null> {
  if (ctx.input.toolName !== 'connected_change_propose') return null

  const runtime = ctx.input.runtime
  if (!ctx.input.userId) {
    return validationError('A signed-in human user is required to propose an external change.')
  }
  if (!ctx.input.agentId) {
    return validationError('An active AI employee is required to propose an external change.')
  }
  if (!runtime?.activeHatId) {
    return validationError('An active tenant hat is required to propose an external change.')
  }
  if (!runtime.sessionId || !runtime.runId) {
    return validationError(
      'An active Canonical-agent session and run are required to propose an external change.'
    )
  }
  if (!runtime.chatThreadId || !runtime.sourceMessageId) {
    return validationError(
      'An active chat thread and source message are required to propose an external change.'
    )
  }

  const payload = ctx.parsed.data as ProposalToolPayload
  const connector = dependencies.connector ?? new UniversalConnectorService()
  const connection = await resolveConnection(connector, ctx.input.tenantId, payload.connection)
  if (typeof connection === 'string') return connection
  const resource = await resolveResource(
    connector,
    ctx.input.tenantId,
    connection.id,
    payload.resource
  )
  if (typeof resource === 'string') return resource
  const isConnectorDealUpdate = isPinnedDealUpdate(connection, resource, payload.operation.role)
  const target = resolveTarget(payload.target, resource.resource_key, isConnectorDealUpdate)
  if ('error' in target) return target.error

  const resolver =
    dependencies.resolver ??
    new ToolBrokerUconnectorWriteResolutionService(
      new CapabilityGraphSnapshotService(ctx.db as any),
      connector as UniversalConnectorService,
      new ToolBrokerWriteProposalService(new ToolBrokerWriteArtifactStore(ctx.db as any))
    )
  if (target.restoreProposalId && (!isConnectorDealUpdate || Object.keys(payload.known_fields ?? {}).length !== 0)) {
    return validationError('Restoration requires a pinned Deal update and no replacement business fields; the stored proposal supplies the exact target and previous values.')
  }
  let resolved: Awaited<ReturnType<ProposalResolutionPort['resolve']>>
  try {
    resolved = await resolver.resolve({
      tenantId: ctx.input.tenantId,
      connectionId: isConnectorDealUpdate ? connection.canonical_account_id! : connection.id,
      ...(isConnectorDealUpdate ? {
        legacyConnectionId: connection.id,
        connectorContext: {
          tenant_id: ctx.input.tenantId,
          principal: { kind: 'agent' as const, id: ctx.input.agentId, on_behalf_of_user_id: ctx.input.userId },
          hat_id: runtime.activeHatId, trace_id: runtime.runId, server_run_lineage_id: runtime.runId,
        },
      } : {}),
      capabilityId: isConnectorDealUpdate ? 'crm.deal.update' : GOVERNED_UCONNECTOR_WRITE_CAPABILITY_ID,
      capabilityVersion: isConnectorDealUpdate ? '1.0.0' : GOVERNED_UCONNECTOR_WRITE_CAPABILITY_VERSION,
      resourceKey: resource.resource_key,
      operationRole: payload.operation.role,
      intent: payload.intent,
      knownFields: payload.known_fields ?? {},
      recordId: target.recordId,
      targetExternalId: target.targetExternalId,
      ...(target.restoreProposalId ? { restoreProposalId: target.restoreProposalId } : {}),
      origin: {
        source: 'chat',
        requestedByUserId: ctx.input.userId,
        activeHatId: runtime.activeHatId,
        createdBy: { type: 'agent', id: ctx.input.agentId },
        agentSessionId: runtime.sessionId,
        agentSessionRunId: runtime.runId,
        threadId: runtime.chatThreadId,
        userMessageId: runtime.sourceMessageId,
        toolSessionId: runtime.toolBrokerSessionId ?? null,
        traceId: runtime.runId,
        selectedRefs: target.selectedRefs,
        evidenceRefs: payload.evidence_refs ?? [],
      },
    })
  } catch (error) {
    if (error instanceof ToolBrokerWriteError) return proposalResolutionError(error)
    throw error
  }

  const proposal = publicProposal(resolved.proposal)
  return resultPayloadString({
    tool: 'connected_change_propose',
    status: resolved.status,
    requested_action: payload.operation.action ?? payload.operation.role,
    proposal,
    proposal_ref: proposal?.id ? `tool_broker_write_proposal:${proposal.id}` : null,
    preparation: publicPreparation(resolved.preparation),
    external_write_executed: false,
    human_confirmation_required: resolved.status === 'awaiting_confirmation',
    next_step:
      resolved.status === 'awaiting_confirmation'
        ? 'The signed-in human must review this proposal in the governed proposal UI. Approving it confirms and executes the pinned command through CoreEngine; this preparation result is not an execution receipt.'
        : 'Provide the missing business fields and create a new proposal.',
  })
}
