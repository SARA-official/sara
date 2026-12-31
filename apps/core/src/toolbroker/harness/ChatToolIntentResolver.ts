import type { ToolBrokerIntent } from '../types'
import { getToolBrokerCapabilityOwner } from '../governance/CapabilityOwnershipRegistry'

const RESOLVER_SCHEMA = 'sara.toolbroker.chat-intent-resolution.v1'

const NATIVE_RESEARCH_BINDINGS = {
  'opportunity.research': {
    version: '1.0.0',
    tool: 'opportunity_research',
    ownerModule: 'apps/core/src/toolbroker/OpportunityResearchBrokerService.ts',
  },
  'case.research': {
    version: '1.0.0',
    tool: 'evidence_dossier_create',
    ownerModule: 'apps/core/src/toolbroker/CaseResearchBrokerService.ts',
  },
} as const

interface CapabilityCandidate {
  id: string
  version: string
  provider: string
  entities: string[]
  modes: string[]
  available: boolean
  unavailable_reason: string | null
  tool: string | null
  adapter_id: string | null
  adapter_version: string | null
  resource_id: string | null
  connection?: {
    id?: string | null
    display_name?: string | null
  } | null
}

export interface ChatToolIntentResolution {
  schema: typeof RESOLVER_SCHEMA
  status: 'resolved' | 'unavailable' | 'invalid'
  route: 'direct_semantic_read' | 'model_guided' | 'clarify' | 'none'
  confidence: number
  required_tool_keys: string[]
  preferred_tool_keys: string[]
  capability_refs: Array<{
    id: string
    version: string
    provider: string
    connection_id: string | null
    adapter_id: string | null
    adapter_version: string | null
    resource_id: string | null
  }>
  matched: {
    capability_id: string | null
    capability_version: string | null
    provider: string | null
    entity: string | null
    mode: string | null
    connection_id: string | null
  }
  semantic_intent: ToolBrokerIntent | null
  session_action: 'start' | 'reuse' | 'none'
  preflight_errors: Array<{ code: string; message: string }>
  reason: string | null
  normalizer: {
    source: 'primary_model'
    runtime_key: 'canonical_agent.primary_model'
  }
}

export function resolvedAssetTextBinding(resolution?: ChatToolIntentResolution | null) {
  const bindings = resolution?.status === 'resolved'
    ? resolution.capability_refs.filter(ref => ref.id === 'sara.asset.text.read') : []
  return bindings.length === 1 && bindings[0]?.provider === 'sara' && bindings[0].connection_id === null
    ? bindings[0] : null
}

export interface ChatToolIntentResolverInput {
  tenantId: string
  userId?: string | null
  agentId?: string | null
  chatThreadId: string
  chatTurnId?: string | null
  agentSessionId?: string | null
  sourceMessageId: string
  userText: string
  selectedToolHints: Array<{
    key: string
    label: string
    category?: string | null
    description?: string | null
    tool_keys?: string[]
  }>
  sidecarDecision?: Record<string, unknown> | null
  availableNativeToolNames: string[]
  modelManifest: Record<string, unknown> | null
  capabilityGraphSnapshotId?: string | null
  activeSession?: {
    id: string
    capability_graph_snapshot_id?: string | null
    status?: string | null
  } | null
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return Array.from(
    new Set(
      value
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean)
    )
  )
}

