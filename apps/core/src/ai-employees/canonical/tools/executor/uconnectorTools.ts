import { UniversalConnectorService } from '../../../../services/uconnector/UniversalConnectorService'
import { createConnectorSourceAuthorizer } from '../../../../connectors/ConnectorSourceAuthorization'
import { CapabilityGraphSnapshotService } from '../../../../toolbroker/capabilities/CapabilityGraphSnapshotService'
import { resolveSemanticConnectorPrimaryPath } from '../../../../toolbroker/harness/SemanticConnectorPrimaryPath'
import { resolveCanonicalAgentRawConnectorCallAccess } from '../surfaces/fallbackPolicy'
import type {
  UconnectorConnection,
  UconnectorRecord,
  UconnectorResource,
  UconnectorResourceOperation,
  UconnectorToolFreshness,
  UconnectorWriteOperationRole,
} from '../../../../services/uconnector/types'
import { getValueAtPath } from '../../../../services/uconnector/recordUtils'
import {
  formatStructuredError,
  validationError,
  type CanonicalAgentExecutorContext,
} from './shared'
import { rememberWorkspaceSource, type CanonicalAgentWorkspaceSourceReference } from './references'

const DEFAULT_RECORD_LIMIT = 20
const MAX_RECORD_LIMIT = 500
const DEFAULT_CAPABILITY_LIMIT = 20
const MAX_CAPABILITY_LIMIT = 200
const MAX_RESOURCE_CANDIDATES = 20
const MAX_RESOURCE_CANDIDATE_OPERATIONS = 8
const DEFAULT_READ_LIMIT = 20
const MAX_READ_LIMIT = 500
const DEFAULT_TRAVERSAL_PARENT_LIMIT = 25
const MAX_TRAVERSAL_PARENT_LIMIT = 500
const DEFAULT_TRAVERSAL_CHILD_LIMIT = 25
const MAX_TRAVERSAL_CHILD_LIMIT = 500
const MAX_LINKED_ENTITY_CANDIDATES = 20
const MAX_LINKED_ENTITY_OPERATIONS = 6
const MAX_REFERENCE_RESOLUTION_CANDIDATES = 8
const DEFAULT_REFERENCE_SCAN_PAGE_SIZE = 100
const MAX_REFERENCE_SCAN_PAGE_SIZE = 500
const DEFAULT_REFERENCE_SCAN_MAX_PAGES = 5
const MAX_REFERENCE_SCAN_MAX_PAGES = 25
const MAX_LINKED_CONTEXT_READS = 8
const DEFAULT_SYNC_MAX_PAGES = 1
const MAX_SYNC_MAX_PAGES = 25
const DEFAULT_SYNC_PAGE_SIZE = 50
const MAX_SYNC_PAGE_SIZE = 500
const DEFAULT_BROAD_QUERY_PAGE_SIZE = 50
const DEFAULT_BROAD_QUERY_MAX_PAGES = 10
const MAX_BROAD_QUERY_MAX_PAGES = 25
const MAX_BROAD_QUERY_RETURN_RECORDS = 1000
const DEFAULT_FILTER_LIMIT = 50

type UconnectorAction =
  | 'list_connections'
  | 'describe_connection'
  | 'list_resources'
  | 'describe_resource'
  | 'search_capabilities'
  | 'resolve_reference'
  | 'preview_resource'
  | 'query_records'
  | 'query_records_all'
  | 'lookup_record'
  | 'execute_read_operation'
  | 'execute_read_traversal'
  | 'sync_resource'
  | 'preview_write_request'
  | 'create_write_request'

type UconnectorParamValue = string | number | boolean | null

type UconnectorPayload = {
  action: UconnectorAction
  connection_id?: string
  connection_keyword?: string
  resource_key?: string
  resource_keyword?: string
  operation_id?: string
  operation_path?: string
  operation_keyword?: string
  record_id?: string
  search?: string
  path_params?: Record<string, UconnectorParamValue>
  query_params?: Record<string, UconnectorParamValue>
  response_root_path?: string | null
  parent_resource_key?: string
  parent_resource_keyword?: string
  parent_operation_id?: string
  parent_operation_path?: string
  parent_operation_keyword?: string
  parent_query_params?: Record<string, UconnectorParamValue>
  parent_response_root_path?: string | null
  parent_id_path?: string
  parent_limit?: number
  child_resource_key?: string
  child_resource_keyword?: string
  child_operation_id?: string
  child_operation_path?: string
  child_operation_keyword?: string
  child_query_params?: Record<string, UconnectorParamValue>
  child_response_root_path?: string | null
  child_limit?: number
  filters?: Array<{
    field_key: string
    operator: 'eq' | 'contains' | 'gt' | 'gte' | 'lt' | 'lte' | 'is_empty' | 'not_empty'
    value?: string | number | boolean | null
  }>
  sort?: { field_key?: string; direction?: 'asc' | 'desc' } | null
  limit?: number
  offset?: number
  live_fallback?: boolean
  max_pages?: number
  page_size?: number
  include_linked_context?: boolean
  operation_role?: UconnectorWriteOperationRole
  target_external_id?: string
  payload_json?: Record<string, any>
  idempotency_key?: string
}

function boundPositiveInt(
  value: number | undefined,
  defaultValue: number,
  maxValue: number
): { value: number; requested: number | null; capped: boolean } {
  const requested = Number.isInteger(value) && value && value > 0 ? value : null
  const resolved = requested ?? defaultValue
  return {
    value: Math.min(resolved, maxValue),
    requested,
    capped: resolved > maxValue,
  }
}

function appliedRuntimeLimits(
  limits: Record<string, { value: number; requested: number | null; capped: boolean }>
) {
  return Object.fromEntries(
    Object.entries(limits).map(([key, limit]) => [
      key,
      {
        requested: limit.requested,
        applied: limit.value,
        capped: limit.capped,
      },
    ])
  )
}

function trimmedFilters(payload: UconnectorPayload) {
  const filters = payload.filters ?? []
  return {
    filters: filters.slice(0, DEFAULT_FILTER_LIMIT),
    requested: filters.length,
    capped: filters.length > DEFAULT_FILTER_LIMIT,
  }
}

function rememberSuggestedSources(
  ctx: CanonicalAgentExecutorContext,
  sources: CanonicalAgentWorkspaceSourceReference[] | undefined
): void {
  for (const source of sources ?? []) {
    rememberWorkspaceSource(ctx.input, source)
  }
}

function stringifyResult(
  ctx: CanonicalAgentExecutorContext,
  result: Record<string, unknown>
): string {
  const sources = Array.isArray(result.suggested_sources)
    ? result.suggested_sources.filter((source): source is CanonicalAgentWorkspaceSourceReference =>
        Boolean(source && typeof source === 'object')
      )
    : []
  rememberSuggestedSources(ctx, sources)
  return JSON.stringify(result, null, 2)
}

/**
 * The chat harness pins a Capability Graph before the model can call tools.
 * Broad raw record reads may only continue when that graph has no reviewed
 * semantic card for the exact connection/resource. This keeps the dynamic raw
 * connector useful for unknown resources and detail traversal without letting
 * it bypass a rollout-gated semantic read.
 */
async function semanticBrokerPrimaryPathGuard(input: {
  ctx: CanonicalAgentExecutorContext
  connection: UconnectorConnection
  resource: UconnectorResource
  rawAction: 'query_records' | 'query_records_all' | 'execute_read_operation'
}): Promise<string | null> {
  if (input.ctx.input.runtime?.rawConnectorFallbackPolicy !== undefined) {
    const fallbackAccess = resolveCanonicalAgentRawConnectorCallAccess({
      policy: input.ctx.input.runtime.rawConnectorFallbackPolicy,
      connectionId: input.connection.id,
      resourceKey: input.resource.resource_key,
    })
    if (!fallbackAccess.allowed) {
      const binding = fallbackAccess.binding
      return formatStructuredError({
        error_code: 'POLICY_DENIED',
        message: binding
          ? 'The exact capability-local raw fallback is not model-visible and cannot be used through the legacy connector surface.'
          : 'The capability-local fallback policy could not be verified, so the raw connector read was not exposed.',
        detected: {
          policy: 'capability_local_fallback_retirement.v1',
          reason: fallbackAccess.reason,
          raw_action: input.rawAction,
          connection_id: input.connection.id,
          resource_key: input.resource.resource_key,
          capability_id: binding?.capability_id ?? null,
          capability_version: binding?.capability_version ?? null,
          fallback_capability_id: binding?.fallback_capability_id ?? null,
          fallback_capability_version: binding?.fallback_capability_version ?? null,
          rollout_stage: binding?.rollout_stage ?? null,
          lifecycle: binding?.lifecycle ?? null,
        },
        recovery: binding
          ? {
              strategy:
                'Use the exact semantic capability through connected_system_read. Operator-only emergency/debug restoration is never model-facing.',
              tool_name: 'connected_system_read',
            }
          : {
              strategy: 'Start a fresh chat run after runtime capability policy is available.',
            },
        runtime_retryable: !binding,
        planner_retryable: true,
      })
    }
  }

  const snapshotId = input.ctx.input.runtime?.capabilityGraphSnapshotId?.trim()
  if (!snapshotId) return null

  let graph
  try {
    graph = await new CapabilityGraphSnapshotService(input.ctx.db as any).getSnapshotById(
      input.ctx.input.tenantId,
      snapshotId
    )
  } catch {
    graph = null
  }
  if (!graph) {
    return formatStructuredError({
      error_code: 'UPSTREAM_UNAVAILABLE',
      message:
        'The Capability Graph captured for this chat run is unavailable, so the raw connector read was not used as a fallback.',
      detected: {
        policy: 'semantic_broker_primary_path.v1',
        capability_graph_snapshot_id: snapshotId,
        raw_action: input.rawAction,
      },
      recovery: {
        strategy: 'start_a_fresh_chat_run_with_a_current_capability_graph',
        tool_name: 'connected_system_read',
      },
      runtime_retryable: true,
      planner_retryable: true,
    })
  }

  const decision = resolveSemanticConnectorPrimaryPath({
    capabilities: graph.snapshot.capabilities,
    connectionId: input.connection.id,
    resourceKey: input.resource.resource_key,
  })
  if (decision.action === 'allow_raw_fallback') return null

  const primary = decision.capabilities[0]!
  return formatStructuredError({
    error_code: 'POLICY_DENIED',
    message:
      'A reviewed semantic Tool Broker capability already covers this connected resource, so a broad raw connector read is not the primary chat path.',
    detected: {
      policy: 'semantic_broker_primary_path.v1',
      raw_action: input.rawAction,
      capability_graph_snapshot_id: graph.reference.id,
      connection_id: input.connection.id,
      resource_key: input.resource.resource_key,
      semantic_capabilities: decision.capabilities,
    },
    recovery: {
      strategy:
        'Use connected_system_read with one listed semantic capability. Use connected_system_operations_list only when the entity or mode is still unclear; use raw uConnector only if the graph has no reviewed capability for the required resource or operation.',
      tool_name: 'connected_system_read',
      example: {
        operation: 'read',
        provider: primary.provider,
        entity: primary.entities[0] ?? null,
        mode: primary.modes[0] ?? null,
        connection_id: primary.connection_id,
        result_level: 'preview',
      },
    },
    runtime_retryable: false,
    planner_retryable: true,
  })
}

