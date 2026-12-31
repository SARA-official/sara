import { canonicalAgentToolSchemas } from '../../ai-employees/canonical/tools/schemas'
import { getCanonicalAgentChatToolDefinitions } from '../../ai-employees/canonical/tools/surfaces/chat'
import {
  buildModelGuidedChatToolIntentResolution,
  type ChatToolIntentResolution,
} from './ChatToolIntentResolver'
import type { ToolBrokerCapabilityAvailability } from '../types'

export interface CanonicalAgentChatHarnessSmokeInput {
  tenantId: string
  userId: string
  agentId: string
  chatThreadId: string
  sourceMessageId: string
  capabilityGraphSnapshotId: string
  capabilities: ToolBrokerCapabilityAvailability[]
  modelManifest: Record<string, unknown>
  capabilityId: string
  capabilityVersion: string
  entity: string
  mode: string
  count?: number
  query?: string
}

export interface CanonicalAgentChatHarnessSmokeResult {
  schema: 'sara.toolbroker.chat-harness-smoke.v1'
  artifact_persistence: 'none'
  selected_tool_hints_used: false
  raw_connector_tool_bound: boolean
  semantic_tool_bound: true
  capability_graph_snapshot_id: string
  capability: {
    id: string
    version: string
    provider: string
    connection_id: string
    resource_key: string
  }
  runtime_plan: Pick<
    ChatToolIntentResolution,
    'route' | 'preferred_tool_keys' | 'capability_refs' | 'preflight_errors'
  >
  emitted_tool_call: {
    tool_name: 'connected_system_read'
    payload: Record<string, unknown>
  }
}

function requireCapability(
  input: CanonicalAgentChatHarnessSmokeInput
): ToolBrokerCapabilityAvailability {
  const matching = input.capabilities.filter(
    (capability) =>
      capability.card.id === input.capabilityId &&
      capability.card.version === input.capabilityVersion
  )
  if (matching.length !== 1) {
    throw new Error(
      'The requested capability is missing or ambiguous in the current tenant Capability Graph snapshot.'
    )
  }
  const capability = matching[0]!
  if (!capability.resource) {
    throw new Error('The requested capability does not have a graph-backed provider resource.')
  }
  if (!capability.available) {
    throw new Error(
      capability.unavailable_reason ||
        'The requested capability is not currently available for a user-visible semantic read.'
    )
  }
  if (capability.rollout.execution_allowed !== true) {
    throw new Error(
      capability.rollout.reason ||
        'The requested capability is not permitted by its current rollout decision.'
    )
  }
  return capability
}

/**
 * Runs no model and no provider request. It proves the primary chat harness
 * contract from current graph truth: a reviewed card can emit a native
 * semantic Broker payload without a manual tool-selector hint and without
 * falling back to raw uConnector mechanics.
 */
export function runCanonicalAgentChatHarnessSmoke(
  input: CanonicalAgentChatHarnessSmokeInput
): CanonicalAgentChatHarnessSmokeResult {
  const capability = requireCapability(input)
  if (!capability.card.entities.includes(input.entity)) {
    throw new Error('The requested semantic entity is not declared by the selected capability.')
  }
  if (!capability.card.modes.includes(input.mode)) {
    throw new Error('The requested semantic mode is not declared by the selected capability.')
  }

  const chatToolNames = getCanonicalAgentChatToolDefinitions({
    chore_create_ready: false,
    toolBrokerConnectorReadsReady: true,
    toolBrokerHarnessReady: true,
  }).map((tool) => tool.name)
  if (!chatToolNames.includes('connected_system_read')) {
    throw new Error('The chat surface does not expose connected_system_read.')
  }
  const resolution = buildModelGuidedChatToolIntentResolution({
    tenantId: input.tenantId,
    userId: input.userId,
    agentId: input.agentId,
    chatThreadId: input.chatThreadId,
    sourceMessageId: input.sourceMessageId,
    userText: 'Run the authenticated semantic connected-system harness smoke.',
    selectedToolHints: [],
    availableNativeToolNames: chatToolNames,
    modelManifest: input.modelManifest,
    capabilityGraphSnapshotId: input.capabilityGraphSnapshotId,
  })
  const admittedReferences = resolution.capability_refs.filter(
    (reference) =>
      reference.id === capability.card.id &&
      reference.version === capability.card.version &&
      reference.provider === capability.card.provider &&
      reference.connection_id === capability.connection.id &&
      reference.adapter_id === capability.card.adapter.id &&
      reference.adapter_version === capability.card.adapter.version &&
      reference.resource_id === capability.resource!.id
  )
  if (admittedReferences.length !== 1) {
    throw new Error(
      'The selected capability does not have one exact admitted binding in the graph-backed chat runtime plan.'
    )
  }
  if (!resolution.preferred_tool_keys.includes('connected_system_read')) {
    throw new Error('The graph-backed chat runtime did not prefer connected_system_read.')
  }

  const payload = {
    operation: 'read',
    capability_id: capability.card.id,
    capability_version: capability.card.version,
    provider: capability.card.provider,
    entity: input.entity,
    mode: input.mode,
    count: input.count ?? 3,
    result_level: 'preview',
    connection_id: capability.connection.id,
    ...(input.query ? { query: input.query } : {}),
  }
  const parsed = canonicalAgentToolSchemas.connected_system_read.safeParse(payload)
  if (!parsed.success) {
    throw new Error(
      `The graph-backed semantic tool emission failed native validation: ${parsed.error.message}`
    )
  }

  return {
    schema: 'sara.toolbroker.chat-harness-smoke.v1',
    artifact_persistence: 'none',
    selected_tool_hints_used: false,
    raw_connector_tool_bound: chatToolNames.includes('uconnector_connection_action'),
    semantic_tool_bound: true,
    capability_graph_snapshot_id: input.capabilityGraphSnapshotId,
    capability: {
      id: capability.card.id,
      version: capability.card.version,
      provider: capability.card.provider,
      connection_id: capability.connection.id,
      resource_key: capability.resource.resource_key,
    },
    runtime_plan: {
      route: resolution.route,
      preferred_tool_keys: resolution.preferred_tool_keys,
      capability_refs: resolution.capability_refs,
      preflight_errors: resolution.preflight_errors,
    },
    emitted_tool_call: {
      tool_name: 'connected_system_read',
      payload: parsed.data,
    },
  }
}
