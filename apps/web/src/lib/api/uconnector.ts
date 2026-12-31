import { getAuthHeaders } from '@/lib/auth-utils'

export type UconnectorAuthMode = 'none' | 'api_key_header' | 'api_key_query' | 'bearer'
export type UconnectorConnectionStatus = 'draft' | 'connected' | 'error' | 'paused'
export type UconnectorAuthState =
  | 'missing'
  | 'unverified'
  | 'verifying'
  | 'verified'
  | 'limited_permissions'
  | 'rejected'
  | 'unreachable'
  | 'indeterminate'
export type UconnectorOverallStatus =
  | 'credentials_required'
  | 'verification_required'
  | 'verifying'
  | 'connected'
  | 'limited_permissions'
  | 'authentication_failed'
  | 'unreachable'
  | 'verification_stale'
  | 'degraded'
  | 'paused'
export type UconnectorOperationRole = 'list' | 'get' | 'create' | 'update' | 'comment' | 'delete'
export type UconnectorWriteOperationRole = 'create' | 'update' | 'comment' | 'delete'
export type UconnectorHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
export type UconnectorRecordFieldFilterOperator =
  | 'eq'
  | 'contains'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'is_empty'
  | 'not_empty'

export interface UconnectorConnection {
  canonical_account_id?: string | null
  connector_definition_revision_id?: string | null
  scope_type?: 'user' | 'tenant'
  id: string
  tenant_id?: string
  display_name: string
  base_url: string
  auth_mode: UconnectorAuthMode
  auth_header_name: string | null
  auth_query_param_name: string | null
  auth_value_template?: string | null
  credential_api_key_id: string | null
  credential_present: boolean
  credential_revision: number
  overall_status: UconnectorOverallStatus
  health: {
    auth_state: UconnectorAuthState
    verified_revision: number | null
    verified_at: string | null
    stale_at: string | null
    checked_at: string | null
    probe: Record<string, any>
    safe_error: Record<string, any> | null
    safe_message: string | null
  }
  read_access: {
    enabled: boolean
    revision: number
    disabled_reason: string | null
  }
  write_access: {
    enabled: boolean
    revision: number
    enabled_at: string | null
    enabled_by: string | null
    disabled_reason: string | null
  }
  openapi_url: string | null
  postman_url: string | null
  docs_url: string | null
  mcp_url?: string | null
  status: UconnectorConnectionStatus
  status_message: string | null
  last_tested_at: string | null
  last_discovered_at: string | null
  last_error_json: Record<string, any> | null
  metadata_json?: Record<string, any>
  created_at: string
  updated_at: string
  hat_ids: string[]
}

export interface UconnectorConnectionBundle {
  schema: 'sara.uconnector.bundle.v1'
  exported_at: string
  connections: Array<Record<string, any>>
}

export interface UconnectorConnectionBundleImportResult {
  imported_connections: UconnectorConnection[]
}

export interface UconnectorConnectionTestResult {
  ok: boolean
  overall_status: UconnectorOverallStatus
  error_code?: string | null
  attempts?: Array<Record<string, any>>
}

export interface UconnectorResource {
  id: string
  connection_id?: string
  discovery_current?: boolean
  superseded_by_discovery_run_id?: string | null
  resource_key: string
  display_name: string
  description: string | null
  source_type: 'openapi' | 'postman' | 'html_docs' | 'manual' | 'mcp'
  sample_path: string | null
  operations_json: UconnectorResourceOperation[]
  schema_json: Record<string, any>
  created_at: string
  updated_at: string
}

export interface UconnectorResourceOperation {
  method: string
  path: string
  operation_id?: string | null
  summary?: string | null
  description?: string | null
  documentation?: { source_url: string; retrieved_at: string; excerpt: string }
  effect_assessment?: {
    schema: 'sara.uconnector.operation_effect.v1'
    id: string
    operation_fingerprint: string
    effects: Array<'read' | 'create_draft' | 'change' | 'irreversible' | 'send_to_third_parties' | 'delete' | 'unknown'>
    explanation: string
    evidence_quotes: string[]
    source_url: string | null
    source_retrieved_at: string | null
    classified_at: string
    provider: string
    model: string
    authorization: { enabled: boolean; revision: number; enabled_at: string | null; enabled_by: string | null }
  }
}