function normalizeKeyword(value: string | null | undefined): string {
  return (value ?? '')
    .toLowerCase()
    .replace(/https?:\/\//g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(api|www|uconnector|connector|connection|connections)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function hostnameFromUrl(value: string | null | undefined): string | null {
  if (!value) return null
  try {
    return new URL(value).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return null
  }
}

function rootDomainKeyword(hostname: string | null): string | null {
  if (!hostname) return null
  const parts = hostname.split('.').filter(Boolean)
  if (parts.length < 2) return hostname
  return parts[parts.length - 2] ?? hostname
}

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  return Array.from(
    new Set(values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)))
  )
}

function pathParameterNames(path: string | null | undefined): string[] {
  const names: string[] = []
  const pattern = /\{([^}]+)\}/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(path ?? ''))) {
    const name = match[1]?.trim()
    if (name) names.push(name)
  }
  return Array.from(new Set(names))
}

function operationAliases(operation: UconnectorResourceOperation): string[] {
  return uniqueStrings([
    operation.operation_id ?? null,
    operation.summary ?? null,
    operation.path,
    normalizeKeyword(operation.operation_id),
    normalizeKeyword(operation.summary),
    normalizeKeyword(operation.path),
    ...pathParameterNames(operation.path),
  ])
}

function connectionAliases(connection: UconnectorConnection): string[] {
  const baseHost = hostnameFromUrl(connection.base_url)
  const openApiHost = hostnameFromUrl(connection.openapi_url)
  return uniqueStrings([
    connection.id,
    connection.display_name,
    normalizeKeyword(connection.display_name),
    baseHost,
    rootDomainKeyword(baseHost),
    openApiHost,
    rootDomainKeyword(openApiHost),
  ])
}

function resourceAliases(resource: UconnectorResource): string[] {
  return uniqueStrings([
    resource.resource_key,
    resource.display_name,
    normalizeKeyword(resource.resource_key),
    normalizeKeyword(resource.display_name),
    ...resource.operations_json.flatMap(operationAliases),
  ])
}

function scoreKeywordMatch(keyword: string, aliases: string[]): number {
  const normalizedKeyword = normalizeKeyword(keyword)
  if (!normalizedKeyword) return 0

  let score = 0
  for (const alias of aliases) {
    const normalizedAlias = normalizeKeyword(alias)
    if (!normalizedAlias) continue
    if (normalizedAlias === normalizedKeyword) score = Math.max(score, 100)
    else if (normalizedAlias.includes(normalizedKeyword)) score = Math.max(score, 60)
    else if (normalizedKeyword.includes(normalizedAlias)) score = Math.max(score, 40)
  }
  return score
}

function summarizeConnection(connection: UconnectorConnection, resourceCount?: number) {
  return {
    id: connection.id,
    display_name: connection.display_name,
    status: connection.overall_status ?? connection.status,
    status_message: connection.health?.safe_message ?? connection.status_message,
    credential_present: connection.credential_present ?? Boolean(connection.credential_api_key_id),
    auth_state: connection.health?.auth_state ?? null,
    base_host: hostnameFromUrl(connection.base_url),
    last_tested_at: connection.last_tested_at,
    last_discovered_at: connection.last_discovered_at,
    resource_count: resourceCount,
    keywords: connectionAliases(connection).map(normalizeKeyword).filter(Boolean).slice(0, 8),
  }
}

function summarizeResource(resource: UconnectorResource, activation: unknown = undefined) {
  const activationRecord =
    activation && typeof activation === 'object' && 'activation' in activation
      ? ((activation as { activation?: { status?: string; object_type?: string } }).activation ??
        null)
      : null

  return {
    id: resource.id,
    resource_key: resource.resource_key,
    display_name: resource.display_name,
    description: resource.description,
    source_type: resource.source_type,
    sample_path: resource.sample_path,
    operations: resource.operations_json.map((operation) => ({
      method: operation.method,
      path: operation.path,
      operation_id: operation.operation_id ?? null,
      summary: operation.summary ?? null,
      path_parameters: pathParameterNames(operation.path),
    })),
    activation: activationRecord
      ? {
          status: activationRecord.status ?? null,
          object_type: activationRecord.object_type ?? null,
        }
      : null,
    keywords: resourceAliases(resource).map(normalizeKeyword).filter(Boolean).slice(0, 8),
  }
}

function summarizeRecord(record: UconnectorRecord) {
  return {
    id: record.id,
    external_id: record.external_id,
    display_name: record.display_name,
    resource_key: record.resource_key,
    object_ref_id: record.object_ref_id,
    last_seen_at: record.last_seen_at,
    last_synced_at: record.last_synced_at,
    payload_json: record.payload_json,
  }
}

function sourceForConnection(connection: UconnectorConnection) {
  return {
    title: `Connection: ${connection.display_name}`,
    url: '/connectors',
    kind: 'uconnector_connection',
    entity_type: 'uconnector_connection',
    entity_id: connection.id,
    tool: 'uconnector_connection_action',
    purpose: 'source',
    description: connection.overall_status ?? connection.status,
  } satisfies CanonicalAgentWorkspaceSourceReference
}

function sourceForResource(connection: UconnectorConnection, resource: UconnectorResource) {
  return {
    title: `${connection.display_name}: ${resource.display_name}`,
    url: '/connectors',
    kind: 'uconnector_resource',
    entity_type: 'uconnector_resource',
    entity_id: resource.id,
    tool: 'uconnector_connection_action',
    purpose: 'source',
    description: resource.resource_key,
  } satisfies CanonicalAgentWorkspaceSourceReference
}

function resultForWriteRequest(connection: UconnectorConnection, writeRequestId: string) {
  return {
    title: `${connection.display_name}: write request`,
    url: '/connectors',
    kind: 'uconnector_write_request',
    entity_type: 'uconnector_write_request',
    entity_id: writeRequestId,
    tool: 'uconnector_connection_action',
    purpose: 'result',
    description: 'Prepared write request; not executed externally.',
  } satisfies CanonicalAgentWorkspaceSourceReference
}

function connectionCandidates(connections: UconnectorConnection[]) {
  return connections.map((connection) => summarizeConnection(connection))
}

function summarizeResourceCandidate(resource: UconnectorResource) {
  const operations = resource.operations_json.slice(0, MAX_RESOURCE_CANDIDATE_OPERATIONS)
  return {
    id: resource.id,
    resource_key: resource.resource_key,
    display_name: resource.display_name,
    description: resource.description,
    source_type: resource.source_type,
    sample_path: resource.sample_path,
    operation_count: resource.operations_json.length,
    operations_omitted_count: Math.max(0, resource.operations_json.length - operations.length),
    operations: operations.map((operation) => ({
      method: operation.method,
      path: operation.path,
      operation_id: operation.operation_id ?? null,
      summary: operation.summary ?? null,
      path_parameters: pathParameterNames(operation.path),
    })),
    keywords: resourceAliases(resource).map(normalizeKeyword).filter(Boolean).slice(0, 8),
  }
}

function resourceCandidates(resources: UconnectorResource[]) {
  return resources
    .slice(0, MAX_RESOURCE_CANDIDATES)
    .map((resource) => summarizeResourceCandidate(resource))
}

function normalizeMethod(value: string | null | undefined): string {
  return (value ?? '').trim().toUpperCase()
}

function operationSummary(operation: UconnectorResourceOperation) {
  return {
    method: normalizeMethod(operation.method),
    path: operation.path,
    operation_id: operation.operation_id ?? null,
    summary: operation.summary ?? null,
    path_parameters: pathParameterNames(operation.path),
  }
}

function operationIntent(
  operation: UconnectorResourceOperation
): 'timeline' | 'detail' | 'related' {
  const haystack = normalizeKeyword(
    [operation.path, operation.operation_id, operation.summary].filter(Boolean).join(' ')
  )
  if (
    /(flow|timeline|history|changelog|updates?|activities|activity|mailmessages?|messages?)/.test(
      haystack
    )
  ) {
    return 'timeline'
  }
  if (pathParameterNames(operation.path).length === 1) return 'detail'
  return 'related'
}

function operationIntentRank(operation: UconnectorResourceOperation): number {
  const pathAndId = normalizeKeyword(
    [operation.path, operation.operation_id].filter(Boolean).join(' ')
  )
  const haystack = normalizeKeyword(
    [operation.path, operation.operation_id, operation.summary].filter(Boolean).join(' ')
  )
  if (/(flow|timeline|updates?)/.test(pathAndId)) return 0
  if (/(activities|activity|mailmessages?|messages?)/.test(pathAndId)) return 1
  if (/changelog|history/.test(pathAndId)) return 2
  if (/(flow|timeline|updates?)/.test(haystack)) return 0
  if (/(activities|activity|mailmessages?|messages?)/.test(haystack)) return 1
  if (/changelog|history/.test(haystack)) return 2
  if (pathParameterNames(operation.path).length === 1) return 3
  return 4
}

function fieldBaseAliases(fieldKey: string): string[] {
  const normalized = normalizeKeyword(fieldKey.replace(/_id$/i, ''))
  if (!normalized) return []
  const aliases = new Set([normalized, `${normalized}s`])
  if (normalized === 'org') {
    aliases.add('organization')
    aliases.add('organizations')
  }
  if (normalized.endsWith('y')) {
    aliases.add(`${normalized.slice(0, -1)}ies`)
  }
  return Array.from(aliases)
}

function resourceMatchesLinkedField(resource: UconnectorResource, fieldKey: string): boolean {
  const aliases = fieldBaseAliases(fieldKey)
  if (aliases.length === 0) return false
  const resourceKeys = [
    normalizeKeyword(resource.resource_key),
    normalizeKeyword(resource.display_name),
  ].filter(Boolean)
  return aliases.some((alias) => resourceKeys.some((candidate) => candidate === alias))
}

function operationSupportsLinkedId(operation: UconnectorResourceOperation): boolean {
  if (normalizeMethod(operation.method) !== 'GET') return false
  const pathParams = pathParameterNames(operation.path)
  return pathParams.length === 1 && /(^id$|_id$|Id$)/.test(pathParams[0] ?? '')
}

function operationSupportsExactReferenceRead(operation: UconnectorResourceOperation): boolean {
  if (!operationSupportsLinkedId(operation)) return false
  const normalizedPath = operation.path.trim()
  const haystack = normalizeKeyword(
    [operation.path, operation.operation_id, operation.summary].filter(Boolean).join(' ')
  )
  if (/\/\{[^}]+\}$/.test(normalizedPath)) return true
  return /\b(get|read|retrieve|one|detail|single)\b/.test(haystack)
}

function exactReferenceReadOperations(resource: UconnectorResource): UconnectorResourceOperation[] {
  return resource.operations_json
    .filter(operationSupportsExactReferenceRead)
    .sort((left, right) => operationIntentRank(left) - operationIntentRank(right))
    .slice(0, 2)
}

