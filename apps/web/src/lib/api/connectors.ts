import { getAuthHeaders } from '@/lib/auth-utils'

export type ConnectorAuthProfile = {
  kind: 'api_key_header' | 'api_key_query' | 'bearer' | 'oauth2'
  header_name?: string
  query_parameter?: string
  provider_profile?: string
}

export interface PublishedConnector {
  id: string
  connector_key: string
  version: string
  profile: 'managed' | 'custom'
  owner_scope: 'platform' | 'tenant'
  supported_owner_scopes: Array<'user' | 'tenant'> | null
  auth_profiles: ConnectorAuthProfile[]
  capabilities: Array<{ id: string; version: string; operation: string }>
}

export interface ManagedConnection {
  id: string
  display_name: string | null
  connector_key: string | null
  scope_type: 'user' | 'tenant'
  provider: string | null
  lifecycle: string
  config_revision: number
  connector_definition_revision_id: string | null
  deleted_at?: string | null
  deleted_by?: string | null
  purge_at?: string | null
  deletion?: { deleted_at: string | null; deleted_by: string | null; purge_at: string | null }
}

export interface ConnectorCatalogPage {
  items: PublishedConnector[]
  has_more: boolean
  next_cursor: string | null
}
export interface ManagedConnectionPage {
  items: ManagedConnection[]
  page: { has_more: boolean; next_cursor: string | null }
  compatibility?: { unmapped_legacy_count: number; mapping_complete: boolean }
}

export class ConnectorRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string
  ) {
    super(message)
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(await getAuthHeaders())
  if (init.body) headers.set('content-type', 'application/json')
  const response = await fetch(`/api/${path}`, { ...init, headers, cache: 'no-store' })
  const body = await response.json().catch(() => null)
  if (!response.ok) {
    throw new ConnectorRequestError(
      body?.error ?? 'Connection request failed.',
      response.status,
      body?.code
    )
  }
  return body as T
}

export function listPublishedConnectors(cursor?: string | null) {
  return request<ConnectorCatalogPage>(
    `connectors?page_size=25${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
  )
}
export function listManagedConnections(cursor?: string | null, view?: 'trash') {
  return request<ManagedConnectionPage>(
    `connections?page_size=25${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}${view ? '&view=trash' : ''}`
  )
}
export function createManagedConnection(input: {
  connector_key: string
  definition_revision_id: string
  scope_type: 'user' | 'tenant'
  display_name: string
  base_url: string
  auth_mode: 'api_key_header' | 'api_key_query' | 'bearer'
  auth_header_name?: string
  auth_query_param_name?: string
  api_key?: string
}) {
  return request<{ item: ManagedConnection }>('connections', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}
export function testManagedConnection(id: string) {
  return request<{ ok: boolean; status: string; error_code: string | null }>(
    `connections/${encodeURIComponent(id)}/test`,
    { method: 'POST', body: '{}' }
  )
}

export interface ConnectionDeletionResult {
  connection: ManagedConnection
  deletion: { deleted_at: string; deleted_by: string | null; purge_at: string }
}

export async function trashManagedConnection(connection: ManagedConnection) {
  const { item } = await request<{
    item: ManagedConnection & { deletion: ConnectionDeletionResult['deletion'] }
  }>(`connections/${encodeURIComponent(connection.id)}`, {
    method: 'DELETE',
    body: JSON.stringify({ expected_config_revision: connection.config_revision }),
  })
  return { connection: item, deletion: item.deletion }
}
export function restoreManagedConnection(id: string, configRevision: number) {
  return request<{ item: ManagedConnection }>(`connections/${encodeURIComponent(id)}/restore`, {
    method: 'POST',
    body: JSON.stringify({ expected_config_revision: configRevision }),
  })
}
export function startConnectorOAuth(connectorKey: string, id: string) {
  return request<{ url: string }>(
    `connectors/oauth/${encodeURIComponent(connectorKey)}/start?connection_id=${encodeURIComponent(id)}`
  )
}

export function mapLegacyConnections(cursor?: string | null) {
  return request<{
    processed: number
    mapped: number
    remaining: number
    has_more: boolean
    next_cursor: string | null
    truncated: boolean
  }>('connections/legacy-map', {
    method: 'POST',
    body: JSON.stringify({ page_size: 25, ...(cursor ? { cursor } : {}) }),
  })
}

export function publishCustomConnector(manifest: unknown) {
  return request<{
    definition: PublishedConnector
    execution_availability: 'not_evaluated'
    message: string
  }>('connectors/custom/publish', { method: 'POST', body: JSON.stringify({ manifest }) })
}