export interface UconnectorOperationBinding {
  id: string
  operation_role: UconnectorOperationRole
  method: UconnectorHttpMethod
  path_template: string
  response_root_path: string | null
  enabled: boolean
}

export interface UconnectorFieldMap {
  id: string
  field_key: string
  display_name: string | null
  external_path: string
  value_type: string
  direction: string
  required_for_write: boolean
}

export interface UconnectorSyncProfile {
  id: string
  date_start_param: string | null
  date_end_param: string | null
  page_param: string | null
  page_size_param: string | null
  page_size: number
  response_root_path: string | null
  max_pages: number
  config_json: Record<string, any>
}

export interface UconnectorActivationBundle {
  activation: {
    id: string
    resource_key: string
    status: 'active' | 'paused'
    object_type: string
    external_id_path: string
    display_path: string | null
    date_filter_path: string | null
  }
  operation_bindings: UconnectorOperationBinding[]
  field_maps: UconnectorFieldMap[]
  sync_profile: UconnectorSyncProfile | null
}

export interface UconnectorActivationInput {
  external_id_path: string
  display_path?: string | null
  date_filter_path?: string | null
  object_type?: string | null
  operations?: Partial<
    Record<
      UconnectorOperationRole,
      {
        method: UconnectorHttpMethod
        path_template: string
        response_root_path?: string | null
      } | null
    >
  >
  field_maps?: Array<{
    field_key: string
    external_path: string
    display_name?: string | null
    value_type?: string
    direction?: string
    required_for_write?: boolean
  }>
  sync_profile?: {
    date_start_param?: string | null
    date_end_param?: string | null
    page_param?: string | null
    page_size_param?: string | null
    page_size?: number | null
    response_root_path?: string | null
    max_pages?: number | null
    config_json?: Record<string, any> | null
  } | null
}

export interface UconnectorRecord {
  id: string
  resource_key: string
  external_id: string
  object_ref_id: string | null
  display_name: string | null
  payload_hash: string
  payload_json: Record<string, any>
  last_synced_at: string
  updated_at: string
}

export interface UconnectorRecordFieldIndex {
  id: string
  field_key: string
  field_path: string
  value_type: string
  value_text: string | null
  value_number: string | null
  value_date: string | null
  value_bool: boolean | null
  value_json: any
  normalized_value: string | null
}

export interface UconnectorRecordDetail {
  record: UconnectorRecord
  field_index: UconnectorRecordFieldIndex[]
}

export interface UconnectorRecordQueryFilter {
  field_key: string
  operator: UconnectorRecordFieldFilterOperator
  value?: string | number | boolean | null
}

export interface UconnectorRecordQueryInput {
  search?: string | null
  filters?: UconnectorRecordQueryFilter[]
  sort?: {
    field_key?: string | null
    direction?: 'asc' | 'desc'
  } | null
  limit?: number | null
  offset?: number | null
}

export interface UconnectorRecordQueryResult {
  records: UconnectorRecord[]
  limit: number
  offset: number
  filters: UconnectorRecordQueryFilter[]
  sort: UconnectorRecordQueryInput['sort']
  coverage?: {
    mode: 'none' | 'preview' | 'partial' | 'complete' | 'unknown'
    cached_record_count: number
    last_sync_run_id: string | null
    warning: string | null
  }
}

export interface UconnectorSyncRun {
  id: string
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  resource_key: string
  record_count: number
  page_count: number
  result_json: Record<string, any>
  error_json: Record<string, any> | null
  started_at: string
  completed_at: string | null
  requested_window_start?: string | null
  requested_window_end?: string | null
}

export interface UconnectorSyncEstimate {
  connection_id: string
  resource_key: string
  activation_id: string
  cached_record_count: number
  last_sync_run: UconnectorSyncRun | null
  coverage_mode: 'none' | 'preview' | 'partial' | 'complete' | 'unknown'
  remote_estimated_count: number | null
  remote_count_source: string | null
  pagination: {
    mode: 'none' | 'page' | 'offset' | 'cursor' | 'next_url'
    page_size: number
    max_pages: number
  }
}