function extractExternalReferenceId(payload: UconnectorPayload): string | null {
  const explicit = payload.target_external_id?.trim()
  if (explicit) return explicit.replace(/^#\s*/, '').trim()
  const text = payload.search ?? ''
  const hashMatch = /#\s*([A-Za-z0-9._:-]{1,80})/.exec(text)
  if (hashMatch?.[1]) return hashMatch[1].trim()
  const labeledMatch =
    /\b(?:note|notiz|deal|lead|activity|aktivitaet|aktivität|comment|kommentar|id)\s*#?\s*([A-Za-z0-9._:-]{1,80})\b/i.exec(
      text
    )
  return labeledMatch?.[1]?.trim() ?? null
}

function resourceReferencePriority(
  resource: UconnectorResource,
  payload: UconnectorPayload
): number {
  const resourceText = normalizeKeyword(
    [resource.resource_key, resource.display_name, resource.description].filter(Boolean).join(' ')
  )
  const searchText = normalizeKeyword(payload.search)
  let score = 0
  if (
    /\b(notes?|notiz(?:en)?|comments?|kommentare?|mentions?|erw[aä]hn|logs?|messages?|activity|activities|aktivit[aä]t)\b/.test(
      searchText
    )
  ) {
    if (/\b(notes?|notiz(?:en)?)\b/.test(resourceText)) score += 120
    if (/\b(comments?|kommentare?)\b/.test(resourceText)) score += 80
    if (/\b(activity|activities|aktivit[aä]t|logs?|messages?)\b/.test(resourceText)) score += 60
  }
  if (/@/.test(payload.search ?? '')) {
    if (/\b(notes?|notiz(?:en)?)\b/.test(resourceText)) score += 70
    if (/\b(comments?|kommentare?|activity|activities|messages?)\b/.test(resourceText)) score += 40
  }
  if (/\b(deal|deals|opportunity|opportunities)\b/.test(searchText)) {
    if (/\b(deal|deals|opportunity|opportunities)\b/.test(resourceText)) score += 35
  }
  if (/\b(notes?|notiz(?:en)?)\b/.test(resourceText)) score += 30
  if (/\b(deal|deals)\b/.test(resourceText)) score += 10
  return score
}

function referenceResolutionCandidates(
  resources: UconnectorResource[],
  payload: UconnectorPayload
): Array<{
  resource: UconnectorResource
  operations: UconnectorResourceOperation[]
  score: number
}> {
  const explicitResource = payload.resource_key || payload.resource_keyword
  return resources
    .map((resource) => ({
      resource,
      operations: exactReferenceReadOperations(resource),
      score: resourceReferencePriority(resource, payload),
    }))
    .filter((candidate) => candidate.operations.length > 0)
    .filter((candidate) => {
      if (!explicitResource) return true
      const aliases = resourceAliases(candidate.resource).map(normalizeKeyword)
      const selector = normalizeKeyword(explicitResource)
      return aliases.some((alias) => alias === selector || alias.includes(selector))
    })
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score
      return left.resource.resource_key.localeCompare(right.resource.resource_key)
    })
    .slice(0, MAX_REFERENCE_RESOLUTION_CANDIDATES)
}

function listReadOperations(resource: UconnectorResource): UconnectorResourceOperation[] {
  return resource.operations_json
    .filter((operation) => {
      if (normalizeMethod(operation.method) !== 'GET') return false
      return pathParameterNames(operation.path).length === 0
    })
    .sort((left, right) => {
      const leftHaystack = normalizeKeyword(
        [left.operation_id, left.summary, left.path].filter(Boolean).join(' ')
      )
      const rightHaystack = normalizeKeyword(
        [right.operation_id, right.summary, right.path].filter(Boolean).join(' ')
      )
      const rank = (value: string) => {
        if (/\b(search|find)\b/.test(value)) return 0
        if (/\b(list|get|read)\b/.test(value)) return 1
        return 2
      }
      return rank(leftHaystack) - rank(rightHaystack)
    })
    .slice(0, 2)
}

function clueReferenceResolutionCandidates(
  resources: UconnectorResource[],
  payload: UconnectorPayload
): Array<{
  resource: UconnectorResource
  operations: UconnectorResourceOperation[]
  score: number
}> {
  const explicitResource = payload.resource_key || payload.resource_keyword
  return resources
    .map((resource) => ({
      resource,
      operations: listReadOperations(resource),
      score: resourceReferencePriority(resource, payload),
    }))
    .filter((candidate) => candidate.operations.length > 0)
    .filter((candidate) => {
      if (!explicitResource) return true
      const aliases = resourceAliases(candidate.resource).map(normalizeKeyword)
      const selector = normalizeKeyword(explicitResource)
      return aliases.some((alias) => alias === selector || alias.includes(selector))
    })
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score
      return left.resource.resource_key.localeCompare(right.resource.resource_key)
    })
    .slice(0, MAX_REFERENCE_RESOLUTION_CANDIDATES)
}

const CLUE_STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'as',
  'at',
  'by',
  'der',
  'die',
  'das',
  'den',
  'dem',
  'des',
  'du',
  'dir',
  'er',
  'es',
  'for',
  'from',
  'habe',
  'haben',
  'hat',
  'ich',
  'im',
  'in',
  'ist',
  'mit',
  'of',
  'on',
  'or',
  'the',
  'to',
  'und',
  'von',
  'was',
  'wer',
  'wie',
  'wo',
  'zu',
  'alle',
  'all',
  'data',
  'daten',
  'deal',
  'details',
  'history',
  'komplett',
  'kompletten',
  'verlauf',
])

function clueTerms(search: string | null | undefined): string[] {
  return Array.from(
    new Set(
      normalizeKeyword(search)
        .split(' ')
        .map((term) => term.trim())
        .filter((term) => term.length >= 2)
        .filter((term) => !CLUE_STOP_WORDS.has(term))
    )
  ).slice(0, 20)
}

function scoreClueRecord(
  record: Record<string, unknown>,
  search: string | null | undefined
): { score: number; matched_terms: string[]; missing_terms: string[] } {
  const terms = clueTerms(search)
  if (terms.length === 0) {
    return { score: 0, matched_terms: [], missing_terms: [] }
  }

  const haystack = normalizeKeyword(stringifySearchable(record))
  const matched = terms.filter((term) => haystack.includes(term))
  const missing = terms.filter((term) => !haystack.includes(term))
  let score = matched.length * 10
  if (matched.length === terms.length) score += 80
  if (matched.length >= Math.max(2, Math.ceil(terms.length * 0.7))) score += 30
  if (firstUsableValue(record.id) || firstUsableValue(record.external_id)) score += 5
  return { score, matched_terms: matched, missing_terms: missing }
}

function clueMatchThreshold(search: string | null | undefined): number {
  const terms = clueTerms(search)
  if (terms.length <= 2) return 20
  return Math.max(30, Math.ceil(terms.length * 0.45) * 10)
}

function stableRecordKey(record: Record<string, unknown>): string {
  const id =
    firstUsableValue(record.id) ??
    firstUsableValue(record.external_id) ??
    firstUsableValue(record.uuid)
  if (id) return id
  return stringifySearchable(record).slice(0, 500)
}

async function queryCachedClueRecords(params: {
  service: UniversalConnectorService
  tenantId: string
  connectionId: string
  resourceKey: string
  search: string | null | undefined
}): Promise<UconnectorRecord[]> {
  const terms = clueTerms(params.search)
    .filter((term) => term.length >= 3)
    .slice(0, 8)
  const searches = terms.length > 0 ? terms : [null]
  const recordsById = new Map<string, UconnectorRecord>()

  for (const search of searches) {
    const query = await params.service.queryRecords(
      params.tenantId,
      params.connectionId,
      params.resourceKey,
      {
        search,
        limit: MAX_RECORD_LIMIT,
      }
    )
    for (const record of query.records) {
      recordsById.set(record.id, record)
    }
  }

  return Array.from(recordsById.values())
}

function buildReferenceNextToolCalls(matches: Array<Record<string, unknown>>) {
  return matches
    .flatMap((match) =>
      Array.isArray(match.linked_entity_candidates) ? match.linked_entity_candidates : []
    )
    .flatMap((candidate: any) =>
      Array.isArray(candidate?.operations)
        ? candidate.operations
            .filter((operation: any) => operation?.intent === 'timeline')
            .map((operation: any) => operation.next_tool_call)
            .filter(Boolean)
        : []
    )
    .slice(0, 10)
}

function shouldReadLinkedContextOperation(operation: UconnectorResourceOperation): boolean {
  const haystack = normalizeKeyword(
    [operation.path, operation.operation_id, operation.summary].filter(Boolean).join(' ')
  )
  return /(flow|timeline|updates?|history|changelog|mailmessages?|messages?|activities|activity|files?|participants?|followers?)/.test(
    haystack
  )
}

