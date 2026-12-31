export const UCONNECTOR_KEYLESS_WRITE_DISABLED_REASON =
  'Writing is not supported for connections without authentication.'

export type UconnectorAuthMode = 'api_key_header' | 'api_key_query' | 'bearer' | 'none'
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
export type UconnectorDiscoverySource =
  | 'openapi'
  | 'postman'
  | 'html_docs'
  | 'auto_search'
  | 'mcp'
  | 'manual'
export type UconnectorDiscoveryStatus = 'running' | 'completed' | 'failed' | 'needs_approval'
export type UconnectorResourceSource = 'openapi' | 'postman' | 'html_docs' | 'mcp' | 'manual'
export type UconnectorActivationStatus = 'active' | 'paused'
export type UconnectorOperationRole = 'list' | 'get' | 'create' | 'update' | 'comment' | 'delete'
export type UconnectorWriteOperationRole = 'create' | 'update' | 'comment' | 'delete'
export type UconnectorRecordFieldFilterOperator =
  | 'eq'
  | 'contains'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'is_empty'
  | 'not_empty'
export type UconnectorHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
export type UconnectorFieldValueType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'date'
  | 'datetime'
  | 'currency'
  | 'array'
  | 'object'
  | 'json'
export type UconnectorFieldDirection = 'read' | 'write' | 'both'
export type UconnectorSyncProfileStatus = 'enabled' | 'paused'
export type UconnectorSyncRunStatus = 'running' | 'completed' | 'failed' | 'cancelled'
export type UconnectorSyncCoverageMode = 'none' | 'preview' | 'partial' | 'complete' | 'unknown'
export type UconnectorSyncPaginationMode = 'none' | 'page' | 'offset' | 'cursor' | 'next_url'
export type UconnectorToolFreshnessStatus =
  | 'setup_required'
  | 'skipped'
  | 'already_running'
  | 'synced'
  | 'failed'