function capabilityCandidates(manifest: Record<string, unknown> | null): CapabilityCandidate[] {
  if (!manifest) return []
  const values = [
    ...(Array.isArray(manifest.capabilities)
      ? manifest.capabilities.map((value) => ({ value, source: 'promoted' as const }))
      : []),
    ...(Array.isArray(manifest.internal_capabilities)
      ? manifest.internal_capabilities.map((value) => ({ value, source: 'internal' as const }))
      : []),
  ]
  return values
    .map(({ value: item, source }): CapabilityCandidate | null => {
      const value = asRecord(item)
      const connection = asRecord(value.connection)
      const binding = asRecord(value.binding)
      const invocation = asRecord(value.invocation)
      const rollout = asRecord(value.rollout)
      const id = typeof value.id === 'string' ? value.id.trim() : ''
      const version = typeof value.version === 'string' ? value.version.trim() : ''
      const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
      if (!id || !version || !provider) return null
      if (id === 'sara.capability-directory') return null
      const tool =
        typeof invocation.tool === 'string'
          ? invocation.tool
          : typeof value.tool === 'string'
            ? value.tool
            : null
      const owner = getToolBrokerCapabilityOwner(id, version)
      const nativeBinding = NATIVE_RESEARCH_BINDINGS[id as keyof typeof NATIVE_RESEARCH_BINDINGS]
      const ownerAllowsTool = Boolean(
        owner &&
        tool &&
        owner.capability_id === id &&
        owner.capability_version === version &&
        owner.exposure === 'runtime' &&
        owner.execution_entrypoints.includes(tool) &&
        (!nativeBinding ||
          (owner.owner_module === nativeBinding.ownerModule &&
            owner.execution_entrypoints.length === 1 &&
            owner.execution_entrypoints[0] === nativeBinding.tool))
      )
      const invocationKeys = Object.keys(invocation).sort()
      const brokerInvocationExact =
        tool === 'connected_system_read' &&
        JSON.stringify(invocationKeys) ===
          JSON.stringify(['capability_id', 'capability_version', 'modes', 'tool']) &&
        invocation.capability_id === id &&
        invocation.capability_version === version &&
        JSON.stringify(stringArray(invocation.modes)) === JSON.stringify(stringArray(value.modes))
      const nativeInvocationExact =
        tool === 'workspace_read' && JSON.stringify(invocationKeys) === JSON.stringify(['tool'])
      const nativeResearchInvocationExact = Boolean(
        source === 'internal' &&
        nativeBinding &&
        version === nativeBinding.version &&
        provider === 'sara' &&
        tool === nativeBinding.tool &&
        JSON.stringify(invocationKeys) ===
          JSON.stringify(['capability_id', 'capability_version', 'tool']) &&
        invocation.capability_id === id &&
        invocation.capability_version === version
      )
      const connectorBindingComplete =
        !connection.id ||
        (binding.capability_id === id &&
          binding.capability_version === version &&
          binding.provider === provider &&
          typeof binding.adapter_id === 'string' &&
          typeof binding.adapter_version === 'string' &&
          binding.connection_id === connection.id &&
          typeof binding.resource_id === 'string')
      return {
        id,
        version,
        provider,
        entities: stringArray(value.entities),
        modes: stringArray(value.modes),
        available:
          value.available === true &&
          rollout.execution_allowed === true &&
          ownerAllowsTool &&
          (brokerInvocationExact || nativeInvocationExact || nativeResearchInvocationExact) &&
          connectorBindingComplete,
        unavailable_reason:
          typeof value.unavailable_reason === 'string' ? value.unavailable_reason : null,
        connection: {
          id: typeof connection.id === 'string' ? connection.id : null,
          display_name:
            typeof connection.display_name === 'string' ? connection.display_name : null,
        },
        tool,
        adapter_id: typeof binding.adapter_id === 'string' ? binding.adapter_id : null,
        adapter_version:
          typeof binding.adapter_version === 'string' ? binding.adapter_version : null,
        resource_id: typeof binding.resource_id === 'string' ? binding.resource_id : null,
      } satisfies CapabilityCandidate
    })
    .filter((value): value is CapabilityCandidate => value !== null)
}

function candidateRef(candidate: CapabilityCandidate) {
  return {
    id: candidate.id,
    version: candidate.version,
    provider: candidate.provider,
    connection_id: candidate.connection?.id ?? null,
    adapter_id: candidate.adapter_id,
    adapter_version: candidate.adapter_version,
    resource_id: candidate.resource_id,
  }
}

function baseResolution(input: ChatToolIntentResolverInput): ChatToolIntentResolution {
  return {
    schema: RESOLVER_SCHEMA,
    status: 'unavailable',
    route: 'none',
    confidence: 0,
    required_tool_keys: [],
    preferred_tool_keys: [],
    capability_refs: [],
    matched: {
      capability_id: null,
      capability_version: null,
      provider: null,
      entity: null,
      mode: null,
      connection_id: null,
    },
    semantic_intent: null,
    session_action:
      input.activeSession &&
      input.activeSession.capability_graph_snapshot_id === input.capabilityGraphSnapshotId
        ? 'reuse'
        : 'start',
    preflight_errors: [],
    reason: null,
    normalizer: {
      source: 'primary_model',
      runtime_key: 'canonical_agent.primary_model',
    },
  }
}

/**
 * Builds the capability boundary used by the primary model. It deliberately
 * does not interpret the user's language or choose a business workflow.
 * The primary model sees this bounded graph and emits a semantic Broker call;
 * Tool Broker validates that call before any downstream read starts.
 */
export function buildModelGuidedChatToolIntentResolution(
  input: ChatToolIntentResolverInput
): ChatToolIntentResolution {
  const resolution = baseResolution(input)
  const availableTools = new Set(input.availableNativeToolNames)
  const availableCapabilities = capabilityCandidates(input.modelManifest).filter(
    (capability) => capability.available && capability.tool && availableTools.has(capability.tool)
  )
  if (availableCapabilities.length === 0) {
    resolution.reason = 'No reviewed semantic capability is available for this tenant.'
    resolution.preflight_errors.push({
      code: 'NO_SEMANTIC_CAPABILITY_AVAILABLE',
      message: resolution.reason,
    })
    return resolution
  }

  resolution.status = 'resolved'
  resolution.route = 'model_guided'
  resolution.required_tool_keys = Array.from(
    new Set(availableCapabilities.map((capability) => capability.tool!))
  )
  resolution.preferred_tool_keys = [...resolution.required_tool_keys]
  resolution.capability_refs = availableCapabilities.map(candidateRef)
  resolution.reason =
    'The primary model may select a reviewed graph-backed semantic Broker read when relevant.'
  return resolution
}

/**
 * Compatibility facade for offline callers. Production Chat does not invoke a
 * second classifier or model normalizer before the primary model.
 */
export class ChatToolIntentResolver {
  async resolve(input: ChatToolIntentResolverInput): Promise<ChatToolIntentResolution> {
    return buildModelGuidedChatToolIntentResolution(input)
  }
}

export const chatToolIntentResolver = new ChatToolIntentResolver()
