/**
 * Read-only connector shapes consumed by the Tool Broker. These intentionally describe the
 * broker's needs rather than re-exporting a provider or legacy connector model.
 */

export type ConnectorPrincipal = Readonly<{
  kind: 'human' | 'agent' | 'system'
  id: string
  on_behalf_of_user_id: string | null
}>

export type ConnectorContext = Readonly<{
  tenant_id: string
  principal: ConnectorPrincipal
  hat_id: string | null
  trace_id: string
  server_run_lineage_id: string | null
}>

export type ConnectionUse = 'describe' | 'read' | 'manage' | 'prepare_write' | 'execute_write'

export type ConnectionHandle =
  | Readonly<{ kind: 'integration_account'; id: string }>
  | Readonly<{ kind: 'legacy_uconnector'; id: string }>

export type ReadBinding = Readonly<{
  connection_id: string
  /** Explicitly identifies the source ID namespace during the legacy-to-canonical transition. */
  connection_handle?: ConnectionHandle
  capability_id: string
  capability_version: string
  definition_id: string
  definition_hash: string
  operation_key: string
  adapter_id: string
  adapter_version: string
  config_revision: number
  credential_revision: number | null
}>

export interface ConnectorConnection {
  id: string
  tenant_id: string
  display_name: string
  base_url: string
  mcp_url?: string | null
  auth_mode?: string
  read_access?: { enabled: boolean; revision: number }
  status: string
  overall_status?: string
  /** Canonical account identity and immutable definition pin, when this is a pinned connector. */
  canonical_account_id?: string | null
  connector_key?: string | null
  connector_definition_revision_id?: string | null
  connector_definition_hash?: string | null
  config_revision?: number | null
  credential_api_key_id: string | null
  credential_revision?: number
  metadata_json: Record<string, unknown>
}

export interface ConnectorResourceOperation {
  method: string
  path: string
  operation_id?: string | null
  summary?: string | null
  schema_json?: Record<string, unknown> | null
  effect_assessment?: import('../services/uconnector/types').UconnectorOperationEffectAssessment
}

export interface ConnectorResource {
  id: string
  tenant_id: string
  connection_id: string
  resource_key: string
  display_name: string
  source_type?: string
  operations_json: ConnectorResourceOperation[]
}

export interface ConnectorRecord {
  external_id: string
  display_name: string | null
  payload_json: Record<string, unknown>
}

export type ConnectorRecordFilterOperator =
  | 'eq'
  | 'contains'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'is_empty'
  | 'not_empty'

export interface ConnectorRecordQueryInput {
  search?: string | null
  filters?: Array<{
    field_key: string
    operator: ConnectorRecordFilterOperator
    value?: string | number | boolean | null
  }>
  sort?: { field_key?: string | null; direction?: 'asc' | 'desc' } | null
  limit?: number | null
  offset?: number | null
}

export interface ConnectorRecordPage {
  records: ConnectorRecord[]
  page_info: {
    has_more: boolean
    next_offset: number | null
    negative_claim_allowed: boolean
  }
  coverage?: { mode: string; warning: string | null }
}

export interface ConnectorFreshness {
  status: string
}

export interface ConnectorOperationReadResult {
  /** Current resolver-authored binding, used by Broker to bind continuation to this exact pin. */
  read_binding?: ReadBinding
  response: {
    ok: boolean
    status: number
    url: string
    body_bytes?: number | null
    page_info?: {
      has_more: boolean | null
      next_offset: number | null
      continuation?: ConnectorReadCursor | null
      total?: ConnectorReadTotal
    }
  }
  records: unknown[]
  /** Compiler-whitelisted semantic fields; raw provider records remain in `records`. */
  canonical_records?: Record<string, unknown>[]
  record_count: number
}

/** Counts the traversed provider scope, independently of later adapter matching. */
export interface ConnectorReadTotal {
  count: number
  kind: 'exact' | 'lower_bound'
  scope: 'deal_notes_and_comments' | 'mentioned_deal_notes_and_comments' | 'deals' | 'activities'
  mentioned_user_id: number | null
  assigned_user_id?: number | null
  owner_id?: number | null
  /** Runtime provider identity on this same connection; independent of the assignee filter. */
  connected_user_id?: number
}

export type ConnectorReadCursor = Readonly<{
  kind: 'provider_cursor'
  value: string
}>

export interface ConnectorReadOperation {
  method: string
  path: string
  operation_id?: string | null
}

export interface ConnectorGateway {
  listConnections(tenantId: string): Promise<ConnectorConnection[]>
  listResources(tenantId: string, connectionId: string): Promise<ConnectorResource[]>
  getResourceActivation?(
    tenantId: string,
    connectionId: string,
    resourceKey: string
  ): Promise<unknown | null>
  ensureResourceFreshForToolRead?(
    tenantId: string,
    actorId: string | null,
    connectionId: string,
    resourceKey: string,
    input?: {
      /** Server-built actor and run lineage for connector-owned refresh authorization. */
      context?: ConnectorContext
      reason?: string
      force?: boolean
      max_age_ms?: number
      max_pages?: number
      page_size?: number
      signal?: AbortSignal
    }
  ): Promise<ConnectorFreshness>
  queryRecords?(
    tenantId: string,
    connectionId: string,
    resourceKey: string,
    input?: ConnectorRecordQueryInput
  ): Promise<ConnectorRecordPage>
  executeReadOperation(
    tenantId: string,
    connectionId: string,
    resourceKey: string,
    input: {
      context?: ConnectorContext
      operation: ConnectorReadOperation
      path_params?: Record<string, string | number | boolean | null>
      query_params?: Record<string, string | number | boolean | null>
      mcp_arguments?: Record<string, unknown>
      /** Already decoded, tenant/source/query-bound provider cursor. */
      read_cursor?: ConnectorReadCursor | null
      response_root_path?: string | null
      limit?: number
      signal?: AbortSignal
      single_record?: boolean
    }
  ): Promise<ConnectorOperationReadResult>
}

/** Preserves the existing connection usability rule while keeping it on a neutral shape. */
export function isConnectorConnectionUsable(
  connection: Pick<ConnectorConnection, 'overall_status' | 'status'>
): boolean {
  return connection.overall_status
    ? connection.overall_status === 'connected'
    : connection.status === 'connected'
}

/** A connection opt-in is separate from credentials, resource activation and runtime rollout. */
export const CONNECTOR_READ_ACCESS_DISABLED_REASON =
  'Reading from this connection is turned off. Enable read access for this tool in Settings > Integrations; SARA cannot read its live or cached data until then.'

export function assertConnectorReadEnabled(connection: {
  id: string
  reads_enabled?: unknown
  read_authorization_revision?: unknown
}): void {
  if (connection.reads_enabled === true) return
  const error = new Error(CONNECTOR_READ_ACCESS_DISABLED_REASON) as Error & {
    code: string
    statusCode: number
    safeDetails: Record<string, unknown>
  }
  error.code = 'CONNECTION_READ_ACCESS_DISABLED'
  error.statusCode = 403
  error.safeDetails = {
    connection_id: connection.id,
    read_authorization_revision: Number(connection.read_authorization_revision ?? 0),
    settings_path: '/settings/integrations',
    provider_request_sent: false,
  }
  throw error
}