export type UconnectorRecordVersionChangeType = 'inserted' | 'updated' | 'snapshot'
export type UconnectorWriteRequestStatus =
  | 'draft'
  | 'previewed'
  | 'approved'
  | 'executing'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface UconnectorConnection {
  scope_type?: 'user' | 'tenant'
  id: string
  tenant_id: string
  /** Published connector authority, populated only from the canonical account mapping. */
  connector_key?: string | null
  canonical_account_id?: string | null
  config_revision?: number | null
  connector_definition_revision_id?: string | null
  connector_definition_hash?: string | null
  display_name: string
  base_url: string
  mcp_url?: string | null
  auth_mode: UconnectorAuthMode
  auth_header_name: string | null
  auth_query_param_name: string | null
  auth_value_template?: string | null
  credential_api_key_id: string | null
  credential_present?: boolean
  credential_revision?: number
  overall_status?: UconnectorOverallStatus
  health?: {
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
  status: UconnectorConnectionStatus
  status_message: string | null
  last_tested_at: string | null
  last_discovered_at: string | null
  last_error_json: Record<string, any> | null
  metadata_json: Record<string, any>
  created_at: string
  updated_at: string
  hat_ids: string[]
}

export type UconnectorOperationEffect =
  | 'read' | 'create_draft' | 'change' | 'irreversible' | 'send_to_third_parties' | 'delete' | 'unknown'

export interface UconnectorOperationEffectAssessment {
  schema: 'sara.uconnector.operation_effect.v1'
  id: string
  operation_fingerprint: string
  effects: UconnectorOperationEffect[]
  explanation: string
  evidence_quotes: string[]
  source_url: string | null
  source_retrieved_at: string | null
  classified_at: string
  provider: string
  model: string
  authorization: { enabled: boolean; revision: number; enabled_at: string | null; enabled_by: string | null }
}

export interface UconnectorResourceOperation {
  method: string
  path: string
  operation_id?: string | null
  summary?: string | null
  description?: string | null
  documentation?: { source_url: string; retrieved_at: string; excerpt: string }
  effect_assessment?: UconnectorOperationEffectAssessment
  schema_json?: Record<string, any> | null
}

export interface UconnectorResource {
  id: string
  tenant_id: string
  connection_id: string
  discovery_run_id: string | null
  /** False only when a later successful discovery superseded this retained resource. */
  discovery_current?: boolean
  superseded_by_discovery_run_id?: string | null
  resource_key: string
  display_name: string
  description: string | null
  source_type: UconnectorResourceSource
  sample_path: string | null
  operations_json: UconnectorResourceOperation[]
  schema_json: Record<string, any>
  raw_json: Record<string, any>
  created_at: string
  updated_at: string
}

export interface NormalizedUconnectorResource {
  resource_key: string
  display_name: string
  description?: string | null
  source_type: UconnectorResourceSource
  sample_path?: string | null
  operations_json: UconnectorResourceOperation[]
  schema_json?: Record<string, any>
  raw_json?: Record<string, any>
}

export interface UconnectorDiscoveryResult {
  source_type: UconnectorDiscoverySource
  source_url?: string | null
  status: UconnectorDiscoveryStatus
  resources: NormalizedUconnectorResource[]
  result_json?: Record<string, any> | null
  error_json?: Record<string, any> | null
}

export interface UconnectorResourceActivation {
  id: string
  tenant_id: string
  connection_id: string
  resource_id: string
  resource_key: string
  status: UconnectorActivationStatus
  object_type: string
  external_id_path: string
  display_path: string | null
  date_filter_path: string | null
  config_json: Record<string, any>
  activated_by: string | null
  created_at: string
  updated_at: string
}

export interface UconnectorActivationSummary {
  resource_key: string
  status: UconnectorActivationStatus
  enabled_operations: UconnectorOperationRole[]
}

export interface UconnectorOperationBinding {
  id: string
  tenant_id: string
  activation_id: string
  operation_role: UconnectorOperationRole
  method: UconnectorHttpMethod
  path_template: string
  response_root_path: string | null
  query_template_json: Record<string, any>
  body_template_json: Record<string, any>
  enabled: boolean
  created_at: string
  updated_at: string
}

export interface UconnectorFieldMap {
  id: string
  tenant_id: string
  activation_id: string
  field_key: string
  display_name: string | null
  external_path: string
  value_type: UconnectorFieldValueType
  direction: UconnectorFieldDirection
  required_for_write: boolean
  created_at: string
  updated_at: string
}

export interface UconnectorSyncProfile {
  id: string
  tenant_id: string
  activation_id: string
  status: UconnectorSyncProfileStatus
  date_start_param: string | null
  date_end_param: string | null
  page_param: string | null
  page_size_param: string | null
  page_size: number
  response_root_path: string | null
  max_pages: number
  config_json: Record<string, any>
  created_by: string | null
  updated_by: string | null
  created_at: string
  updated_at: string
}

export interface UconnectorSyncEstimate {
  connection_id: string
  resource_key: string
  activation_id: string
  cached_record_count: number
  last_sync_run: UconnectorSyncRun | null
  coverage_mode: UconnectorSyncCoverageMode
  remote_estimated_count: number | null
  remote_count_source: string | null
  pagination: {
    mode: UconnectorSyncPaginationMode
    page_size: number
    max_pages: number
  }
}

export interface UconnectorToolFreshness {
  attempted: boolean
  status: UconnectorToolFreshnessStatus
  reason: string
  sync_run_id: string | null
  records_synced: number
  page_count: number
  coverage_before: {
    mode: UconnectorSyncCoverageMode
    cached_record_count: number
    last_sync_run_id: string | null
    warning: string | null
  } | null
  coverage_after: {
    mode: UconnectorSyncCoverageMode
    cached_record_count: number
    last_sync_run_id: string | null
    warning: string | null
  } | null
  warning: string | null
  error?: string | null
}

export interface UconnectorActivationBundle {
  activation: UconnectorResourceActivation
  operation_bindings: UconnectorOperationBinding[]
  field_maps: UconnectorFieldMap[]
  sync_profile: UconnectorSyncProfile | null
}

export interface UconnectorSyncRun {
  id: string
  tenant_id: string
  activation_id: string
  connection_id: string
  resource_key: string
  status: UconnectorSyncRunStatus
  requested_window_start: string | null
  requested_window_end: string | null
  record_count: number
  page_count: number
  result_json: Record<string, any>
  error_json: Record<string, any> | null
  started_by: string | null
  started_at: string
  completed_at: string | null
  created_at: string
}

export interface UconnectorRecord {
  id: string
  tenant_id: string
  connection_id: string
  activation_id: string
  resource_key: string
  external_id: string
  object_ref_id: string | null
  display_name: string | null
  payload_hash: string
  payload_json: Record<string, any>
  last_sync_run_id: string | null
  last_seen_at: string
  last_synced_at: string
  deleted_remote_at: string | null
  created_at: string
  updated_at: string
}

export interface UconnectorRecordFieldIndex {
  id: string
  tenant_id: string
  connection_id: string
  activation_id: string
  record_id: string
  resource_key: string
  field_key: string
  field_path: string
  value_type: UconnectorFieldValueType
  value_text: string | null
  value_number: string | null
  value_date: string | null
  value_bool: boolean | null
  value_json: any
  normalized_value: string | null
  created_at: string
  updated_at: string
}

export interface UconnectorRecordQueryFilter {
  field_key: string
  operator: UconnectorRecordFieldFilterOperator
  value?: string | number | boolean | null
}

export interface UconnectorRecordQuerySort {
  field_key?: string | null
  direction?: 'asc' | 'desc'
}

export interface UconnectorRecordQueryInput {
  search?: string | null
  filters?: UconnectorRecordQueryFilter[]
  sort?: UconnectorRecordQuerySort | null
  limit?: number | null
  offset?: number | null
}

export interface UconnectorRecordQueryResult {
  records: UconnectorRecord[]
  limit: number
  offset: number
  page_info: {
    returned_count: number
    requested_page_size: number
    runtime_max_page_size: number
    offset: number
    has_more: boolean
    next_offset: number | null
    result_scope: 'page' | 'complete'
    negative_claim_allowed: boolean
  }
  filters: UconnectorRecordQueryFilter[]
  sort: UconnectorRecordQuerySort | null
  coverage?: {
    mode: UconnectorSyncCoverageMode
    cached_record_count: number
    last_sync_run_id: string | null
    warning: string | null
  }
  freshness?: UconnectorToolFreshness | null
}

export interface UconnectorRecordDetail {
  record: UconnectorRecord
  field_index: UconnectorRecordFieldIndex[]
}

export interface UconnectorWriteRequest {
  id: string
  tenant_id: string
  connection_id: string
  activation_id: string
  record_id: string | null
  operation_role: UconnectorWriteOperationRole
  status: UconnectorWriteRequestStatus
  target_external_id: string | null
  idempotency_key: string
  payload_json: Record<string, any>
  diff_json: Record<string, any>
  response_json: Record<string, any> | null
  error_json: Record<string, any> | null
  created_by: string | null
  approved_by: string | null
  created_at: string
  approved_at: string | null
  executed_at: string | null
  updated_at: string
}

export interface UconnectorWriteProposalInput {
  operation_role: UconnectorWriteOperationRole
  intent: string
  record_id?: string | null
  target_external_id?: string | null
  known_fields?: Record<string, any> | null
}

export interface UconnectorWriteProposalMissingField {
  field_key: string
  external_path: string | null
  required: boolean
  reason: string
}

export interface UconnectorWriteProposalFieldEvidence {
  field_key: string
  external_path: string
  display_name: string | null
  value_type: UconnectorFieldValueType
  direction: UconnectorFieldDirection
  required_for_write: boolean
  source: 'known_fields' | 'record' | 'missing'
  source_path: string | null
}

export interface UconnectorWriteProposalRisk {
  level: 'low' | 'medium' | 'high'
  reasons: string[]
}

export interface UconnectorWriteProposal {
  proposal_only: true
  operation_role: UconnectorWriteOperationRole
  payload_json: Record<string, any>
  missing_fields: UconnectorWriteProposalMissingField[]
  field_map_evidence: UconnectorWriteProposalFieldEvidence[]
  risk: UconnectorWriteProposalRisk
  can_preview: boolean
  target_external_id: string | null
  binding: {
    method: UconnectorHttpMethod
    path_template: string
  } | null
  explanation: string
}
