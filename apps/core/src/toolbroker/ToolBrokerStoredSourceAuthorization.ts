/**
 * The exact source authority captured with a terminal Tool Broker result. This is deliberately
 * narrower than the run service's generic immutable envelope: a caller must validate every leaf
 * before replaying inline content or allowing an immutable backing read.
 */
import { canonicalJson } from './capabilities/CapabilityGraphContracts'

export const TOOL_BROKER_SOURCE_SET_SCHEMA = 'sara.toolbroker.source-authorization.v1' as const

export interface ToolBrokerEmailSourceScope {
  owner_user_id: string
  source_account_ids: string[]
  scope_digest: string
}

export interface ToolBrokerConnectorSourceTarget {
  connection_id: string
  resource_id: string
  resource_key: string
  provider: string
  entity: string
  capability_id: string
  capability_version: string
  adapter_id: string
  adapter_version: string
  credential_api_key_id: string | null
  credential_revision: number
  mcp_binding_hash?: string
}

export interface ToolBrokerSourceSetAuthorization {
  schema: typeof TOOL_BROKER_SOURCE_SET_SCHEMA
  kind: 'source_set'
  email_scopes: ToolBrokerEmailSourceScope[]
  connector_targets: ToolBrokerConnectorSourceTarget[]
}

const SOURCE_SET_KEYS = ['schema', 'kind', 'email_scopes', 'connector_targets']
const EMAIL_SCOPE_KEYS = ['owner_user_id', 'source_account_ids', 'scope_digest']
const CONNECTOR_TARGET_KEYS = [
  'connection_id',
  'resource_id',
  'resource_key',
  'provider',
  'entity',
  'capability_id',
  'capability_version',
  'adapter_id',
  'adapter_version',
  'credential_api_key_id',
  'credential_revision',
]

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function exactKeys(value: Record<string, unknown>, expected: string[]): boolean {
  const actual = Object.keys(value)
  return actual.length === expected.length && actual.every((key) => expected.includes(key))
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

function sortedUnique(values: string[]): boolean {
  return values.every((value, index) => index === 0 || values[index - 1]! < value)
}

function parseEmailScope(value: unknown): ToolBrokerEmailSourceScope | null {
  const source = record(value)
  if (!source || !exactKeys(source, EMAIL_SCOPE_KEYS)) return null
  if (!nonempty(source.owner_user_id) || !Array.isArray(source.source_account_ids)) return null
  const ids = source.source_account_ids
  if (ids.length === 0 || !ids.every(nonempty) || !sortedUnique(ids)) return null
  if (typeof source.scope_digest !== 'string' || !/^[a-f0-9]{64}$/.test(source.scope_digest)) {
    return null
  }
  return source as unknown as ToolBrokerEmailSourceScope
}

function parseConnectorTarget(value: unknown): ToolBrokerConnectorSourceTarget | null {
  const source = record(value)
  if (!source) return null
  const mcp = source.provider === 'mcp'
  if (!exactKeys(source, mcp ? [...CONNECTOR_TARGET_KEYS, 'mcp_binding_hash'] : CONNECTOR_TARGET_KEYS)) return null
  const publicMcp = mcp && source.credential_api_key_id === null && source.credential_revision === 0
  if (
    CONNECTOR_TARGET_KEYS.some((key) => key !== 'credential_revision' && key !== 'credential_api_key_id' && !nonempty(source[key])) ||
    (!publicMcp && (!nonempty(source.credential_api_key_id) ||
      !Number.isSafeInteger(source.credential_revision) || (source.credential_revision as number) < 1)) ||
    (mcp && (typeof source.mcp_binding_hash !== 'string' || !/^[a-f0-9]{64}$/.test(source.mcp_binding_hash)))
  ) {
    return null
  }
  return source as unknown as ToolBrokerConnectorSourceTarget
}

function sortedUniqueEntries<T>(values: T[]): boolean {
  const keys = values.map(canonicalJson)
  return sortedUnique(keys)
}

function compareJson(a: unknown, b: unknown): number {
  const left = canonicalJson(a)
  const right = canonicalJson(b)
  return left < right ? -1 : left > right ? 1 : 0
}

export function parseToolBrokerSourceSetAuthorization(
  value: unknown
): ToolBrokerSourceSetAuthorization | null {
  const source = record(value)
  if (
    !source ||
    !exactKeys(source, SOURCE_SET_KEYS) ||
    source.schema !== TOOL_BROKER_SOURCE_SET_SCHEMA ||
    source.kind !== 'source_set' ||
    !Array.isArray(source.email_scopes) ||
    !Array.isArray(source.connector_targets)
  ) {
    return null
  }
  const emailScopes = source.email_scopes.map(parseEmailScope)
  const connectorTargets = source.connector_targets.map(parseConnectorTarget)
  if (
    emailScopes.some((entry) => entry === null) ||
    connectorTargets.some((entry) => entry === null) ||
    emailScopes.length + connectorTargets.length === 0 ||
    !sortedUniqueEntries(emailScopes) ||
    !sortedUniqueEntries(connectorTargets)
  ) {
    return null
  }
  return source as unknown as ToolBrokerSourceSetAuthorization
}

export function buildToolBrokerSourceSetAuthorization(input: {
  emailScopes?: ToolBrokerEmailSourceScope[]
  connectorTargets?: ToolBrokerConnectorSourceTarget[]
}): ToolBrokerSourceSetAuthorization {
  const candidate: ToolBrokerSourceSetAuthorization = {
    schema: TOOL_BROKER_SOURCE_SET_SCHEMA,
    kind: 'source_set',
    email_scopes: [...(input.emailScopes ?? [])].sort(compareJson),
    connector_targets: [...(input.connectorTargets ?? [])].sort(compareJson),
  }
  if (!parseToolBrokerSourceSetAuthorization(candidate)) {
    throw new Error('Tool Broker source authorization is incomplete or malformed.')
  }
  return candidate
}