export interface UconnectorWriteRequest {
  id: string
  record_id: string | null
  operation_role: UconnectorWriteOperationRole
  status: 'draft' | 'previewed' | 'approved' | 'executing' | 'completed' | 'failed' | 'cancelled'
  target_external_id: string | null
  idempotency_key: string
  payload_json: Record<string, any>
  diff_json: Record<string, any>
  response_json: Record<string, any> | null
  error_json: Record<string, any> | null
  created_at: string
  approved_at: string | null
  executed_at: string | null
}

export interface UconnectorConnectionInput {
  display_name: string
  base_url: string
  auth_mode: UconnectorAuthMode
  auth_header_name?: string | null
  auth_query_param_name?: string | null
  auth_value_template?: string | null
  api_key?: string | null
  openapi_url?: string | null
  postman_url?: string | null
  docs_url?: string | null
  mcp_url?: string | null
  hat_ids?: string[]
  reads_enabled?: boolean
  expected_read_authorization_revision?: number
  writes_enabled?: boolean
  expected_write_authorization_revision?: number
}

export interface UconnectorSetupRun {
  id: string
  connection_id: string
  status: 'draft' | 'running' | 'completed' | 'failed' | 'applied'
  stage: string
  target_use_case: string | null
  detected_provider_key: string | null
  detected_provider_label: string | null
  detected_provider_confidence: 'high' | 'medium' | 'low' | null
  trace_json: Array<Record<string, any>>
  proposal_json: Record<string, any> | null
  error_json: Record<string, any> | null
  applied_at: string | null
  created_at: string
  updated_at: string
}

export interface UconnectorSetupRunInput {
  connection_id?: string | null
  display_name: string
  base_url: string
  api_key?: string | null
  auth_mode?: UconnectorAuthMode
  auth_header_name?: string | null
  auth_query_param_name?: string | null
  auth_value_template?: string | null
  target_use_case?: string | null
  openapi_url?: string | null
  postman_url?: string | null
  docs_url?: string | null
  mcp_url?: string | null
  hat_ids?: string[]
  static_headers_json?: Record<string, string | number | boolean> | null
}

export interface UconnectorRecipeImportInput {
  mode: 'preview' | 'apply'
  recipe_json: Record<string, any>
  apply_resource_keys?: string[] | null
  connection?: {
    display_name?: string | null
    base_url?: string | null
    auth_mode?: UconnectorAuthMode | null
    auth_header_name?: string | null
    auth_query_param_name?: string | null
    api_key?: string | null
    openapi_url?: string | null
    postman_url?: string | null
    docs_url?: string | null
    hat_ids?: string[]
  } | null
}

export interface UconnectorRecipeImportResult {
  status?: string
  mode?: 'preview' | 'apply' | 'stored_preview' | 'applied'
  persisted?: boolean
  recipe_key?: string
  display_name?: string
  valid?: boolean
  connection?: UconnectorConnection | null
  run?: UconnectorSetupRun | null
  applied_resources?: UconnectorActivationBundle[]
  recipe?: Record<string, any>
  preview?: Record<string, any>
  validation?: Record<string, any>
  warnings?: any[]
  errors?: any[]
  [key: string]: any
}

export interface UconnectorWritePayloadProposalInput {
  operation_role: UconnectorWriteOperationRole
  intent: string
  record_id?: string | null
  target_external_id?: string | null
  known_fields?: Record<string, any> | null
}

export interface UconnectorWritePayloadProposal {
  proposed_payload_json?: Record<string, any>
  payload_json?: Record<string, any>
  missing_fields?: any[]
  missing_required_fields?: any[]
  risk?: string | Record<string, any> | any[] | null
  risk_json?: Record<string, any> | null
  confidence?: string | number | null
  rationale?: string | null
  warnings?: any[]
  [key: string]: any
}

