import type {
  UconnectorWriteOperationRole,
  UconnectorWriteProposal,
} from '../../services/uconnector/types'
import type {
  ToolBrokerConnectorBindingMechanics,
  ToolBrokerConnectorDealPreimage,
  ToolBrokerUconnectorWriteMechanics,
} from './contracts'
import type { ConnectorContext } from '../../connectors/contracts'

export interface ControlledWriteCapability {
  available: boolean
  unavailable_reason: string | null
  card: {
    id: string
    version: string
    provider: string
    operations: string[]
    risk: 'read_only' | 'governed_write'
  }
  connection: { id: string } | null
  resource: { resource_key: string } | null
  supported_operations?: string[]
  rollout: {
    managed: boolean
    stage: string | null
    execution_allowed: boolean
    decision_id: string | null
  }
}

export interface ToolBrokerWriteCapabilityGraphPort {
  getCurrentSnapshot(tenantId: string): Promise<{
    reference: { id: string; graph_hash: string }
    snapshot: { capabilities: ControlledWriteCapability[] }
  }>
}

export interface ToolBrokerWriteConnectorPort {
  proposeWritePayload(
    tenantId: string,
    connectionId: string,
    resourceKey: string,
    input: {
      operation_role: UconnectorWriteOperationRole
      intent: string
      record_id?: string | null
      target_external_id?: string | null
      known_fields?: Record<string, unknown> | null
    }
  ): Promise<UconnectorWriteProposal>
  resolveGovernedWriteMechanics(
    tenantId: string,
    connectionId: string,
    resourceKey: string,
    input: {
      operation_role: UconnectorWriteOperationRole
      record_id?: string | null
      target_external_id?: string | null
      payload_json: Record<string, unknown>
    }
  ): Promise<ToolBrokerUconnectorWriteMechanics>
  prepareConnectorDealStatusUpdate(input: {
    context: ConnectorContext
    connectionId: string
    legacyConnectionId: string
    sessionId: string
    externalId: string
    status: 'open' | 'won' | 'lost'
  }): Promise<{
    preview: { summary: string; warnings: string[] }
    binding: ToolBrokerConnectorBindingMechanics & { preimage: ToolBrokerConnectorDealPreimage }
  }>
}

export interface WriteCapabilitySelection {
  connectionId: string
  resourceKey: string
  capabilityId: string
  capabilityVersion: string
  operationRole: UconnectorWriteOperationRole
}

function rolloutPreference(capability: ControlledWriteCapability): number {
  if (capability.rollout.stage === 'default') return 3
  if (capability.rollout.stage === 'preferred') return 2
  if (capability.rollout.stage === 'canary') return 1
  return 0
}

function versionPreference(version: string): number[] {
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)/)
  return match ? match.slice(1).map(Number) : [0, 0, 0]
}

function compareCapabilityPreference(
  left: ControlledWriteCapability,
  right: ControlledWriteCapability
): number {
  const rollout = rolloutPreference(right) - rolloutPreference(left)
  if (rollout !== 0) return rollout
  const leftVersion = versionPreference(left.card.version)
  const rightVersion = versionPreference(right.card.version)
  for (let index = 0; index < 3; index += 1) {
    const delta = (rightVersion[index] ?? 0) - (leftVersion[index] ?? 0)
    if (delta !== 0) return delta
  }
  return left.card.id.localeCompare(right.card.id)
}

export function selectWriteCapabilities(
  capabilities: ControlledWriteCapability[],
  input: WriteCapabilitySelection
): ControlledWriteCapability[] {
  return capabilities
    .filter(
      (capability) =>
        capability.available &&
        capability.card.id === input.capabilityId &&
        capability.card.version === input.capabilityVersion &&
        capability.card.risk === 'governed_write' &&
        capability.card.operations.includes(input.operationRole) &&
        (capability.supported_operations === undefined ||
          capability.supported_operations.includes(input.operationRole)) &&
        capability.connection?.id === input.connectionId &&
        capability.resource?.resource_key === input.resourceKey &&
        capability.rollout.execution_allowed
    )
    .sort(compareCapabilityPreference)
}

export function sameCapabilityPreference(
  left: ControlledWriteCapability,
  right: ControlledWriteCapability
): boolean {
  return (
    rolloutPreference(left) === rolloutPreference(right) &&
    versionPreference(left.card.version).join('.') ===
      versionPreference(right.card.version).join('.')
  )
}

const sensitivePreviewKey =
  /(?:authorization|password|secret|token|api[_-]?key|credential|private[_-]?key)/i

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function sensitiveInputPaths(value: unknown, path = '', depth = 0): string[] {
  if (!value || typeof value !== 'object' || depth >= 6) return []
  if (Array.isArray(value)) {
    return value.flatMap((entry, index) =>
      sensitiveInputPaths(entry, `${path}[${index}]`, depth + 1)
    )
  }
  if (!isUnknownRecord(value)) return []
  return Object.entries(value).flatMap(([key, nested]) => {
    const nextPath = path ? `${path}.${key}` : key
    return sensitivePreviewKey.test(key)
      ? [nextPath]
      : sensitiveInputPaths(nested, nextPath, depth + 1)
  })
}

export function boundedPreviewValue(value: unknown, key: string, depth = 0): unknown {
  if (sensitivePreviewKey.test(key)) return '[redacted]'
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value
  if (typeof value === 'string') return value.length > 1_000 ? `${value.slice(0, 997)}...` : value
  if (depth >= 3) return '[nested value]'
  if (Array.isArray(value)) {
    const bounded = value.slice(0, 20).map((entry) => boundedPreviewValue(entry, key, depth + 1))
    if (value.length > bounded.length) bounded.push(`[${value.length - bounded.length} more items]`)
    return bounded
  }
  if (isUnknownRecord(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .slice(0, 30)
        .map(([nestedKey, nested]) => [
          nestedKey,
          boundedPreviewValue(nested, nestedKey, depth + 1),
        ])
    )
  }
  return String(value)
}

export function publicPreparation(proposal: UconnectorWriteProposal) {
  return {
    operation_role: proposal.operation_role,
    can_prepare: proposal.can_preview,
    missing_fields: proposal.missing_fields.map((field) => ({
      field_key: field.field_key,
      required: field.required,
      reason: field.reason,
    })),
    field_evidence: proposal.field_map_evidence.map((field) => ({
      field_key: field.field_key,
      display_name: field.display_name,
      value_type: field.value_type,
      required_for_write: field.required_for_write,
      source: field.source,
    })),
    warnings: proposal.risk.reasons,
  }
}