async function readLinkedContextForMatches(params: {
  service: UniversalConnectorService
  tenantId: string
  actorId: string | null
  connection: UconnectorConnection
  resources: UconnectorResource[]
  matches: Array<Record<string, unknown>>
  payload: UconnectorPayload
}) {
  const sections: Array<Record<string, unknown>> = []
  const errors: Array<Record<string, unknown>> = []
  const seen = new Set<string>()
  const linkedCandidates = params.matches.flatMap((match) =>
    Array.isArray(match.linked_entity_candidates) ? match.linked_entity_candidates : []
  )

  for (const candidate of linkedCandidates) {
    const operations = Array.isArray((candidate as any)?.operations)
      ? ((candidate as any).operations as Array<Record<string, unknown>>)
      : []
    for (const operationCandidate of operations) {
      if (sections.length >= MAX_LINKED_CONTEXT_READS) break
      const nextToolCall = operationCandidate.next_tool_call as
        | { payload?: Record<string, unknown> }
        | undefined
      const nextPayload = nextToolCall?.payload
      if (!nextPayload) continue
      const resourceKey =
        typeof nextPayload.resource_key === 'string' ? nextPayload.resource_key : null
      if (!resourceKey) continue
      const resource = params.resources.find((item) => item.resource_key === resourceKey)
      if (!resource) continue
      const operation = resource.operations_json.find((item) => {
        if (
          typeof nextPayload.operation_id === 'string' &&
          item.operation_id === nextPayload.operation_id
        ) {
          return true
        }
        if (
          typeof nextPayload.operation_path === 'string' &&
          item.path === nextPayload.operation_path
        ) {
          return true
        }
        return false
      })
      if (!operation || !shouldReadLinkedContextOperation(operation)) continue
      const key = `${resource.resource_key}:${operation.operation_id ?? operation.path}:${JSON.stringify(
        nextPayload.path_params ?? {}
      )}`
      if (seen.has(key)) continue
      seen.add(key)

      try {
        const read = await params.service.executeReadOperation(
          params.tenantId,
          params.connection.id,
          resource.resource_key,
          {
            operation,
            path_params:
              nextPayload.path_params && typeof nextPayload.path_params === 'object'
                ? (nextPayload.path_params as Record<string, UconnectorParamValue>)
                : {},
            query_params: {},
            response_root_path: null,
            limit: DEFAULT_READ_LIMIT,
          }
        )
        const records = Array.isArray(read.records)
          ? read.records.filter(
              (record): record is Record<string, unknown> =>
                Boolean(record) && typeof record === 'object' && !Array.isArray(record)
            )
          : []
        const persisted = await params.service.persistReadRecordsForTool(
          params.tenantId,
          params.actorId,
          params.connection.id,
          resource.resource_key,
          records,
          'linked_context_read'
        )
        sections.push({
          source_field: (candidate as any)?.source_field ?? null,
          external_id: (candidate as any)?.external_id ?? null,
          resource: summarizeResource(resource),
          operation: operationSummary(operation),
          persisted_read: persisted.run
            ? {
                sync_run_id: persisted.run.id,
                record_count: persisted.records.length,
              }
            : null,
          read: {
            ...read,
            records,
            matched_record_count: records.length,
          },
        })
      } catch (error) {
        errors.push({
          source_field: (candidate as any)?.source_field ?? null,
          external_id: (candidate as any)?.external_id ?? null,
          resource: summarizeResource(resource),
          operation: operationSummary(operation),
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    if (sections.length >= MAX_LINKED_CONTEXT_READS) break
  }

  return {
    coverage: errors.length > 0 ? 'partial' : 'bounded',
    section_count: sections.length,
    sections,
    errors: errors.slice(0, 10),
    error_count: errors.length,
    omitted_read_count: Math.max(0, seen.size - sections.length),
  }
}

async function scanClueReferenceCandidates(params: {
  ctx: CanonicalAgentExecutorContext
  service: UniversalConnectorService
  tenantId: string
  actorId: string | null
  connection: UconnectorConnection
  resources: UconnectorResource[]
  payload: UconnectorPayload
  candidates: Array<{
    resource: UconnectorResource
    operations: UconnectorResourceOperation[]
    score: number
  }>
}): Promise<{
  matches: Array<Record<string, unknown>>
  attempted: Array<Record<string, unknown>>
}> {
  const requestedPageSize =
    typeof params.payload.page_size === 'number' &&
    params.payload.page_size > DEFAULT_SYNC_PAGE_SIZE
      ? params.payload.page_size
      : undefined
  const requestedMaxPages =
    typeof params.payload.max_pages === 'number' &&
    params.payload.max_pages > DEFAULT_SYNC_MAX_PAGES
      ? params.payload.max_pages
      : undefined
  const pageSize = boundPositiveInt(
    requestedPageSize,
    DEFAULT_REFERENCE_SCAN_PAGE_SIZE,
    MAX_REFERENCE_SCAN_PAGE_SIZE
  )
  const maxPages = boundPositiveInt(
    requestedMaxPages,
    DEFAULT_REFERENCE_SCAN_MAX_PAGES,
    MAX_REFERENCE_SCAN_MAX_PAGES
  )
  const threshold = clueMatchThreshold(params.payload.search)
  const matches: Array<Record<string, unknown>> = []
  const attempted: Array<Record<string, unknown>> = []
  const seenMatchKeys = new Set<string>()

  for (const candidate of params.candidates) {
    const freshness = await refreshResourceForToolRead({
      ctx: params.ctx,
      service: params.service,
      tenantId: params.tenantId,
      actorId: params.actorId,
      connection: params.connection,
      resource: candidate.resource,
      reason: 'resolve_reference_clue_search',
    })
    if (freshness.status !== 'setup_required') {
      try {
        const cachedRecords = await queryCachedClueRecords({
          service: params.service,
          tenantId: params.tenantId,
          connectionId: params.connection.id,
          resourceKey: candidate.resource.resource_key,
          search: params.payload.search,
        })
        const operation = candidate.operations[0] ?? null
        const operationMatches: Array<Record<string, unknown>> = []
        for (const record of cachedRecords) {
          const score = scoreClueRecord(record.payload_json, params.payload.search)
          if (score.score < threshold) continue
          const matchKey = `${candidate.resource.resource_key}:${record.external_id}`
          if (seenMatchKeys.has(matchKey)) continue
          seenMatchKeys.add(matchKey)
          const linkedEntityCandidates = buildLinkedEntityCandidates({
            records: [record.payload_json],
            resources: params.resources,
            connectionId: params.connection.id,
            payload: params.payload,
          })
          operationMatches.push({
            resource: summarizeResource(candidate.resource),
            operation: operation ? operationSummary(operation) : null,
            resolution_mode: 'clue_search',
            source_mode: 'refreshed_records_clue_search',
            match_score: score.score,
            matched_terms: score.matched_terms,
            missing_terms: score.missing_terms,
            matched_record: record.payload_json,
            synced_record: summarizeRecord(record),
            freshness,
            read: {
              records: [record.payload_json],
              record_count: cachedRecords.length,
              matched_record_count: 1,
            },
            linked_entity_candidates: linkedEntityCandidates,
          })
        }
        operationMatches.sort((left, right) => {
          const leftScore = typeof left.match_score === 'number' ? left.match_score : 0
          const rightScore = typeof right.match_score === 'number' ? right.match_score : 0
          return rightScore - leftScore
        })
        matches.push(...operationMatches.slice(0, MAX_REFERENCE_RESOLUTION_CANDIDATES))
        attempted.push({
          resource: summarizeResource(candidate.resource),
          operation: operation ? operationSummary(operation) : null,
          source_mode: 'refreshed_records_clue_search',
          freshness,
          cached_record_count: cachedRecords.length,
          matched_record_count: operationMatches.length,
        })
      } catch (error) {
        attempted.push({
          resource: summarizeResource(candidate.resource),
          source_mode: 'refreshed_records_clue_search',
          freshness,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      if (matches.length > 0) break
      continue
    }

    for (const operation of candidate.operations) {
      const scannedKeys = new Set<string>()
      let scannedRecordCount = 0
      let pagesScanned = 0
      let repeatedPage = false
      const operationMatches: Array<Record<string, unknown>> = []

      try {
        for (let page = 0; page < maxPages.value; page += 1) {
          pagesScanned = page + 1
          const queryParams = {
            ...(params.payload.query_params ?? {}),
            limit: pageSize.value,
            start: page * pageSize.value,
          }
          const read = await params.service.executeReadOperation(
            params.tenantId,
            params.connection.id,
            candidate.resource.resource_key,
            {
              operation,
              query_params: queryParams,
              response_root_path: params.payload.response_root_path ?? null,
              limit: pageSize.value,
            }
          )
          const records = Array.isArray(read.records)
            ? read.records.filter(
                (record): record is Record<string, unknown> =>
                  Boolean(record) && typeof record === 'object' && !Array.isArray(record)
              )
            : []

          let newRecordCount = 0
          for (const record of records) {
            const key = stableRecordKey(record)
            if (!scannedKeys.has(key)) {
              scannedKeys.add(key)
              scannedRecordCount += 1
              newRecordCount += 1
            }
            const score = scoreClueRecord(record, params.payload.search)
            if (score.score < threshold) continue
            const matchKey = `${candidate.resource.resource_key}:${key}`
            if (seenMatchKeys.has(matchKey)) continue
            seenMatchKeys.add(matchKey)
            const linkedEntityCandidates = buildLinkedEntityCandidates({
              records: [record],
              resources: params.resources,
              connectionId: params.connection.id,
              payload: params.payload,
            })
            operationMatches.push({
              resource: summarizeResource(candidate.resource),
              operation: operationSummary(operation),
              resolution_mode: 'clue_search',
              match_score: score.score,
              matched_terms: score.matched_terms,
              missing_terms: score.missing_terms,
              matched_record: record,
              read: {
                ...read,
                records: [record],
                matched_record_count: 1,
              },
              linked_entity_candidates: linkedEntityCandidates,
            })
          }

          if (records.length < pageSize.value) break
          if (page > 0 && newRecordCount === 0) {
            repeatedPage = true
            break
          }
        }

        operationMatches.sort((left, right) => {
          const leftScore = typeof left.match_score === 'number' ? left.match_score : 0
          const rightScore = typeof right.match_score === 'number' ? right.match_score : 0
          return rightScore - leftScore
        })
        matches.push(...operationMatches.slice(0, MAX_REFERENCE_RESOLUTION_CANDIDATES))
        attempted.push({
          resource: summarizeResource(candidate.resource),
          operation: operationSummary(operation),
          source_mode: 'live_clue_scan',
          pages_scanned: pagesScanned,
          page_size: pageSize.value,
          scanned_record_count: scannedRecordCount,
          matched_record_count: operationMatches.length,
          repeated_page_detected: repeatedPage,
        })
      } catch (error) {
        attempted.push({
          resource: summarizeResource(candidate.resource),
          operation: operationSummary(operation),
          source_mode: 'live_clue_scan',
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    if (matches.length > 0) break
  }

  matches.sort((left, right) => {
    const leftScore = typeof left.match_score === 'number' ? left.match_score : 0
    const rightScore = typeof right.match_score === 'number' ? right.match_score : 0
    return rightScore - leftScore
  })
  return {
    matches: matches.slice(0, MAX_REFERENCE_RESOLUTION_CANDIDATES),
    attempted,
  }
}

function linkedIdEntries(
  record: Record<string, unknown>
): Array<{ field_key: string; value: string }> {
  const entries: Array<{ field_key: string; value: string }> = []
  const visit = (value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return
    for (const [key, candidate] of Object.entries(value as Record<string, unknown>)) {
      if (/_id$/i.test(key)) {
        const usable = firstUsableValue(candidate)
        if (usable) entries.push({ field_key: key, value: usable })
      }
    }
  }
  visit(record)
  visit(record.data)
  return entries
}

function buildLinkedEntityCandidates(params: {
  records: Record<string, unknown>[]
  resources: UconnectorResource[]
  connectionId: string
  payload: UconnectorPayload
}): Array<Record<string, unknown>> {
  const candidates: Array<Record<string, unknown>> = []
  const seen = new Set<string>()
  for (const record of params.records.slice(0, 20)) {
    for (const entry of linkedIdEntries(record)) {
      for (const resource of params.resources) {
        if (!resourceMatchesLinkedField(resource, entry.field_key)) continue
        const operations = resource.operations_json
          .filter(operationSupportsLinkedId)
          .map((operation) => ({
            ...operationSummary(operation),
            intent: operationIntent(operation),
            next_tool_call: {
              tool_name: 'uconnector_connection_action',
              payload: {
                action: 'execute_read_operation',
                connection_id: params.connectionId,
                connection_keyword: params.payload.connection_keyword,
                resource_key: resource.resource_key,
                operation_id: operation.operation_id ?? undefined,
                operation_path: operation.operation_id ? undefined : operation.path,
                path_params: {
                  [pathParameterNames(operation.path)[0] ?? 'id']: entry.value,
                },
              },
            },
          }))
          .sort((left, right) => {
            const leftOperation = resource.operations_json.find(
              (operation) =>
                (operation.operation_id ?? operation.path) === (left.operation_id ?? left.path)
            )
            const rightOperation = resource.operations_json.find(
              (operation) =>
                (operation.operation_id ?? operation.path) === (right.operation_id ?? right.path)
            )
            return (
              operationIntentRank(leftOperation ?? left) -
              operationIntentRank(rightOperation ?? right)
            )
          })
          .slice(0, MAX_LINKED_ENTITY_OPERATIONS)
        if (operations.length === 0) continue
        const key = `${entry.field_key}:${entry.value}:${resource.resource_key}`
        if (seen.has(key)) continue
        seen.add(key)
        candidates.push({
          source_field: entry.field_key,
          external_id: entry.value,
          resource_key: resource.resource_key,
          resource_display_name: resource.display_name,
          recommended_for_history_or_detail: operations.some(
            (operation) => operation.intent === 'timeline'
          ),
          operations,
        })
        if (candidates.length >= MAX_LINKED_ENTITY_CANDIDATES) return candidates
      }
    }
  }
  return candidates
}

function operationScore(
  operation: UconnectorResourceOperation,
  selector: {
    operation_id?: string
    operation_path?: string
    operation_keyword?: string
  }
): number {
  let score = 0
  const normalizedOperationId = normalizeKeyword(operation.operation_id)
  const normalizedPath = normalizeKeyword(operation.path)
  const normalizedSummary = normalizeKeyword(operation.summary)
  if (selector.operation_id) {
    const normalized = normalizeKeyword(selector.operation_id)
    if (normalizedOperationId === normalized) score = Math.max(score, 120)
    else if (normalizedOperationId.includes(normalized)) score = Math.max(score, 80)
  }
  if (selector.operation_path) {
    const normalized = normalizeKeyword(selector.operation_path)
    if (normalizedPath === normalized) score = Math.max(score, 120)
    else if (normalizedPath.includes(normalized) || normalized.includes(normalizedPath)) {
      score = Math.max(score, 90)
    }
  }
  if (selector.operation_keyword) {
    const normalized = normalizeKeyword(selector.operation_keyword)
    if (normalized) {
      for (const alias of operationAliases(operation)) {
        const aliasScore = scoreKeywordMatch(normalized, [alias])
        if (aliasScore > 0) score = Math.max(score, aliasScore)
      }
      if (normalizedSummary.includes(normalized)) score = Math.max(score, 70)
    }
  }
  return score
}

function resolveOperation(params: {
  resource: UconnectorResource
  selector: {
    operation_id?: string
    operation_path?: string
    operation_keyword?: string
  }
  defaultRole?: 'list' | 'detail'
  requireGet?: boolean
}): { operation: UconnectorResourceOperation } | { error: string } {
  const { resource, selector, defaultRole = 'list', requireGet = true } = params
  const operations = resource.operations_json.filter((operation) =>
    requireGet ? normalizeMethod(operation.method) === 'GET' : true
  )
  if (operations.length === 0) {
    return {
      error: formatStructuredError({
        error_code: 'NOT_FOUND',
        message: requireGet
          ? 'No safe GET operation is available for this uConnector resource.'
          : 'No operation is available for this uConnector resource.',
        detected: { resource: summarizeResource(resource) },
        runtime_retryable: false,
        planner_retryable: true,
      }),
    }
  }

  const hasExplicitSelector = Boolean(
    selector.operation_id || selector.operation_path || selector.operation_keyword
  )
  if (!hasExplicitSelector) {
    const preferred =
      defaultRole === 'detail'
        ? operations.find((operation) => pathParameterNames(operation.path).length > 0)
        : operations.find((operation) => pathParameterNames(operation.path).length === 0)
    return { operation: preferred ?? operations[0]! }
  }

  const scored = operations
    .map((operation) => ({
      operation,
      score: operationScore(operation, selector),
    }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score)

  if (scored.length === 0) {
    return {
      error: formatStructuredError({
        error_code: 'NOT_FOUND',
        message: 'No uConnector operation matched the provided selector.',
        detected: {
          resource: summarizeResource(resource),
          selector,
          candidates: operations.map(operationSummary),
        },
        runtime_retryable: false,
        planner_retryable: true,
      }),
    }
  }

  const bestScore = scored[0]!.score
  const best = scored.filter((entry) => entry.score === bestScore)
  if (best.length > 1) {
    return {
      error: formatStructuredError({
        error_code: 'AMBIGUOUS_MATCH',
        message: 'The uConnector operation selector matched multiple operations.',
        detected: {
          selector,
          candidates: best.map((entry) => operationSummary(entry.operation)),
        },
        recovery: {
          strategy: 'retry_with_operation_id_or_exact_operation_path',
          tool_name: 'uconnector_connection_action',
        },
        runtime_retryable: false,
        planner_retryable: true,
      }),
    }
  }

  return { operation: best[0]!.operation }
}

function capabilityScore(
  resource: UconnectorResource,
  operation: UconnectorResourceOperation,
  query: string
) {
  const normalizedQuery = normalizeKeyword(query)
  if (!normalizedQuery) return 0
  const terms = normalizedQuery.split(' ').filter(Boolean)
  const resourceText = normalizeKeyword(
    [
      resource.resource_key,
      resource.display_name,
      resource.description,
      operation.method,
      operation.path,
      operation.operation_id,
      operation.summary,
      JSON.stringify(resource.schema_json ?? {}),
    ]
      .filter(Boolean)
      .join(' ')
  )
  if (!resourceText) return 0
  let score = 0
  if (resourceText.includes(normalizedQuery)) score += 80
  for (const term of terms) {
    if (resourceText.includes(term)) score += 20
  }
  if (normalizeMethod(operation.method) === 'GET') score += 10
  if (pathParameterNames(operation.path).length === 0) score += 3
  return score
}

function summarizeCapability(resource: UconnectorResource, operation: UconnectorResourceOperation) {
  return {
    resource_key: resource.resource_key,
    resource_display_name: resource.display_name,
    resource_description: resource.description,
    operation: operationSummary(operation),
    safe_to_execute_from_chat: normalizeMethod(operation.method) === 'GET',
  }
}

function stringifySearchable(value: unknown): string {
  if (value == null) return ''
  if (typeof value === 'string') return value.toLowerCase()
  try {
    return JSON.stringify(value).toLowerCase()
  } catch {
    return String(value).toLowerCase()
  }
}

function matchesSearch(value: unknown, search: string | null | undefined): boolean {
  const terms = normalizeKeyword(search).split(' ').filter(Boolean)
  if (terms.length === 0) return true
  const haystack = stringifySearchable(value)
  return terms.every((term) => haystack.includes(term))
}

function firstUsableValue(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return null
}

function valueFromParentRecord(
  parent: Record<string, unknown>,
  variableName: string,
  explicitPath?: string
): string | null {
  const candidates = uniqueStrings([
    explicitPath,
    variableName,
    variableName.replace(/Id$/, '_id'),
    variableName.replace(/_id$/, '.id'),
    'id',
    'external_id',
    'uuid',
  ])
  for (const path of candidates) {
    const value = firstUsableValue(getValueAtPath(parent, path))
    if (value) return value
  }
  return null
}

async function resourceCountByConnection(
  service: UniversalConnectorService,
  tenantId: string,
  connections: UconnectorConnection[]
): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  await Promise.all(
    connections.map(async (connection) => {
      const resources = await service.listResources(tenantId, connection.id).catch(() => [])
      counts.set(connection.id, resources.length)
    })
  )
  return counts
}

async function resolveConnection(params: {
  service: UniversalConnectorService
  tenantId: string
  payload: UconnectorPayload
}): Promise<{ connection: UconnectorConnection } | { error: string }> {
  const { service, tenantId, payload } = params
  const connections = await service.listConnections(tenantId)
  if (payload.connection_id) {
    const connection = connections.find((item) => item.id === payload.connection_id)
    if (!connection) {
      return {
        error: formatStructuredError({
          error_code: 'NOT_FOUND',
          message: 'uConnector connection not found for this tenant.',
          detected: {
            connection_id: payload.connection_id,
            candidates: connectionCandidates(connections),
          },
          runtime_retryable: false,
          planner_retryable: true,
        }),
      }
    }
    return { connection }
  }

  const keyword = payload.connection_keyword?.trim()
  if (!keyword) {
    return {
      error: validationError('Provide connection_id or connection_keyword.', {
        candidates: connectionCandidates(connections),
      }),
    }
  }

  const scored = connections
    .map((connection) => ({
      connection,
      score: scoreKeywordMatch(keyword, connectionAliases(connection)),
    }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score)

  if (scored.length === 0) {
    return {
      error: formatStructuredError({
        error_code: 'NOT_FOUND',
        message: 'No uConnector connection matched the provided keyword.',
        detected: { connection_keyword: keyword, candidates: connectionCandidates(connections) },
        runtime_retryable: false,
        planner_retryable: true,
      }),
    }
  }

  const bestScore = scored[0]!.score
  const best = scored.filter((entry) => entry.score === bestScore)
  if (best.length > 1) {
    return {
      error: formatStructuredError({
        error_code: 'AMBIGUOUS_MATCH',
        message: 'The uConnector connection keyword matched multiple connections.',
        detected: {
          connection_keyword: keyword,
          candidates: best.map((entry) => summarizeConnection(entry.connection)),
        },
        recovery: {
          strategy: 'retry_with_connection_id_or_more_specific_connection_keyword',
          tool_name: 'uconnector_connection_action',
        },
        runtime_retryable: false,
        planner_retryable: true,
      }),
    }
  }

  return { connection: best[0]!.connection }
}

async function resolveResource(params: {
  service: UniversalConnectorService
  tenantId: string
  connection: UconnectorConnection
  payload: UconnectorPayload
}): Promise<
  | { resource: UconnectorResource }
  | { error: string; resources: UconnectorResource[] }
  | { selectionRequired: Record<string, unknown>; resources: UconnectorResource[] }
> {
  const { service, tenantId, connection, payload } = params
  const resources = await service.listResources(tenantId, connection.id)
  if (payload.resource_key) {
    const resource = resources.find((item) => item.resource_key === payload.resource_key)
    if (!resource) {
      return {
        resources,
        error: formatStructuredError({
          error_code: 'NOT_FOUND',
          message: 'uConnector resource not found for this connection.',
          detected: {
            connection_id: connection.id,
            resource_key: payload.resource_key,
            candidates: resourceCandidates(resources),
          },
          runtime_retryable: false,
          planner_retryable: true,
        }),
      }
    }
    return { resource }
  }

  const keyword = payload.resource_keyword?.trim()
  if (!keyword && resources.length === 1) {
    return { resource: resources[0]! }
  }

  if (!keyword) {
    return {
      resources,
      selectionRequired: {
        action: payload.action,
        source_mode: 'capability_discovery',
        selection_required: 'resource',
        message: 'Choose a uConnector resource before reading or querying external app data.',
        connection: summarizeConnection(connection, resources.length),
        resource_count: resources.length,
        resource_candidates: resourceCandidates(resources),
        resource_candidates_omitted_count: Math.max(0, resources.length - MAX_RESOURCE_CANDIDATES),
        next_tool_call: {
          tool_name: 'uconnector_connection_action',
          required: ['connection_id or connection_keyword', 'resource_key or resource_keyword'],
          suggestion:
            'Use search_capabilities/list_resources to select the resource, then retry the read/query action with resource_key/resource_keyword.',
        },
      },
    }
  }

  const scored = resources
    .map((resource) => ({
      resource,
      score: scoreKeywordMatch(keyword, resourceAliases(resource)),
    }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score)

  if (scored.length === 0) {
    return {
      resources,
      error: formatStructuredError({
        error_code: 'NOT_FOUND',
        message: 'No uConnector resource matched the provided keyword.',
        detected: {
          connection: summarizeConnection(connection, resources.length),
          resource_keyword: keyword,
          candidates: resourceCandidates(resources),
        },
        runtime_retryable: false,
        planner_retryable: true,
      }),
    }
  }

  const bestScore = scored[0]!.score
  const best = scored.filter((entry) => entry.score === bestScore)
  if (best.length > 1) {
    return {
      resources,
      error: formatStructuredError({
        error_code: 'AMBIGUOUS_MATCH',
        message: 'The uConnector resource keyword matched multiple resources.',
        detected: {
          resource_keyword: keyword,
          candidates: best.map((entry) => summarizeResource(entry.resource)),
        },
        recovery: {
          strategy: 'retry_with_resource_key_or_more_specific_resource_keyword',
          tool_name: 'uconnector_connection_action',
        },
        runtime_retryable: false,
        planner_retryable: true,
      }),
    }
  }

  return { resource: best[0]!.resource }
}

function writePayloadError(payload: UconnectorPayload): string | null {
  if (!payload.operation_role) return 'operation_role is required for write-request actions.'
  if (!payload.payload_json || typeof payload.payload_json !== 'object') {
    return 'payload_json is required for write-request actions.'
  }
  return null
}

async function listResourcesWithActivation(
  service: UniversalConnectorService,
  tenantId: string,
  connection: UconnectorConnection
) {
  const resources = await service.listResources(tenantId, connection.id)
  const summaries = await Promise.all(
    resources.map(async (resource) => {
      const activation = await service
        .getResourceActivation(tenantId, connection.id, resource.resource_key)
        .catch(() => null)
      return summarizeResource(resource, activation)
    })
  )
  return { resources, summaries }
}

async function refreshResourceForToolRead(params: {
  ctx: CanonicalAgentExecutorContext
  service: UniversalConnectorService
  tenantId: string
  actorId: string | null
  connection: UconnectorConnection
  resource: UconnectorResource
  reason: string
}): Promise<UconnectorToolFreshness> {
  await params.ctx.input.progress?.({
    label: `Checking ${params.connection.display_name} ${params.resource.display_name} for new records`,
    progressKey: 'uconnector.freshness_check',
  })
  const freshness = await params.service.ensureResourceFreshForToolRead(
    params.tenantId,
    params.actorId,
    params.connection.id,
    params.resource.resource_key,
    { reason: params.reason }
  )
  const label =
    freshness.status === 'synced'
      ? `Loaded ${freshness.records_synced} new or updated ${params.resource.display_name} records`
      : freshness.status === 'already_running'
        ? `${params.resource.display_name} refresh is already running`
        : freshness.status === 'setup_required'
          ? `${params.resource.display_name} needs activation before cached search`
          : freshness.status === 'failed'
            ? `${params.resource.display_name} API refresh failed; using cached records`
            : `${params.resource.display_name} API refresh skipped`
  await params.ctx.input.progress?.({
    label,
    progressKey: `uconnector.freshness_${freshness.status}`,
  })
  return freshness
}

function resourceSetupRequiredResult(params: {
  action: UconnectorAction
  connection: UconnectorConnection
  resource: UconnectorResource
  freshness: UconnectorToolFreshness
}) {
  return {
    action: params.action,
    source_mode: 'setup_required',
    connection: summarizeConnection(params.connection),
    resource: summarizeResource(params.resource),
    freshness: params.freshness,
    message:
      'This uConnector resource must be activated before SARA can automatically load fresh API records and search persisted data.',
    suggested_next_step:
      'Open Settings > uConnector, activate this resource with an external id path and useful field maps, then retry the request.',
    suggested_sources: [
      sourceForConnection(params.connection),
      sourceForResource(params.connection, params.resource),
    ],
  }
}

export async function executeCanonicalAgentUconnectorTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  if (ctx.input.toolName !== 'uconnector_connection_action') {
    return null
  }

  const service = new UniversalConnectorService(ctx.db as any)
  const payload = ctx.parsed.data as UconnectorPayload
  const tenantId = ctx.input.tenantId
  const actorId = ctx.input.userId ?? null

  if (payload.action === 'list_connections') {
    const connections = await service.listConnections(tenantId)
    const counts = await resourceCountByConnection(service, tenantId, connections)
    return stringifyResult(ctx, {
      action: payload.action,
      connections: connections.map((connection) =>
        summarizeConnection(connection, counts.get(connection.id))
      ),
      suggested_sources: connections.map(sourceForConnection),
    })
  }

  const resolvedConnection = await resolveConnection({ service, tenantId, payload })
  if ('error' in resolvedConnection) return resolvedConnection.error
  const { connection } = resolvedConnection

  if (payload.action === 'describe_connection' || payload.action === 'list_resources') {
    const { resources, summaries } = await listResourcesWithActivation(
      service,
      tenantId,
      connection
    )
    return stringifyResult(ctx, {
      action: payload.action,
      connection: summarizeConnection(connection, resources.length),
      resources: summaries,
      suggested_sources: [
        sourceForConnection(connection),
        ...resources.map((resource) => sourceForResource(connection, resource)),
      ],
    })
  }

  if (payload.action === 'search_capabilities') {
    const limit = boundPositiveInt(payload.limit, DEFAULT_CAPABILITY_LIMIT, MAX_CAPABILITY_LIMIT)
    const resources = await service.listResources(tenantId, connection.id)
    const query = payload.search ?? payload.resource_keyword ?? payload.operation_keyword ?? ''
    if (!query.trim()) {
      return validationError('search, resource_keyword, or operation_keyword is required.')
    }
    const matches = resources
      .flatMap((resource) =>
        resource.operations_json.map((operation) => ({
          resource,
          operation,
          score: capabilityScore(resource, operation, query),
        }))
      )
      .filter((entry) => entry.score > 0)
      .sort((left, right) => right.score - left.score)
      .slice(0, limit.value)

    return stringifyResult(ctx, {
      action: payload.action,
      source_mode: 'capability_discovery',
      query,
      connection: summarizeConnection(connection, resources.length),
      capabilities: matches.map((entry) => summarizeCapability(entry.resource, entry.operation)),
      applied_runtime_limits: appliedRuntimeLimits({ limit }),
      suggested_sources: [
        sourceForConnection(connection),
        ...Array.from(
          new Map(matches.map((entry) => [entry.resource.id, entry.resource])).values()
        ).map((resource) => sourceForResource(connection, resource)),
      ],
    })
  }

  if (payload.action === 'resolve_reference') {
    const targetExternalId = extractExternalReferenceId(payload)
    const resources = await service.listResources(tenantId, connection.id)
    if (!targetExternalId && !payload.search?.trim()) {
      return validationError(
        'target_external_id, #reference, or strong search clues are required for resolve_reference.'
      )
    }

    const candidates = targetExternalId
      ? referenceResolutionCandidates(resources, payload)
      : clueReferenceResolutionCandidates(resources, payload)
    let matches: Array<Record<string, unknown>> = []
    let attempted: Array<Record<string, unknown>> = []

    if (targetExternalId) {
      for (const candidate of candidates) {
        const freshness = await refreshResourceForToolRead({
          ctx,
          service,
          tenantId,
          actorId,
          connection,
          resource: candidate.resource,
          reason: 'resolve_reference_exact_id',
        })
        for (const operation of candidate.operations) {
          const idParam = pathParameterNames(operation.path)[0] ?? 'id'
          const pathParams = { [idParam]: targetExternalId }
          try {
            const read = await service.executeReadOperation(
              tenantId,
              connection.id,
              candidate.resource.resource_key,
              {
                operation,
                path_params: pathParams,
                query_params: payload.query_params ?? {},
                response_root_path: payload.response_root_path ?? null,
                limit: DEFAULT_READ_LIMIT,
              }
            )
            const records = Array.isArray(read.records)
              ? read.records.filter(
                  (record): record is Record<string, unknown> =>
                    Boolean(record) && typeof record === 'object' && !Array.isArray(record)
                )
              : []
            const persisted = await service.persistReadRecordsForTool(
              tenantId,
              actorId,
              connection.id,
              candidate.resource.resource_key,
              records,
              'resolve_reference_exact_id'
            )
            const linkedEntityCandidates = buildLinkedEntityCandidates({
              records,
              resources,
              connectionId: connection.id,
              payload,
            })
            const attempt = {
              resource: summarizeResource(candidate.resource),
              operation: operationSummary(operation),
              resolution_mode: 'exact_id',
              request_path_params: pathParams,
              response: read.response,
              record_count: read.record_count,
              matched_record_count: records.length,
              freshness,
              persisted_read: persisted.run
                ? {
                    sync_run_id: persisted.run.id,
                    record_count: persisted.records.length,
                  }
                : null,
            }
            attempted.push(attempt)
            if (records.length > 0) {
              matches.push({
                ...attempt,
                read: {
                  ...read,
                  records,
                  matched_record_count: records.length,
                },
                linked_entity_candidates: linkedEntityCandidates,
              })
            }
          } catch (error) {
            attempted.push({
              resource: summarizeResource(candidate.resource),
              operation: operationSummary(operation),
              resolution_mode: 'exact_id',
              request_path_params: pathParams,
              freshness,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        }
        if (matches.length > 0) break
      }
    } else {
      const scan = await scanClueReferenceCandidates({
        ctx,
        service,
        tenantId,
        actorId,
        connection,
        resources,
        payload,
        candidates,
      })
      matches = scan.matches
      attempted = scan.attempted
    }

    const shouldIncludeLinkedContext = payload.include_linked_context === true || !targetExternalId
    const linkedContext =
      shouldIncludeLinkedContext && matches.length > 0
        ? await readLinkedContextForMatches({
            service,
            tenantId,
            actorId,
            connection,
            resources,
            matches,
            payload,
          })
        : null
    const nextToolCalls = buildReferenceNextToolCalls(matches)

    return stringifyResult(ctx, {
      action: payload.action,
      source_mode: 'external_reference_resolution',
      resolution_mode: targetExternalId ? 'exact_id' : 'clue_search',
      connection: summarizeConnection(connection, resources.length),
      target_external_id: targetExternalId ?? null,
      search_context: payload.search ?? null,
      resolved_reference: matches.length > 0,
      match_count: matches.length,
      matches,
      selected_match: matches[0] ?? null,
      linked_context: linkedContext,
      attempted_candidates: attempted.slice(0, MAX_REFERENCE_RESOLUTION_CANDIDATES),
      attempted_candidate_count: attempted.length,
      candidate_resource_count: candidates.length,
      next_tool_calls: nextToolCalls,
      suggested_sources: [
        sourceForConnection(connection),
        ...candidates.map((candidate) => sourceForResource(connection, candidate.resource)),
      ],
    })
  }

  if (payload.action === 'lookup_record') {
    if (!payload.record_id) return validationError('record_id is required for lookup_record.')
    const detail = await service.getRecordDetail(tenantId, payload.record_id)
    return stringifyResult(ctx, {
      action: payload.action,
      connection: summarizeConnection(connection),
      record: summarizeRecord(detail.record),
      field_index: detail.field_index,
      suggested_sources: [sourceForConnection(connection)],
    })
  }

  const resourceResolutionPayload: UconnectorPayload =
    payload.action === 'execute_read_traversal'
      ? {
          ...payload,
          resource_key: payload.parent_resource_key ?? payload.resource_key,
          resource_keyword: payload.parent_resource_keyword ?? payload.resource_keyword,
        }
      : payload
  const resolvedResource = await resolveResource({
    service,
    tenantId,
    connection,
    payload: resourceResolutionPayload,
  })
  if ('error' in resolvedResource) return resolvedResource.error
  if ('selectionRequired' in resolvedResource) {
    return stringifyResult(ctx, resolvedResource.selectionRequired)
  }
  const { resource } = resolvedResource

  if (payload.action === 'describe_resource') {
    const activation = await service
      .getResourceActivation(tenantId, connection.id, resource.resource_key)
      .catch(() => null)
    return stringifyResult(ctx, {
      action: payload.action,
      source_mode: 'capability_discovery',
      connection: summarizeConnection(connection),
      resource: summarizeResource(resource, activation),
      suggested_sources: [sourceForConnection(connection), sourceForResource(connection, resource)],
    })
  }

  if (payload.action === 'execute_read_operation') {
    const limit = boundPositiveInt(payload.limit, DEFAULT_READ_LIMIT, MAX_READ_LIMIT)
    const resolvedOperation = resolveOperation({
      resource,
      selector: {
        operation_id: payload.operation_id,
        operation_path: payload.operation_path,
        operation_keyword: payload.operation_keyword,
      },
      defaultRole: 'list',
      requireGet: true,
    })
    if ('error' in resolvedOperation) return resolvedOperation.error
    if (pathParameterNames(resolvedOperation.operation.path).length === 0) {
      const primaryPathGuard = await semanticBrokerPrimaryPathGuard({
        ctx,
        connection,
        resource,
        rawAction: payload.action,
      })
      if (primaryPathGuard) return primaryPathGuard
    }

    const freshness = await refreshResourceForToolRead({
      ctx,
      service,
      tenantId,
      actorId,
      connection,
      resource,
      reason: 'execute_read_operation',
    })
    const read = await service.executeReadOperation(
      tenantId,
      connection.id,
      resource.resource_key,
      {
        operation: resolvedOperation.operation,
        path_params: payload.path_params ?? {},
        query_params: payload.query_params ?? {},
        response_root_path: payload.response_root_path ?? null,
        limit: limit.value,
      }
    )
    const records = Array.isArray(read.records)
      ? read.records.filter(
          (record): record is Record<string, unknown> =>
            Boolean(record) &&
            typeof record === 'object' &&
            !Array.isArray(record) &&
            matchesSearch(record, payload.search)
        )
      : []
    const persisted = await service.persistReadRecordsForTool(
      tenantId,
      actorId,
      connection.id,
      resource.resource_key,
      records,
      'execute_read_operation'
    )
    const linkedResources = await service.listResources(tenantId, connection.id)
    const linkedEntityCandidates = buildLinkedEntityCandidates({
      records,
      resources: linkedResources,
      connectionId: connection.id,
      payload,
    })

    return stringifyResult(ctx, {
      action: payload.action,
      source_mode: persisted.run ? 'live_read_operation_persisted' : 'live_read_operation',
      connection: summarizeConnection(connection),
      resource: summarizeResource(resource),
      operation: operationSummary(resolvedOperation.operation),
      search: payload.search ?? null,
      freshness,
      persisted_read: persisted.run
        ? {
            sync_run_id: persisted.run.id,
            record_count: persisted.records.length,
          }
        : null,
      read: {
        ...read,
        records,
        matched_record_count: records.length,
      },
      linked_entity_candidates: linkedEntityCandidates,
      applied_runtime_limits: appliedRuntimeLimits({ limit }),
      suggested_sources: [sourceForConnection(connection), sourceForResource(connection, resource)],
    })
  }

  if (payload.action === 'execute_read_traversal') {
    const parentLimit = boundPositiveInt(
      payload.parent_limit,
      DEFAULT_TRAVERSAL_PARENT_LIMIT,
      MAX_TRAVERSAL_PARENT_LIMIT
    )
    const childLimit = boundPositiveInt(
      payload.child_limit,
      DEFAULT_TRAVERSAL_CHILD_LIMIT,
      MAX_TRAVERSAL_CHILD_LIMIT
    )
    const parentPayload: UconnectorPayload = {
      ...payload,
      resource_key: payload.parent_resource_key ?? payload.resource_key,
      resource_keyword: payload.parent_resource_keyword ?? payload.resource_keyword,
    }
    const resolvedParentResource = await resolveResource({
      service,
      tenantId,
      connection,
      payload: parentPayload,
    })
    if ('error' in resolvedParentResource) return resolvedParentResource.error
    if ('selectionRequired' in resolvedParentResource) {
      return stringifyResult(ctx, resolvedParentResource.selectionRequired)
    }
    const parentResource = resolvedParentResource.resource
    const childPayload: UconnectorPayload = {
      ...payload,
      resource_key:
        payload.child_resource_key ?? payload.resource_key ?? payload.parent_resource_key,
      resource_keyword:
        payload.child_resource_keyword ??
        payload.resource_keyword ??
        payload.parent_resource_keyword,
    }
    const resolvedChildResource = await resolveResource({
      service,
      tenantId,
      connection,
      payload: childPayload,
    })
    if ('error' in resolvedChildResource) return resolvedChildResource.error
    if ('selectionRequired' in resolvedChildResource) {
      return stringifyResult(ctx, resolvedChildResource.selectionRequired)
    }
    const childResource = resolvedChildResource.resource
    const parentOperation = resolveOperation({
      resource: parentResource,
      selector: {
        operation_id: payload.parent_operation_id ?? payload.operation_id,
        operation_path: payload.parent_operation_path ?? payload.operation_path,
        operation_keyword: payload.parent_operation_keyword,
      },
      defaultRole: 'list',
      requireGet: true,
    })
    if ('error' in parentOperation) return parentOperation.error
    const childOperation = resolveOperation({
      resource: childResource,
      selector: {
        operation_id: payload.child_operation_id,
        operation_path: payload.child_operation_path,
        operation_keyword: payload.child_operation_keyword ?? payload.operation_keyword,
      },
      defaultRole: 'detail',
      requireGet: true,
    })
    if ('error' in childOperation) return childOperation.error

    const parentFreshness = await refreshResourceForToolRead({
      ctx,
      service,
      tenantId,
      actorId,
      connection,
      resource: parentResource,
      reason: 'execute_read_traversal_parent',
    })
    await ctx.input.progress?.({
      label: `Reading parent records from ${parentResource.display_name}`,
      progressKey: 'uconnector.parent_read',
    })
    const parentRead = await service.executeReadOperation(
      tenantId,
      connection.id,
      parentResource.resource_key,
      {
        operation: parentOperation.operation,
        query_params: payload.parent_query_params ?? payload.query_params ?? {},
        response_root_path: payload.parent_response_root_path ?? payload.response_root_path ?? null,
        limit: parentLimit.value,
      }
    )
    const parentRecords = Array.isArray(parentRead.records)
      ? parentRead.records.filter(
          (record): record is Record<string, unknown> =>
            Boolean(record) && typeof record === 'object' && !Array.isArray(record)
        )
      : []
    const persistedParentRead = await service.persistReadRecordsForTool(
      tenantId,
      actorId,
      connection.id,
      parentResource.resource_key,
      parentRecords,
      'execute_read_traversal_parent'
    )
    const childPathParams = pathParameterNames(childOperation.operation.path)
    const matches: Array<{
      parent_index: number
      parent_identifier: string | null
      parent_record: Record<string, unknown>
      child_records: Record<string, unknown>[]
      request_path_params: Record<string, string>
    }> = []
    const childErrors: Array<{
      parent_index: number
      parent_identifier: string | null
      message: string
    }> = []

    for (const [index, parent] of parentRecords.entries()) {
      if (index >= parentLimit.value) break
      const requestPathParams: Record<string, string> = {}
      for (const variableName of childPathParams) {
        const value = valueFromParentRecord(parent, variableName, payload.parent_id_path)
        if (value) requestPathParams[variableName] = value
      }
      const parentIdentifier =
        firstUsableValue(getValueAtPath(parent, payload.parent_id_path ?? 'id')) ??
        firstUsableValue(getValueAtPath(parent, 'external_id'))
      if (Object.keys(requestPathParams).length < childPathParams.length) {
        childErrors.push({
          parent_index: index,
          parent_identifier: parentIdentifier,
          message: 'Could not resolve all child operation path parameters from the parent record.',
        })
        continue
      }

      await ctx.input.progress?.({
        label: `Reading child records ${index + 1}/${Math.min(parentRecords.length, parentLimit.value)}`,
        progressKey: 'uconnector.child_read',
      })
      try {
        const childRead = await service.executeReadOperation(
          tenantId,
          connection.id,
          childResource.resource_key,
          {
            operation: childOperation.operation,
            path_params: requestPathParams,
            query_params: payload.child_query_params ?? {},
            response_root_path: payload.child_response_root_path ?? null,
            limit: childLimit.value,
          }
        )
        const allChildRecords = Array.isArray(childRead.records)
          ? childRead.records.filter(
              (record): record is Record<string, unknown> =>
                Boolean(record) && typeof record === 'object' && !Array.isArray(record)
            )
          : []
        await service.persistReadRecordsForTool(
          tenantId,
          actorId,
          connection.id,
          childResource.resource_key,
          allChildRecords,
          'execute_read_traversal_child'
        )
        const childRecords = allChildRecords.filter((record) =>
          matchesSearch({ parent, child: record }, payload.search)
        )
        if (childRecords.length > 0 || !payload.search) {
          matches.push({
            parent_index: index,
            parent_identifier: parentIdentifier,
            parent_record: parent,
            child_records: childRecords.slice(0, childLimit.value),
            request_path_params: requestPathParams,
          })
        }
      } catch (error) {
        childErrors.push({
          parent_index: index,
          parent_identifier: parentIdentifier,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }

    return stringifyResult(ctx, {
      action: payload.action,
      source_mode: 'live_read_traversal',
      connection: summarizeConnection(connection),
      parent_resource: summarizeResource(parentResource),
      child_resource: summarizeResource(childResource),
      parent_operation: operationSummary(parentOperation.operation),
      child_operation: operationSummary(childOperation.operation),
      search: payload.search ?? null,
      freshness: {
        parent: parentFreshness,
      },
      persisted_read: persistedParentRead.run
        ? {
            parent_sync_run_id: persistedParentRead.run.id,
            parent_record_count: persistedParentRead.records.length,
          }
        : null,
      traversal: {
        parent_record_count: parentRead.record_count,
        parents_scanned: parentRecords.length,
        matches,
        child_errors: childErrors.slice(0, 20),
        child_error_count: childErrors.length,
      },
      applied_runtime_limits: appliedRuntimeLimits({
        parent_limit: parentLimit,
        child_limit: childLimit,
      }),
      suggested_sources: [
        sourceForConnection(connection),
        sourceForResource(connection, parentResource),
        ...(childResource.id === parentResource.id
          ? []
          : [sourceForResource(connection, childResource)]),
      ],
    })
  }

  if (payload.action === 'preview_resource') {
    const limit = boundPositiveInt(payload.limit, DEFAULT_RECORD_LIMIT, MAX_RECORD_LIMIT)
    const preview = await service.previewResource(
      tenantId,
      connection.id,
      resource.resource_key,
      limit.value
    )
    return stringifyResult(ctx, {
      action: payload.action,
      source_mode: 'live_preview',
      connection: summarizeConnection(connection),
      resource: summarizeResource(resource),
      preview,
      applied_runtime_limits: appliedRuntimeLimits({ limit }),
      suggested_sources: [sourceForConnection(connection), sourceForResource(connection, resource)],
    })
  }

  if (payload.action === 'query_records' || payload.action === 'query_records_all') {
    const primaryPathGuard = await semanticBrokerPrimaryPathGuard({
      ctx,
      connection,
      resource,
      rawAction: payload.action,
    })
    if (primaryPathGuard) return primaryPathGuard
    const isBroadQuery = payload.action === 'query_records_all'
    const limit = isBroadQuery
      ? boundPositiveInt(
          payload.page_size ?? payload.limit,
          DEFAULT_BROAD_QUERY_PAGE_SIZE,
          MAX_RECORD_LIMIT
        )
      : boundPositiveInt(payload.limit, DEFAULT_RECORD_LIMIT, MAX_RECORD_LIMIT)
    const maxPages = isBroadQuery
      ? boundPositiveInt(
          payload.max_pages,
          DEFAULT_BROAD_QUERY_MAX_PAGES,
          MAX_BROAD_QUERY_MAX_PAGES
        )
      : boundPositiveInt(1, 1, 1)
    const filterLimit = trimmedFilters(payload)
    const baseQueryInput = {
      search: payload.search ?? null,
      filters: filterLimit.filters,
      sort: payload.sort ?? null,
    }

    const freshness = await refreshResourceForToolRead({
      ctx,
      service,
      tenantId,
      actorId,
      connection,
      resource,
      reason: 'query_records',
    })
    if (freshness.status === 'setup_required') {
      return stringifyResult(
        ctx,
        resourceSetupRequiredResult({
          action: payload.action,
          connection,
          resource,
          freshness,
        })
      )
    }

    const activation = await service
      .getResourceActivation(tenantId, connection.id, resource.resource_key)
      .catch(() => null)

    const recordsById = new Map<string, UconnectorRecord>()
    let currentOffset = payload.offset ?? 0
    let pagesRead = 0
    let lastQuery: Awaited<ReturnType<UniversalConnectorService['queryRecords']>> | null = null

    while (pagesRead < maxPages.value) {
      await ctx.input.runtime?.throwIfStopped?.()
      if (isBroadQuery) {
        await ctx.input.progress?.({
          label: `Searching ${resource.display_name} page ${pagesRead + 1}`,
          progressKey: 'uconnector.records_page',
        })
      }

      const query = await service.queryRecords(tenantId, connection.id, resource.resource_key, {
        ...baseQueryInput,
        limit: limit.value,
        offset: currentOffset,
      })
      lastQuery = query
      pagesRead += 1

      for (const record of query.records) {
        recordsById.set(record.id, record)
      }
      await ctx.input.runtime?.throwIfStopped?.()

      if (!isBroadQuery || !query.page_info.has_more || query.records.length === 0) {
        break
      }
      currentOffset = query.page_info.next_offset ?? currentOffset + query.records.length
    }

    const query = lastQuery
    if (!query) {
      return stringifyResult(ctx, {
        action: payload.action,
        source_mode: 'refreshed_records',
        connection: summarizeConnection(connection),
        resource: summarizeResource(resource, activation),
        freshness,
        coverage: null,
        query: {
          ...baseQueryInput,
          limit: limit.value,
          offset: payload.offset ?? 0,
        },
        page_info: {
          returned_count: 0,
          requested_page_size: limit.value,
          runtime_max_page_size: MAX_RECORD_LIMIT,
          offset: payload.offset ?? 0,
          has_more: false,
          next_offset: null,
          result_scope: 'page',
          negative_claim_allowed: false,
        },
        records: [],
        linked_entity_candidates: [],
        applied_runtime_limits: {
          ...appliedRuntimeLimits({ limit, max_pages: maxPages }),
          filters: {
            requested: filterLimit.requested,
            applied: filterLimit.filters.length,
            capped: filterLimit.capped,
          },
        },
        suggested_sources: [
          sourceForConnection(connection),
          sourceForResource(connection, resource),
        ],
      })
    }

    const allRecords = Array.from(recordsById.values())
    const returnedRecords = allRecords.slice(0, MAX_BROAD_QUERY_RETURN_RECORDS)
    const recordsOmittedCount = Math.max(0, allRecords.length - returnedRecords.length)
    const finalHasMore = Boolean(query.page_info.has_more && pagesRead >= maxPages.value)
    const negativeClaimAllowed = !finalHasMore && query.coverage?.mode === 'complete'
    const pageInfo = isBroadQuery
      ? {
          returned_count: returnedRecords.length,
          matched_record_count: allRecords.length,
          records_omitted_count: recordsOmittedCount,
          requested_page_size: limit.value,
          runtime_max_page_size: MAX_RECORD_LIMIT,
          start_offset: payload.offset ?? 0,
          pages_read: pagesRead,
          requested_max_pages: maxPages.value,
          has_more: finalHasMore,
          next_offset: finalHasMore ? query.page_info.next_offset : null,
          stop_reason: finalHasMore ? 'max_pages' : 'exhausted_cached_results',
          result_scope: negativeClaimAllowed ? 'complete' : 'page',
          negative_claim_allowed: negativeClaimAllowed,
        }
      : query.page_info
    const linkedResources = await service.listResources(tenantId, connection.id)
    const linkedEntityCandidates = buildLinkedEntityCandidates({
      records: returnedRecords.map((record) => record.payload_json),
      resources: linkedResources,
      connectionId: connection.id,
      payload,
    })
    const recommendedNextToolCalls =
      pageInfo.has_more && pageInfo.next_offset !== null
        ? [
            {
              tool_name: 'uconnector_connection_action',
              reason:
                'Continue paginated uConnector record search before making complete or negative claims.',
              payload: {
                action: payload.action,
                connection_id: connection.id,
                resource_key: resource.resource_key,
                search: payload.search ?? undefined,
                filters: filterLimit.filters,
                sort: payload.sort ?? null,
                limit: isBroadQuery ? undefined : limit.value,
                page_size: isBroadQuery ? limit.value : undefined,
                max_pages: isBroadQuery ? maxPages.value : undefined,
                offset: pageInfo.next_offset,
              },
            },
          ]
        : []
    return stringifyResult(ctx, {
      action: payload.action,
      source_mode:
        freshness.status === 'failed'
          ? 'cached_records_after_refresh_failure'
          : freshness.status === 'already_running'
            ? 'cached_records_while_refresh_running'
            : 'refreshed_records',
      connection: summarizeConnection(connection),
      resource: summarizeResource(resource, activation),
      freshness,
      coverage: query.coverage ?? null,
      query: {
        limit: limit.value,
        offset: payload.offset ?? 0,
        pages_read: pagesRead,
        filters: query.filters,
        sort: query.sort,
      },
      page_info: pageInfo,
      records: returnedRecords.map(summarizeRecord),
      records_omitted_count: recordsOmittedCount,
      linked_entity_candidates: linkedEntityCandidates,
      recommended_next_tool_calls: recommendedNextToolCalls,
      applied_runtime_limits: {
        ...appliedRuntimeLimits({ limit, max_pages: maxPages }),
        records_returned: {
          requested: allRecords.length,
          applied: returnedRecords.length,
          capped: recordsOmittedCount > 0,
        },
        filters: {
          requested: filterLimit.requested,
          applied: filterLimit.filters.length,
          capped: filterLimit.capped,
        },
      },
      suggested_sources: [sourceForConnection(connection), sourceForResource(connection, resource)],
    })
  }

  if (payload.action === 'sync_resource') {
    const runtime = ctx.input.runtime
    if (!runtime?.runId?.trim()) {
      return formatStructuredError({
        error_code: 'POLICY_DENIED',
        message: 'A persisted agent run is required before synchronizing a connector source.',
        runtime_retryable: false,
        planner_retryable: true,
      })
    }
    const connectorContext = {
      tenant_id: tenantId,
      principal: {
        kind: 'agent' as const,
        id: ctx.input.agentId,
        on_behalf_of_user_id: ctx.input.userId ?? null,
      },
      hat_id: runtime.activeHatId ?? null,
      trace_id: runtime.toolCallId?.trim() || runtime.runId,
      server_run_lineage_id: runtime.runId,
    }
    const authorizeUse = createConnectorSourceAuthorizer({
      db: ctx.db as any,
      context: connectorContext,
      runtime: {
        sessionId: runtime.sessionId,
        chatTurnId: runtime.chatTurnId ?? null,
      },
    })
    const maxPages = boundPositiveInt(payload.max_pages, DEFAULT_SYNC_MAX_PAGES, MAX_SYNC_MAX_PAGES)
    const pageSize = boundPositiveInt(payload.page_size, DEFAULT_SYNC_PAGE_SIZE, MAX_SYNC_PAGE_SIZE)
    const sync = await service.syncResource(
      tenantId,
      actorId,
      connection.id,
      resource.resource_key,
      {
        max_pages: maxPages.value,
        page_size: pageSize.value,
        context: connectorContext,
        authorizeUse,
      }
    )
    return stringifyResult(ctx, {
      action: payload.action,
      source_mode: 'synced_records',
      connection: summarizeConnection(connection),
      resource: summarizeResource(resource),
      run: sync.run,
      records: sync.records.map(summarizeRecord),
      applied_runtime_limits: appliedRuntimeLimits({
        max_pages: maxPages,
        page_size: pageSize,
      }),
      suggested_sources: [sourceForConnection(connection), sourceForResource(connection, resource)],
    })
  }

  if (payload.action === 'preview_write_request' || payload.action === 'create_write_request') {
    const writeError = writePayloadError(payload)
    if (writeError) return validationError(writeError)

    if (payload.action === 'preview_write_request') {
      const preview = await service.previewWriteRequest(
        tenantId,
        connection.id,
        resource.resource_key,
        {
          operation_role: payload.operation_role!,
          record_id: payload.record_id ?? null,
          target_external_id: payload.target_external_id ?? null,
          payload_json: payload.payload_json!,
        }
      )
      return stringifyResult(ctx, {
        action: payload.action,
        external_write_executed: false,
        connection: summarizeConnection(connection),
        resource: summarizeResource(resource),
        preview,
        suggested_sources: [
          sourceForConnection(connection),
          sourceForResource(connection, resource),
        ],
      })
    }

    const writeRequest = await service.createWriteRequest(
      tenantId,
      actorId,
      connection.id,
      resource.resource_key,
      {
        operation_role: payload.operation_role!,
        record_id: payload.record_id ?? null,
        target_external_id: payload.target_external_id ?? null,
        payload_json: payload.payload_json!,
        idempotency_key: payload.idempotency_key ?? null,
      }
    )
    return stringifyResult(ctx, {
      action: payload.action,
      external_write_executed: false,
      connection: summarizeConnection(connection),
      resource: summarizeResource(resource),
      write_request: writeRequest,
      suggested_sources: [
        sourceForConnection(connection),
        sourceForResource(connection, resource),
        resultForWriteRequest(connection, writeRequest.id),
      ],
    })
  }

  return validationError(`Unsupported uConnector action ${payload.action}`)
}