async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(await getAuthHeaders())
  if (init.headers) {
    new Headers(init.headers).forEach((value, key) => headers.set(key, value))
  }

  const hasBody = init.body !== undefined && init.body !== null
  if (hasBody && !headers.has('content-type')) {
    headers.set('content-type', 'application/json')
  }
  if (!hasBody) {
    headers.delete('content-type')
  }

  const response = await fetch(`/api/uconnector${path}`, {
    ...init,
    headers,
  })

  if (!response.ok) {
    const payload = await response.json().catch(() => null)
    throw new Error(payload?.error || `uConnector request failed with ${response.status}`)
  }

  if (response.status === 204) {
    return undefined as T
  }

  return response.json() as Promise<T>
}

export async function listUconnectorConnections(
  onMcpSetupAvailability?: (available: boolean) => void
): Promise<UconnectorConnection[]> {
  const response = await requestJson<{
    connections: UconnectorConnection[]
    mcp_setup_available?: boolean
  }>('/connections')
  onMcpSetupAvailability?.(response.mcp_setup_available === true)
  return response.connections
}

export async function exportUconnectorBundle(): Promise<UconnectorConnectionBundle> {
  return requestJson<UconnectorConnectionBundle>('/export')
}

export async function importUconnectorBundle(
  bundle: unknown
): Promise<UconnectorConnectionBundleImportResult> {
  return requestJson<UconnectorConnectionBundleImportResult>('/import', {
    method: 'POST',
    body: JSON.stringify(bundle),
  })
}

export async function createUconnectorConnection(
  input: UconnectorConnectionInput
): Promise<UconnectorConnection> {
  const response = await requestJson<{ connection: UconnectorConnection }>('/connections', {
    method: 'POST',
    body: JSON.stringify(input),
  })
  return response.connection
}

export async function createUconnectorSetupRun(input: UconnectorSetupRunInput): Promise<{
  run: UconnectorSetupRun
  connection: UconnectorConnection
}> {
  return requestJson<{ run: UconnectorSetupRun; connection: UconnectorConnection }>('/setup-runs', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export async function getUconnectorSetupRun(id: string): Promise<UconnectorSetupRun> {
  const response = await requestJson<{ run: UconnectorSetupRun }>(`/setup-runs/${id}`)
  return response.run
}

export async function runUconnectorSetupRun(id: string): Promise<UconnectorSetupRun> {
  const response = await requestJson<{ run: UconnectorSetupRun }>(`/setup-runs/${id}/run`, {
    method: 'POST',
  })
  return response.run
}

export async function applyUconnectorSetupRun(
  id: string,
  input: { selected_resource_keys?: string[] | null }
): Promise<{
  run: UconnectorSetupRun
  applied_resources: UconnectorActivationBundle[]
  recipe: Record<string, any>
}> {
  return requestJson<{
    run: UconnectorSetupRun
    applied_resources: UconnectorActivationBundle[]
    recipe: Record<string, any>
  }>(`/setup-runs/${id}/apply`, {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export async function exportUconnectorSetupRecipe(id: string): Promise<Record<string, any>> {
  return requestJson<Record<string, any>>(`/setup-runs/${id}/export/recipe`)
}

export async function exportUconnectorSetupTraceJsonl(id: string): Promise<string> {
  const response = await fetch(`/api/uconnector/setup-runs/${id}/export/trace.jsonl`, {
    headers: await getAuthHeaders(),
  })
  if (!response.ok) {
    throw new Error(`uConnector trace export failed with ${response.status}`)
  }
  return response.text()
}

export async function importUconnectorSetupRecipe(
  input: UconnectorRecipeImportInput
): Promise<UconnectorRecipeImportResult> {
  const connection = input.connection ?? null
  const body = {
    recipe: input.recipe_json,
    display_name: connection?.display_name ?? undefined,
    base_url: input.mode === 'apply' ? (connection?.base_url ?? undefined) : undefined,
    api_key: input.mode === 'apply' ? (connection?.api_key ?? undefined) : undefined,
    hat_ids: connection?.hat_ids,
    apply_resource_keys: input.apply_resource_keys ?? undefined,
  }
  const response = await requestJson<
    UconnectorRecipeImportResult | { result: UconnectorRecipeImportResult }
  >('/recipes/import', {
    method: 'POST',
    body: JSON.stringify(body),
  })
  return 'result' in response ? response.result : response
}

export async function listUconnectorSetupRuns(connectionId: string): Promise<UconnectorSetupRun[]> {
  const response = await requestJson<{ runs: UconnectorSetupRun[] }>(
    `/connections/${connectionId}/setup-runs`
  )
  return response.runs
}

export async function updateUconnectorConnection(
  id: string,
  input: Partial<UconnectorConnectionInput> & { status?: UconnectorConnectionStatus }
): Promise<UconnectorConnection> {
  const response = await requestJson<{ connection: UconnectorConnection }>(`/connections/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  })
  return response.connection
}

export async function assessUconnectorOperationEffects(connectionId: string, resourceKey: string): Promise<{
  resource: UconnectorResource; assessed_operation_count: number; complete: boolean
}> {
  return requestJson(`/connections/${connectionId}/resources/${encodeURIComponent(resourceKey)}/operation-effects/assess`, {
    method: 'POST', body: JSON.stringify({}),
  })
}

export async function setUconnectorOperationEffectAuthorization(connectionId: string, resourceKey: string, input: {
  method: UconnectorHttpMethod | 'MCP'; path: string; assessment_id: string; expected_revision: number; enabled: boolean
}): Promise<{ resource: UconnectorResource }> {
  return requestJson(`/connections/${connectionId}/resources/${encodeURIComponent(resourceKey)}/operation-effects/authorization`, {
    method: 'PATCH', body: JSON.stringify(input),
  })
}

export async function deleteUconnectorConnection(id: string): Promise<import('./connectors').ConnectionDeletionResult> {
  return requestJson<import('./connectors').ConnectionDeletionResult>(`/connections/${id}`, { method: 'DELETE' })
}

export async function testUconnectorConnection(
  id: string
): Promise<UconnectorConnectionTestResult> {
  return requestJson<UconnectorConnectionTestResult>(`/connections/${id}/test`, { method: 'POST' })
}

export async function discoverUconnectorConnection(id: string): Promise<Record<string, any>> {
  return requestJson<Record<string, any>>(`/connections/${id}/discover`, { method: 'POST' })
}

export async function listUconnectorResources(
  id: string,
  options: { include_superseded?: boolean } = {}
): Promise<UconnectorResource[]> {
  const response = await requestJson<{ resources: UconnectorResource[] }>(
    `/connections/${id}/resources${options.include_superseded ? '?include_superseded=true' : ''}`
  )
  return response.resources
}

export async function previewUconnectorResource(
  id: string,
  resourceKey: string
): Promise<Record<string, any>> {
  const params = new URLSearchParams({ resource: resourceKey, limit: '20' })
  return requestJson<Record<string, any>>(`/connections/${id}/preview?${params.toString()}`)
}

export async function getUconnectorResourceActivation(
  id: string,
  resourceKey: string
): Promise<UconnectorActivationBundle | null> {
  const response = await requestJson<{ activation: UconnectorActivationBundle | null }>(
    `/connections/${id}/resources/${encodeURIComponent(resourceKey)}/activation`
  )
  return response.activation
}

export async function activateUconnectorResource(
  id: string,
  resourceKey: string,
  input: UconnectorActivationInput
): Promise<UconnectorActivationBundle> {
  const response = await requestJson<{ activation: UconnectorActivationBundle }>(
    `/connections/${id}/resources/${encodeURIComponent(resourceKey)}/activate`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    }
  )
  return response.activation
}

export async function syncUconnectorResource(
  id: string,
  resourceKey: string,
  input: {
    resume_run_id?: string
    window_start?: string | null
    window_end?: string | null
    max_pages?: number | null
    page_size?: number | null
  }
): Promise<{ run: UconnectorSyncRun; records: UconnectorRecord[] }> {
  return requestJson<{ run: UconnectorSyncRun; records: UconnectorRecord[] }>(
    `/connections/${id}/resources/${encodeURIComponent(resourceKey)}/sync`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    }
  )
}

export async function getUconnectorSyncEstimate(
  id: string,
  resourceKey: string
): Promise<UconnectorSyncEstimate> {
  const response = await requestJson<{ estimate: UconnectorSyncEstimate }>(
    `/connections/${id}/resources/${encodeURIComponent(resourceKey)}/sync-estimate`
  )
  return response.estimate
}

export async function getUconnectorSyncRun(id: string): Promise<UconnectorSyncRun> {
  const response = await requestJson<{ sync_run: UconnectorSyncRun }>(`/sync-runs/${id}`)
  return response.sync_run
}

export async function cancelUconnectorSyncRun(id: string): Promise<UconnectorSyncRun> {
  const response = await requestJson<{ sync_run: UconnectorSyncRun }>(`/sync-runs/${id}/cancel`, {
    method: 'POST',
  })
  return response.sync_run
}

export async function listUconnectorRecords(
  id: string,
  resourceKey: string,
  search?: string
): Promise<UconnectorRecord[]> {
  const params = new URLSearchParams()
  if (search?.trim()) params.set('search', search.trim())
  const suffix = params.size > 0 ? `?${params.toString()}` : ''
  const response = await requestJson<{ records: UconnectorRecord[] }>(
    `/connections/${id}/resources/${encodeURIComponent(resourceKey)}/records${suffix}`
  )
  return response.records
}

export async function queryUconnectorRecords(
  id: string,
  resourceKey: string,
  input: UconnectorRecordQueryInput
): Promise<UconnectorRecordQueryResult> {
  return requestJson<UconnectorRecordQueryResult>(
    `/connections/${id}/resources/${encodeURIComponent(resourceKey)}/query`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    }
  )
}

export async function getUconnectorRecord(id: string): Promise<UconnectorRecordDetail> {
  return requestJson<UconnectorRecordDetail>(`/records/${id}`)
}

export async function listUconnectorWriteRequests(
  id: string,
  resourceKey: string
): Promise<UconnectorWriteRequest[]> {
  const response = await requestJson<{ write_requests: UconnectorWriteRequest[] }>(
    `/connections/${id}/resources/${encodeURIComponent(resourceKey)}/write-requests`
  )
  return response.write_requests
}

export async function createUconnectorWriteRequest(
  id: string,
  resourceKey: string,
  input: {
    operation_role: UconnectorWriteOperationRole
    record_id?: string | null
    target_external_id?: string | null
    idempotency_key?: string | null
    payload_json: Record<string, any>
  }
): Promise<UconnectorWriteRequest> {
  const response = await requestJson<{ write_request: UconnectorWriteRequest }>(
    `/connections/${id}/resources/${encodeURIComponent(resourceKey)}/write-requests`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    }
  )
  return response.write_request
}

export async function previewUconnectorWriteRequest(
  id: string,
  resourceKey: string,
  operationRole: UconnectorWriteOperationRole,
  input: {
    record_id?: string | null
    target_external_id?: string | null
    payload_json: Record<string, any>
  }
): Promise<Record<string, any>> {
  return requestJson<Record<string, any>>(
    `/connections/${id}/resources/${encodeURIComponent(resourceKey)}/operations/${operationRole}/preview`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    }
  )
}

export async function proposeUconnectorWritePayload(
  id: string,
  resourceKey: string,
  input: UconnectorWritePayloadProposalInput
): Promise<UconnectorWritePayloadProposal> {
  const response = await requestJson<
    UconnectorWritePayloadProposal | { proposal: UconnectorWritePayloadProposal }
  >(`/connections/${id}/resources/${encodeURIComponent(resourceKey)}/write-proposal`, {
    method: 'POST',
    body: JSON.stringify(input),
  })
  return 'proposal' in response ? response.proposal : response
}

export async function cancelUconnectorWriteRequest(id: string): Promise<UconnectorWriteRequest> {
  const response = await requestJson<{ write_request: UconnectorWriteRequest }>(
    `/write-requests/${id}/cancel`,
    { method: 'POST' }
  )
  return response.write_request
}

export async function approveUconnectorWriteRequest(id: string): Promise<UconnectorWriteRequest> {
  const response = await requestJson<{ write_request: UconnectorWriteRequest }>(
    `/write-requests/${id}/approve`,
    { method: 'POST' }
  )
  return response.write_request
}

export async function executeUconnectorWriteRequest(id: string): Promise<UconnectorWriteRequest> {
  const response = await requestJson<{ write_request: UconnectorWriteRequest }>(
    `/write-requests/${id}/execute`,
    { method: 'POST' }
  )
  return response.write_request
}

