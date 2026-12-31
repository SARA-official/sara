import { readConnectorHumanRunAuthorization, agentSessionScope, readConnectorProposingRun } from '../../db/repositories/agentSession'
import { createHash, randomUUID } from 'node:crypto'
import { Kysely, sql } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { executeReadOnlyDatabaseTransaction } from '../../config/database-query-access'
import {
  isConnectorConnectionUsable as isUconnectorConnectionUsable,
  assertConnectorReadEnabled,
  CONNECTOR_READ_ACCESS_DISABLED_REASON,
  type ConnectorContext,
  type ReadBinding,
} from '../../connectors/contracts'
import { ConnectionRepository } from '../../connectors/ConnectionRepository'
import { OperationEffectClassifier } from './OperationEffectClassifier'
import { callMcpReadTool } from './mcp'
import { ConnectorDefinitionRepository } from '../../connectors/ConnectorDefinitionRepository'
import { compilePublishedConnectorDealUpdate, parseConnectorDefinition } from '../../connectors/ConnectorDefinitionCompiler'
import { connectorAuthFingerprint as authConfigFingerprint } from '../../connectors/ConnectorAuthFingerprint'
import { CanonicalConnectorReadResolver } from '../../connectors/CanonicalConnectorReadResolver'
import { ConnectorCredentialResolver, type AuthorizedCredentialUse } from '../../connectors/ConnectorCredentialResolver'
import { GenericHttpAdapter } from '../../connectors/adapters/GenericHttpAdapter'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import { SYSTEM_ACTOR_ID } from '../logging/types'
import { redactSensitiveForPersistence, redactSensitiveText } from '../logging/SensitiveLogRedaction'
import { integrationAccountService } from '../IntegrationAccountService'
import { TenantApiKeyService, tenantApiKeyService } from '../TenantApiKeyService'
import {
  UCONNECTOR_KEYLESS_WRITE_DISABLED_REASON,
  UconnectorAuthMode,
  UconnectorActivationSummary,
  UconnectorActivationBundle,
  UconnectorConnection,
  UconnectorAuthState,
  UconnectorConnectionStatus,
  UconnectorOverallStatus,
  UconnectorFieldDirection,
  UconnectorFieldMap,
  UconnectorFieldValueType,
  UconnectorHttpMethod,
  UconnectorOperationBinding,
  UconnectorOperationRole,
  UconnectorRecord,
  UconnectorRecordDetail,
  UconnectorRecordFieldFilterOperator,
  UconnectorRecordFieldIndex,
  UconnectorRecordQueryFilter,
  UconnectorRecordQueryInput,
  UconnectorRecordQueryResult,
  UconnectorRecordQuerySort,
  UconnectorResource,
  UconnectorResourceActivation,
  UconnectorResourceOperation,
  UconnectorResourceSource,
  UconnectorSyncProfile,
  UconnectorSyncEstimate,
  UconnectorSyncRun,
  UconnectorToolFreshness,
  UconnectorWriteOperationRole,
  UconnectorWriteProposal,
  UconnectorWriteProposalFieldEvidence,
  UconnectorWriteProposalInput,
  UconnectorWriteProposalMissingField,
  UconnectorWriteProposalRisk,
  UconnectorWriteRequest,
} from './types'
import {
  universalConnectorDiscoveryService,
  UniversalConnectorDiscoveryService,
} from './UniversalConnectorDiscoveryService'
import {
  universalConnectorHttpClient,
  UniversalConnectorHttpClient,
  type UconnectorFetchOptions,
  type UconnectorHttpAuth,
} from './UniversalConnectorHttpClient'
import {
  appendQueryParams,
  currentOperationEffect,
  authorizedOperationEffect,
  operationEffectFingerprint,
  operationEffectAuthorizationSnapshot,
  type OperationEffectAuthorizationSnapshot,
  applyExactTargetPathTemplate,
  applyPathTemplate,
  buildFieldIndexRows,
  buildDefaultObjectType,
  buildPayloadDiff,
  checkSingleRecordReadResult,
  extractRecordsFromResponse,
  getValueAtPath,
  hashPayload,
  hasRequiredOperationInputs,
  inferOperation,
  isSafeReadOperation,
  operationSearchText,
  normalizeObjectType,
  operationBindingIsCompatible,
  operationPathUsesExactTarget,
  pathTemplateTargetsSingleRecord,
  requestedSingleRecordId,
  valueToDisplayString,
} from './recordUtils'
import { parseSafeHttpUrl } from './urlSafety'
import {
  hashToolBrokerWriteValue,
  toolBrokerConnectorBindingMechanicsSchema,
  toolBrokerUconnectorWriteMechanicsSchema,
  toolBrokerWriteMechanicsSchema,
  type ToolBrokerConnectorBindingMechanics,
  type ToolBrokerGovernedWriteResult,
  type ToolBrokerWriteProposalArtifact,
  type ToolBrokerUconnectorWriteMechanics,
} from '../../toolbroker/writes/contracts'
import {
  KyselyToolBrokerWriteDispatchFenceStore,
  matchesToolBrokerWriteDispatchClaim,
  ToolBrokerWriteDispatchFence,
  type ToolBrokerWriteDispatchClaim,
} from '../../toolbroker/writes/ToolBrokerWriteDispatchFence'
import { isToolBrokerControlledWriteEnabled } from '../../toolbroker/writes/ToolBrokerControlledWriteRuntimePolicy'
import { ToolBrokerWriteError } from '../../toolbroker/writes/errors'
import type { StoredToolBrokerWriteBundle } from '../../toolbroker/writes/ToolBrokerWriteArtifactStore'

export function resolveGovernedWriteExternalRef(
  currentExternalRef: string | null,
  providerResponse: unknown,
  externalIdPath: string
): string | null {
  const candidate =
    typeof providerResponse === 'string' || typeof providerResponse === 'number'
      ? providerResponse
      : providerResponse && typeof providerResponse === 'object' && !Array.isArray(providerResponse)
        ? getValueAtPath(providerResponse, externalIdPath)
        : null
  if (candidate === null || candidate === undefined) return currentExternalRef
  const normalized = String(candidate).trim()
  return normalized || currentExternalRef
}

interface ConnectionInput {
  display_name: string
  base_url: string
  mcp_url?: string | null
  auth_mode: UconnectorAuthMode
  auth_header_name?: string | null
  auth_query_param_name?: string | null
  auth_value_template?: string | null
  api_key?: string | null
  openapi_url?: string | null
  postman_url?: string | null
  docs_url?: string | null
  hat_ids?: string[]
  writes_enabled?: boolean
}

interface ConnectionUpdateInput {
  display_name?: string
  base_url?: string
  mcp_url?: string | null
  auth_mode?: UconnectorAuthMode
  auth_header_name?: string | null
  auth_query_param_name?: string | null
  auth_value_template?: string | null
  api_key?: string | null
  openapi_url?: string | null
  postman_url?: string | null
  docs_url?: string | null
  status?: UconnectorConnectionStatus
  hat_ids?: string[]
  writes_enabled?: boolean
  /** Server-only connection request headers. Never accepted from the public route schema. */
  static_headers_json?: Record<string, string>
  /** Server-only annotations; only these owned namespaces may be merged. */
  metadata_patch?: {
    setup_assistant?: Record<string, unknown>
    recipe_import?: Record<string, unknown>
  }
}

export interface UconnectorConnectionBundle {
  schema: 'sara.uconnector.bundle.v1'
  exported_at: string
  connections: Array<{
    connection: {
      display_name: string
      base_url: string
      mcp_url?: string | null
      auth_mode: UconnectorAuthMode
      auth_header_name: string | null
      auth_query_param_name: string | null
      auth_value_template: string | null
      openapi_url: string | null
      postman_url: string | null
      docs_url: string | null
      metadata_json: Record<string, any>
      hat_ids: string[]
    }
    resources: Array<{
      resource_key: string
      display_name: string
      description: string | null
      source_type: UconnectorResourceSource
      sample_path: string | null
      operations_json: UconnectorResourceOperation[]
      schema_json: Record<string, any>
      raw_json: Record<string, any>
    }>
    activations: Array<{
      resource_key: string
      status: string
      object_type: string
      external_id_path: string
      display_path: string | null
      date_filter_path: string | null
      config_json: Record<string, any>
      operation_bindings: Array<{
        operation_role: UconnectorOperationRole
        method: UconnectorHttpMethod
        path_template: string
        response_root_path: string | null
        query_template_json: Record<string, any>
        body_template_json: Record<string, any>
        enabled: boolean
      }>
      field_maps: Array<{
        field_key: string
        display_name: string | null
        external_path: string
        value_type: UconnectorFieldValueType
        direction: UconnectorFieldDirection
        required_for_write: boolean
      }>
      sync_profile: {
        status: string
        date_start_param: string | null
        date_end_param: string | null
        page_param: string | null
        page_size_param: string | null
        page_size: number
        response_root_path: string | null
        max_pages: number
        config_json: Record<string, any>
      } | null
    }>
  }>
}

export interface UconnectorConnectionBundleImportResult {
  imported_connections: UconnectorConnection[]
}

interface OperationBindingInput {
  method: UconnectorHttpMethod
  path_template: string
  response_root_path?: string | null
}

interface FieldMapInput {
  field_key: string
  external_path: string
  display_name?: string | null
  value_type?: UconnectorFieldValueType
  direction?: UconnectorFieldDirection
  required_for_write?: boolean
}

interface SyncProfileInput {
  date_start_param?: string | null
  date_end_param?: string | null
  page_param?: string | null
  page_size_param?: string | null
  page_size?: number | null
  response_root_path?: string | null
  max_pages?: number | null
  config_json?: Record<string, any> | null
}

interface ActivateResourceInput {
  /** Setup proposals bind to the exact discovery snapshot the user reviewed. */
  expected_discovery_run_id?: string | null
  external_id_path: string
  display_path?: string | null
  date_filter_path?: string | null
  object_type?: string | null
  operations?: Partial<Record<UconnectorOperationRole, OperationBindingInput | null>>
  field_maps?: FieldMapInput[]
  sync_profile?: SyncProfileInput | null
}

interface SyncResourceInput {
  context?: ConnectorContext
  /** Actual server-side management/source policy; never accepted from a request body. */
  authorizeUse?: (input: AuthorizedCredentialUse) => Promise<void>
  requestedBinding?: Pick<ReadBinding, 'capability_id' | 'capability_version' | 'adapter_id' | 'adapter_version'>
  resume_run_id?: string
  window_start?: string | null
  window_end?: string | null
  max_pages?: number | null
  page_size?: number | null
  signal?: AbortSignal
}

interface ToolFreshnessInput {
  context?: ConnectorContext
  reason?: string | null
  force?: boolean
  max_age_ms?: number | null
  max_pages?: number | null
  page_size?: number | null
  signal?: AbortSignal
}

const MAX_SYNC_PAGES = 500
const FULL_TEXT_FIELD_KEY = '__full_text'
const FULL_TEXT_LIMIT = 20_000
const FULL_TEXT_CHUNK_SIZE = 900

type PaginationMode = 'none' | 'page' | 'offset' | 'cursor' | 'next_url'

interface WriteRequestInput {
  operation_role: UconnectorWriteOperationRole
  record_id?: string | null
  target_external_id?: string | null
  payload_json: Record<string, any>
  idempotency_key?: string | null
}

interface WritePreviewInput {
  operation_role: UconnectorWriteOperationRole
  record_id?: string | null
  target_external_id?: string | null
  payload_json: Record<string, any>
}

interface ReadOperationInput {
  context?: ConnectorContext
  read_cursor?: { kind: 'provider_cursor'; value: string } | null
  operation: UconnectorResourceOperation
  mcp_arguments?: Record<string, unknown>
  path_params?: Record<string, string | number | boolean | null | undefined>
  query_params?: Record<string, string | number | boolean | null | undefined>
  response_root_path?: string | null
  limit?: number | null
  signal?: AbortSignal
  /**
   * Read mode. `true` for a single-record (`get_detail`) read: the response body IS the record
   * and must not be scanned for a nested list-shaped key (see `extractRecordsFromResponse` in
   * `recordUtils.ts`). `false` forces list handling.
   *
   * Leave it undefined — the normal case — and the mode is DERIVED from the operation path
   * (`pathTemplateTargetsSingleRecord`). Deriving it here rather than at each call site is
   * deliberate: the six generic `uconnector_connection_action` read sites and the controlled-write
   * canary all reach the provider through this one method, and none of them can be trusted to
   * remember an opt-in flag. Callers that already know the mode (the Tool Broker, which has an
   * explicit `intent.mode`) still pass it and win over the derivation.
   */
  single_record?: boolean
}

interface ConnectionVerificationCandidate {
  resource_key: string
  operation: UconnectorResourceOperation
  score: number
}

interface ConnectionAuthCandidate extends UconnectorHttpAuth {
  label: string
  baseUrl?: string
}

type VerificationDefinitionManifest = ReturnType<typeof parseConnectorDefinition>

interface ConnectionVerificationPlan {
  candidates: ConnectionVerificationCandidate[]
  manifest: VerificationDefinitionManifest | null
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : value
}

function normalizeOptionalUrl(value: string | null | undefined, label: string): string | null {
  const trimmed = value?.trim()
  if (!trimmed) return null
  return parseSafeHttpUrl(trimmed, label).toString()
}

function normalizeMcpEndpoint(
  value: string | null | undefined,
  baseUrl: string,
  authQueryParamName?: string | null,
): string | null {
  const endpoint = normalizeOptionalUrl(value, 'MCP endpoint')
  if (!endpoint) return null
  const base = new URL(baseUrl)
  const target = new URL(endpoint)
  if (target.origin !== base.origin) {
    throw new Error('The MCP endpoint must use the same origin as the connection base URL.')
  }
  for (const url of [base, target]) {
    const query = Object.fromEntries([...url.searchParams].filter(([, value]) => value))
    const redacted = redactSensitiveForPersistence(query) as Record<string, string>
    if (Object.hasOwn(query, authQueryParamName ?? 'api_token') ||
        Object.entries(query).some(([name, value]) => redacted[name] !== value)) {
      throw new Error('MCP URL credentials must be stored in the connection authentication fields.')
    }
  }
  return endpoint
}

function normalizeBaseUrl(value: string): string {
  return parseSafeHttpUrl(value.trim(), 'Base URL').toString().replace(/\/$/, '')
}

function sanitizeHeaderName(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  if (!trimmed) return null
  if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(trimmed)) {
    throw new Error('Auth header name is invalid')
  }
  return trimmed
}

function sanitizeQueryParamName(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  if (!trimmed) return null
  if (!/^[A-Za-z0-9_.~-]+$/.test(trimmed)) {
    throw new Error('Auth query parameter name is invalid')
  }
  return trimmed
}

function sanitizeAuthValueTemplate(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  if (!trimmed) return null
  if (trimmed.length > 200 || /[\r\n]/.test(trimmed) || !trimmed.includes('{api_key}')) {
    throw new Error('Auth value template must contain {api_key} and no line breaks')
  }
  return trimmed
}

interface ConnectionVerificationFence {
  configRevision?: number
  credentialApiKeyId: string | null
  credentialRevision: number
  authConfigFingerprint: string | null
}

export function isProtectedReadAuthenticationProof(input: {
  authenticatedStatus: number
  anonymousStatus: number
}): boolean {
  return (
    input.authenticatedStatus >= 200 &&
    input.authenticatedStatus < 300 &&
    (input.anonymousStatus === 401 || input.anonymousStatus === 403)
  )
}

export function classifyProtectedReadFailure(
  attempts: ReadonlyArray<Record<string, any>>,
  configuredTransport: string
): { state: UconnectorAuthState; code: string; message: string } {
  if (attempts.some((attempt) => attempt.authenticated_status === 403 && attempt.anonymous_status === 401)) {
    return { state: 'limited_permissions', code: 'LIMITED_PERMISSIONS', message: 'Protected reads were forbidden.' }
  }
  const reachable = attempts.some((attempt) => typeof attempt.authenticated_status === 'number')
  const configured = attempts.filter((attempt) => attempt.auth === configuredTransport)
  if (!reachable) return { state: 'unreachable', code: 'PROVIDER_UNREACHABLE', message: 'The provider could not be reached.' }
  if (configured.length > 0 && configured.every((attempt) => attempt.authenticated_status === 401)) {
    return { state: 'rejected', code: 'AUTHENTICATION_REJECTED',
      message: 'The provider rejected the configured authentication transport on every attempted read.' }
  }
  if (configured.length > 0 && configured.every((attempt) => [400, 404, 405, 422].includes(attempt.authenticated_status))) {
    return { state: 'indeterminate', code: 'PROTECTED_READ_CANDIDATES_INVALID',
      message: 'The configured transport could not be verified because the selected read paths or required inputs were rejected.' }
  }
  return { state: 'indeterminate', code: 'PROTECTED_READ_NOT_PROVEN',
    message: 'No candidate proved authenticated access to a protected read.' }
}

function verificationFenceForRow(
  row: any,
  allowNullCredentialLocator = false
): ConnectionVerificationFence | null {
  const credentialApiKeyId =
    typeof row.credential_api_key_id === 'string' ? row.credential_api_key_id : ''
  if (!credentialApiKeyId && row.auth_mode !== 'none' && !allowNullCredentialLocator && !row.oauth_credential_present) return null
  const credentialRevision = Number(row.credential_revision ?? 0)
  if (!Number.isSafeInteger(credentialRevision) || credentialRevision < 0) return null
  return {
    credentialApiKeyId: credentialApiKeyId || null,
    configRevision: row.canonical_config_revision == null ? undefined : Number(row.canonical_config_revision),
    credentialRevision,
    authConfigFingerprint:
      typeof row.auth_config_fingerprint === 'string' ? row.auth_config_fingerprint : null,
  }
}

function authStateForRow(row: any): UconnectorAuthState {
  if (row.auth_mode !== 'none' && !row.credential_api_key_id && !row.oauth_credential_present) return 'missing'
  const value = String(row.auth_state ?? '')
  if (
    value === 'unverified' ||
    value === 'verifying' ||
    value === 'verified' ||
    value === 'limited_permissions' ||
    value === 'rejected' ||
    value === 'unreachable' ||
    value === 'indeterminate'
  ) {
    return value
  }
  // Backward-compatible projection for isolated pre-migration fixtures only.
  return row.status === 'connected' ? 'verified' : 'unverified'
}

function overallStatusForRow(row: any, now = Date.now()): UconnectorOverallStatus {
  if (row.status === 'paused') return 'paused'
  if (row.auth_mode !== 'none' && !row.credential_api_key_id && !row.oauth_credential_present) return 'credentials_required'
  const state = authStateForRow(row)
  if (state === 'verifying') return 'verifying'
  if (state === 'limited_permissions') return 'limited_permissions'
  if (state === 'rejected') return 'authentication_failed'
  if (state === 'unreachable') return 'unreachable'
  if (state === 'indeterminate') return 'verification_required'
  if (state !== 'verified') return 'verification_required'
  const revision = Number(row.credential_revision ?? 0)
  const verifiedRevision = Number(row.auth_verified_revision ?? revision)
  if (revision !== verifiedRevision) return 'verification_required'
  if (
    row.auth_config_fingerprint &&
    row.auth_verified_config_fingerprint !== row.auth_config_fingerprint
  ) {
    return 'verification_required'
  }
  const staleAt = row.auth_stale_at ? new Date(row.auth_stale_at).getTime() : null
  if (staleAt !== null && staleAt <= now) return 'verification_stale'
  if (row.status === 'error') return 'degraded'
  return 'connected'
}

export { isConnectorConnectionUsable as isUconnectorConnectionUsable } from '../../connectors/contracts'

function sanitizeStaticHeaders(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {}
  }
  const blocked = new Set([
    'authorization',
    'cookie',
    'set-cookie',
    'proxy-authorization',
    'x-api-key',
    'x-api-token',
    'api-key',
    'apikey',
    'dolapikey',
  ])
  const output: Record<string, string> = {}
  for (const [rawKey, rawValue] of Object.entries(value as Record<string, unknown>)) {
    const key = sanitizeHeaderName(rawKey)
    if (!key) continue
    if (blocked.has(key.toLowerCase())) {
      throw new Error(`Static header "${key}" is not allowed; store secrets as credentials`)
    }
    if (
      typeof rawValue !== 'string' &&
      typeof rawValue !== 'number' &&
      typeof rawValue !== 'boolean'
    ) {
      throw new Error(`Static header "${key}" must be a string, number, or boolean`)
    }
    const headerValue = String(rawValue).trim()
    if (!headerValue) continue
    if (headerValue.length > 500) {
      throw new Error(`Static header "${key}" is too long`)
    }
    output[key] = headerValue
  }
  return output
}

function toJsonError(error: unknown): Record<string, any> {
  return {
    message: error instanceof Error ? error.message : 'Unknown error',
  }
}

function mapConnection(row: any, hatIds: string[]): UconnectorConnection {
  const authState = authStateForRow(row)
  const overallStatus = overallStatusForRow(row)
  const safeMessage =
    overallStatus === 'connected'
      ? null
      : overallStatus === 'credentials_required'
        ? 'Credentials are required before this connection can be verified.'
        : overallStatus === 'verification_stale'
          ? 'The last protected read verification is stale and must be refreshed.'
          : overallStatus === 'authentication_failed'
            ? 'The provider rejected the configured credentials or authentication transport.'
            : overallStatus === 'unreachable'
              ? 'The provider could not be reached during the last verification attempt.'
              : overallStatus === 'limited_permissions'
                ? 'The credentials were recognized but cannot read the verification resource.'
                : overallStatus === 'paused'
                  ? 'This connection is paused.'
                  : row.auth_mode === 'none'
                    ? 'A public read must succeed before this connection is available.'
                    : 'A protected authenticated read must succeed before this connection is available.'
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    canonical_account_id: row.canonical_account_id ?? null,
    scope_type: row.canonical_scope_type ?? 'tenant',
    connector_key: row.canonical_connector_key ?? null,
    config_revision: row.canonical_config_revision == null ? null : Number(row.canonical_config_revision),
    connector_definition_revision_id: row.canonical_definition_revision_id ?? null,
    connector_definition_hash: row.canonical_definition_hash ?? null,
    display_name: row.display_name,
    base_url: row.base_url,
    mcp_url: row.mcp_url ?? null,
    auth_mode: row.auth_mode,
    auth_header_name: row.auth_header_name ?? null,
    auth_query_param_name: row.auth_query_param_name ?? null,
    auth_value_template: row.auth_value_template ?? null,
    credential_api_key_id: row.credential_api_key_id ?? null,
    credential_present: row.auth_mode === 'none' || Boolean(row.credential_api_key_id || row.oauth_credential_present),
    credential_revision: Number(row.credential_revision ?? (row.credential_api_key_id ? 1 : 0)),
    overall_status: overallStatus,
    health: {
      auth_state: authState,
      verified_revision:
        row.auth_verified_revision === null || row.auth_verified_revision === undefined
          ? null
          : Number(row.auth_verified_revision),
      verified_at: toIso(row.auth_verified_at),
      stale_at: toIso(row.auth_stale_at),
      checked_at: toIso(row.health_checked_at),
      probe: row.health_probe_json ?? {},
      safe_error: row.health_error_json ?? null,
      safe_message: safeMessage,
    },
    read_access: {
      enabled: row.reads_enabled === true,
      revision: Number(row.read_authorization_revision ?? 0),
      disabled_reason: row.reads_enabled === true ? null : CONNECTOR_READ_ACCESS_DISABLED_REASON,
    },
    write_access: {
      enabled: !row.mcp_url && Boolean(row.writes_enabled),
      revision: Number(row.write_authorization_revision ?? 0),
      enabled_at: toIso(row.writes_enabled_at),
      enabled_by: row.writes_enabled_by ?? null,
      disabled_reason: row.mcp_url ? 'Write access is disabled for MCP connections.'
        : row.auth_mode === 'none' ? UCONNECTOR_KEYLESS_WRITE_DISABLED_REASON
        : row.writes_enabled === true ? null
        : 'Writing to this connection is turned off. Enable write access in Settings > Integrations before SARA can propose or execute changes.',
    },
    openapi_url: row.openapi_url ?? null,
    postman_url: row.postman_url ?? null,
    docs_url: row.docs_url ?? null,
    status: row.status,
    status_message: row.status_message ?? null,
    last_tested_at: toIso(row.last_tested_at),
    last_discovered_at: toIso(row.last_discovered_at),
    last_error_json: row.last_error_json ?? null,
    metadata_json: row.metadata_json ?? {},
    created_at: toIso(row.created_at) || '',
    updated_at: toIso(row.updated_at) || '',
    hat_ids: hatIds,
  }
}

type UconnectorResourceStructureFields = Pick<UconnectorResource,
  'id' | 'connection_id' | 'discovery_run_id' | 'resource_key' | 'display_name' |
  'source_type' | 'operations_json' | 'schema_json' | 'discovery_current' | 'superseded_by_discovery_run_id'>

export type UconnectorResourceStructure = UconnectorResourceStructureFields | UconnectorResource

type ResourceStructureRead =
  { status: 'loaded'; resources: UconnectorResourceStructure[] } | { status: 'failed' }

export type UconnectorResourceStructureByConnection = ReadonlyMap<string, ResourceStructureRead>

function mapResourceStructure(row: any): UconnectorResourceStructureFields {
  return {
    id: row.id,
    connection_id: row.connection_id,
    discovery_run_id: row.discovery_run_id ?? null,
    resource_key: row.resource_key,
    display_name: row.display_name,
    source_type: row.source_type,
    operations_json: (row.operations_json ?? []).map((operation: UconnectorResourceOperation) => {
      const assessment = operation.effect_assessment
      return assessment ? { ...operation, effect_assessment: { ...assessment,
        authorization: { ...assessment.authorization, enabled: Boolean(authorizedOperationEffect(operation)) } } } : operation
    }),
    schema_json: row.schema_json ?? {},
  }
}

function mapResource(row: any): UconnectorResource {
  return {
    ...mapResourceStructure(row),
    tenant_id: row.tenant_id,
    description: row.description ?? null,
    sample_path: row.sample_path ?? null,
    raw_json: row.raw_json ?? {},
    created_at: toIso(row.created_at) || '',
    updated_at: toIso(row.updated_at) || '',
  }
}

function mapActivation(row: any): UconnectorResourceActivation {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    connection_id: row.connection_id,
    resource_id: row.resource_id,
    resource_key: row.resource_key,
    status: row.status,
    object_type: row.object_type,
    external_id_path: row.external_id_path,
    display_path: row.display_path ?? null,
    date_filter_path: row.date_filter_path ?? null,
    config_json: row.config_json ?? {},
    activated_by: row.activated_by ?? null,
    created_at: toIso(row.created_at) || '',
    updated_at: toIso(row.updated_at) || '',
  }
}

function mapOperationBinding(row: any): UconnectorOperationBinding {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    activation_id: row.activation_id,
    operation_role: row.operation_role,
    method: row.method,
    path_template: row.path_template,
    response_root_path: row.response_root_path ?? null,
    query_template_json: row.query_template_json ?? {},
    body_template_json: row.body_template_json ?? {},
    enabled: row.enabled,
    created_at: toIso(row.created_at) || '',
    updated_at: toIso(row.updated_at) || '',
  }
}

function mapFieldMap(row: any): UconnectorFieldMap {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    activation_id: row.activation_id,
    field_key: row.field_key,
    display_name: row.display_name ?? null,
    external_path: row.external_path,
    value_type: row.value_type,
    direction: row.direction,
    required_for_write: row.required_for_write,
    created_at: toIso(row.created_at) || '',
    updated_at: toIso(row.updated_at) || '',
  }
}

function mapSyncProfile(row: any): UconnectorSyncProfile {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    activation_id: row.activation_id,
    status: row.status,
    date_start_param: row.date_start_param ?? null,
    date_end_param: row.date_end_param ?? null,
    page_param: row.page_param ?? null,
    page_size_param: row.page_size_param ?? null,
    page_size: row.page_size,
    response_root_path: row.response_root_path ?? null,
    max_pages: row.max_pages,
    config_json: row.config_json ?? {},
    created_by: row.created_by ?? null,
    updated_by: row.updated_by ?? null,
    created_at: toIso(row.created_at) || '',
    updated_at: toIso(row.updated_at) || '',
  }
}

function mapSyncRun(row: any): UconnectorSyncRun {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    activation_id: row.activation_id,
    connection_id: row.connection_id,
    resource_key: row.resource_key,
    status: row.status,
    requested_window_start: toIso(row.requested_window_start),
    requested_window_end: toIso(row.requested_window_end),
    record_count: row.record_count,
    page_count: row.page_count,
    result_json: row.result_json ?? {},
    error_json: row.error_json ?? null,
    started_by: row.started_by ?? null,
    started_at: toIso(row.started_at) || '',
    completed_at: toIso(row.completed_at),
    created_at: toIso(row.created_at) || '',
  }
}

function mapRecord(row: any): UconnectorRecord {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    connection_id: row.connection_id,
    activation_id: row.activation_id,
    resource_key: row.resource_key,
    external_id: row.external_id,
    object_ref_id: row.object_ref_id ?? null,
    display_name: row.display_name ?? null,
    payload_hash: row.payload_hash,
    payload_json: row.payload_json ?? {},
    last_sync_run_id: row.last_sync_run_id ?? null,
    last_seen_at: toIso(row.last_seen_at) || '',
    last_synced_at: toIso(row.last_synced_at) || '',
    deleted_remote_at: toIso(row.deleted_remote_at),
    created_at: toIso(row.created_at) || '',
    updated_at: toIso(row.updated_at) || '',
  }
}

function mapFieldIndex(row: any): UconnectorRecordFieldIndex {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    connection_id: row.connection_id,
    activation_id: row.activation_id,
    record_id: row.record_id,
    resource_key: row.resource_key,
    field_key: row.field_key,
    field_path: row.field_path,
    value_type: row.value_type,
    value_text: row.value_text ?? null,
    value_number:
      row.value_number === null || row.value_number === undefined ? null : String(row.value_number),
    value_date: toIso(row.value_date),
    value_bool: row.value_bool ?? null,
    value_json: row.value_json ?? null,
    normalized_value: row.normalized_value ?? null,
    created_at: toIso(row.created_at) || '',
    updated_at: toIso(row.updated_at) || '',
  }
}

function mapWriteRequest(row: any): UconnectorWriteRequest {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    connection_id: row.connection_id,
    activation_id: row.activation_id,
    record_id: row.record_id ?? null,
    operation_role: row.operation_role,
    status: row.status,
    target_external_id: row.target_external_id ?? null,
    idempotency_key: row.idempotency_key,
    payload_json: row.payload_json ?? {},
    diff_json: row.diff_json ?? {},
    response_json: row.response_json ?? null,
    error_json: row.error_json ?? null,
    created_by: row.created_by ?? null,
    approved_by: row.approved_by ?? null,
    created_at: toIso(row.created_at) || '',
    approved_at: toIso(row.approved_at),
    executed_at: toIso(row.executed_at),
    updated_at: toIso(row.updated_at) || '',
  }
}

function trimOptional(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

function normalizeDateInput(value: string | null | undefined): Date | null {
  const trimmed = value?.trim()
  if (!trimmed) return null
  const parsed = new Date(trimmed)
  if (Number.isNaN(parsed.getTime())) {
    throw new Error('Date value is invalid')
  }
  return parsed
}

function ensurePayloadObject(value: Record<string, any>): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Payload must be a JSON object')
  }
  return value
}

function ensureKnownFieldsObject(
  value: Record<string, any> | null | undefined
): Record<string, any> {
  if (!value) return {}
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Known fields must be a JSON object')
  }
  return value
}

function isWriteOperationRole(value: string): value is UconnectorWriteOperationRole {
  return value === 'create' || value === 'update' || value === 'comment' || value === 'delete'
}

function hasOwnValue(object: Record<string, any>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key)
}

function readKnownFieldValue(
  knownFields: Record<string, any>,
  field: UconnectorFieldMap
): { value: unknown; source_path: string } | null {
  if (hasOwnValue(knownFields, field.field_key)) {
    return {
      value: knownFields[field.field_key],
      source_path: `known_fields.${field.field_key}`,
    }
  }
  if (hasOwnValue(knownFields, field.external_path)) {
    return {
      value: knownFields[field.external_path],
      source_path: `known_fields.${field.external_path}`,
    }
  }
  const nested = getValueAtPath(knownFields, field.external_path)
  if (typeof nested !== 'undefined') {
    return {
      value: nested,
      source_path: `known_fields.${field.external_path}`,
    }
  }
  return null
}

function setValueAtPath(target: Record<string, any>, path: string, value: unknown): void {
  const segments = path
    .split('.')
    .map((segment) => segment.trim())
    .filter(Boolean)
  if (segments.length === 0) return

  let current: Record<string, any> = target
  for (const segment of segments.slice(0, -1)) {
    const next = current[segment]
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      current[segment] = {}
    }
    current = current[segment]
  }
  current[segments[segments.length - 1]!] = value
}

function buildWriteProposalRisk(
  operationRole: UconnectorWriteOperationRole,
  missingFields: UconnectorWriteProposalMissingField[]
): UconnectorWriteProposalRisk {
  const reasons = [
    'Proposal only; this endpoint does not create, approve, or execute a write request.',
  ]
  if (missingFields.length > 0) {
    reasons.push('Required configuration or target data is missing before preview can be used.')
    return { level: 'high', reasons }
  }
  if (operationRole === 'delete') {
    reasons.push(
      'Deletion is destructive and requires an exact external target, a governed Tool Broker proposal, explicit human confirmation, and CoreEngine execution.'
    )
    return { level: 'high', reasons }
  }
  if (operationRole === 'update' || operationRole === 'comment') {
    reasons.push(
      'The proposed payload targets an existing external record and needs preview plus human approval before execution.'
    )
    return { level: 'medium', reasons }
  }
  reasons.push(
    'The proposed payload can be sent to the existing preview flow before any write request is created.'
  )
  return { level: 'low', reasons }
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value ?? null)}::jsonb`
}

function readConfigObject(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {}
}

function stringConfig(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function numberConfig(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function syncPaginationMode(profile: any | null): PaginationMode {
  const config = readConfigObject(profile?.config_json)
  const configured = stringConfig(config.pagination_mode)
  if (
    configured === 'none' ||
    configured === 'page' ||
    configured === 'offset' ||
    configured === 'cursor' ||
    configured === 'next_url'
  ) {
    return configured
  }
  const pageParam = stringConfig(profile?.page_param)?.toLowerCase()
  if (pageParam === 'start' || pageParam === 'offset') return 'offset'
  return pageParam ? 'page' : 'none'
}

function firstStringAtPath(value: unknown, paths: string[]): string | null {
  for (const path of paths) {
    const found = getValueAtPath(value, path)
    if (typeof found === 'string' && found.trim()) return found.trim()
    if (typeof found === 'number' && Number.isFinite(found)) return String(found)
  }
  return null
}

function firstNumberAtPath(value: unknown, paths: string[]): number | null {
  for (const path of paths) {
    const found = getValueAtPath(value, path)
    const number = numberConfig(found)
    if (number !== null) return number
  }
  return null
}

function collectPrimitiveText(value: unknown, output: string[], limit: number): void {
  if (output.join(' ').length >= limit) return
  if (value === null || typeof value === 'undefined') return
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    const text = String(value).trim()
    if (text) output.push(text)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPrimitiveText(item, output, limit)
    return
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) {
      collectPrimitiveText(item, output, limit)
    }
  }
}

function buildFullText(payload: Record<string, unknown>): string {
  const parts: string[] = []
  collectPrimitiveText(payload, parts, FULL_TEXT_LIMIT)
  return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, FULL_TEXT_LIMIT)
}

function buildFullTextIndexRows(fullText: string) {
  const rows = []
  for (
    let start = 0, index = 0;
    start < fullText.length;
    start += FULL_TEXT_CHUNK_SIZE, index += 1
  ) {
    const chunk = fullText.slice(start, start + FULL_TEXT_CHUNK_SIZE)
    if (!chunk.trim()) continue
    rows.push({
      field_key: `${FULL_TEXT_FIELD_KEY}_${String(index).padStart(4, '0')}`,
      field_path: `$[${index}]`,
      value_type: 'string' as const,
      value_text: chunk,
      value_number: null,
      value_date: null,
      value_bool: null,
      value_json: null,
      normalized_value: chunk.toLowerCase(),
    })
  }
  return rows
}

// Keep only an upstream message/detail string; never serialize arbitrary body or header data.
function parsedUpstreamErrorDetail(responseData: unknown): string | undefined {
  const candidate =
    typeof responseData === 'string'
      ? responseData
      : responseData !== null && typeof responseData === 'object' && !Array.isArray(responseData)
        ? [
            (responseData as Record<string, unknown>).message,
            (responseData as Record<string, unknown>).detail,
          ].find((value): value is string => typeof value === 'string' && Boolean(value.trim()))
        : undefined
  if (typeof candidate !== 'string') return undefined

  // Plain provider text can be its only useful diagnosis, but HTML/error documents are not
  // model-facing detail. Normalize whitespace before the existing URL/secret filters and retain
  // only a short diagnostic excerpt; never serialize arbitrary provider response objects.
  const plainText = Array.from(candidate.slice(0, 2_048), (character) => {
    const codePoint = character.codePointAt(0) ?? 0
    return (codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0a && codePoint !== 0x0d) ||
      codePoint === 0x7f
      ? ' '
      : character
  })
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
  if (!plainText || /<(?:!doctype|\/?[a-z][^>]*?)>/i.test(plainText)) return undefined

  const withoutUrlQueries = plainText.replace(
    /((?:https?:\/\/|\/)[^\s"'<>?#)]+)[?#][^\s"'<>)]*/gi,
    '$1'
  )
  const redacted = redactSensitiveText(withoutUrlQueries)
    .replace(
      /\b(access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?token|api[_-]?key|x[_-]?api[_-]?key|dolapikey|client[_-]?secret|password|secret|authorization|cookie|set-cookie|token)\b["']?\s*[:=]\s*["']?([^"',\s}&)]+)/gi,
      '$1=[redacted]'
    )
    .replace(/\bBearer\s+[^\s"',;)}]+/gi, 'Bearer [redacted]')
    .slice(0, 300)

  return redacted || undefined
}

export class UniversalConnectorService {
  private readonly connections: ConnectionRepository

  constructor(
    private readonly db: Kysely<any> = getDatabase() as any,
    private readonly discovery: UniversalConnectorDiscoveryService = universalConnectorDiscoveryService,
    private readonly http: UniversalConnectorHttpClient = universalConnectorHttpClient
  ) {
    this.connections = new ConnectionRepository(db)
  }

  async getProviders() {
    return {
      providers: [
        {
          key: 'generic_rest',
          label: 'Generic REST API',
          auth_modes: ['api_key_header', 'api_key_query', 'bearer', 'none'],
          discovery_sources: ['openapi', 'postman', 'html_docs', 'mcp'],
        },
      ],
    }
  }

  async listConnections(tenantId: string): Promise<UconnectorConnection[]> {
    const rows = await this.visibleConnectionRows(tenantId)
      .orderBy('uconnector_connection.updated_at', 'desc')
      .execute()

    const assignments = await (this.db as any)
      .selectFrom('uconnector_hat_assignment')
      .select(['connection_id', 'hat_id'])
      .where('tenant_id', '=', tenantId)
      .execute()

    const hatsByConnection = new Map<string, string[]>()
    for (const row of assignments) {
      const list = hatsByConnection.get(row.connection_id) ?? []
      list.push(row.hat_id)
      hatsByConnection.set(row.connection_id, list)
    }

    return Promise.all(rows.map(async (row: any) =>
      mapConnection(await this.decorateCredentialStatus(tenantId, row), hatsByConnection.get(row.id) ?? [])))
  }

  async getConnection(tenantId: string, connectionId: string): Promise<UconnectorConnection> {
    const row = await this.getConnectionRow(tenantId, connectionId)
    const hatIds = await this.getHatIds(tenantId, connectionId)
    return mapConnection(row, hatIds)
  }

  async assertConnectionManagementActor(
    tenantId: string,
    actorId: string | null,
    connectionId: string
  ): Promise<void> {
    const authenticatedActorId = actorId?.trim()
    if (!authenticatedActorId) {
      throw new Error('An authenticated actor is required to manage this connection.')
    }
    await this.connections.assertLegacyConnectionManagementActor({
      tenantId,
      actorId: authenticatedActorId,
      connectionId,
    })
  }

  async exportConnectionBundle(tenantId: string): Promise<UconnectorConnectionBundle> {
    const connections = await this.listConnections(tenantId)
    const bundleConnections: UconnectorConnectionBundle['connections'] = []

    for (const connection of connections) {
      const resources = await this.listResources(tenantId, connection.id)
      const activationRows = await (this.db as any)
        .selectFrom('uconnector_resource_activation')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('connection_id', '=', connection.id)
        .orderBy('resource_key', 'asc')
        .execute()

      const activations: UconnectorConnectionBundle['connections'][number]['activations'] = []
      for (const activationRow of activationRows) {
        const activationBundle = await this.getActivationBundle(tenantId, activationRow.id)
        activations.push({
          resource_key: activationBundle.activation.resource_key,
          status: activationBundle.activation.status,
          object_type: activationBundle.activation.object_type,
          external_id_path: activationBundle.activation.external_id_path,
          display_path: activationBundle.activation.display_path,
          date_filter_path: activationBundle.activation.date_filter_path,
          config_json: activationBundle.activation.config_json ?? {},
          operation_bindings: activationBundle.operation_bindings.map((binding) => ({
            operation_role: binding.operation_role,
            method: binding.method,
            path_template: binding.path_template,
            response_root_path: binding.response_root_path,
            query_template_json: binding.query_template_json ?? {},
            body_template_json: binding.body_template_json ?? {},
            enabled: binding.enabled,
          })),
          field_maps: activationBundle.field_maps.map((field) => ({
            field_key: field.field_key,
            display_name: field.display_name,
            external_path: field.external_path,
            value_type: field.value_type,
            direction: field.direction,
            required_for_write: field.required_for_write,
          })),
          sync_profile: activationBundle.sync_profile
            ? {
                status: activationBundle.sync_profile.status,
                date_start_param: activationBundle.sync_profile.date_start_param,
                date_end_param: activationBundle.sync_profile.date_end_param,
                page_param: activationBundle.sync_profile.page_param,
                page_size_param: activationBundle.sync_profile.page_size_param,
                page_size: activationBundle.sync_profile.page_size,
                response_root_path: activationBundle.sync_profile.response_root_path,
                max_pages: activationBundle.sync_profile.max_pages,
                config_json: activationBundle.sync_profile.config_json ?? {},
              }
            : null,
        })
      }

      bundleConnections.push({
        connection: {
          display_name: connection.display_name,
          base_url: connection.base_url,
          ...(connection.mcp_url ? { mcp_url: connection.mcp_url } : {}),
          auth_mode: connection.auth_mode,
          auth_header_name: connection.auth_header_name,
          auth_query_param_name: connection.auth_query_param_name,
          auth_value_template: connection.auth_value_template ?? null,
          openapi_url: connection.openapi_url,
          postman_url: connection.postman_url,
          docs_url: connection.docs_url,
          metadata_json: this.sanitizeBundleMetadata(connection.metadata_json),
          hat_ids: connection.hat_ids,
        },
        resources: resources.map((resource) => ({
          resource_key: resource.resource_key,
          display_name: resource.display_name,
          description: resource.description,
          source_type: resource.source_type,
          sample_path: resource.sample_path,
          operations_json: resource.operations_json ?? [],
          schema_json: resource.schema_json ?? {},
          raw_json: resource.raw_json ?? {},
        })),
        activations,
      })
    }

    return {
      schema: 'sara.uconnector.bundle.v1',
      exported_at: new Date().toISOString(),
      connections: bundleConnections,
    }
  }

  async importConnectionBundle(
    tenantId: string,
    actorId: string | null,
    bundle: unknown
  ): Promise<UconnectorConnectionBundleImportResult> {
    if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
      throw new Error('uConnector import bundle must be a JSON object')
    }
    const typed = bundle as Partial<UconnectorConnectionBundle>
    if (typed.schema !== 'sara.uconnector.bundle.v1') {
      throw new Error('Unsupported uConnector bundle schema')
    }
    if (!Array.isArray(typed.connections)) {
      throw new Error('uConnector bundle must contain connections')
    }

    const imported: UconnectorConnection[] = []
    for (const entry of typed.connections) {
      if (!entry?.connection) continue
      const displayName = await this.importedDisplayName(
        tenantId,
        entry.connection.display_name || 'Imported connection'
      )
      const values = this.normalizeConnectionInput({
        display_name: displayName,
        base_url: entry.connection.base_url,
        mcp_url: entry.connection.mcp_url,
        auth_mode: entry.connection.auth_mode,
        auth_header_name: entry.connection.auth_header_name,
        auth_query_param_name: entry.connection.auth_query_param_name,
        auth_value_template: entry.connection.auth_value_template,
        openapi_url: entry.connection.openapi_url,
        postman_url: entry.connection.postman_url,
        docs_url: entry.connection.docs_url,
        api_key: null,
      })
      if (values.mcp_url) {
        if (!actorId) throw new Error('An authenticated actor must import the MCP connection.')
      }
      const connectionId = randomUUID()

      await this.connections.createLegacyConnection({
        tenantId,
        actorId,
        row: {
          id: connectionId,
          ...values,
          credential_api_key_id: null,
          credential_revision: 0,
          auth_state: values.mcp_url && values.auth_mode === 'none' ? 'unverified' : 'missing',
          auth_config_fingerprint: authConfigFingerprint(values),
          writes_enabled: false,
          write_authorization_revision: 0,
          writes_enabled_at: null,
          writes_enabled_by: null,
          status: 'draft',
          status_message: values.mcp_url
            ? 'Imported MCP configuration. Discover the tools and review the scope before approving reads.'
            : 'Imported bundle; enter an API key and test the connection.',
          metadata_json: {
            ...this.sanitizeBundleMetadata(entry.connection.metadata_json),
            imported_from_bundle_at: new Date().toISOString(),
          },
        },
      })

      const resourceIdByKey = new Map<string, string>()
      const resources = Array.isArray(entry.resources) ? entry.resources : []
      for (const resource of resources) {
        if (values.mcp_url || resource?.source_type === 'mcp' || !resource?.resource_key || !resource.display_name) continue
        const resourceId = randomUUID()
        const sourceType = ['openapi', 'postman', 'html_docs', 'manual'].includes(
          resource.source_type
        )
          ? resource.source_type
          : 'manual'
        resourceIdByKey.set(resource.resource_key, resourceId)
        await (this.db as any)
          .insertInto('uconnector_resource')
          .values({
            id: resourceId,
            tenant_id: tenantId,
            connection_id: connectionId,
            discovery_run_id: null,
            resource_key: resource.resource_key,
            display_name: resource.display_name,
            description: resource.description ?? null,
            source_type: sourceType,
            sample_path: resource.sample_path ?? null,
            // Imported files cannot assert that Core's model assessed or authorized an operation.
            operations_json: jsonb((resource.operations_json ?? []).map(({ effect_assessment: _assessment, ...operation }) => operation)),
            schema_json: jsonb(resource.schema_json ?? {}),
            raw_json: jsonb(resource.raw_json ?? {}),
          })
          .execute()
      }

      const activations = Array.isArray(entry.activations) ? entry.activations : []
      for (const activation of activations) {
        const resourceId = resourceIdByKey.get(activation.resource_key)
        if (!resourceId) continue
        const activationId = randomUUID()
        await (this.db as any)
          .insertInto('uconnector_resource_activation')
          .values({
            id: activationId,
            tenant_id: tenantId,
            connection_id: connectionId,
            resource_id: resourceId,
            resource_key: activation.resource_key,
            status: activation.status === 'paused' ? 'paused' : 'active',
            object_type: activation.object_type || activation.resource_key,
            external_id_path: activation.external_id_path || 'id',
            display_path: activation.display_path ?? null,
            date_filter_path: activation.date_filter_path ?? null,
            config_json: jsonb(activation.config_json ?? {}),
            activated_by: actorId,
          })
          .execute()

        if (Array.isArray(activation.operation_bindings) && activation.operation_bindings.length) {
          await (this.db as any)
            .insertInto('uconnector_operation_binding')
            .values(
              activation.operation_bindings.map((binding) => ({
                tenant_id: tenantId,
                activation_id: activationId,
                operation_role: binding.operation_role,
                method: binding.method,
                path_template: binding.path_template,
                response_root_path: binding.response_root_path ?? null,
                query_template_json: jsonb(binding.query_template_json ?? {}),
                body_template_json: jsonb(binding.body_template_json ?? {}),
                enabled: binding.enabled !== false,
              }))
            )
            .execute()
        }

        if (Array.isArray(activation.field_maps) && activation.field_maps.length) {
          await (this.db as any)
            .insertInto('uconnector_field_map')
            .values(
              activation.field_maps.map((field) => ({
                tenant_id: tenantId,
                activation_id: activationId,
                field_key: field.field_key,
                display_name: field.display_name ?? null,
                external_path: field.external_path,
                value_type: field.value_type || 'string',
                direction: field.direction || 'read',
                required_for_write: field.required_for_write === true,
              }))
            )
            .execute()
        }

        if (activation.sync_profile) {
          await (this.db as any)
            .insertInto('uconnector_sync_profile')
            .values({
              tenant_id: tenantId,
              activation_id: activationId,
              status: activation.sync_profile.status === 'paused' ? 'paused' : 'enabled',
              date_start_param: activation.sync_profile.date_start_param ?? null,
              date_end_param: activation.sync_profile.date_end_param ?? null,
              page_param: activation.sync_profile.page_param ?? null,
              page_size_param: activation.sync_profile.page_size_param ?? null,
              page_size: activation.sync_profile.page_size || 50,
              response_root_path: activation.sync_profile.response_root_path ?? null,
              max_pages: activation.sync_profile.max_pages || 1,
              config_json: jsonb(activation.sync_profile.config_json ?? {}),
              created_by: actorId,
              updated_by: actorId,
            })
            .execute()
        }
      }

      imported.push(await this.getConnection(tenantId, connectionId))
    }

    return { imported_connections: imported }
  }

  async createConnection(
    tenantId: string,
    actorId: string | null,
    input: ConnectionInput
  ): Promise<UconnectorConnection> {
    const id = randomUUID()
    const values = this.normalizeConnectionInput(input)
    if (values.mcp_url) {
      if (!actorId) throw new Error('An authenticated actor must create the MCP connection.')
    }
    const credential = values.auth_mode !== 'none' && input.api_key?.trim()
      ? await tenantApiKeyService.createOrReplaceTenantApiKey({
          tenantId,
          actorId,
          providerType: 'uconnector',
          providerName: `uconnector.${id}`,
          apiKey: input.api_key,
          baseUrl: values.base_url,
        })
      : null

    await this.connections.createLegacyConnection({
      tenantId,
      actorId,
      hatIds: input.hat_ids,
      row: {
        id,
        ...values,
        credential_api_key_id: credential?.id ?? null,
        credential_revision: credential ? 1 : 0,
        auth_state: credential || values.auth_mode === 'none' ? 'unverified' : 'missing',
        auth_config_fingerprint: authConfigFingerprint(values),
        auth_value_template: values.auth_value_template,
        writes_enabled: false,
        write_authorization_revision: 0,
        writes_enabled_at: null,
        writes_enabled_by: null,
        status: 'draft',
        status_message: values.auth_mode === 'none'
          ? 'Connection requires a public read verification.'
          : credential
          ? 'Connection requires a protected authenticated read verification.'
          : 'Credentials are required before verification.',
      },
    })

    return this.getConnection(tenantId, id)
  }

  async updateConnection(
    tenantId: string,
    actorId: string | null,
    connectionId: string,
    input: ConnectionUpdateInput
  ): Promise<UconnectorConnection> {
    await this.assertConnectionManagementActor(tenantId, actorId, connectionId)
    const existing = await this.getConnectionRow(tenantId, connectionId)
    const update: Record<string, any> = {
      updated_by: actorId,
    }

    const currentMetadata = readConfigObject(existing.metadata_json)
    const nextMetadata: Record<string, any> = { ...currentMetadata }
    let metadataChanged = false
    let staticHeadersChanged = false
    if (input.static_headers_json !== undefined) {
      const currentHeaders = sanitizeStaticHeaders(currentMetadata.static_headers_json)
      const nextHeaders = sanitizeStaticHeaders(input.static_headers_json)
      const stableHeaders = (headers: Record<string, string>) =>
        JSON.stringify(
          Object.fromEntries(
            Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value] as const).sort(([left], [right]) =>
              left < right ? -1 : left > right ? 1 : 0
            )
          )
        )
      staticHeadersChanged = stableHeaders(currentHeaders) !== stableHeaders(nextHeaders)
      if (staticHeadersChanged) {
        nextMetadata.static_headers_json = nextHeaders
        metadataChanged = true
      }
    }
    if (input.metadata_patch !== undefined) {
      const allowedMetadataKeys = new Set(['setup_assistant', 'recipe_import'])
      for (const key of Object.keys(input.metadata_patch)) {
        if (!allowedMetadataKeys.has(key)) {
          throw new Error('Connection metadata patch contains an unsupported namespace.')
        }
      }
      for (const key of ['setup_assistant', 'recipe_import'] as const) {
        const annotation = input.metadata_patch[key]
        if (annotation === undefined) continue
        if (!annotation || typeof annotation !== 'object' || Array.isArray(annotation)) {
          throw new Error(`Connection metadata namespace "${key}" must be an object.`)
        }
        const merged = { ...readConfigObject(nextMetadata[key]), ...annotation }
        if (JSON.stringify(merged) !== JSON.stringify(nextMetadata[key] ?? {})) {
          nextMetadata[key] = merged
          metadataChanged = true
        }
      }
    }
    if (metadataChanged) update.metadata_json = jsonb(nextMetadata)

    if (input.display_name !== undefined) update.display_name = input.display_name.trim()
    if (input.base_url !== undefined) update.base_url = normalizeBaseUrl(input.base_url)
    const mcpEndpoint = normalizeMcpEndpoint(
      input.mcp_url === undefined ? existing.mcp_url : input.mcp_url,
      update.base_url ?? existing.base_url,
      (input.auth_query_param_name === undefined ? existing.auth_query_param_name : input.auth_query_param_name)
        ?.trim(),
    )
    const mcpEndpointChanged = mcpEndpoint !== (existing.mcp_url ?? null)
    if (mcpEndpoint || existing.mcp_url) {
      await this.assertConnectionManagementActor(tenantId, actorId, connectionId)
      if (mcpEndpoint && (existing.canonical_definition_revision_id ||
          (existing.canonical_connector_key && existing.canonical_connector_key !== 'legacy.uconnector'))) {
        throw new Error('An MCP endpoint cannot replace a published connector definition.')
      }
      if (input.writes_enabled === true) throw new Error('Write access is disabled for MCP connections.')
    }
    if (mcpEndpointChanged) update.mcp_url = mcpEndpoint
    if (input.auth_mode !== undefined) update.auth_mode = input.auth_mode
    if (input.auth_header_name !== undefined) {
      update.auth_header_name = sanitizeHeaderName(input.auth_header_name)
    }
    if (input.auth_query_param_name !== undefined) {
      update.auth_query_param_name = sanitizeQueryParamName(input.auth_query_param_name)
    }
    if (input.auth_value_template !== undefined) {
      update.auth_value_template = sanitizeAuthValueTemplate(input.auth_value_template)
    }
    if (input.openapi_url !== undefined) {
      update.openapi_url = normalizeOptionalUrl(input.openapi_url, 'OpenAPI URL')
    }
    if (input.postman_url !== undefined) {
      update.postman_url = normalizeOptionalUrl(input.postman_url, 'Postman URL')
    }
    if (input.docs_url !== undefined) {
      update.docs_url = normalizeOptionalUrl(input.docs_url, 'Docs URL')
    }
    if (input.status !== undefined) {
      if (input.status === 'connected' || input.status === 'error') {
        throw new Error('Connection status is derived from verification and cannot be set directly')
      }
      update.status = input.status
    }

    // Decrypt only for an explicit replacement. Identical re-entry is a no-op, and no
    // credential mutation may happen before validation or outside the repository CAS.
    const nextAuthMode = update.auth_mode ?? existing.auth_mode
    const replacementApiKey = nextAuthMode === 'none' ? null : input.api_key?.trim() || null
    const credentialChanged = Boolean(replacementApiKey && (
      !existing.credential_api_key_id ||
      replacementApiKey !== (await this.resolveAuth(tenantId, existing)).apiKey
    ))

    if (nextAuthMode === 'none') {
      update.auth_value_template = null
      update.credential_api_key_id = null
      update.credential_revision = 0
    }
    const nextHeaderName =
      update.auth_header_name !== undefined ? update.auth_header_name : existing.auth_header_name
    if (nextAuthMode === 'api_key_header' && !nextHeaderName) {
      throw new Error('Auth header name is required for custom header auth')
    }
    const nextQueryParamName =
      update.auth_query_param_name !== undefined
        ? update.auth_query_param_name
        : existing.auth_query_param_name
    if (nextAuthMode === 'api_key_query' && !nextQueryParamName) {
      update.auth_query_param_name = 'api_token'
    }
    if (nextAuthMode !== 'api_key_header') {
      update.auth_header_name = null
    }
    if (nextAuthMode !== 'api_key_query') {
      update.auth_query_param_name = null
    }

    const effectiveAuth = (row: Record<string, any>) => ({
      base_url: normalizeBaseUrl(row.base_url),
      auth_mode: row.auth_mode as UconnectorAuthMode,
      auth_header_name: row.auth_mode === 'api_key_header'
        ? sanitizeHeaderName(row.auth_header_name)?.toLowerCase() ?? null : null,
      auth_query_param_name: row.auth_mode === 'api_key_query'
        ? sanitizeQueryParamName(row.auth_query_param_name) || 'api_token' : null,
      auth_value_template: row.auth_mode === 'none' ? null : sanitizeAuthValueTemplate(row.auth_value_template),
    })
    const authConfigurationChanged =
      authConfigFingerprint(effectiveAuth(existing)) !==
      authConfigFingerprint(effectiveAuth({ ...existing, ...update }))
    const verificationConfigChanged = credentialChanged || staticHeadersChanged || authConfigurationChanged || mcpEndpointChanged

    // Preserve canonical spellings and the existing fingerprint for semantically equal
    // values (URL whitespace/trailing slash, header casing, inactive auth fields).
    if (!authConfigurationChanged) {
      for (const key of ['base_url', 'auth_mode', 'auth_header_name', 'auth_query_param_name', 'auth_value_template']) {
        delete update[key]
      }
    }

    if (input.writes_enabled === true) {
      if (nextAuthMode === 'none') {
        throw Object.assign(new Error(UCONNECTOR_KEYLESS_WRITE_DISABLED_REASON), {
          code: 'CONNECTION_KEYLESS_WRITES_DISABLED', statusCode: 400,
        })
      }
      if (!actorId) throw new Error('An authenticated tenant user must enable write access')
      if (verificationConfigChanged || overallStatusForRow(existing) !== 'connected') {
        throw new Error('Write access can be enabled only after the connection is verified')
      }
      if (!existing.writes_enabled) {
        update.writes_enabled = true
        update.write_authorization_revision = Number(existing.write_authorization_revision ?? 0) + 1
        update.writes_enabled_at = new Date()
        update.writes_enabled_by = actorId
      }
    } else if (input.writes_enabled === false && existing.writes_enabled) {
      update.writes_enabled = false
      update.write_authorization_revision = Number(existing.write_authorization_revision ?? 0) + 1
      update.writes_enabled_at = null
      update.writes_enabled_by = null
    }

    if (verificationConfigChanged) {
      const fingerprint = authConfigFingerprint({
        base_url: update.base_url ?? existing.base_url,
        auth_mode: nextAuthMode,
        auth_header_name:
          update.auth_header_name !== undefined
            ? update.auth_header_name
            : existing.auth_header_name,
        auth_query_param_name:
          update.auth_query_param_name !== undefined
            ? update.auth_query_param_name
            : existing.auth_query_param_name,
        auth_value_template:
          update.auth_value_template !== undefined
            ? update.auth_value_template
            : existing.auth_value_template,
        static_headers_json: sanitizeStaticHeaders(nextMetadata.static_headers_json),
      })
      update.auth_config_fingerprint = fingerprint
      update.auth_state =
        nextAuthMode === 'none' || credentialChanged || existing.credential_api_key_id || existing.oauth_credential_present ? 'unverified' : 'missing'
      update.auth_verified_revision = null
      update.auth_verified_config_fingerprint = null
      update.auth_verified_at = null
      update.auth_stale_at = null
      update.health_checked_at = null
      update.health_probe_json = jsonb({})
      update.health_error_json = null
      if (existing.status !== 'paused' && input.status !== 'paused') {
        update.status = 'draft'
      }
      update.status_message = nextAuthMode === 'none'
        ? 'Connection requires a public read verification.'
        : credentialChanged || existing.credential_api_key_id || existing.oauth_credential_present
          ? 'Connection requires a protected authenticated read verification.'
          : 'Credentials are required before verification.'
      update.last_error_json = null
      if (existing.writes_enabled) {
        update.writes_enabled = false
        update.write_authorization_revision = Number(existing.write_authorization_revision ?? 0) + 1
        update.writes_enabled_at = null
        update.writes_enabled_by = null
      }
    }

    await this.connections.updateLegacyConnection({
      tenantId,
      actorId,
      connectionId,
      expectedConfigRevision: Number(existing.canonical_config_revision ?? 1),
      expectedVerificationFence: {
        credential_api_key_id: existing.credential_api_key_id ?? null,
        credential_revision: Number(existing.credential_revision ?? 0),
        auth_config_fingerprint: existing.auth_config_fingerprint ?? null,
      },
      expectedAuthState: existing.auth_state ?? null,
      patch: update,
      hatIds: input.hat_ids,
      replaceCredential: credentialChanged && replacementApiKey
        ? async (transaction) => {
            const credential = await new TenantApiKeyService(transaction).createOrReplaceTenantApiKey({
              tenantId,
              actorId,
              providerType: 'uconnector',
              providerName: `uconnector.${connectionId}`,
              apiKey: replacementApiKey,
              baseUrl: update.base_url ?? existing.base_url,
            })
            return credential.id
          }
        : undefined,
    })

    return this.getConnection(tenantId, connectionId)
  }

  async deleteConnection(
    tenantId: string,
    connectionId: string,
    context: ConnectorContext
  ): Promise<void> {
    const existing = await this.getConnectionRow(tenantId, connectionId)
    if (!context || context.tenant_id !== tenantId) {
      throw new Error('CONNECTOR_ACTOR_CONTEXT_REQUIRED: Connection deletion requires canonical authority.')
    }
    await integrationAccountService.softDeleteGenericConnection({
      context,
      handle: { kind: 'legacy_uconnector', id: connectionId },
      expectedConfigRevision: Number(existing.canonical_config_revision ?? 1),
    })
  }

  async testConnection(
    tenantId: string,
    connectionId: string,
    context?: ConnectorContext,
    authorizeUse?: (input: AuthorizedCredentialUse) => Promise<void>
  ): Promise<Record<string, any>> {
    let connection = await this.getConnectionRow(tenantId, connectionId)
    if (connection.mcp_url) {
      const result = await this.discoverConnection(tenantId, context?.principal.kind === 'human' ? context.principal.id : null,
        connectionId, context, authorizeUse)
      return { ...result, ok: result.status === 'completed',
        overall_status: (await this.getConnection(tenantId, connectionId)).overall_status }
    }
    const isPinnedGeneric = Boolean(
      connection.canonical_connector_key &&
      connection.canonical_connector_key !== 'legacy.uconnector'
    )
    let pinnedAccount: any = null
    if (isPinnedGeneric) {
      if (!context || !authorizeUse || !connection.canonical_account_id) {
        throw new Error('CONNECTOR_ACTOR_CONTEXT_REQUIRED: Pinned connection verification requires server authorization.')
      }
      pinnedAccount = await this.connections.resolveHandle({
        context,
        handle: { kind: 'integration_account', id: connection.canonical_account_id },
        use: 'manage',
      })
      if (
        pinnedAccount.id !== connection.canonical_account_id ||
        pinnedAccount.tenant_id !== tenantId ||
        pinnedAccount.provider !== null ||
        pinnedAccount.connector_key !== connection.canonical_connector_key ||
        pinnedAccount.connector_definition_revision_id !== connection.canonical_definition_revision_id ||
        Number(pinnedAccount.config_revision) !== Number(connection.canonical_config_revision)
      ) {
        throw new Error('Connection changed before verification could be authorized.')
      }
      await authorizeUse({
        context,
        handle: { kind: 'integration_account', id: pinnedAccount.id },
        use: 'read',
        account: pinnedAccount,
      })
    }

    if (connection.auth_mode !== 'none' && !connection.credential_api_key_id && !isPinnedGeneric) {
      await this.markConnectionVerification(tenantId, connectionId, 'missing', {
        context,
        error: { code: 'CREDENTIALS_REQUIRED', message: 'No credential is stored.' },
      })
      return {
        ok: false,
        overall_status: 'credentials_required',
        error_code: 'CREDENTIALS_REQUIRED',
      }
    }

    let verificationFence = verificationFenceForRow(connection, isPinnedGeneric)
    if (!verificationFence) {
      return {
        ok: false,
        overall_status: 'credentials_required',
        error_code: 'CREDENTIALS_REQUIRED',
      }
    }
    const verificationInvalidated = () => ({
      ok: false,
      overall_status: 'verification_required',
      error_code: 'VERIFICATION_INVALIDATED',
      message:
        'The connection credential or authentication configuration changed while verification was running.',
    })

    const isSameEstablishedPipedriveGrant = async (snapshot: any): Promise<boolean> => {
      if (!isPinnedGeneric || !context || !authorizeUse || !pinnedAccount) return false
      try {
        const current = await this.getConnectionRow(tenantId, connectionId)
        const account = await this.connections.resolveHandle({
          context,
          handle: { kind: 'integration_account', id: pinnedAccount.id },
          use: 'manage',
        })
        const status = await integrationAccountService.getPipedriveOAuthGrantStatus({
          tenantId,
          connectionId: pinnedAccount.id,
        })
        await authorizeUse({
          context,
          handle: { kind: 'integration_account', id: account.id },
          use: 'read',
          account,
        })
        return Boolean(
          current.canonical_account_id === snapshot.canonical_account_id &&
          current.canonical_connector_key === 'pipedrive' &&
          current.canonical_definition_revision_id === snapshot.canonical_definition_revision_id &&
          current.canonical_definition_hash === snapshot.canonical_definition_hash &&
          Number(current.canonical_config_revision) === Number(snapshot.canonical_config_revision) &&
          current.credential_api_key_id === null &&
          current.auth_config_fingerprint === snapshot.auth_config_fingerprint &&
          status.credential_present &&
          Number(status.credential_revision) === Number(current.credential_revision) &&
          current.auth_state === 'verified' &&
          Number(current.auth_verified_revision) === Number(current.credential_revision) &&
          current.auth_verified_config_fingerprint === current.auth_config_fingerprint &&
          account.id === pinnedAccount.id &&
          account.tenant_id === tenantId &&
          account.connector_key === 'pipedrive' &&
          account.connector_definition_revision_id === pinnedAccount.connector_definition_revision_id &&
          Number(account.config_revision) === Number(pinnedAccount.config_revision) &&
          account.provider_account_id === pinnedAccount.provider_account_id &&
          account.provider_tenant_id === pinnedAccount.provider_tenant_id &&
          account.scope_type === pinnedAccount.scope_type &&
          account.user_id === pinnedAccount.user_id
        )
      } catch {
        return false
      }
    }

    const isTransientOrUnprovenOAuthResolutionError = (caught: unknown): boolean => {
      const error = caught as { code?: unknown; status?: unknown; statusCode?: unknown; message?: unknown }
      const status = Number(error?.statusCode ?? error?.status)
      const message = typeof error?.message === 'string' ? error.message : ''
      const httpStatus = message.match(/Pipedrive OAuth request failed with HTTP (\d{3})\./)
      const httpCode = Number.isInteger(status) ? status : httpStatus ? Number(httpStatus[1]) : null
      if (httpCode !== null && httpCode >= 400 && httpCode < 500) {
        return httpCode === 408 || httpCode === 429
      }
      if (/changed the authorized (company or scopes|account identity)|reconnect required/i.test(message)) {
        return false
      }
      return true
    }

    const authorizePinnedUseAgain = async (snapshot: any): Promise<boolean> => {
      if (!isPinnedGeneric || !context || !authorizeUse || !pinnedAccount) return false
      try {
        const current = await this.getConnectionRow(tenantId, connectionId)
        if (
          current.canonical_account_id !== snapshot.canonical_account_id ||
          current.canonical_connector_key !== snapshot.canonical_connector_key ||
          current.canonical_definition_revision_id !== snapshot.canonical_definition_revision_id ||
          current.canonical_definition_hash !== snapshot.canonical_definition_hash ||
          Number(current.canonical_config_revision) !== Number(snapshot.canonical_config_revision) ||
          current.auth_config_fingerprint !== snapshot.auth_config_fingerprint ||
          current.credential_api_key_id !== snapshot.credential_api_key_id ||
          Number(current.credential_revision) !== Number(snapshot.credential_revision)
        ) {
          return false
        }
        const account = await this.connections.resolveHandle({
          context,
          handle: { kind: 'integration_account', id: current.canonical_account_id },
          use: 'manage',
        })
        if (
          account.id !== snapshot.canonical_account_id ||
          account.tenant_id !== tenantId ||
          account.provider !== null ||
          account.connector_key !== snapshot.canonical_connector_key ||
          account.connector_definition_revision_id !== snapshot.canonical_definition_revision_id ||
          Number(account.config_revision) !== Number(snapshot.canonical_config_revision) ||
          account.scope_type !== pinnedAccount.scope_type ||
          account.user_id !== pinnedAccount.user_id ||
          account.provider_account_id !== pinnedAccount.provider_account_id ||
          account.provider_tenant_id !== pinnedAccount.provider_tenant_id
        ) {
          return false
        }
        await authorizeUse({
          context,
          handle: { kind: 'integration_account', id: account.id },
          use: 'read',
          account,
        })

        if (snapshot.canonical_connector_key === 'pipedrive' && !snapshot.credential_api_key_id) {
          const status = await integrationAccountService.getPipedriveOAuthGrantStatus({
            tenantId,
            connectionId: account.id,
          })
          if (!status.credential_present || Number(status.credential_revision) !== Number(current.credential_revision)) {
            return false
          }
        } else if (snapshot.credential_api_key_id) {
          const locator = await (this.db as any)
            .selectFrom('tenant_api_keys')
            .select('id')
            .where('tenant_id', '=', tenantId)
            .where('id', '=', snapshot.credential_api_key_id)
            .where('provider_type', '=', 'uconnector')
            .where('provider_name', '=', `uconnector.${connectionId}`)
            .where('is_active', '=', true)
            .executeTakeFirst()
          if (!locator) return false
        }
        return true
      } catch {
        return false
      }
    }

    const verificationPlan = await this.connectionVerificationCandidates(
      tenantId,
      connectionId,
      connection
    )
    const candidates = verificationPlan.candidates
    const hasPipedriveOAuthProfile = Boolean(
      verificationPlan.manifest?.connector_key === 'pipedrive' &&
      verificationPlan.manifest.auth_profiles?.some(
        (profile) => profile.kind === 'oauth2' && profile.provider_profile === 'pipedrive'
      )
    )
    const establishedPipedriveOAuth = Boolean(
      isPinnedGeneric &&
      hasPipedriveOAuthProfile &&
      !connection.credential_api_key_id &&
      connection.auth_state === 'verified' &&
      Number(connection.auth_verified_revision) === Number(connection.credential_revision) &&
      connection.auth_verified_config_fingerprint === connection.auth_config_fingerprint
    )
    if (candidates.length === 0) {
      const error = {
        code: 'PROTECTED_READ_REQUIRED',
        message:
          'Discovery did not provide a safe protected GET operation for credential verification.',
      }
      if (
        establishedPipedriveOAuth &&
        await isSameEstablishedPipedriveGrant(connection)
      ) {
        return { ok: false, overall_status: 'verification_required', error_code: error.code, message: error.message }
      }
      if (
        !(await this.markConnectionVerification(tenantId, connectionId, 'indeterminate', {
          context,
          error,
          expected: verificationFence,
        }))
      ) {
        return verificationInvalidated()
      }
      return { ok: false, overall_status: 'verification_required', error_code: error.code }
    }

    let authCandidates: ConnectionAuthCandidate[] | null = null
    if (isPinnedGeneric) {
      try {
        if (!(await authorizePinnedUseAgain(connection))) return verificationInvalidated()
        authCandidates = await this.connectionAuthCandidates(
          tenantId,
          connection,
          candidates,
          { context: context!, account: pinnedAccount, manifest: verificationPlan.manifest! }
        )
      } catch (caught) {
        const error = caught instanceof Error ? caught : new Error(String(caught))
        if (
          establishedPipedriveOAuth &&
          isTransientOrUnprovenOAuthResolutionError(caught) &&
          await isSameEstablishedPipedriveGrant(connection)
        ) {
          return {
            ok: false,
            overall_status: 'verification_required',
            error_code: 'CREDENTIAL_VERIFICATION_UNAVAILABLE',
            message: 'The existing OAuth grant remains valid, but verification could not complete. Retry later.',
          }
        }
        const missingCredential = (error as Error & { code?: string }).code === 'CREDENTIALS_REQUIRED'
        const authState: UconnectorAuthState = missingCredential ? 'missing' : 'indeterminate'
        if (
          !(await this.markConnectionVerification(tenantId, connectionId, authState, {
            context,
            error: {
              code: missingCredential ? 'CREDENTIALS_REQUIRED' : 'CREDENTIAL_VERIFICATION_UNAVAILABLE',
              message: missingCredential
                ? 'A supported credential is required before verification.'
                : 'The authorized credential could not be resolved for verification.',
            },
            expected: verificationFence,
          }))
        ) {
          return verificationInvalidated()
        }
        return {
          ok: false,
          overall_status: missingCredential ? 'credentials_required' : 'verification_required',
          error_code: missingCredential ? 'CREDENTIALS_REQUIRED' : 'CREDENTIAL_VERIFICATION_UNAVAILABLE',
        }
      }

      // OAuth credential resolution can refresh a token and advance its revision. Re-read the
      // mapped row after resolution so the existing fenced writer binds to the current revision.
      const current = await this.getConnectionRow(tenantId, connectionId)
      if (
        current.canonical_account_id !== connection.canonical_account_id ||
        current.canonical_definition_revision_id !== connection.canonical_definition_revision_id ||
        Number(current.canonical_config_revision) !== Number(connection.canonical_config_revision) ||
        current.auth_config_fingerprint !== connection.auth_config_fingerprint ||
        current.credential_api_key_id !== connection.credential_api_key_id ||
        (connection.credential_api_key_id &&
          Number(current.credential_revision) !== Number(connection.credential_revision))
      ) {
        return verificationInvalidated()
      }
      connection = current
      verificationFence = verificationFenceForRow(connection, true)
      if (!verificationFence) return verificationInvalidated()
    }

    const preserveEstablishedPipedriveOAuth = Boolean(
      establishedPipedriveOAuth &&
      authCandidates?.some((auth) => auth.label === 'Published Pipedrive OAuth profile')
    )
    if (
      !preserveEstablishedPipedriveOAuth &&
      !(await this.markConnectionVerification(tenantId, connectionId, 'verifying', {
        context,
        expected: verificationFence,
      }))
    ) {
      return verificationInvalidated()
    }
    if (isPinnedGeneric && !preserveEstablishedPipedriveOAuth) {
      // The verifier itself may change connected -> draft while showing its pending state.
      // Accept only that exact transition, then fence all probes and completion to its revision.
      const current = await this.getConnectionRow(tenantId, connectionId)
      const expectedRevision = Number(connection.canonical_config_revision) +
        (connection.status !== 'draft' && connection.status !== 'paused' ? 1 : 0)
      if (current.canonical_account_id !== connection.canonical_account_id ||
          current.canonical_definition_revision_id !== connection.canonical_definition_revision_id ||
          current.canonical_definition_hash !== connection.canonical_definition_hash ||
          current.credential_api_key_id !== connection.credential_api_key_id ||
          Number(current.credential_revision) !== Number(connection.credential_revision) ||
          current.auth_config_fingerprint !== connection.auth_config_fingerprint ||
          current.auth_state !== 'verifying' ||
          Number(current.canonical_config_revision) !== expectedRevision) return verificationInvalidated()
      connection = current
      verificationFence = verificationFenceForRow(current, true)
      if (!verificationFence) return verificationInvalidated()
    }
    if (!authCandidates) authCandidates = await this.connectionAuthCandidates(tenantId, connection, candidates)
    const attempts: Array<Record<string, any>> = []

    for (const auth of authCandidates) {
      for (const candidate of candidates) {
        if (isPinnedGeneric && !(await authorizePinnedUseAgain(connection))) {
          return verificationInvalidated()
        }
        try {
          const authenticated = await this.fetchVerificationCandidate(
            connection,
            candidate,
            auth,
            {
              auth,
              headers: this.resolveStaticHeaders(connection),
              maxBytes: 250_000,
              timeoutMs: 10_000,
              logContext: { tenantId, connectionId, provider: connection.display_name },
            }
          )
          if (auth.mode !== 'none' && (authenticated.status === 401 || authenticated.status === 403)) {
            let anonymousStatus: number | null = null
            if (authenticated.status === 403) {
              try {
                if (isPinnedGeneric && !(await authorizePinnedUseAgain(connection))) {
                  return verificationInvalidated()
                }
                const anonymous = await this.fetchVerificationCandidate(
                  connection,
                  candidate,
                  auth,
                  {
                    auth: { ...auth, apiKey: null },
                    headers: this.resolveStaticHeaders(connection),
                    maxBytes: 50_000,
                    timeoutMs: 10_000,
                    logContext: { tenantId, connectionId, provider: connection.display_name },
                  }
                )
                anonymousStatus = anonymous.status
              } catch {
                // The authenticated response remains authoritative for this attempt.
              }
            }
            attempts.push({
              auth: auth.label,
              resource_key: candidate.resource_key,
              path: candidate.operation.path,
              authenticated_status: authenticated.status,
              anonymous_status: anonymousStatus,
            })
            continue
          }
          if (!authenticated.ok) {
            attempts.push({
              auth: auth.label,
              resource_key: candidate.resource_key,
              path: candidate.operation.path,
              authenticated_status: authenticated.status,
            })
            continue
          }

          if (isPinnedGeneric && !(await authorizePinnedUseAgain(connection))) {
            return verificationInvalidated()
          }
          const anonymous = auth.mode === 'none' ? authenticated : await this.fetchVerificationCandidate(
            connection,
            candidate,
            auth,
            {
              auth: { ...auth, apiKey: null },
              headers: this.resolveStaticHeaders(connection),
              maxBytes: 50_000,
              timeoutMs: 10_000,
              logContext: { tenantId, connectionId, provider: connection.display_name },
            }
          )
          attempts.push({
            auth: auth.label,
            resource_key: candidate.resource_key,
            path: candidate.operation.path,
            authenticated_status: authenticated.status,
            anonymous_status: anonymous.status,
          })
          if (
            auth.mode !== 'none' && !isProtectedReadAuthenticationProof({
              authenticatedStatus: authenticated.status,
              anonymousStatus: anonymous.status,
            })
          ) {
            continue
          }

          const now = new Date()
          const fingerprint = authConfigFingerprint({
            base_url: connection.base_url,
            auth_mode: auth.mode,
            auth_header_name: auth.headerName,
            auth_query_param_name: auth.queryParamName,
            auth_value_template: auth.valueTemplate,
            static_headers_json: this.resolveStaticHeaders(connection),
          })
          const committed = await this.markConnectionVerification(
            tenantId,
            connectionId,
            'verified',
            {
              context,
              auth,
              fingerprint,
              probe: {
                resource_key: candidate.resource_key,
                method: 'GET',
                path: candidate.operation.path,
                authenticated_status: authenticated.status,
                anonymous_status: anonymous.status,
              },
              verifiedAt: now,
              expected: verificationFence,
            }
          )
          if (!committed) return verificationInvalidated()
          return {
            ok: true,
            overall_status: 'connected',
            auth_mode: auth.mode,
            auth_header_name: auth.headerName ?? null,
            auth_query_param_name: auth.queryParamName ?? null,
            verified_at: now.toISOString(),
            probe: attempts.at(-1),
          }
        } catch (error) {
          attempts.push({
            auth: auth.label,
            resource_key: candidate.resource_key,
            path: candidate.operation.path,
            error: toJsonError(error).message,
          })
        }
      }
    }

    const failure = classifyProtectedReadFailure(attempts, authCandidates[0]!.label)
    if (failure.state === 'limited_permissions') {
      if (
        !(await this.markConnectionVerification(tenantId, connectionId, 'limited_permissions', {
          context,
          error: { code: 'LIMITED_PERMISSIONS', message: 'Protected reads were forbidden.' },
          probe: { attempts },
          expected: verificationFence,
        }))
      ) {
        return verificationInvalidated()
      }
      return { ok: false, overall_status: 'limited_permissions', attempts }
    }
    const state = failure.state
    const error = {
      code: failure.code,
      message: failure.message,
    }
    if (preserveEstablishedPipedriveOAuth && (state === 'unreachable' || state === 'indeterminate')) {
      if (!(await isSameEstablishedPipedriveGrant(connection))) return verificationInvalidated()
      return {
        ok: false,
        overall_status: state === 'unreachable' ? 'unreachable' : 'verification_required',
        error_code: error.code,
        message: error.message,
        attempts,
      }
    }
    if (
      !(await this.markConnectionVerification(tenantId, connectionId, state, {
        context,
        error,
        probe: { attempts },
        expected: verificationFence,
      }))
    ) {
      return verificationInvalidated()
    }
    return {
      ok: false,
      overall_status:
        state === 'unreachable'
          ? 'unreachable'
          : state === 'rejected'
            ? 'authentication_failed'
            : 'verification_required',
      error_code: error.code,
      attempts,
    }
  }

  async discoverConnection(
    tenantId: string,
    actorId: string | null,
    connectionId: string,
    context?: ConnectorContext,
    authorizeUse?: (input: AuthorizedCredentialUse) => Promise<void>
  ): Promise<Record<string, any>> {
    const connection = await this.getConnectionRow(tenantId, connectionId)
    if (connection.mcp_url) {
      await this.assertConnectionManagementActor(tenantId, actorId, connectionId)
    }
    const published = await this.publishedDefinitionForRow(tenantId, connection)
    if (published) {
      if (!context || context.tenant_id !== tenantId || !authorizeUse) {
        throw new Error('CONNECTOR_ACTOR_CONTEXT_REQUIRED: Published discovery requires request authority.')
      }
      const handle = { kind: 'legacy_uconnector' as const, id: connectionId }
      await authorizeUse({ context, handle, use: 'read',
        account: await this.connections.resolveHandle({ context, handle, use: 'manage' }) })
      const resources = Object.entries(published.manifest.operations).flatMap(([key, operation]) => {
        if (operation.effect !== 'read') return []
        return [{
          resource_key: key,
          display_name: key.replace(/[._-]+/g, ' '),
          source_type: 'manual',
          sample_path: operation.path,
          operations_json: [{ method: 'GET', path: operation.path, operation_id: key,
            schema_json: { response_root_path: operation.response_root_path,
              parameters: [
                ...operation.path_parameters.map((name) => ({ in: 'path', name })),
                ...operation.query_parameters.map((name) => ({ in: 'query', name })),
              ] } }],
          schema_json: { definition_revision_id: published.revision.id,
            definition_hash: published.revision.content_hash },
        }]
      })
      const run = await (this.db as any).insertInto('uconnector_discovery_run').values({
        tenant_id: tenantId, connection_id: connectionId, source_type: 'manual',
        status: 'running', created_by: actorId,
        resource_count: resources.length,
        result_json: jsonb({ source: 'published_definition',
          connection_configuration_fingerprint: this.discoveryConfigurationFingerprint(connection),
          definition_revision_id: published.revision.id, definition_hash: published.revision.content_hash }),
      }).returning('id').executeTakeFirstOrThrow()
      try {
        await this.replaceResources(tenantId, connectionId, run.id, resources,
          this.discoveryConfigurationFingerprint(connection))
      } catch (error) {
        await (this.db as any).updateTable('uconnector_discovery_run')
          .set({ status: 'failed', completed_at: new Date(), error_json: jsonb(toJsonError(error)) })
          .where('tenant_id', '=', tenantId).where('connection_id', '=', connectionId)
          .where('id', '=', run.id).execute()
        throw error
      }
      return { run_id: run.id, status: 'completed', resource_count: resources.length }
    }
    const auth = await this.resolveAuth(tenantId, connection)
    const sourceType = connection.mcp_url ? 'mcp'
      : connection.openapi_url ? 'openapi'
      : connection.postman_url ? 'postman'
      : connection.docs_url ? 'html_docs'
      : 'manual'
    const sourceUrl =
      connection.mcp_url || connection.openapi_url || connection.postman_url || connection.docs_url || null
    const configurationFingerprint = this.discoveryConfigurationFingerprint(connection)
    const authorizeMcp = async () => {
      await this.assertConnectionManagementActor(tenantId, actorId, connectionId)
      const current = await this.getConnectionRow(tenantId, connectionId)
      if (current.canonical_config_revision !== connection.canonical_config_revision ||
          this.discoveryConfigurationFingerprint(current) !== configurationFingerprint) {
        throw new Error('VERIFICATION_INVALIDATED: The MCP connection changed during discovery.')
      }
    }

    const run = await (this.db as any)
      .insertInto('uconnector_discovery_run')
      .values({
        tenant_id: tenantId,
        connection_id: connectionId,
        source_type: sourceType,
        source_url: sourceUrl,
        status: 'running',
        created_by: actorId,
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    try {
      if (connection.mcp_url && auth.mode !== 'none' && !auth.apiKey) {
        throw new Error('CREDENTIALS_REQUIRED: No credential is stored for this MCP connection.')
      }
      const result = await this.discovery.discover({
        baseUrl: connection.base_url,
        ...(connection.mcp_url ? {
          mcpUrl: connection.mcp_url, authorizeMcp, logContext: { tenantId, connectionId },
        } : {}),
        auth,
        headers: this.resolveStaticHeaders(connection),
        openapiUrl: connection.openapi_url,
        postmanUrl: connection.postman_url,
        docsUrl: connection.docs_url,
      })

      await (this.db as any)
        .updateTable('uconnector_discovery_run')
        .set({
          status: result.status === 'completed' ? 'running' : result.status,
          completed_at: result.status === 'completed' ? null : new Date(),
          resource_count: result.resources.length,
          source_type: result.source_type,
          source_url: result.source_url ?? sourceUrl,
          result_json: jsonb({ ...result.result_json,
            connection_configuration_fingerprint: configurationFingerprint }),
          error_json: result.error_json ? jsonb(result.error_json) : null,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', run.id)
        .execute()

      if (result.status === 'completed' && result.source_type !== 'mcp') {
        // Provider documents cannot author their own assessment/opt-in metadata.
        for (const resource of result.resources) {
          resource.operations_json = (resource.operations_json ?? []).map(({ effect_assessment: _untrusted, ...operation }) => operation)
        }
        for (const resource of actorId ? result.resources : []) {
          const previous = await (this.db as any).selectFrom('uconnector_resource').select('operations_json')
            .where('tenant_id', '=', tenantId).where('connection_id', '=', connectionId)
            .where('resource_key', '=', resource.resource_key).executeTakeFirst()
          const operations = resource.operations_json ?? []
          const retained = operations.map(operation => {
            const old = (previous?.operations_json as UconnectorResourceOperation[] | undefined)?.find(candidate =>
              currentOperationEffect(candidate)?.operation_fingerprint === operationEffectFingerprint(operation))
            return { ...operation, effect_assessment: old?.effect_assessment }
          })
          const missing = retained.filter(operation => !currentOperationEffect(operation))
          const assessed = await new OperationEffectClassifier().classify({ tenantId, actorId: actorId!,
            traceId: run.id, operations: missing })
          resource.operations_json = retained.map(operation => assessed.find(candidate =>
            operationEffectFingerprint(candidate) === operationEffectFingerprint(operation)) ?? operation)
        }
      }
      if (result.status === 'completed') {
        if (result.source_type === 'mcp') {
          const expected = verificationFenceForRow(connection)
          if (!expected || !await this.markConnectionVerification(tenantId, connectionId, 'verified', {
            expected, probe: { kind: 'mcp.tools.list', resource_count: result.resources.length },
          })) {
            throw new Error('VERIFICATION_INVALIDATED: The MCP connection changed during discovery.')
          }
        }
        await this.replaceResources(tenantId, connectionId, run.id, result.resources, configurationFingerprint)
      }

      await this.connections.updateLegacyConnection({
        tenantId,
        actorId,
        connectionId,
        patch: {
          status_message:
            result.status === 'needs_approval'
              ? 'HTML docs parsing requires explicit approval.'
              : result.source_type === 'mcp' ? null : (mapConnection(connection, []).health?.safe_message ?? null),
          last_discovered_at: new Date(),
          last_error_json: result.error_json ? jsonb(result.error_json) : null,
        },
      })

      return {
        run_id: run.id,
        status: result.status,
        resource_count: result.resources.length,
        source_type: result.source_type,
        source_url: result.source_url ?? sourceUrl,
        result_json: result.result_json ?? {},
      }
    } catch (error) {
      const errorJson = toJsonError(error)
      await (this.db as any)
        .updateTable('uconnector_discovery_run')
        .set({
          status: 'failed',
          completed_at: new Date(),
          error_json: jsonb(errorJson),
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', run.id)
        .execute()
      if (!connection.mcp_url) await this.setConnectionError(tenantId, connectionId, errorJson)
      throw error
    }
  }

  async listDiscoveryRuns(tenantId: string, connectionId: string) {
    await this.getConnectionRow(tenantId, connectionId)
    return (this.db as any)
      .selectFrom('uconnector_discovery_run')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('connection_id', '=', connectionId)
      .orderBy('created_at', 'desc')
      .execute()
  }

  async listResources(
    tenantId: string, connectionId: string,
    options: { include_superseded?: boolean } = {}
  ): Promise<UconnectorResource[]> {
    const connection = await this.getConnectionRow(tenantId, connectionId)
    const published = await this.publishedDefinitionForRow(tenantId, connection)
    const latest = await this.latestSuccessfulDiscovery(tenantId, connectionId)
    const rows = await (this.db as any)
      .selectFrom('uconnector_resource')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('connection_id', '=', connectionId)
      .orderBy('resource_key', 'asc')
      .execute()

    return this.projectResourceRows(rows, connection, latest, published?.manifest, mapResource,
      options.include_superseded)
  }

  /** Resource structure for the actor-admitted connections. Recheck admission in the same view. */
  async listResourceStructures(
    tenantId: string, connectionIds: readonly string[]
  ): Promise<UconnectorResourceStructureByConnection> {
    const actorTenant = getDatabaseTenantContext()?.tenantId
    if (actorTenant && actorTenant !== tenantId) throw new Error('POLICY_TENANT_MISMATCH')
    if (connectionIds.length === 0) return new Map()
    if (!this.db.isTransaction) {
      return executeReadOnlyDatabaseTransaction(this.db, trx =>
        new UniversalConnectorService(trx).listResourceStructures(tenantId, connectionIds), 'repeatable read')
    }
    const connections = await this.visibleConnectionRows(tenantId)
      .clearSelect()
      .select([
        'uconnector_connection.id', 'uconnector_connection.base_url', 'uconnector_connection.openapi_url',
        'uconnector_connection.postman_url', 'uconnector_connection.docs_url', 'uconnector_connection.mcp_url',
        'uconnector_connection.credential_revision', 'uconnector_connection.auth_config_fingerprint',
        'canonical.connector_key as canonical_connector_key',
        'canonical.connector_definition_revision_id as canonical_definition_revision_id',
        'definition.content_hash as canonical_definition_hash',
      ])
      .where('uconnector_connection.id', 'in', connectionIds)
      .execute()
    if (connections.length === 0) return new Map()
    const admittedIds = connections.map((connection: { id: string }) => connection.id)
    const database = this.db as Kysely<Database>
    const discoveries = await database.selectFrom('uconnector_discovery_run')
      .select(['id', 'connection_id', 'source_type', 'source_url', 'result_json'])
      .where('tenant_id', '=', tenantId).where('connection_id', 'in', admittedIds)
      .where('status', '=', 'completed').distinctOn('connection_id')
      .orderBy('connection_id').orderBy('created_at', 'desc').orderBy('id', 'desc')
      .execute()
    const discoveryByConnection = new Map(discoveries.map(row => [row.connection_id, row]))
    const rows = await database.selectFrom('uconnector_resource')
      .select(['id', 'connection_id', 'discovery_run_id', 'resource_key', 'display_name',
        'source_type', 'operations_json', 'schema_json'])
      .select(eb => (['tenant_id', 'description', 'sample_path', 'raw_json', 'created_at', 'updated_at'] as const)
        .map(column => eb.case().when('resource_key', '=', 'deals').then(eb.ref(column)).end().as(column)))
      .where('tenant_id', '=', tenantId).where('connection_id', 'in', admittedIds)
      .orderBy('connection_id').orderBy('resource_key').execute()
    const rowsByConnection = new Map<string, typeof rows>()
    for (const row of rows) {
      const siblings = rowsByConnection.get(row.connection_id)
      if (siblings) siblings.push(row)
      else rowsByConnection.set(row.connection_id, [row])
    }

    const results = new Map<string, ResourceStructureRead>()
    for (const connection of connections) {
      try {
        const published = await this.publishedDefinitionForRow(tenantId, connection)
        const resources = this.projectResourceRows(
          rowsByConnection.get(connection.id) ?? [], connection, discoveryByConnection.get(connection.id),
          published?.manifest, row => row.resource_key === 'deals' ? mapResource(row) : mapResourceStructure(row)
        )
        results.set(connection.id, { status: 'loaded', resources })
      } catch {
        results.set(connection.id, { status: 'failed' })
      }
    }
    return results
  }

  private projectResourceRows<T>(
    rows: readonly unknown[], connection: unknown, latest: { id: string } | undefined,
    manifest: VerificationDefinitionManifest | undefined, project: (row: any) => T,
    includeSuperseded = false
  ) {
    return rows.flatMap(row => {
      const current = this.resourceBelongsToCurrentDiscovery(row, latest, connection)
      if (!current && !includeSuperseded) return []
      return [{ ...project(this.projectPublishedResource(row, manifest)), discovery_current: current,
        superseded_by_discovery_run_id: current ? null : latest?.id ?? null }]
    })
  }

  /** Explicit owner-requested documentation assessment; never invokes a provider operation. */
  async assessOperationEffects(tenantId: string, actorId: string, connectionId: string, resourceKey: string) {
    await this.connections.assertLegacyConnectionManagementActor({ tenantId, actorId, connectionId })
    const connection = await this.getConnectionRow(tenantId, connectionId)
    const resource = await this.getResourceRow(tenantId, connectionId, resourceKey)
    if (resource.source_type === 'mcp') {
      return { resource, assessed_operation_count: resource.operations_json.length, complete: true }
    }
    const rawResource = await (this.db as any).selectFrom('uconnector_resource').selectAll()
      .where('tenant_id', '=', tenantId).where('id', '=', resource.id).executeTakeFirstOrThrow()
    const documented = await this.discovery.discover({
      baseUrl: connection.base_url,
      auth: await this.resolveAuth(tenantId, connection),
      headers: this.resolveStaticHeaders(connection),
      openapiUrl: connection.openapi_url, postmanUrl: connection.postman_url, docsUrl: connection.docs_url,
    })
    if (documented.status !== 'completed') {
      throw new Error('OPERATION_EFFECT_DOCUMENTATION_UNAVAILABLE: Refresh the provider documentation before assessing operations.')
    }
    const documentedOperations = documented.resources.flatMap((item) => item.operations_json)
    const sourceOperations = (resource.operations_json as UconnectorResourceOperation[]).map((operation) => {
      const source = documentedOperations.find((candidate) =>
        candidate.method.toUpperCase() === operation.method.toUpperCase() && candidate.path === operation.path)
      if (!source?.documentation) {
        throw new Error(`OPERATION_EFFECT_DOCUMENTATION_MISSING: No current provider documentation for ${operation.method} ${operation.path}.`)
      }
      return { ...operation, description: source.description,
        documentation: { ...source.documentation,
          excerpt: [source.summary, source.description, JSON.stringify(source.schema_json ?? {})].filter(Boolean).join('\n') } }
    })
    const assessed = await new OperationEffectClassifier().classify({
      tenantId, actorId, traceId: randomUUID(), operations: sourceOperations,
    })
    await this.db.transaction().execute(async (trx) => {
      await new ConnectionRepository(trx as any).assertLegacyConnectionManagementActor({ tenantId, actorId, connectionId })
      const current = await (trx as any).selectFrom('uconnector_resource').selectAll()
        .where('tenant_id', '=', tenantId).where('connection_id', '=', connectionId)
        .where('id', '=', resource.id).forUpdate().executeTakeFirstOrThrow()
      const latest = await this.latestSuccessfulDiscovery(tenantId, connectionId, trx)
      if (current.discovery_run_id !== resource.discovery_run_id ||
          (latest && latest.id !== current.discovery_run_id) ||
          hashPayload(current.operations_json) !== hashPayload(rawResource.operations_json)) {
        throw Object.assign(new Error('Operation discovery or authorization changed while the assessment was running.'),
          { code: 'OPERATION_EFFECT_REVISION_CONFLICT', statusCode: 409 })
      }
      await (trx as any).updateTable('uconnector_resource')
        .set({ operations_json: jsonb(assessed), updated_at: new Date() })
        .where('tenant_id', '=', tenantId).where('id', '=', resource.id).execute()
    })
    return { resource: await this.getResourceRow(tenantId, connectionId, resourceKey),
      assessed_operation_count: assessed.length, complete: true }
  }

  async setOperationEffectAuthorization(tenantId: string, actorId: string, connectionId: string, resourceKey: string,
    input: { method: string; path: string; assessment_id: string; expected_revision: number; enabled: boolean }) {
    await this.connections.assertLegacyConnectionManagementActor({ tenantId, actorId, connectionId })
    await this.db.transaction().execute(async (trx) => {
      await new ConnectionRepository(trx as any).assertLegacyConnectionManagementActor({ tenantId, actorId, connectionId })
      const resource = await (trx as any).selectFrom('uconnector_resource').selectAll()
        .where('tenant_id', '=', tenantId).where('connection_id', '=', connectionId)
        .where('resource_key', '=', resourceKey).forUpdate().executeTakeFirstOrThrow()
      const latest = await this.latestSuccessfulDiscovery(tenantId, connectionId, trx)
      const connection = await (trx as any).selectFrom('uconnector_connection')
        .select(['mcp_url', 'base_url', 'openapi_url', 'postman_url', 'docs_url',
          'credential_revision', 'auth_config_fingerprint'])
        .where('tenant_id', '=', tenantId).where('id', '=', connectionId).executeTakeFirstOrThrow()
      const mcp = resource.source_type === 'mcp'
      const superseded = mcp
        ? !this.resourceBelongsToCurrentDiscovery(resource, latest, connection)
        : latest && latest.id !== resource.discovery_run_id
      const operations = resource.operations_json as UconnectorResourceOperation[]
      const operation = operations.find((candidate) => candidate.method.toUpperCase() === input.method.toUpperCase() && candidate.path === input.path)
      const assessment = operation && currentOperationEffect(operation)
      if (superseded || !assessment || assessment.id !== input.assessment_id ||
          assessment.authorization.revision !== input.expected_revision) {
        throw Object.assign(new Error('The operation assessment or permission changed; reload it before changing access.'),
          { code: 'OPERATION_EFFECT_REVISION_CONFLICT', statusCode: 409 })
      }
      if (input.enabled && (connection.mcp_url || operation?.method.toUpperCase() === 'MCP') && (
        !mcp || !connection.mcp_url || assessment.provider !== 'mcp' ||
        operation?.schema_json?.read_only_hint !== true ||
        assessment.effects.length !== 1 || assessment.effects[0] !== 'read'
      )) {
        throw Object.assign(new Error('Write access is disabled for MCP connections.'),
          { code: 'MCP_WRITE_ACCESS_DISABLED', statusCode: 409 })
      }
      if (input.enabled && assessment.effects.includes('unknown')) {
        throw new Error('OPERATION_EFFECT_UNKNOWN: The operation cannot be enabled until its effect is documented and assessed.')
      }
      if (assessment.authorization.enabled === input.enabled &&
          (!input.enabled || authorizedOperationEffect(operation!))) return
      const now = new Date()
      assessment.authorization = { enabled: input.enabled, revision: input.expected_revision + 1,
        enabled_at: input.enabled ? now.toISOString() : null, enabled_by: input.enabled ? actorId : null }
      await (trx as any).updateTable('uconnector_resource')
        .set({ operations_json: jsonb(operations), updated_at: now })
        .where('tenant_id', '=', tenantId).where('id', '=', resource.id).execute()
    })
    return { resource: await this.getResourceRow(tenantId, connectionId, resourceKey) }
  }

  async listActivationSummaries(
    tenantId: string,
    connectionId: string
  ): Promise<UconnectorActivationSummary[]> {
    await this.getConnectionRow(tenantId, connectionId)
    const rows = await this.db
      .selectFrom('uconnector_resource_activation as activation')
      .leftJoin('uconnector_operation_binding as binding', (join) =>
        join
          .onRef('binding.activation_id', '=', 'activation.id')
          .onRef('binding.tenant_id', '=', 'activation.tenant_id')
          .on('binding.enabled', '=', true)
      )
      .select([
        'activation.resource_key as resource_key',
        'activation.status as status',
        'binding.operation_role as operation_role',
      ])
      .where('activation.tenant_id', '=', tenantId)
      .where('activation.connection_id', '=', connectionId)
      .orderBy('activation.resource_key', 'asc')
      .orderBy('binding.operation_role', 'asc')
      .execute()

    const summaries = new Map<string, UconnectorActivationSummary>()
    for (const row of rows) {
      if (row.status !== 'active' && row.status !== 'paused') {
        throw new Error('Invalid uConnector activation status.')
      }
      const summary = summaries.get(row.resource_key) ?? {
        resource_key: row.resource_key,
        status: row.status,
        enabled_operations: [],
      }
      if (
        row.operation_role === 'list' ||
        row.operation_role === 'get' ||
        row.operation_role === 'create' ||
        row.operation_role === 'update' ||
        row.operation_role === 'comment' ||
        row.operation_role === 'delete'
      ) {
        summary.enabled_operations.push(row.operation_role)
      }
      summaries.set(row.resource_key, summary)
    }
    return [...summaries.values()]
  }

  async previewResource(
    tenantId: string, connectionId: string, resourceKey: string, limit = 20,
    context?: ConnectorContext,
    authorizeUse?: (input: AuthorizedCredentialUse) => Promise<void>
  ) {
    const connection = await this.getConnectionRow(tenantId, connectionId)
    assertConnectorReadEnabled(connection)
    this.assertConnectionUsable(connection)
    const readFence = verificationFenceForRow(connection)
    const resource = await this.getResourceRow(tenantId, connectionId, resourceKey)
    if (connection.mcp_url || resource.source_type === 'mcp') {
      throw new Error('MCP tools are read through Tool Broker.')
    }

    const operations = (resource.operations_json ?? []) as UconnectorResourceOperation[]
    const published = await this.publishedDefinitionForRow(tenantId, connection)
    const operation = operations.find((item) => this.isAuthorizedReadOperation(item, published?.manifest) && !hasRequiredOperationInputs(item)) ?? null

    if (!operation) {
      throw new Error('No read operation is available for this resource')
    }

    if (connection.canonical_definition_revision_id) {
      if (!context || context.tenant_id !== tenantId || !authorizeUse) {
        throw new Error('CONNECTOR_ACTOR_CONTEXT_REQUIRED: Published preview requires request authority.')
      }
      const result = await this.executeCompiledReadOperation(tenantId, connection, resource, {
        context, operation, limit,
      }, { authorizeUse })
      return { resource_key: resource.resource_key, operation, status: result.response.status,
        preview: result.preview, coverage: result.coverage, page_info: result.response.page_info,
        record_count: result.record_count, preview_limit: Math.min(Math.max(limit, 1), 50) }
    }

    const response = await this.http.fetchPath(connection.base_url, operation.path, {
      auth: await this.resolveAuth(tenantId, connection),
      headers: this.resolveStaticHeaders(connection),
      maxBytes: 1_000_000,
      logContext: { tenantId, connectionId, provider: connection.display_name },
    })
    if (!response.ok) {
      await this.recordProviderReadFailure(
        tenantId,
        connectionId,
        response.status,
        {
          resource_key: resource.resource_key,
          method: 'GET',
          path: operation.path,
        },
        readFence ?? undefined
      )
      throw new Error(`Provider preview failed with HTTP ${response.status}.`)
    }
    await this.recordProviderReadSuccess(
      tenantId,
      connectionId,
      {
        resource_key: resource.resource_key,
        method: 'GET',
        path: operation.path,
        status: response.status,
      },
      readFence ?? undefined
    )

    return {
      resource_key: resource.resource_key,
      operation,
      status: response.status,
      preview: this.capPreview(response.data, Math.min(Math.max(limit, 1), 50)),
    }
  }

  async executeReadOperation(
    tenantId: string,
    connectionId: string,
    resourceKey: string,
    input: ReadOperationInput
  ) {
    const connection = await this.getConnectionRow(tenantId, connectionId)
    assertConnectorReadEnabled(connection)
    this.assertConnectionUsable(connection)
    const readFence = verificationFenceForRow(connection)
    const resource = await this.getResourceRow(tenantId, connectionId, resourceKey)
    const operation = (resource.operations_json as UconnectorResourceOperation[] | undefined)?.find(
      (item) => item.method.toUpperCase() === input.operation.method.toUpperCase() && item.path === input.operation.path
    )
    if (!operation) {
      throw new Error('CONNECTOR_READ_OPERATION_UNAVAILABLE: The requested operation is absent from current discovery.')
    }
    const method = operation.method.toUpperCase()
    if (connection.mcp_url || resource.source_type === 'mcp' || method === 'MCP') {
      return this.executeMcpReadOperation(tenantId, connection, resource, { ...input, operation })
    }

    if (connection.canonical_account_id) {
      const canonical = await (this.db as any)
        .selectFrom('integration_account')
        .select(['connector_definition_revision_id'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', connection.canonical_account_id)
        .executeTakeFirst()
      if (canonical?.connector_definition_revision_id) {
        return this.executePublishedReadOperation(tenantId, connection, resource, input)
      }
    }

    if (!isSafeReadOperation(operation)) {
      throw new Error('CONNECTOR_READ_OPERATION_UNSAFE: Die Leseoperation ist nicht aktuell bewertet und freigegeben. Wirkung in den Verbindungseinstellungen prüfen.')
    }

    const pathParams = Object.fromEntries(
      Object.entries(input.path_params ?? {}).map(([key, value]) => [
        key,
        value == null ? null : String(value),
      ])
    )
    const path = appendQueryParams(applyPathTemplate(operation.path, pathParams), {
      ...(input.query_params ?? {}),
    })
    const response = await this.http.fetchPath(connection.base_url, path, {
      auth: await this.resolveAuth(tenantId, connection),
      headers: this.resolveStaticHeaders(connection),
      maxBytes: 1_000_000,
      signal: input.signal,
      logContext: { tenantId, connectionId, provider: connection.display_name },
    })

    if (!response.ok) {
      await this.recordProviderReadFailure(
        tenantId,
        connectionId,
        response.status,
        {
          resource_key: resource.resource_key,
          method: 'GET',
          path: operation.path,
        },
        readFence ?? undefined
      )
      const code =
        response.status === 401
          ? 'PROVIDER_AUTH_REJECTED'
          : response.status === 403
            ? 'PROVIDER_PERMISSION_DENIED'
            : response.status === 429
              ? 'PROVIDER_RATE_LIMITED'
              : 'PROVIDER_REQUEST_FAILED'
      const error = new Error(`${code}: Provider returned HTTP ${response.status}.`)
      ;(
        error as Error & { code?: string; status?: number; safeDetails?: Record<string, any> }
      ).code = code
      ;(error as Error & { status?: number }).status = response.status
      const upstreamDetail = parsedUpstreamErrorDetail(response.data)
      ;(error as Error & { safeDetails?: Record<string, any> }).safeDetails = {
        connection_id: connectionId,
        resource_key: resource.resource_key,
        status: response.status,
        ...(upstreamDetail ? { upstream_detail: upstreamDetail } : {}),
      }
      throw error
    }
    await this.recordProviderReadSuccess(
      tenantId,
      connectionId,
      {
        resource_key: resource.resource_key,
        method: 'GET',
        path: operation.path,
        status: response.status,
      },
      readFence ?? undefined
    )
    const responseRootPath = trimOptional(input.response_root_path)
    const singleRecordRead = input.single_record ?? pathTemplateTargetsSingleRecord(operation.path)
    const records = extractRecordsFromResponse(response.data, responseRootPath, singleRecordRead)
    if (singleRecordRead) {
      /*
       * A single-record read that comes back with something other than the one record that was
       * asked for is not a success. Reporting it as one is worse than an error, because the
       * caller and the model both see `result_status: success` and cannot tell the answer is
       * about a different object. Fail loudly instead.
       */
      const violation = checkSingleRecordReadResult(
        records,
        requestedSingleRecordId(operation.path, pathParams)
      )
      if (violation) {
        const error = new Error(
          violation.reason === 'identity_mismatch'
            ? `PROVIDER_RESPONSE_INVALID: The provider detail read returned record "${violation.returned_id}" for requested record "${violation.requested_id}".`
            : `PROVIDER_RESPONSE_INVALID: The provider detail read returned ${violation.returned_record_count} records where exactly one was expected.`
        )
        ;(error as Error & { code?: string }).code = 'PROVIDER_RESPONSE_INVALID'
        ;(error as Error & { safeDetails?: Record<string, any> }).safeDetails = {
          connection_id: connectionId,
          resource_key: resource.resource_key,
          operation_path: operation.path,
          reason: violation.reason,
          requested_record_id: violation.requested_id,
          returned_record_count: violation.returned_record_count,
          returned_record_id: violation.returned_id,
        }
        // Deliberately NOT recorded as a provider read failure: the HTTP read itself succeeded,
        // and flipping this connection's provider-health counters would misattribute a response
        // -shape defect to the provider being down.
        throw error
      }
    }
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 500)
    const responseObject =
      response.data && typeof response.data === 'object' && !Array.isArray(response.data)
        ? (response.data as Record<string, any>)
        : null
    const pagination =
      responseObject?.additional_data?.pagination ?? responseObject?.pagination ?? null
    let hasMore: boolean | null =
      typeof pagination?.more_items_in_collection === 'boolean'
        ? pagination.more_items_in_collection
        : typeof pagination?.has_more === 'boolean'
          ? pagination.has_more
          : null
    let nextOffset =
      typeof pagination?.next_start === 'number'
        ? pagination.next_start
        : typeof pagination?.next_offset === 'number'
          ? pagination.next_offset
          : null
    const totalRaw = responseObject?.total
    const parsedTotal = (typeof totalRaw === 'number' || (typeof totalRaw === 'string' && /^\d+$/.test(totalRaw)))
      ? Number(totalRaw) : null
    const total = parsedTotal !== null && Number.isSafeInteger(parsedTotal) && parsedTotal >= 0
      ? parsedTotal : null
    const offset = Number(input.query_params?.offset ?? 0)
    if (total !== null &&
        Number.isSafeInteger(offset) && offset >= 0 && Array.isArray(responseObject?.objects)) {
      hasMore = offset + records.length < total
      nextOffset = hasMore && records.length > 0 ? offset + records.length : null
    }
    if (singleRecordRead) hasMore = false

    return {
      resource_key: resource.resource_key,
      operation,
      request: {
        method,
        path,
        response_root_path: responseRootPath,
      },
      response: {
        ok: response.ok,
        status: response.status,
        url: response.url,
        content_type: response.contentType,
        body_bytes: response.bodyBytes,
        page_info: { has_more: hasMore, next_offset: nextOffset, ...(total !== null ? { total } : {}) },
      },
      record_count: records.length,
      records,
      preview: this.capPreview(response.data, Math.min(limit, 50)),
    }
  }

  private async executeMcpReadOperation(
    tenantId: string,
    connection: any,
    resource: UconnectorResource,
    input: ReadOperationInput,
  ) {
    const { context, operation } = input
    const endpoint = connection.mcp_url
    const name = operation.operation_id
    const inputSchema = operation.schema_json?.input_schema
    const approval = operationEffectAuthorizationSnapshot(operation)
    if (!endpoint || resource.source_type !== 'mcp' || operation.method !== 'MCP' ||
        !name || !inputSchema || !approval || !isSafeReadOperation(operation)) {
      throw Object.assign(new Error('The MCP operation does not have a current read approval.'),
        { code: 'CONNECTOR_READ_OPERATION_UNSAFE', statusCode: 409 })
    }
    if (!context || context.tenant_id !== tenantId) {
      throw new Error('CONNECTOR_ACTOR_CONTEXT_REQUIRED: MCP reads require the active Tool Broker run.')
    }
    const { authorizeUse, requestedBinding } = await this.activeBrokerReadAuthorization(
      tenantId, connection, resource, context
    )
    if (requestedBinding.capability_id !== 'uconnector.mcp.read') {
      throw new Error('CONNECTOR_ACCESS_DENIED: The active Tool Broker run is not authorized for MCP.')
    }

    const handle = { kind: 'legacy_uconnector' as const, id: connection.id }
    const authorize = async () => {
      input.signal?.throwIfAborted()
      const current = await this.getConnectionRow(tenantId, connection.id)
      assertConnectorReadEnabled(current)
      this.assertConnectionUsable(current)
      const currentResource = await this.getResourceRow(tenantId, connection.id, resource.resource_key)
      const currentOperation = (currentResource.operations_json as UconnectorResourceOperation[]).find(candidate =>
        candidate.method === operation.method && candidate.path === operation.path)
      const currentApproval = currentOperation && operationEffectAuthorizationSnapshot(currentOperation)
      if (current.mcp_url !== endpoint || current.canonical_config_revision !== connection.canonical_config_revision ||
          current.read_authorization_revision !== connection.read_authorization_revision ||
          currentResource.id !== resource.id || currentResource.source_type !== 'mcp' ||
          !currentOperation || !isSafeReadOperation(currentOperation) ||
          currentApproval?.assessment_id !== approval.assessment_id ||
          currentApproval.authorization_revision !== approval.authorization_revision) {
        throw Object.assign(new Error('The MCP connection or read approval changed.'),
          { code: 'CONNECTOR_READ_OPERATION_UNSAFE', statusCode: 409 })
      }
      const account = await this.connections.resolveHandle({ context, handle, use: 'read' })
      await authorizeUse({ context, handle, use: 'read', account })
    }

    await authorize()
    const auth = await this.resolveAuth(tenantId, connection)
    if (auth.mode !== 'none' && !auth.apiKey) {
      throw new Error('CREDENTIALS_REQUIRED: No credential is stored for this MCP connection.')
    }
    const data = await callMcpReadTool(this.http, endpoint, {
      auth, headers: this.resolveStaticHeaders(connection),
      signal: input.signal, logContext: { tenantId, connectionId: connection.id },
    }, { name, inputSchema, description: operation.description ?? undefined }, input.mcp_arguments ?? {}, authorize)
    const records = [{ mcp_result: data }]
    const url = new URL(endpoint)
    return {
      resource_key: resource.resource_key,
      operation,
      request: { method: 'MCP', path: operation.path, response_root_path: null },
      response: {
        ok: true, status: 200, url: `${url.origin}${url.pathname}`, content_type: 'application/json',
        body_bytes: Buffer.byteLength(JSON.stringify(data)),
        page_info: { has_more: false, next_offset: null },
      },
      record_count: records.length,
      records,
      preview: null,
    }
  }

  private async executePublishedReadOperation(
    tenantId: string,
    connection: any,
    resource: any,
    input: ReadOperationInput
  ) {
    const context = input.context
    if (!context || context.tenant_id !== tenantId) {
      throw new Error('CONNECTOR_ACTOR_CONTEXT_REQUIRED: Published reads require server-owned actor context.')
    }

    const authorization = await this.activeBrokerReadAuthorization(tenantId, connection, resource, context)
    return this.executeCompiledReadOperation(tenantId, connection, resource, input, authorization)
  }

  private async activeBrokerReadAuthorization(
    tenantId: string,
    connection: any,
    resource: any,
    context: ConnectorContext
  ) {
    let authorizedRun: any = null
    const authorizeUse = async ({ account, context: currentContext, use }: AuthorizedCredentialUse) => {
      const databaseContext = getDatabaseTenantContext()
      if (
        use !== 'read' ||
        databaseContext?.tenantId !== tenantId ||
        currentContext.tenant_id !== tenantId ||
        account.tenant_id !== tenantId ||
        account.id !== connection.canonical_account_id ||
        account.provider !== null ||
        !(
          (account.scope_type === 'tenant' && account.user_id === null) ||
          (account.scope_type === 'user' &&
            currentContext.principal.kind === 'human' &&
            currentContext.principal.on_behalf_of_user_id === null &&
            account.user_id === currentContext.principal.id)
        )
      ) {
        throw new Error('CONNECTOR_ACCESS_DENIED: Connection is unavailable for this actor.')
      }

      const humanId = currentContext.principal.kind === 'human'
        ? currentContext.principal.id
        : null
      const systemActor = currentContext.principal.kind === 'system' &&
        currentContext.principal.id === SYSTEM_ACTOR_ID &&
        currentContext.principal.on_behalf_of_user_id === null
      if (
        (humanId && databaseContext.userId && databaseContext.userId !== humanId) ||
        (!databaseContext.userId && !databaseContext.isPlatformAdmin) ||
        (!humanId && (!systemActor || databaseContext.userId || !databaseContext.isPlatformAdmin))
      ) {
        throw new Error('CONNECTOR_ACCESS_DENIED: Actor context does not match the execution scope.')
      }

      let query = (this.db as any)
        .selectFrom('tool_broker_run')
        .select(['id', 'requested_by', 'capability_id', 'capability_version', 'adapter_key',
          'adapter_version', 'trace_id', 'execution_snapshot_json'])
        .where('tenant_id', '=', tenantId)
        .where('trace_id', '=', currentContext.trace_id)
        .where('status', '=', 'waiting_for_provider')
      query = humanId
        ? query.where('requested_by', '=', humanId)
        : query.where('requested_by', 'is', null)
      const run = await query.executeTakeFirst()
      const target = run?.execution_snapshot_json?.target
      const lineage = run?.execution_snapshot_json?.server_run_lineage
      if (
        !run ||
        target?.connection_id !== connection.id ||
        target?.resource_id !== resource.id ||
        target?.resource_key !== resource.resource_key ||
        (!humanId && (
          !currentContext.server_run_lineage_id ||
          lineage?.schema !== 'sara.toolbroker.server-run-lineage.v1' ||
          !['agent_session_run', 'workplanner_run', 'evaluation_run'].includes(lineage?.kind) ||
          lineage?.run_id !== currentContext.server_run_lineage_id
        ))
      ) {
        throw new Error('CONNECTOR_ACCESS_DENIED: Exact active Broker source authority is required.')
      }
      authorizedRun = run
    }
    const handle = { kind: 'legacy_uconnector' as const, id: connection.id }
    await authorizeUse({
      context,
      handle,
      use: 'read',
      account: await this.connections.resolveHandle({ context, handle, use: 'read' }),
    })
    return {
      authorizeUse,
      requestedBinding: {
        capability_id: authorizedRun.capability_id,
        capability_version: authorizedRun.capability_version,
        adapter_id: authorizedRun.adapter_key,
        adapter_version: authorizedRun.adapter_version,
      },
    }
  }

  private async executeCompiledReadOperation(
    tenantId: string,
    connection: any,
    resource: any,
    input: ReadOperationInput,
    authorization: {
      authorizeUse: (input: AuthorizedCredentialUse) => Promise<void>
      requestedBinding?: Pick<ReadBinding,
        'capability_id' | 'capability_version' | 'adapter_id' | 'adapter_version'>
    }
  ) {
    const context = input.context
    if (!context || context.tenant_id !== tenantId) {
      throw new Error('CONNECTOR_ACTOR_CONTEXT_REQUIRED: Published reads require server-owned actor context.')
    }
    const resolver = new CanonicalConnectorReadResolver({
      db: this.db,
      connections: this.connections,
      authorizeUse: authorization.authorizeUse,
    })

    const concretePath = applyPathTemplate(input.operation.path, Object.fromEntries(
      Object.entries(input.path_params ?? {}).map(([key, value]) => [key, value == null ? null : String(value)])
    ))
    const prepared = await resolver.prepareReadBinding({
      context,
      legacyConnectionId: connection.id,
      operation: { method: input.operation.method, path: concretePath },
      requestedBinding: authorization.requestedBinding,
    })
    if (!prepared) {
      throw new Error('CONNECTOR_BINDING_UNAVAILABLE: Published operation has no compiled read binding.')
    }
    if (Object.keys(prepared.parameters).some((key) =>
      Object.prototype.hasOwnProperty.call(input.query_params ?? {}, key))) {
      throw new Error('CONNECTOR_PARAMETERS_INVALID: Path and query inputs overlap.')
    }

    let result: Awaited<ReturnType<GenericHttpAdapter['executeRead']>>
    const readFence = verificationFenceForRow(connection)
    try {
      result = await new GenericHttpAdapter(resolver, this.http).executeRead({
        context,
        binding: prepared.binding,
        parameters: { ...(input.query_params ?? {}), ...prepared.parameters },
        cursor: input.read_cursor?.value ?? null,
        signal: input.signal,
      })
    } catch (error) {
      const status = (error as { status?: number }).status
      if (status === 401 || status === 403) {
        await this.recordProviderReadFailure(tenantId, connection.id, status, {
          resource_key: resource.resource_key,
          method: 'GET',
          path: input.operation.path,
        }, readFence ?? undefined, context)
      }
      throw error
    }
    // Opaque provider cursors remain internal; the Broker binds/signs its public continuation.
    // Unknown pagination stays explicit and cannot authorize a negative completeness claim.
    if (result.unsupported_parameters.length > 0) {
      throw new Error('PROVIDER_COVERAGE_UNDETERMINED: This read cannot establish its requested page coverage.')
    }
    const nextOffset = result.continuation ? Number(result.continuation.value) : null
    await this.recordProviderReadSuccess(tenantId, connection.id, {
      resource_key: resource.resource_key,
      method: 'GET',
      path: input.operation.path,
      status: result.response.status,
    }, readFence ?? undefined, context)
    const path = appendQueryParams(concretePath, input.query_params ?? {})
    return {
      resource_key: resource.resource_key,
      operation: input.operation,
      request: { method: 'GET', path, response_root_path: prepared.operation.response_root_path },
      response: {
        ok: true,
        status: result.response.status,
        url: result.response.url,
        body_bytes: result.response.bodyBytes,
        page_info: {
          has_more: result.has_more,
          next_offset: result.has_more && Number.isSafeInteger(nextOffset) && Number(nextOffset) >= 0
            ? nextOffset
            : null,
          continuation: result.continuation,
          ...(result.total ? { total: result.total } : {}),
        },
      },
      record_count: result.records.length,
      records: result.records,
      canonical_records: result.canonical_records,
      read_binding: prepared.binding,
      coverage: result.coverage,
      definition: { id: result.definition_id, content_hash: result.definition_hash },
      preview: this.capPreview(result.response.data, Math.min(Math.max(input.limit ?? 20, 1), 50)),
    }
  }

  async getResourceActivation(
    tenantId: string,
    connectionId: string,
    resourceKey: string
  ): Promise<UconnectorActivationBundle | null> {
    await this.getConnectionRow(tenantId, connectionId)
    const activation = await this.getActivationRow(tenantId, connectionId, resourceKey, false)
    return activation ? this.getActivationBundle(tenantId, activation.id) : null
  }

  async activateResource(
    tenantId: string,
    actorId: string | null,
    connectionId: string,
    resourceKey: string,
    input: ActivateResourceInput
  ): Promise<UconnectorActivationBundle> {
    return this.db.transaction().execute(async (transaction) => {
      // Rediscovery takes the same connection lock before publishing its snapshot.
      // Keep proposal validation, activation, bindings, field maps and sync profile atomic.
      await (transaction as any).selectFrom('uconnector_connection').select('id')
        .where('tenant_id', '=', tenantId).where('id', '=', connectionId)
        .forUpdate().executeTakeFirstOrThrow()
      const service = new UniversalConnectorService(transaction, this.discovery, this.http)
      return service.activateResourceInTransaction(tenantId, actorId, connectionId, resourceKey, input)
    })
  }

  private async activateResourceInTransaction(
    tenantId: string,
    actorId: string | null,
    connectionId: string,
    resourceKey: string,
    input: ActivateResourceInput
  ): Promise<UconnectorActivationBundle> {
    const connection = await this.getConnectionRow(tenantId, connectionId)
    const resource = await this.getResourceRow(tenantId, connectionId, resourceKey)
    const existing = await this.getActivationRow(tenantId, connectionId, resourceKey, false)
    if (connection.mcp_url || resource.source_type === 'mcp') {
      throw new Error('MCP reads use operation approval. Resource synchronization is unavailable for MCP.')
    }
    if (input.expected_discovery_run_id !== undefined &&
        input.expected_discovery_run_id !== resource.discovery_run_id) {
      throw Object.assign(new Error('DISCOVERY_PROPOSAL_STALE: Discovery changed; regenerate and review the setup proposal.'),
        { code: 'DISCOVERY_PROPOSAL_STALE', statusCode: 409 })
    }
    const externalIdPath = input.external_id_path.trim()
    if (!externalIdPath) {
      throw new Error('External id path is required')
    }

    const objectType = input.object_type?.trim()
      ? normalizeObjectType(input.object_type)
      : buildDefaultObjectType(connectionId, resourceKey)

    const published = await this.publishedDefinitionForRow(tenantId, connection)
    const operationBindings = this.resolveOperationBindings(
      resource.operations_json ?? [],
      input.operations ?? {}, published?.manifest
    )
    if (!operationBindings.some((item) => item.operation_role === 'list')) {
      throw new Error('A list operation is required before this resource can be synced')
    }

    const values = {
      tenant_id: tenantId,
      connection_id: connectionId,
      resource_id: resource.id,
      resource_key: resourceKey,
      status: 'active',
      object_type: objectType,
      external_id_path: externalIdPath,
      display_path: trimOptional(input.display_path),
      date_filter_path: trimOptional(input.date_filter_path),
      config_json: jsonb({}),
      activated_by: actorId,
    }

    let activationId = existing?.id
    if (existing) {
      await (this.db as any)
        .updateTable('uconnector_resource_activation')
        .set(values)
        .where('tenant_id', '=', tenantId)
        .where('id', '=', existing.id)
        .execute()
    } else {
      const row = await (this.db as any)
        .insertInto('uconnector_resource_activation')
        .values(values)
        .returningAll()
        .executeTakeFirstOrThrow()
      activationId = row.id
    }

    await this.replaceOperationBindings(tenantId, activationId, operationBindings)
    await this.replaceFieldMaps(
      tenantId,
      activationId,
      input.field_maps ?? [
        {
          field_key: 'external_id',
          external_path: externalIdPath,
          display_name: 'External ID',
          value_type: 'string',
          direction: 'read',
        },
        ...(input.display_path
          ? [
              {
                field_key: 'display_name',
                external_path: input.display_path,
                display_name: 'Display name',
                value_type: 'string' as const,
                direction: 'read' as const,
              },
            ]
          : []),
      ]
    )
    await this.upsertSyncProfile(tenantId, actorId, activationId, input.sync_profile ?? {})

    return this.getActivationBundle(tenantId, activationId)
  }

  async syncResource(
    tenantId: string,
    actorId: string | null,
    connectionId: string,
    resourceKey: string,
    input: SyncResourceInput
  ): Promise<{ run: UconnectorSyncRun; records: UconnectorRecord[] }> {
    input.signal?.throwIfAborted()
    const connection = await this.getConnectionRow(tenantId, connectionId)
    assertConnectorReadEnabled(connection)
    this.assertConnectionUsable(connection)
    if (connection.mcp_url) throw new Error('Resource synchronization is unavailable for MCP.')
    const readFence = verificationFenceForRow(connection)
    const pinned = Boolean(connection.canonical_definition_revision_id)
    if (!input.context || !input.authorizeUse || input.context.tenant_id !== tenantId) {
      throw new Error('CONNECTOR_ACTOR_CONTEXT_REQUIRED: Synchronization requires current server-owned source authorization.')
    }
    const context = input.context
    const authorizeUse = input.authorizeUse
    const authorizeSource = async () => {
      assertConnectorReadEnabled(await this.getConnectionRow(tenantId, connectionId))
      const handle = { kind: 'legacy_uconnector' as const, id: connectionId }
      const account = await this.connections.resolveHandle({ context, handle, use: 'read' })
      await authorizeUse({ context, handle, use: 'read', account })
    }
    await authorizeSource()
    const activation = await this.getActivationRow(tenantId, connectionId, resourceKey, true)
    const profile = await this.getSyncProfileRow(tenantId, activation.id)
    if (activation.status === 'paused' || profile?.status === 'paused') {
      throw new Error('Resource activation or sync profile is paused')
    }
    const listBinding = await this.getOperationBinding(tenantId, activation.id, 'list')
    if (!listBinding.enabled || String(listBinding.method).toUpperCase() !== 'GET') {
      throw new Error('Synchronization requires an enabled read-only list operation.')
    }
    const maxPages = Math.min(Math.max(input.max_pages ?? profile?.max_pages ?? 1, 1), MAX_SYNC_PAGES)
    const pageSize = Math.min(Math.max(input.page_size ?? profile?.page_size ?? 50, 1), 500)
    const config = readConfigObject(profile?.config_json)
    const paginationMode = syncPaginationMode(profile)
    const windowStart = normalizeDateInput(input.window_start)
    const windowEnd = normalizeDateInput(input.window_end)
    const identity = (row: any, currentActivation: any, currentProfile: any, currentBinding: any) => hashPayload({
      connection_id: row.id,
      canonical_account_id: row.canonical_account_id ?? null,
      definition_id: row.canonical_definition_revision_id ?? null,
      definition_hash: row.canonical_definition_hash ?? null,
      config_revision: row.canonical_config_revision ?? null,
      credential_revision: Number(row.credential_revision ?? 0),
      credential_id: row.credential_api_key_id ?? null,
      auth_fingerprint: row.auth_config_fingerprint ?? null,
      activation: { id: currentActivation.id, updated_at: toIso(currentActivation.updated_at) },
      profile: currentProfile ?? null,
      binding: currentBinding,
      page_size: pageSize,
      window_start: toIso(windowStart),
      window_end: toIso(windowEnd),
      actor_id: actorId,
    })
    const sourceIdentity = identity(connection, activation, profile, listBinding)
    const initialCheckpoint = {
      schema: 'sara.connector.sync-checkpoint.v1',
      source_identity: sourceIdentity,
      next_page_index: 0,
      cursor: stringConfig(config.cursor_start),
      next_path: null as string | null,
      terminal: false,
      resumable: true,
    }
    // Serialize admission on the existing activation. A crashed running request must be
    // explicitly cancelled before it can be resumed; age alone never grants a second writer.
    const syncRun = await this.db.transaction().execute(async (trx) => {
      await (trx as any).selectFrom('uconnector_resource_activation').select('id')
        .where('tenant_id', '=', tenantId).where('id', '=', activation.id)
        .forUpdate().executeTakeFirstOrThrow()
      const active = await (trx as any).selectFrom('uconnector_sync_run').select('id')
        .where('tenant_id', '=', tenantId).where('activation_id', '=', activation.id)
        .where('status', '=', 'running').executeTakeFirst()
      if (active) throw new Error('SYNC_ALREADY_RUNNING: Cancel or wait for the active resource synchronization.')
      let checkpoint = initialCheckpoint
      let previous: any = null
      if (input.resume_run_id) {
        previous = await (trx as any).selectFrom('uconnector_sync_run').selectAll()
          .where('tenant_id', '=', tenantId).where('id', '=', input.resume_run_id)
          .where('connection_id', '=', connectionId).where('activation_id', '=', activation.id)
          .where('resource_key', '=', resourceKey).forUpdate().executeTakeFirst()
        const saved = previous?.result_json?.checkpoint
        if (!previous || previous.status === 'running' || previous.result_json?.resumed_by_run_id ||
          saved?.schema !== initialCheckpoint.schema || saved.source_identity !== sourceIdentity ||
          saved.terminal !== false || saved.resumable !== true ||
          !Number.isSafeInteger(saved.next_page_index) || saved.next_page_index < 0 ||
          !(saved.cursor === null || typeof saved.cursor === 'string') ||
          !(saved.next_path === null || typeof saved.next_path === 'string')) {
          throw new Error('SYNC_RESUME_UNAVAILABLE: The confirmed checkpoint or its current source authority changed.')
        }
        checkpoint = saved
      }
      const run = await (trx as any).insertInto('uconnector_sync_run').values({
        tenant_id: tenantId, activation_id: activation.id, connection_id: connectionId,
        resource_key: resourceKey, status: 'running', requested_window_start: windowStart,
        requested_window_end: windowEnd, started_by: actorId,
        page_count: previous?.page_count ?? 0, record_count: previous?.record_count ?? 0,
        result_json: jsonb({
          checkpoint, coverage_mode: 'partial', completion_state: 'running',
          resumed_from_run_id: previous?.id ?? null, page_size: pageSize, max_pages: maxPages,
        }),
      }).returningAll().executeTakeFirstOrThrow()
      if (previous) await (trx as any).updateTable('uconnector_sync_run').set({
        result_json: sql`coalesce(result_json, '{}'::jsonb) || ${jsonb({ resumed_by_run_id: run.id })}`,
      }).where('tenant_id', '=', tenantId).where('id', '=', previous.id).execute()
      return run
    })
    const records: UconnectorRecord[] = []
    let checkpoint = syncRun.result_json.checkpoint as typeof initialCheckpoint
    let completionReason = 'max_pages'
    let coverageMode: 'complete' | 'partial' | 'unknown' = 'partial'
    let confirmedPages = Number(syncRun.page_count ?? 0)
    let confirmedRecords = Number(syncRun.record_count ?? 0)
    try {
      const auth = pinned ? null : await this.resolveAuth(tenantId, connection)
      for (let slicePage = 0; slicePage < maxPages; slicePage += 1) {
        input.signal?.throwIfAborted()
        await authorizeSource()
        if (await this.isSyncRunCancelled(tenantId, syncRun.id)) {
          completionReason = 'cancelled'
          break
        }
        const pageIndex = checkpoint.next_page_index
        const pageParams: Record<string, string | number | boolean | null | undefined> = {
          ...(profile?.date_start_param && windowStart ? { [profile.date_start_param]: windowStart.toISOString() } : {}),
          ...(profile?.date_end_param && windowEnd ? { [profile.date_end_param]: windowEnd.toISOString() } : {}),
          ...(profile?.page_size_param ? { [profile.page_size_param]: pageSize } : {}),
        }
        if (!pinned && paginationMode === 'page') {
          const parameter = stringConfig(config.page_param) ?? profile?.page_param
          if (!parameter) throw new Error('SYNC_PAGINATION_INVALID: Page pagination requires an explicit request parameter.')
          pageParams[parameter] = (numberConfig(config.page_start) ?? 1) + pageIndex * (numberConfig(config.page_step) ?? 1)
        } else if (!pinned && paginationMode === 'offset') {
          const parameter = stringConfig(config.offset_param) ?? profile?.page_param ?? 'start'
          pageParams[parameter] = (numberConfig(config.offset_start) ?? 0) + pageIndex * (numberConfig(config.offset_step) ?? pageSize)
        } else if (!pinned && paginationMode === 'cursor') {
          const parameter = stringConfig(config.cursor_param) ?? profile?.page_param
          if (!parameter) throw new Error('SYNC_PAGINATION_INVALID: Cursor pagination requires an explicit request parameter.')
          if (checkpoint.cursor) pageParams[parameter] = checkpoint.cursor
        }
        let items: Record<string, unknown>[]
        let next = { ...checkpoint, next_page_index: pageIndex + 1 }
        if (pinned) {
          const resource = await this.getResourceRow(tenantId, connectionId, resourceKey)
          const result = await this.executeCompiledReadOperation(tenantId, connection, resource, {
            context: input.context, operation: { method: 'GET', path: listBinding.path_template },
            query_params: pageParams, signal: input.signal,
            read_cursor: checkpoint.cursor ? { kind: 'provider_cursor', value: checkpoint.cursor } : null,
          }, { authorizeUse: input.authorizeUse!, requestedBinding: input.requestedBinding })
          items = result.records
          const pageInfo = result.response.page_info
          next.cursor = pageInfo.continuation?.value ?? null
          next.terminal = pageInfo.has_more === false
          next.resumable = pageInfo.has_more === true && next.cursor !== null
          if (next.terminal) { completionReason = 'provider_terminal_page'; coverageMode = 'complete' }
          else if (!next.resumable) { completionReason = 'pagination_unknown'; coverageMode = 'unknown' }
        } else {
          const basePath = paginationMode === 'next_url' && checkpoint.next_path
            ? checkpoint.next_path : applyPathTemplate(listBinding.path_template, {})
          const response = await this.http.fetchPath(connection.base_url,
            paginationMode === 'next_url' && checkpoint.next_path ? basePath : appendQueryParams(basePath, pageParams), {
              auth: auth!, headers: this.resolveStaticHeaders(connection), maxBytes: 2_000_000,
              signal: input.signal, logContext: { tenantId, connectionId, provider: connection.display_name },
            })
          if (!response.ok) {
            await this.recordProviderReadFailure(tenantId, connectionId, response.status, {
              resource_key: resourceKey, method: 'GET', path: listBinding.path_template,
            }, readFence ?? undefined, input.context)
            const error = new Error(`Provider sync read failed with HTTP ${response.status}.`) as Error & { code?: string; status?: number }
            error.code = response.status === 401 ? 'PROVIDER_AUTH_REJECTED' : response.status === 403 ? 'PROVIDER_PERMISSION_DENIED' : 'PROVIDER_REQUEST_FAILED'
            error.status = response.status
            throw error
          }
          await this.recordProviderReadSuccess(tenantId, connectionId, {
            resource_key: resourceKey, method: 'GET', path: listBinding.path_template, status: response.status,
          }, readFence ?? undefined, input.context)
          items = extractRecordsFromResponse(response.data, listBinding.response_root_path ?? profile?.response_root_path ?? null)
          if (paginationMode === 'none' || ((paginationMode === 'page' || paginationMode === 'offset') && items.length < pageSize)) {
            next.terminal = true; next.resumable = false
            completionReason = paginationMode === 'none' ? 'no_pagination' : 'short_page'
            coverageMode = 'complete'
          } else if (paginationMode === 'cursor' || paginationMode === 'next_url') {
            const paths = paginationMode === 'cursor'
              ? [stringConfig(config.cursor_response_path), stringConfig(config.next_cursor_path), 'next_cursor', 'nextCursor', 'pagination.next_cursor', 'pagination.nextCursor', 'additional_data.next_cursor', 'additional_data.pagination.next_cursor']
              : [stringConfig(config.next_url_path), 'next_url', 'nextUrl', 'links.next', 'pagination.next_url', 'pagination.nextUrl', 'additional_data.pagination.next_url']
            const value = paths.filter((path): path is string => Boolean(path))
              .map((path) => getValueAtPath(response.data, path)).find((candidate) => candidate !== undefined)
            next.terminal = value === null
            next.resumable = typeof value === 'string' && value.trim().length > 0
            if (paginationMode === 'cursor') next.cursor = next.resumable ? String(value) : null
            else next.next_path = next.resumable ? String(value) : null
            if (next.terminal) { completionReason = 'provider_terminal_page'; coverageMode = 'complete' }
            else if (!next.resumable) { completionReason = 'pagination_unknown'; coverageMode = 'unknown' }
          }
        }
        input.signal?.throwIfAborted()
        await authorizeSource()
        // Records, indexes, object refs and the next page are committed together. Retrying a
        // failed page cannot advance past a record which was never persisted.
        const persisted = await this.db.transaction().execute(async (trx) => {
          const currentRun = await (trx as any).selectFrom('uconnector_sync_run').selectAll()
            .where('tenant_id', '=', tenantId).where('id', '=', syncRun.id).forUpdate().executeTakeFirstOrThrow()
          if (currentRun.status === 'cancelled') return null
          if (currentRun.status !== 'running' || currentRun.result_json?.checkpoint?.next_page_index !== pageIndex) {
            throw new Error('SYNC_CHECKPOINT_CHANGED: The confirmed synchronization page changed.')
          }
          await (trx as any).selectFrom('uconnector_connection').select('id')
            .where('tenant_id', '=', tenantId).where('id', '=', connectionId).forUpdate().executeTakeFirstOrThrow()
          if (connection.canonical_account_id) {
            await (trx as any).selectFrom('integration_account').select('id')
              .where('tenant_id', '=', tenantId).where('id', '=', connection.canonical_account_id)
              .forUpdate().executeTakeFirstOrThrow()
          }
          const service = new UniversalConnectorService(trx as any, this.discovery, this.http)
          const currentConnection = await service.getConnectionRow(tenantId, connectionId)
          const currentActivation = await service.getActivationRow(tenantId, connectionId, resourceKey, true)
          const currentProfile = await service.getSyncProfileRow(tenantId, activation.id)
          const currentBinding = await service.getOperationBinding(tenantId, activation.id, 'list')
          if (identity(currentConnection, currentActivation, currentProfile, currentBinding) !== sourceIdentity ||
            currentActivation.status !== 'active' || currentProfile?.status === 'paused') {
            throw new Error('SYNC_SOURCE_CHANGED: Source configuration changed before the page was committed.')
          }
          const pageRecords: UconnectorRecord[] = []
          for (const item of items) {
            input.signal?.throwIfAborted()
            pageRecords.push(await service.upsertRecord(tenantId, activation, connection, syncRun.id, item))
          }
          await (trx as any).updateTable('uconnector_sync_run').set({
            record_count: confirmedRecords + pageRecords.length, page_count: confirmedPages + 1,
            result_json: sql`coalesce(result_json, '{}'::jsonb) || ${jsonb({
              checkpoint: next, coverage_mode: coverageMode, completion_reason: completionReason,
              completion_state: 'running', synced_records: confirmedRecords + pageRecords.length,
            })}`,
          }).where('tenant_id', '=', tenantId).where('id', '=', syncRun.id).execute()
          return pageRecords
        })
        if (!persisted) { completionReason = 'cancelled'; coverageMode = 'partial'; break }
        records.push(...persisted)
        confirmedRecords += persisted.length
        confirmedPages += 1
        checkpoint = next
        if (next.terminal || !next.resumable) break
      }
      const cancelled = completionReason === 'cancelled' || await this.isSyncRunCancelled(tenantId, syncRun.id)
      if (cancelled) coverageMode = 'partial'
      const updatedRun = await (this.db as any).updateTable('uconnector_sync_run').set({
        status: cancelled ? 'cancelled' : 'completed', completed_at: new Date(),
        result_json: sql`coalesce(result_json, '{}'::jsonb) || ${jsonb({
          coverage_mode: coverageMode, completion_reason: cancelled ? 'cancelled' : completionReason,
          completion_state: cancelled ? 'cancelled' : coverageMode === 'complete' ? 'complete' : 'partial',
          resumable: checkpoint.resumable && !checkpoint.terminal,
        })}`,
      }).where('tenant_id', '=', tenantId).where('id', '=', syncRun.id)
        .where('status', '=', 'running').returningAll().executeTakeFirst()
      return { run: mapSyncRun(updatedRun ?? await this.getSyncRunRow(tenantId, syncRun.id)), records }
    } catch (error) {
      const cancelled = Boolean(input.signal?.aborted) || await this.isSyncRunCancelled(tenantId, syncRun.id)
      await (this.db as any).updateTable('uconnector_sync_run').set({
        status: cancelled ? 'cancelled' : 'failed', completed_at: new Date(), error_json: jsonb(toJsonError(error)),
        result_json: sql`coalesce(result_json, '{}'::jsonb) || ${jsonb({
          coverage_mode: 'partial', completion_state: cancelled ? 'cancelled' : 'failed',
          completion_reason: cancelled ? 'cancelled' : 'page_failed',
          resumable: checkpoint.resumable && !checkpoint.terminal,
        })}`,
      }).where('tenant_id', '=', tenantId).where('id', '=', syncRun.id).where('status', '=', 'running').execute()
      throw error
    }
  }

  async ensureResourceFreshForToolRead(
    tenantId: string,
    actorId: string | null,
    connectionId: string,
    resourceKey: string,
    input: ToolFreshnessInput = {}
  ): Promise<UconnectorToolFreshness> {
    input.signal?.throwIfAborted()
    assertConnectorReadEnabled(await this.getConnectionRow(tenantId, connectionId))
    const reason = trimOptional(input.reason) ?? 'tool_read'
    let activation: any | null = null
    try {
      await this.getConnectionRow(tenantId, connectionId)
      activation = await this.getActivationRow(tenantId, connectionId, resourceKey, true)
    } catch (error) {
      return {
        attempted: false,
        status: 'setup_required',
        reason,
        sync_run_id: null,
        records_synced: 0,
        page_count: 0,
        coverage_before: null,
        coverage_after: null,
        warning:
          'This uConnector resource is not activated for persisted records yet, so SARA cannot verify fresh API data before answering from cache.',
        error: error instanceof Error ? error.message : String(error),
      }
    }

    const coverageBefore = await this.getActivationCoverage(tenantId, activation.id)
    const activeRun = await this.getActiveSyncRunRow(tenantId, activation.id)
    if (activeRun) {
      return {
        attempted: true,
        status: 'already_running',
        reason,
        sync_run_id: activeRun.id,
        records_synced: Number(activeRun.record_count ?? 0),
        page_count: Number(activeRun.page_count ?? 0),
        coverage_before: coverageBefore,
        coverage_after: coverageBefore,
        warning:
          'A uConnector API refresh is already running for this resource; current results may still be partial.',
      }
    }

    const profile = await this.getSyncProfileRow(tenantId, activation.id)
    if (profile?.status === 'paused') {
      return {
        attempted: false,
        status: 'skipped',
        reason,
        sync_run_id: null,
        records_synced: 0,
        page_count: 0,
        coverage_before: coverageBefore,
        coverage_after: coverageBefore,
        warning: 'The uConnector sync profile is paused; SARA used existing cached records only.',
      }
    }

    const latestCompletedRun = await this.getLatestCompletedSyncRunRow(tenantId, activation.id)
    const maxAgeMs = Math.max(0, input.max_age_ms ?? 60_000)
    const completedAt = latestCompletedRun?.completed_at
      ? new Date(latestCompletedRun.completed_at).getTime()
      : null
    if (
      !input.force &&
      completedAt !== null &&
      Number.isFinite(completedAt) &&
      Date.now() - completedAt <= maxAgeMs
    ) {
      return {
        attempted: false,
        status: 'skipped',
        reason,
        sync_run_id: latestCompletedRun.id,
        records_synced: Number(latestCompletedRun.record_count ?? 0),
        page_count: Number(latestCompletedRun.page_count ?? 0),
        coverage_before: coverageBefore,
        coverage_after: coverageBefore,
        warning: null,
      }
    }
    const incrementalWindowStart =
      profile?.date_start_param && latestCompletedRun?.completed_at
        ? new Date(new Date(latestCompletedRun.completed_at).getTime() - 60_000).toISOString()
        : null

    try {
      input.signal?.throwIfAborted()
      const connection = await this.getConnectionRow(tenantId, connectionId)
      const authorization = input.context
        ? await this.activeBrokerReadAuthorization(tenantId, connection,
            await this.getResourceRow(tenantId, connectionId, resourceKey), input.context)
        : null
      const sync = await this.syncResource(tenantId, actorId, connectionId, resourceKey, {
        context: input.context,
        authorizeUse: authorization?.authorizeUse,
        requestedBinding: authorization?.requestedBinding,
        window_start: incrementalWindowStart,
        max_pages: input.max_pages ?? profile?.max_pages ?? null,
        page_size: input.page_size ?? profile?.page_size ?? null,
        signal: input.signal,
      })
      const coverageAfter = await this.getActivationCoverage(tenantId, activation.id)
      return {
        attempted: true,
        status: 'synced',
        reason,
        sync_run_id: sync.run.id,
        records_synced: sync.records.length,
        page_count: sync.run.page_count,
        coverage_before: coverageBefore,
        coverage_after: coverageAfter,
        warning: coverageAfter.warning,
      }
    } catch (error) {
      if (input.signal?.aborted) throw error
      const coverageAfter = await this.getActivationCoverage(tenantId, activation.id)
      return {
        attempted: true,
        status: 'failed',
        reason,
        sync_run_id: null,
        records_synced: 0,
        page_count: 0,
        coverage_before: coverageBefore,
        coverage_after: coverageAfter,
        warning:
          'SARA could not refresh this uConnector resource from the provider API; existing cached records may be stale or incomplete.',
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async persistReadRecordsForTool(
    tenantId: string,
    actorId: string | null,
    connectionId: string,
    resourceKey: string,
    records: Array<Record<string, unknown>>,
    source: string
  ): Promise<{ run: UconnectorSyncRun | null; records: UconnectorRecord[] }> {
    const usableRecords = records.filter(
      (record): record is Record<string, unknown> =>
        Boolean(record) && typeof record === 'object' && !Array.isArray(record)
    )
    if (usableRecords.length === 0) return { run: null, records: [] }

    const connection = await this.getConnectionRow(tenantId, connectionId)
    assertConnectorReadEnabled(connection)
    const activation = await this.getActivationRow(tenantId, connectionId, resourceKey, false)
    if (!activation || activation.status === 'paused') return { run: null, records: [] }

    const syncRun = await (this.db as any)
      .insertInto('uconnector_sync_run')
      .values({
        tenant_id: tenantId,
        activation_id: activation.id,
        connection_id: connectionId,
        resource_key: resourceKey,
        status: 'running',
        started_by: actorId,
        result_json: jsonb({
          source,
          coverage_mode: 'partial',
        }),
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    try {
      const persisted: UconnectorRecord[] = []
      for (const record of usableRecords) {
        persisted.push(
          await this.upsertRecord(tenantId, activation, connection, syncRun.id, record)
        )
      }
      const updatedRun = await (this.db as any)
        .updateTable('uconnector_sync_run')
        .set({
          status: 'completed',
          completed_at: new Date(),
          record_count: persisted.length,
          page_count: 1,
          result_json: jsonb({
            source,
            synced_records: persisted.length,
            coverage_mode: 'partial',
            completion_reason: 'tool_live_read_persisted',
          }),
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', syncRun.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      return { run: mapSyncRun(updatedRun), records: persisted }
    } catch (error) {
      await (this.db as any)
        .updateTable('uconnector_sync_run')
        .set({
          status: 'failed',
          completed_at: new Date(),
          error_json: jsonb(toJsonError(error)),
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', syncRun.id)
        .execute()
      throw error
    }
  }

  async estimateSyncResource(
    tenantId: string,
    connectionId: string,
    resourceKey: string
  ): Promise<UconnectorSyncEstimate> {
    const activation = await this.getActivationRow(tenantId, connectionId, resourceKey, true)
    const profile = await this.getSyncProfileRow(tenantId, activation.id)
    const lastRun = await this.getLatestSyncRunRow(tenantId, activation.id)
    const countRow = await (this.db as any)
      .selectFrom('uconnector_record')
      .select((eb: any) => eb.fn.countAll<number>().as('count'))
      .where('tenant_id', '=', tenantId)
      .where('activation_id', '=', activation.id)
      .executeTakeFirst()
    const config = readConfigObject(profile?.config_json)
    const coverageMode =
      (lastRun?.result_json?.coverage_mode as
        | UconnectorSyncEstimate['coverage_mode']
        | undefined) ?? (Number(countRow?.count ?? 0) > 0 ? 'partial' : 'none')

    return {
      connection_id: connectionId,
      resource_key: resourceKey,
      activation_id: activation.id,
      cached_record_count: Number(countRow?.count ?? 0),
      last_sync_run: lastRun ? mapSyncRun(lastRun) : null,
      coverage_mode: coverageMode,
      remote_estimated_count:
        numberConfig(config.remote_estimated_count) ??
        firstNumberAtPath(lastRun?.result_json, ['remote_estimated_count']),
      remote_count_source:
        stringConfig(config.remote_count_source) ??
        stringConfig(lastRun?.result_json?.remote_count_source),
      pagination: {
        mode: syncPaginationMode(profile),
        page_size: Math.min(Math.max(profile?.page_size ?? 50, 1), 500),
        max_pages: Math.min(Math.max(profile?.max_pages ?? 1, 1), MAX_SYNC_PAGES),
      },
    }
  }

  async getSyncRun(tenantId: string, syncRunId: string): Promise<UconnectorSyncRun> {
    return mapSyncRun(await this.getSyncRunRow(tenantId, syncRunId))
  }

  async cancelSyncRun(
    tenantId: string,
    actorId: string | null,
    syncRunId: string
  ): Promise<UconnectorSyncRun> {
    await this.getSyncRunRow(tenantId, syncRunId)
    const row = await (this.db as any)
      .updateTable('uconnector_sync_run')
      .set({
        status: 'cancelled',
        completed_at: new Date(),
        error_json: null,
        result_json: sql`coalesce(result_json, '{}'::jsonb) || ${jsonb({
          cancelled_by: actorId,
          coverage_mode: 'partial',
          completion_reason: 'cancelled',
          completion_state: 'cancelled',
        })} || jsonb_build_object('resumable', coalesce(result_json->'checkpoint'->>'resumable' = 'true' AND result_json->'checkpoint'->>'terminal' = 'false', false))`,
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', syncRunId)
      .where('status', '=', 'running')
      .returningAll()
      .executeTakeFirst()

    return mapSyncRun(row ?? (await this.getSyncRunRow(tenantId, syncRunId)))
  }

  async queryRecords(
    tenantId: string,
    connectionId: string,
    resourceKey: string,
    input: UconnectorRecordQueryInput = {}
  ): Promise<UconnectorRecordQueryResult> {
    assertConnectorReadEnabled(await this.getConnectionRow(tenantId, connectionId))
    const activation = await this.getActivationRow(tenantId, connectionId, resourceKey, true)
    const filters = (input.filters ?? [])
      .map((filter) => ({
        ...filter,
        field_key: filter.field_key.trim(),
      }))
      .filter((filter) => filter.field_key)
    const sort = input.sort?.field_key?.trim()
      ? {
          field_key: input.sort.field_key.trim(),
          direction: input.sort.direction === 'asc' ? 'asc' : 'desc',
        }
      : null
    const limit = Math.min(Math.max(input.limit ?? 100, 1), 500)
    const offset = Math.max(input.offset ?? 0, 0)
    const fieldTypes = await this.getFieldTypes(tenantId, activation.id)
    let query = (this.db as any)
      .selectFrom('uconnector_record')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('activation_id', '=', activation.id)

    const term = input.search?.trim()
    if (term) {
      const normalizedTerm = term.toLowerCase()
      query = query.where((eb: any) =>
        eb.or([
          eb('external_id', 'ilike', `%${term}%`),
          eb('display_name', 'ilike', `%${term}%`),
          sql<boolean>`
            EXISTS (
              SELECT 1
              FROM public.uconnector_record_field_index idx
              WHERE idx.record_id = uconnector_record.id
                AND idx.tenant_id = ${tenantId}
                AND idx.activation_id = ${activation.id}
                AND idx.normalized_value ILIKE ${`%${normalizedTerm}%`}
            )
          `,
        ])
      )
    }

    for (const filter of filters) {
      query = query.where(
        this.buildFieldFilterSql(tenantId, activation.id, filter, fieldTypes.get(filter.field_key))
      )
    }

    if (sort) {
      query = query.orderBy(
        this.buildFieldSortSql(tenantId, activation.id, sort, fieldTypes.get(sort.field_key)),
        sort.direction
      )
    } else {
      query = query.orderBy('updated_at', 'desc')
    }

    query = query.limit(limit + 1).offset(offset)
    const rows = await query.execute()
    const pageRows = rows.slice(0, limit)
    const hasMore = rows.length > limit
    const coverage = await this.getActivationCoverage(tenantId, activation.id)
    const negativeClaimAllowed = !hasMore && coverage.mode === 'complete'
    return {
      records: pageRows.map(mapRecord),
      limit,
      offset,
      page_info: {
        returned_count: pageRows.length,
        requested_page_size: limit,
        runtime_max_page_size: 500,
        offset,
        has_more: hasMore,
        next_offset: hasMore ? offset + pageRows.length : null,
        result_scope: negativeClaimAllowed ? 'complete' : 'page',
        negative_claim_allowed: negativeClaimAllowed,
      },
      filters,
      sort,
      coverage,
    }
  }

  async listRecords(
    tenantId: string,
    connectionId: string,
    resourceKey: string,
    search?: string | null
  ): Promise<UconnectorRecord[]> {
    const result = await this.queryRecords(tenantId, connectionId, resourceKey, { search })
    return result.records
  }

  async getRecordDetail(tenantId: string, recordId: string): Promise<UconnectorRecordDetail> {
    const row = await (this.db as any)
      .selectFrom('uconnector_record')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', recordId)
      .executeTakeFirst()

    if (!row) {
      throw new Error('Record not found')
    }

    assertConnectorReadEnabled(await this.getConnectionRow(tenantId, row.connection_id))

    const fieldRows = await (this.db as any)
      .selectFrom('uconnector_record_field_index')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('record_id', '=', recordId)
      .orderBy('field_key', 'asc')
      .execute()

    return {
      record: mapRecord(row),
      field_index: fieldRows.map(mapFieldIndex),
    }
  }

  async listWriteRequests(
    tenantId: string,
    connectionId: string,
    resourceKey: string
  ): Promise<UconnectorWriteRequest[]> {
    const activation = await this.getActivationRow(tenantId, connectionId, resourceKey, true)
    const rows = await (this.db as any)
      .selectFrom('uconnector_write_request')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('activation_id', '=', activation.id)
      .orderBy('created_at', 'desc')
      .execute()
    return rows.map(mapWriteRequest)
  }

  async proposeWritePayload(
    tenantId: string,
    connectionId: string,
    resourceKey: string,
    input: UconnectorWriteProposalInput
  ): Promise<UconnectorWriteProposal> {
    if (!isWriteOperationRole(input.operation_role)) {
      throw new Error('Unsupported write proposal operation role')
    }

    const intent = typeof input.intent === 'string' ? input.intent.trim() : ''
    if (!intent) {
      throw new Error('Intent is required for a write payload proposal')
    }

    const activation = await this.getActivationRow(tenantId, connectionId, resourceKey, true)
    const bundle = await this.getActivationBundle(tenantId, activation.id)
    const binding =
      bundle.operation_bindings.find(
        (item) => item.operation_role === input.operation_role && item.enabled
      ) ?? null
    const connection = await this.getConnectionRow(tenantId, connectionId)
    this.assertConnectionWriteAuthorized(connection)
    if (binding) await this.assertOperationWriteAuthorized(tenantId, connectionId, resourceKey, binding)
    const record = input.record_id
      ? await this.getRecordRow(tenantId, activation.id, input.record_id)
      : null
    const targetExternalId = trimOptional(input.target_external_id) ?? record?.external_id ?? null
    const knownFields = ensureKnownFieldsObject(input.known_fields)
    const writeFieldMaps = bundle.field_maps.filter(
      (field) => field.direction === 'write' || field.direction === 'both'
    )

    const missingFields: UconnectorWriteProposalMissingField[] = []
    if (!binding) {
      missingFields.push({
        field_key: 'operation_binding',
        external_path: null,
        required: true,
        reason: `Operation binding "${input.operation_role}" is not configured for this activated resource.`,
      })
    } else if (!operationBindingIsCompatible(input.operation_role, binding.method)) {
      missingFields.push({
        field_key: 'operation_binding',
        external_path: binding.path_template,
        required: true,
        reason: `Operation binding "${input.operation_role}" is incompatible with ${binding.method}.`,
      })
    } else if (
      input.operation_role === 'delete' &&
      !operationPathUsesExactTarget(binding.path_template)
    ) {
      missingFields.push({
        field_key: 'operation_binding',
        external_path: binding.path_template,
        required: true,
        reason: 'Delete operation binding requires an exact target path parameter.',
      })
    }

    const requiresMappedPayload = input.operation_role !== 'delete'
    if (requiresMappedPayload && bundle.field_maps.length === 0) {
      missingFields.push({
        field_key: 'field_maps',
        external_path: null,
        required: true,
        reason: 'No field maps are configured for this activated resource.',
      })
    } else if (requiresMappedPayload && writeFieldMaps.length === 0) {
      missingFields.push({
        field_key: 'field_maps',
        external_path: null,
        required: true,
        reason: 'No write-capable field maps are configured for this activated resource.',
      })
    }

    if (input.operation_role !== 'create' && !targetExternalId) {
      missingFields.push({
        field_key: 'target_external_id',
        external_path: activation.external_id_path,
        required: true,
        reason:
          'A target external id or source record is required before this write can be previewed.',
      })
    }

    const payload: Record<string, any> = {}
    const evidence: UconnectorWriteProposalFieldEvidence[] = []
    for (const field of requiresMappedPayload ? writeFieldMaps : []) {
      const knownValue = readKnownFieldValue(knownFields, field)
      const recordValue =
        knownValue === null && record
          ? getValueAtPath(record.payload_json, field.external_path)
          : undefined
      const hasRecordValue = typeof recordValue !== 'undefined'
      const value = knownValue ? knownValue.value : recordValue

      if (knownValue || hasRecordValue) {
        setValueAtPath(payload, field.external_path, value)
        evidence.push({
          field_key: field.field_key,
          external_path: field.external_path,
          display_name: field.display_name,
          value_type: field.value_type,
          direction: field.direction,
          required_for_write: field.required_for_write,
          source: knownValue ? 'known_fields' : 'record',
          source_path: knownValue?.source_path ?? `record.payload_json.${field.external_path}`,
        })
        continue
      }

      evidence.push({
        field_key: field.field_key,
        external_path: field.external_path,
        display_name: field.display_name,
        value_type: field.value_type,
        direction: field.direction,
        required_for_write: field.required_for_write,
        source: 'missing',
        source_path: null,
      })
      if (field.required_for_write) {
        missingFields.push({
          field_key: field.field_key,
          external_path: field.external_path,
          required: true,
          reason: `Required write field "${field.field_key}" is missing from known_fields and source record payload.`,
        })
      }
    }

    if (requiresMappedPayload && writeFieldMaps.length > 0 && Object.keys(payload).length === 0) {
      missingFields.push({
        field_key: 'payload_json',
        external_path: null,
        required: true,
        reason:
          'No mapped payload fields could be populated from known_fields or source record payload.',
      })
    }

    const canPreview =
      Boolean(binding) &&
      operationBindingIsCompatible(input.operation_role, binding?.method ?? '') &&
      (input.operation_role !== 'delete' ||
        operationPathUsesExactTarget(binding?.path_template ?? '')) &&
      (!requiresMappedPayload || writeFieldMaps.length > 0) &&
      missingFields.length === 0

    return {
      proposal_only: true,
      operation_role: input.operation_role,
      payload_json: payload,
      missing_fields: missingFields,
      field_map_evidence: evidence,
      risk: buildWriteProposalRisk(input.operation_role, missingFields),
      can_preview: canPreview,
      target_external_id: targetExternalId,
      binding: binding
        ? {
            method: binding.method,
            path_template: binding.path_template,
          }
        : null,
      explanation:
        'This is a deterministic payload proposal only. It does not create a write request, approve a request, execute a request, or call the external provider.',
    }
  }

  async previewWriteRequest(
    tenantId: string,
    connectionId: string,
    resourceKey: string,
    input: WritePreviewInput
  ): Promise<Record<string, any>> {
    const connection = await this.getConnectionRow(tenantId, connectionId)
    this.assertConnectionUsable(connection)
    this.assertConnectionWriteAuthorized(connection)
    const activation = await this.getActivationRow(tenantId, connectionId, resourceKey, true)
    const binding = await this.getOperationBinding(tenantId, activation.id, input.operation_role)
    if (!operationBindingIsCompatible(input.operation_role, binding.method)) {
      throw new Error('Write operation binding is incompatible with its semantic role')
    }
    if (input.operation_role === 'delete' && !operationPathUsesExactTarget(binding.path_template)) {
      throw new Error('Delete operation binding requires an exact target path parameter')
    }

    const payload = ensurePayloadObject(input.payload_json)
    const record = input.record_id
      ? await this.getRecordRow(tenantId, activation.id, input.record_id)
      : null
    const targetExternalId = trimOptional(input.target_external_id) ?? record?.external_id ?? null
    const diff =
      input.operation_role === 'delete'
        ? { mode: 'delete', before: record?.payload_json ?? null, after: null, changed_fields: [] }
        : buildPayloadDiff(record?.payload_json ?? null, payload)

    return {
      preview_only: true,
      operation_role: input.operation_role,
      binding: {
        method: binding.method,
        path_template: binding.path_template,
      },
      target_external_id: targetExternalId,
      payload_json: payload,
      diff_json: diff,
      requires_target_external_id: input.operation_role !== 'create',
      valid: input.operation_role === 'create' || Boolean(targetExternalId),
    }
  }

  /** Captures the exact remote preimage through authorized GET; never sends a provider mutation. */
  async prepareConnectorDealStatusUpdate(input: {
    context: ConnectorContext
    connectionId: string
    legacyConnectionId: string
    sessionId: string
    externalId: string
    status: 'open' | 'won' | 'lost'
  }): Promise<{
    preview: { summary: string; warnings: string[] }
    binding: ToolBrokerConnectorBindingMechanics & { preimage: NonNullable<ToolBrokerConnectorBindingMechanics['preimage']> }
  }> {
    const handle = { kind: 'legacy_uconnector' as const, id: input.legacyConnectionId }
    const account = await this.connections.resolveHandle({ context: input.context, handle, use: 'prepare_write' })
    if (account.id !== input.connectionId || account.connector_key !== 'pipedrive') {
      throw new Error('CONNECTOR_WRITE_TARGET_INVALID: The exact pinned Pipedrive account is required.')
    }
    const { createConnectorSourceAuthorizer } = await import('../../connectors/ConnectorSourceAuthorization')
    const run = await readConnectorProposingRun(agentSessionScope(input.context.tenant_id, this.db as Kysely<Database>), input.context.server_run_lineage_id, input.sessionId)
    if (!run) throw new Error('CONNECTOR_ACCESS_DENIED: The exact proposing session is required.')
    const authorizeUse = createConnectorSourceAuthorizer({ db: this.db as any, context: input.context,
      runtime: { sessionId: input.sessionId, chatTurnId: run.chat_turn_id } })
    await authorizeUse({
      context: input.context, handle, use: 'prepare_write', account,
    })
    const connection = await this.getConnectionRow(input.context.tenant_id, input.legacyConnectionId)
    this.assertConnectionUsable(connection)
    this.assertConnectionWriteAuthorized(connection)
    const published = await this.publishedDefinitionForRow(input.context.tenant_id, connection)
    if (!published || account.connector_definition_revision_id !== published.revision.id) {
      throw new Error('CONNECTOR_DEFINITION_UNAVAILABLE: An exact published pin is required.')
    }
    const { CapabilityGraphService } = await import('../../toolbroker/capabilities/CapabilityGraphService')
    const graph = new CapabilityGraphService(this.db, this)
    const compiled = await compilePublishedConnectorDealUpdate(published.revision, {
      resolve: (binding) => graph.resolveConnectorDefinitionBinding({
        tenantId: input.context.tenant_id, legacyConnectionId: connection.id,
        connectorKey: account.connector_key!, binding,
      }),
    })
    const authority = compiled.write_operations['deal.update']?.bindings[0]
    if (!authority) throw new Error('CONNECTOR_WRITE_BINDING_UNAVAILABLE: Deal status authority is unavailable.')
    const mechanics = toolBrokerConnectorBindingMechanicsSchema.parse({
      kind: 'connector_binding', connection_id: account.id, legacy_connection_id: connection.id,
      capability: { id: 'crm.deal.update', version: '1.0.0' },
      definition: { id: published.revision.id, hash: published.revision.content_hash },
      adapter: { id: authority.adapter_id, version: authority.adapter_version, manifest_hash: authority.adapter_manifest_hash },
      operation_key: 'deal.update',
      external_target: { resource_key: 'deal', external_id: input.externalId },
      config_revision: account.config_revision,
      credential_revision: Number(connection.credential_revision),
      auth_verified_revision: Number(connection.auth_verified_revision),
      auth_config_fingerprint: connection.auth_config_fingerprint,
      write_authorization_revision: Number(connection.write_authorization_revision ?? 0),
      parameters: { status: input.status },
    })
    const adapter = this.connectorDealWriteAdapter({
      tenantId: input.context.tenant_id, context: input.context, mechanics, authorizeUse, use: 'read',
    })
    const { kind: _kind, ...binding } = mechanics
    const preimage = await adapter.readDealStatusPreimage({ context: input.context, binding })
    return {
      preview: { summary: `Set deal ${mechanics.external_target.external_id} status from ${preimage.values.status} to ${mechanics.parameters.status}.`, warnings: [] },
      binding: { ...mechanics, preimage },
    }
  }

  /** Rechecks the stored source as the exact requesting human before creating confirmation. */
  async assertConnectorDealWritePreimage(input: {
    tenantId: string
    bundle: StoredToolBrokerWriteBundle
    actorId: string
  }): Promise<void> {
    const { mechanics, proposal } = input.bundle
    if (mechanics.kind !== 'connector_binding') return
    if (!mechanics.preimage) {
      throw new ToolBrokerWriteError('WRITE_PREIMAGE_REQUIRED', 'Create a new proposal with a captured remote state.')
    }
    if (proposal.tenant_id !== input.tenantId || proposal.origin.requested_by_user_id !== input.actorId) {
      throw new ToolBrokerWriteError('WRITE_REVALIDATION_FAILED', 'The requesting human does not own this proposal.')
    }
    const { context, authorizeUse } = await this.connectorDealWriteHumanAuthorization({
      tenantId: input.tenantId, actorId: input.actorId, origin: proposal.origin,
      createdBy: proposal.created_by, traceId: proposal.id, mechanics, use: 'read',
    })
    const adapter = this.connectorDealWriteAdapter({
      tenantId: input.tenantId, context, mechanics, authorizeUse, use: 'read',
    })
    const { kind: _kind, ...binding } = mechanics
    const current = await adapter.readDealStatusPreimage({ context, binding })
    if (current.remote_hash !== mechanics.preimage.remote_hash ||
        current.values.status !== mechanics.preimage.values.status) {
      throw new ToolBrokerWriteError('WRITE_REVALIDATION_FAILED', 'The remote deal changed after proposal preparation.', {
        issues: [{ code: 'TARGET_RECORD_CHANGED', field: 'target_record', message: 'The remote deal no longer matches the captured preimage.' }],
      })
    }
  }

  /** One current human/source policy for confirmation reads and confirmed dispatch. */
  private async connectorDealWriteHumanAuthorization(input: {
    tenantId: string
    actorId: string
    origin: ToolBrokerWriteProposalArtifact['origin']
    createdBy: ToolBrokerWriteProposalArtifact['created_by']
    traceId: string
    mechanics: ToolBrokerConnectorBindingMechanics
    use: 'read' | 'execute_write'
  }): Promise<{ context: ConnectorContext; authorizeUse: (use: AuthorizedCredentialUse) => Promise<void> }> {
    const { tenantId, actorId, origin, createdBy, mechanics } = input
    const dbContext = getDatabaseTenantContext()
    if (origin.source !== 'chat' || createdBy.type !== 'agent' ||
        origin.requested_by_user_id !== actorId || !origin.active_hat_id ||
        dbContext?.tenantId !== tenantId || dbContext.userId !== actorId) {
      throw new Error('CONNECTOR_ACCESS_DENIED: The exact requesting human is required.')
    }
    // The originating run may have completed. The current thread audience and Hat must still
    // authorize the same human, source message, session and proposing agent.
    const lineage = await readConnectorHumanRunAuthorization(agentSessionScope(tenantId, this.db as Kysely<Database>), actorId, origin, createdBy.id)
    if (!lineage.rows[0]) throw new Error('CONNECTOR_ACCESS_DENIED: Source lineage or thread audience changed.')
    const context: ConnectorContext = {
      tenant_id: tenantId,
      principal: { kind: 'human', id: actorId, on_behalf_of_user_id: null },
      hat_id: origin.active_hat_id, trace_id: input.traceId, server_run_lineage_id: null,
    }
    const handle = { kind: 'legacy_uconnector' as const, id: mechanics.legacy_connection_id }
    const authorizeUse = async (use: AuthorizedCredentialUse) => {
      const current = getDatabaseTenantContext()
      if (use.use !== input.use || use.context.tenant_id !== tenantId ||
          use.context.principal.kind !== 'human' || use.context.principal.id !== context.principal.id ||
          use.context.principal.on_behalf_of_user_id !== null || use.context.hat_id !== context.hat_id ||
          use.context.trace_id !== context.trace_id || use.context.server_run_lineage_id !== null ||
          current?.tenantId !== tenantId || current.userId !== context.principal.id ||
          use.handle.kind !== handle.kind || use.handle.id !== handle.id ||
          use.account.id !== mechanics.connection_id || use.account.provider !== null ||
          use.account.connector_key !== 'pipedrive' || use.account.status !== 'active' ||
          use.account.connector_definition_revision_id !== mechanics.definition.id ||
          use.account.config_revision !== mechanics.config_revision) {
        throw new Error('CONNECTOR_ACCESS_DENIED: Source authority changed.')
      }
      if (use.account.scope_type === 'user') {
        if (use.account.user_id !== context.principal.id) throw new Error('CONNECTOR_ACCESS_DENIED: Personal owner changed.')
      } else if (use.account.scope_type === 'tenant' && use.account.user_id === null) {
        const assignment = await (this.db as any).selectFrom('uconnector_hat_assignment')
          .select('id').where('tenant_id', '=', tenantId)
          .where('connection_id', '=', handle.id).where('hat_id', '=', context.hat_id).forShare().executeTakeFirst()
        if (!assignment) throw new Error('CONNECTOR_ACCESS_DENIED: Current source Hat assignment is required.')
      } else throw new Error('CONNECTOR_ACCESS_DENIED: Source owner is invalid.')
    }
    return { context, authorizeUse }
  }

  /** Reuses the exact compiler and credential authorization owner for preimage GET and PATCH. */
  private connectorDealWriteAdapter(input: {
    tenantId: string
    context: ConnectorContext
    mechanics: ToolBrokerConnectorBindingMechanics
    authorizeUse: (use: AuthorizedCredentialUse) => Promise<void>
    use: 'read' | 'execute_write'
  }): GenericHttpAdapter {
    const { tenantId, context, mechanics, authorizeUse } = input
    const handle = { kind: 'legacy_uconnector' as const, id: mechanics.legacy_connection_id }
    const { kind: _kind, ...persistedBinding } = mechanics
    return new GenericHttpAdapter(
      new CanonicalConnectorReadResolver({ db: this.db, connections: this.connections, authorizeUse }),
      this.http,
      { resolveDealUpdate: async (requested) => {
        if (hashToolBrokerWriteValue(requested.binding) !== hashToolBrokerWriteValue(persistedBinding) ||
            hashToolBrokerWriteValue(requested.context) !== hashToolBrokerWriteValue(context)) {
          throw new Error('CONNECTOR_WRITE_BINDING_INVALID: Persisted mechanics changed.')
        }
        const connection = await this.getConnectionRow(tenantId, handle.id)
        this.assertConnectionUsable(connection)
        this.assertConnectionWriteAuthorized(connection)
        const published = await this.publishedDefinitionForRow(tenantId, connection)
        if (!published || published.revision.id !== mechanics.definition.id ||
            published.revision.content_hash !== mechanics.definition.hash ||
            connection.canonical_account_id !== mechanics.connection_id ||
            Number(connection.credential_revision) !== mechanics.credential_revision ||
            Number(connection.auth_verified_revision) !== mechanics.auth_verified_revision ||
            connection.auth_config_fingerprint !== mechanics.auth_config_fingerprint ||
            connection.auth_verified_config_fingerprint !== mechanics.auth_config_fingerprint ||
            Number(connection.write_authorization_revision ?? 0) !== mechanics.write_authorization_revision) {
          throw new Error('CONNECTOR_WRITE_BINDING_STALE: The source revisions changed.')
        }
        const { CapabilityGraphService } = await import('../../toolbroker/capabilities/CapabilityGraphService')
        const graph = new CapabilityGraphService(this.db, this)
        const compiledDefinition = await compilePublishedConnectorDealUpdate(published.revision, {
          resolve: (binding) => graph.resolveConnectorDefinitionBinding({
            tenantId, legacyConnectionId: handle.id, connectorKey: 'pipedrive', binding,
          }),
        })
        const resolved = await new ConnectorCredentialResolver({
          db: this.db, connections: this.connections, authorizeUse,
        }).resolve({ context, handle, use: input.use })
        if (resolved.credential.kind !== 'http' || resolved.credential.credentialRevision !== mechanics.credential_revision) {
          throw new Error('CONNECTOR_WRITE_CREDENTIAL_STALE: The exact HTTP credential is required.')
        }
        if (input.use === 'execute_write' && !isToolBrokerControlledWriteEnabled()) {
          throw new ToolBrokerWriteError('WRITE_EXECUTION_DISABLED', 'Controlled writes are disabled before provider dispatch.')
        }
        return {
          connection: { id: resolved.account.id, tenantId, connectorKey: 'pipedrive',
            definitionRevisionId: published.revision.id, baseOrigin: new URL(connection.base_url).origin,
            configRevision: resolved.account.config_revision, credentialRevision: resolved.credential.credentialRevision },
          legacyConnectionId: handle.id, compiledDefinition, persistedBinding,
          authVerifiedRevision: Number(connection.auth_verified_revision),
          authConfigFingerprint: connection.auth_config_fingerprint,
          writeAuthorizationRevision: Number(connection.write_authorization_revision ?? 0),
          auth: resolved.credential.auth,
        }
      } }
    )
  }

  /** Runs inside the existing confirmed-command dispatch fence, never as a separate executor. */
  private async dispatchConnectorDealStatusUpdate(
    tenantId: string,
    artifact: any,
    claim: ToolBrokerWriteDispatchClaim,
    mechanics: ToolBrokerConnectorBindingMechanics
  ): Promise<ToolBrokerGovernedWriteResult> {
    const origin = artifact.origin_json
    const dbContext = getDatabaseTenantContext()
    if (
      claim.mechanics_kind !== 'connector_binding' ||
      claim.mechanics_hash !== hashToolBrokerWriteValue(mechanics) ||
      artifact.connection_id !== mechanics.legacy_connection_id ||
      artifact.confirmed_by_type !== 'human' || !artifact.confirmed_at ||
      artifact.confirmed_by_id !== origin?.requested_by_user_id ||
      dbContext?.tenantId !== tenantId || dbContext.userId !== artifact.confirmed_by_id ||
      !origin?.active_hat_id
    ) {
      throw new Error('CONNECTOR_WRITE_AUTHORITY_INVALID: Exact persisted human confirmation is required.')
    }
    const { context, authorizeUse } = await this.connectorDealWriteHumanAuthorization({
      tenantId, actorId: artifact.confirmed_by_id, origin,
      createdBy: { type: artifact.created_by_type, id: artifact.created_by_id },
      traceId: claim.claim_id, mechanics, use: 'execute_write',
    })
    const { kind: _kind, ...persistedBinding } = mechanics
    const adapter = this.connectorDealWriteAdapter({
      tenantId, context, mechanics, authorizeUse, use: 'execute_write',
    })
    try {
      const result = await adapter.executeDealStatusUpdate({ context, binding: persistedBinding })
      return {
        outcome: result.ok ? 'succeeded' : 'failed', external_ref: mechanics.external_target.external_id,
        safe_result: { operation_key: result.operation_key, status: result.status,
          definition_id: result.definition_id, definition_hash: result.definition_hash, observed_at: result.observed_at },
        safe_error: result.ok ? null : { code: 'PROVIDER_REQUEST_FAILED', message: `Provider returned HTTP ${result.status}.` },
      }
    } catch (error) {
      if ((error as { code?: string }).code !== 'CONNECTOR_WRITE_OUTCOME_AMBIGUOUS') throw error
      return { outcome: 'ambiguous', external_ref: mechanics.external_target.external_id, safe_result: {},
        safe_error: { code: 'CONNECTOR_WRITE_OUTCOME_AMBIGUOUS', message: 'The provider outcome is unknown. Inspect the exact deal before any new proposal.' } }
    }
  }

  async resolveGovernedWriteMechanics(
    tenantId: string,
    connectionId: string,
    resourceKey: string,
    input: WritePreviewInput
  ): Promise<ToolBrokerUconnectorWriteMechanics> {
    const connection = await this.getConnectionRow(tenantId, connectionId)
    this.assertConnectionUsable(connection)
    this.assertConnectionWriteAuthorized(connection)
    const activation = await this.getActivationRow(tenantId, connectionId, resourceKey, true)
    if (activation.status !== 'active') {
      throw new Error('Resource activation is not active for controlled writes')
    }
    const binding = await this.getOperationBinding(tenantId, activation.id, input.operation_role)
    if (!binding.enabled || !operationBindingIsCompatible(input.operation_role, binding.method)) {
      throw new Error('Controlled write binding is missing, disabled, or read-only')
    }
    if (input.operation_role === 'delete' && !operationPathUsesExactTarget(binding.path_template)) {
      throw new Error('Delete operation binding requires an exact target path parameter')
    }
    const record = input.record_id
      ? await this.getRecordRow(tenantId, activation.id, input.record_id)
      : null
    const targetExternalId = trimOptional(input.target_external_id) ?? record?.external_id ?? null
    if (input.operation_role !== 'create' && !targetExternalId) {
      throw new Error('Target external id is required for this controlled write')
    }

    return toolBrokerUconnectorWriteMechanicsSchema.parse({
      kind: 'uconnector',
      connection_id: connectionId,
      activation_id: activation.id,
      operation_binding_id: binding.id,
      operation_role: input.operation_role,
      credential_revision: Number(connection.credential_revision ?? 0),
      write_authorization_revision: Number(connection.write_authorization_revision ?? 0),
      auth_config_fingerprint: connection.auth_config_fingerprint ?? null,
      activation_updated_at: new Date(activation.updated_at).toISOString(),
      binding_updated_at: new Date(binding.updated_at).toISOString(),
      operation_effect: await this.assertOperationWriteAuthorized(tenantId, connectionId, resourceKey, binding),
      target_record_id: record?.id ?? null,
      target_record_payload_hash: record?.payload_hash ?? null,
      target_external_id: targetExternalId,
      provider_payload:
        input.operation_role === 'delete' ? {} : ensurePayloadObject(input.payload_json),
    })
  }

  async createWriteRequest(
    tenantId: string,
    actorId: string | null,
    connectionId: string,
    resourceKey: string,
    input: WriteRequestInput
  ): Promise<UconnectorWriteRequest> {
    if (input.operation_role === 'delete') {
      throw new Error(
        'DIRECT_UCONNECTOR_DELETE_DISABLED: Delete requires a Tool Broker proposal and CoreEngine-controlled execution.'
      )
    }
    const connection = await this.getConnectionRow(tenantId, connectionId)
    this.assertConnectionUsable(connection)
    this.assertConnectionWriteAuthorized(connection)
    const activation = await this.getActivationRow(tenantId, connectionId, resourceKey, true)
    const binding = await this.getOperationBinding(tenantId, activation.id, input.operation_role)
    if (binding.method === 'GET') {
      throw new Error('Write operation cannot use GET')
    }

    const payload = ensurePayloadObject(input.payload_json)
    const record = input.record_id
      ? await this.getRecordRow(tenantId, activation.id, input.record_id)
      : null
    const targetExternalId = trimOptional(input.target_external_id) ?? record?.external_id ?? null
    if (
      (input.operation_role === 'update' || input.operation_role === 'comment') &&
      !targetExternalId
    ) {
      throw new Error('Target external id is required for this write operation')
    }

    const diff = buildPayloadDiff(record?.payload_json ?? null, payload)
    const row = await (this.db as any)
      .insertInto('uconnector_write_request')
      .values({
        tenant_id: tenantId,
        connection_id: connectionId,
        activation_id: activation.id,
        record_id: record?.id ?? null,
        operation_role: input.operation_role,
        status: 'previewed',
        target_external_id: targetExternalId,
        idempotency_key: trimOptional(input.idempotency_key) ?? randomUUID(),
        payload_json: jsonb(payload),
        diff_json: jsonb(diff),
        created_by: actorId,
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    return mapWriteRequest(row)
  }

  async cancelWriteRequest(
    tenantId: string,
    actorId: string | null,
    writeRequestId: string
  ): Promise<UconnectorWriteRequest> {
    const existing = await this.getWriteRequestRow(tenantId, writeRequestId)
    if (!['draft', 'previewed', 'approved', 'failed'].includes(existing.status)) {
      throw new Error('Only pending or failed write requests can be cancelled')
    }

    const row = await (this.db as any)
      .updateTable('uconnector_write_request')
      .set({
        status: 'cancelled',
        error_json: jsonb({
          cancelled_by: actorId,
          cancelled_at: new Date().toISOString(),
        }),
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', writeRequestId)
      .returningAll()
      .executeTakeFirstOrThrow()

    return mapWriteRequest(row)
  }

  async approveWriteRequest(
    tenantId: string,
    actorId: string | null,
    writeRequestId: string
  ): Promise<UconnectorWriteRequest> {
    const existing = await this.getWriteRequestRow(tenantId, writeRequestId)
    if (!['previewed', 'draft'].includes(existing.status)) {
      throw new Error('Only draft or previewed write requests can be approved')
    }
    const row = await (this.db as any)
      .updateTable('uconnector_write_request')
      .set({
        status: 'approved',
        approved_by: actorId,
        approved_at: new Date(),
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', writeRequestId)
      .returningAll()
      .executeTakeFirstOrThrow()
    return mapWriteRequest(row)
  }

  async executeWriteRequest(
    _tenantId: string,
    _writeRequestId: string
  ): Promise<UconnectorWriteRequest> {
    throw new Error(
      'DIRECT_UCONNECTOR_WRITE_DISABLED: External mutations require an expiring Tool Broker proposal and CoreEngine-controlled execution.'
    )
  }

  /**
   * Executes only an already claimed CoreEngine command. Payload, target and
   * provider binding are loaded from immutable server-side artifacts; callers
   * cannot supply raw operations or provider payloads at dispatch time.
   */
  async executeGovernedWriteCommand(
    tenantId: string,
    commandId: string,
    actionLogId: string,
    options: { proposalId: string; expectedDecisionId: string | null }
  ): Promise<ToolBrokerGovernedWriteResult> {
    const fence = new ToolBrokerWriteDispatchFence(
      new KyselyToolBrokerWriteDispatchFenceStore(this.db)
    )
    return fence.dispatch({
      tenantId,
      proposalId: options.proposalId,
      commandId,
      actionLogId,
      expectedDecisionId: options.expectedDecisionId,
      operation: (_bundle, claim, dispatchDb) =>
        new UniversalConnectorService(
          dispatchDb,
          this.discovery,
          this.http
        ).dispatchGovernedWriteCommand(tenantId, commandId, actionLogId, claim),
    })
  }

  private async dispatchGovernedWriteCommand(
    tenantId: string,
    commandId: string,
    actionLogId: string,
    dispatchClaim: ToolBrokerWriteDispatchClaim
  ): Promise<ToolBrokerGovernedWriteResult> {
    const artifact = await (this.db as any)
      .selectFrom('tool_broker_write_command as command')
      .innerJoin('tool_broker_write_proposal as proposal', 'proposal.id', 'command.proposal_id')
      .innerJoin('tool_broker_write_audit as audit', 'audit.command_id', 'command.id')
      .select([
        'command.id as command_id',
        'command.status as command_status',
        'command.action_log_id',
        'command.result_json as command_result',
        'proposal.id as proposal_id',
        'proposal.status as proposal_status',
        'proposal.connection_id',
        'proposal.capability_graph_snapshot_id',
        'proposal.capability_graph_hash',
        'proposal.mechanics_json',
        'proposal.origin_json',
        'proposal.created_by_type',
        'proposal.created_by_id',
        'proposal.confirmed_by_type',
        'proposal.confirmed_by_id',
        'proposal.confirmed_at',
        'audit.status as audit_status',
      ])
      .where('command.tenant_id', '=', tenantId)
      .where('command.id', '=', commandId)
      .where('command.action_log_id', '=', actionLogId)
      .where('audit.action_log_id', '=', actionLogId)
      .executeTakeFirst()
    if (
      !artifact ||
      artifact.command_status !== 'executing' ||
      artifact.proposal_status !== 'executing' ||
      artifact.audit_status !== 'executing' ||
      !matchesToolBrokerWriteDispatchClaim(artifact.command_result, dispatchClaim)
    ) {
      throw new ToolBrokerWriteError(
        'WRITE_EXECUTION_STATE_INVALID',
        'GOVERNED_WRITE_CLAIM_REQUIRED: No exact in-flight CoreEngine dispatch claim owns this mutation.'
      )
    }

    const actionLog = await (this.db as any)
      .selectFrom('action_log')
      .select(['id', 'status'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', actionLogId)
      .where('status', '=', 'queued')
      .executeTakeFirst()
    if (!actionLog) {
      throw new Error('GOVERNED_WRITE_ACTION_LOG_REQUIRED: CoreEngine action log is not queued.')
    }

    const mechanics = toolBrokerWriteMechanicsSchema.parse(artifact.mechanics_json)
    if (mechanics.kind === 'connector_binding') {
      try {
        return await this.dispatchConnectorDealStatusUpdate(tenantId, artifact, dispatchClaim, mechanics)
      } catch {
        // GenericHttpAdapter converts every transport exception to an explicit ambiguous result
        // above; remaining exceptions are known pre-send validation failures, with no raw details.
        throw new ToolBrokerWriteError('WRITE_REVALIDATION_FAILED',
          'The confirmed connector source, authority or credential changed before provider dispatch.')
      }
    }
    if (mechanics.connection_id !== artifact.connection_id) {
      throw new Error('GOVERNED_WRITE_ARTIFACT_MISMATCH: Connection identity changed.')
    }
    const [head, snapshot, connection, activation, binding, record] = await Promise.all([
      (this.db as any)
        .selectFrom('tool_broker_capability_graph_head')
        .select(['snapshot_id'])
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst(),
      (this.db as any)
        .selectFrom('tool_broker_capability_graph_snapshot')
        .select(['graph_hash'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', artifact.capability_graph_snapshot_id)
        .executeTakeFirst(),
      this.getConnectionRow(tenantId, mechanics.connection_id),
      this.getActivationById(tenantId, mechanics.activation_id),
      this.getOperationBinding(tenantId, mechanics.activation_id, mechanics.operation_role),
      mechanics.target_record_id
        ? this.getRecordRow(tenantId, mechanics.activation_id, mechanics.target_record_id)
        : Promise.resolve(null),
    ])
    const credential = connection.credential_api_key_id
      ? await (this.db as any)
          .selectFrom('tenant_api_keys')
          .select(['id', 'updated_at'])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', connection.credential_api_key_id)
          .executeTakeFirst()
      : null
    if (
      head?.snapshot_id !== artifact.capability_graph_snapshot_id ||
      snapshot?.graph_hash !== artifact.capability_graph_hash
    ) {
      throw new Error('GOVERNED_WRITE_CAPABILITY_STALE: Capability graph changed before send.')
    }
    this.assertConnectionUsable(connection)
    this.assertConnectionWriteAuthorized(connection)
    const connectionUpdatedAt = new Date(connection.updated_at).toISOString()
    const credentialUpdatedAt = credential ? new Date(credential.updated_at).toISOString() : null
    if (
      connectionUpdatedAt !== dispatchClaim.connection_updated_at ||
      (connection.credential_api_key_id ?? null) !== dispatchClaim.credential_api_key_id ||
      credentialUpdatedAt !== dispatchClaim.credential_updated_at
    ) {
      throw new Error(
        'GOVERNED_WRITE_CREDENTIAL_STALE: The exact locked connection or credential epoch changed.'
      )
    }
    if (
      Number(connection.credential_revision) !== mechanics.credential_revision ||
      Number(connection.auth_verified_revision) !== mechanics.credential_revision ||
      connection.auth_config_fingerprint !== mechanics.auth_config_fingerprint ||
      connection.auth_verified_config_fingerprint !== mechanics.auth_config_fingerprint
    ) {
      throw new Error('GOVERNED_WRITE_CREDENTIAL_STALE: Credential or auth configuration changed.')
    }
    if (
      Number(connection.write_authorization_revision ?? 0) !==
      mechanics.write_authorization_revision
    ) {
      throw new Error(
        'GOVERNED_WRITE_AUTHORIZATION_STALE: Write authorization changed after preview.'
      )
    }
    if (
      activation.status !== 'active' ||
      new Date(activation.updated_at).toISOString() !== mechanics.activation_updated_at
    ) {
      throw new Error('GOVERNED_WRITE_ACTIVATION_STALE: Resource activation changed.')
    }
    if (
      binding.id !== mechanics.operation_binding_id ||
      binding.operation_role !== mechanics.operation_role ||
      !operationBindingIsCompatible(mechanics.operation_role, binding.method) ||
      new Date(binding.updated_at).toISOString() !== mechanics.binding_updated_at
    ) {
      throw new Error('GOVERNED_WRITE_BINDING_STALE: Provider write binding changed.')
    }
    if (
      record &&
      mechanics.target_record_payload_hash &&
      record.payload_hash !== mechanics.target_record_payload_hash
    ) {
      throw new Error('GOVERNED_WRITE_TARGET_STALE: Target record changed after preview.')
    }
    if (mechanics.operation_role !== 'create' && !mechanics.target_external_id) {
      throw new Error('GOVERNED_WRITE_TARGET_REQUIRED: Target external id is missing.')
    }
    if (
      mechanics.operation_role === 'delete' &&
      !operationPathUsesExactTarget(binding.path_template)
    ) {
      throw new Error(
        'GOVERNED_WRITE_TARGET_REQUIRED: Delete binding has no exact target path parameter.'
      )
    }
    if (mechanics.operation_role === 'delete' && record?.deleted_remote_at) {
      throw new Error('GOVERNED_WRITE_TARGET_STALE: Target is already marked deleted remotely.')
    }

    if (!mechanics.operation_effect) {
      throw Object.assign(new Error('Dieser Vorschlag enthält noch keine bestätigte Operationsbewertung. Bitte neu prüfen.'),
        { code: 'OPERATION_EFFECT_REVISION_CONFLICT', statusCode: 409 })
    }
    await this.assertOperationWriteAuthorized(tenantId, mechanics.connection_id, activation.resource_key,
      binding, mechanics.operation_effect)

    const path =
      mechanics.operation_role === 'delete'
        ? applyExactTargetPathTemplate(binding.path_template, mechanics.target_external_id!)
        : applyPathTemplate(binding.path_template, {
            id: mechanics.target_external_id,
            external_id: mechanics.target_external_id,
          })
    const auth = await this.resolveAuth(tenantId, connection)
    if (!isToolBrokerControlledWriteEnabled()) {
      throw new ToolBrokerWriteError(
        'WRITE_EXECUTION_DISABLED',
        'GOVERNED_WRITE_RUNTIME_DISABLED: Controlled writes were disabled before provider HTTP dispatch.'
      )
    }
    const response = await this.http.requestPath(connection.base_url, path, {
      method: binding.method,
      body:
        mechanics.operation_role === 'delete' &&
        Object.keys(mechanics.provider_payload).length === 0
          ? undefined
          : mechanics.provider_payload,
      auth,
      headers: this.resolveStaticHeaders(connection),
      timeoutMs: 10_000,
      maxBytes: 2_000_000,
      logContext: {
        tenantId,
        connectionId: mechanics.connection_id,
        provider: connection.display_name,
      },
    })
    if (!response.ok) {
      return {
        outcome: 'failed',
        external_ref: mechanics.target_external_id,
        safe_result: {
          provider_status: response.status,
          response_received: true,
          response_body_persisted: false,
        },
        safe_error: {
          code: 'PROVIDER_WRITE_REJECTED',
          message: `Provider rejected the controlled write with status ${response.status}.`,
        },
      }
    }

    let externalRef = resolveGovernedWriteExternalRef(
      mechanics.target_external_id,
      response.data,
      activation.external_id_path
    )
    if (response.data && typeof response.data === 'object' && !Array.isArray(response.data)) {
      const responseRecord = response.data as Record<string, unknown>
      if (mechanics.operation_role === 'create' || mechanics.operation_role === 'update') {
        await this.upsertRecord(tenantId, activation, connection, null, responseRecord).catch(
          () => null
        )
      }
    }
    if (mechanics.operation_role === 'delete' && mechanics.target_record_id) {
      await (this.db as any)
        .updateTable('uconnector_record')
        .set({ deleted_remote_at: new Date(), updated_at: new Date() })
        .where('tenant_id', '=', tenantId)
        .where('activation_id', '=', mechanics.activation_id)
        .where('id', '=', mechanics.target_record_id)
        .execute()
    }
    return {
      outcome: 'succeeded',
      external_ref: externalRef,
      safe_result: {
        provider_status: response.status,
        response_received: true,
        response_body_persisted: false,
      },
      safe_error: null,
    }
  }

  private normalizeConnectionInput(input: ConnectionInput) {
    const displayName = input.display_name.trim()
    if (!displayName) throw new Error('Display name is required')

    const authHeaderName = sanitizeHeaderName(input.auth_header_name)
    if (input.auth_mode === 'api_key_header' && !authHeaderName) {
      throw new Error('Auth header name is required for custom header auth')
    }
    const authQueryParamName =
      input.auth_mode === 'api_key_query'
        ? (sanitizeQueryParamName(input.auth_query_param_name) ?? 'api_token')
        : null

    const baseUrl = normalizeBaseUrl(input.base_url)
    return {
      display_name: displayName,
      base_url: baseUrl,
      mcp_url: normalizeMcpEndpoint(input.mcp_url, baseUrl, authQueryParamName),
      auth_mode: input.auth_mode,
      auth_header_name: input.auth_mode === 'api_key_header' ? authHeaderName : null,
      auth_query_param_name: authQueryParamName,
      auth_value_template: input.auth_mode === 'none' ? null : sanitizeAuthValueTemplate(input.auth_value_template),
      openapi_url: normalizeOptionalUrl(input.openapi_url, 'OpenAPI URL'),
      postman_url: normalizeOptionalUrl(input.postman_url, 'Postman URL'),
      docs_url: normalizeOptionalUrl(input.docs_url, 'Docs URL'),
    }
  }

  private sanitizeBundleMetadata(value: unknown): Record<string, any> {
    const metadata = readConfigObject(value)
    const sanitized: Record<string, any> = {}
    for (const [key, item] of Object.entries(metadata)) {
      const lowered = key.toLowerCase()
      if (
        lowered.includes('credential') ||
        lowered.includes('api_key') ||
        lowered.includes('apikey') ||
        lowered.includes('secret') ||
        lowered.includes('token')
      ) {
        continue
      }
      sanitized[key] = item
    }
    return sanitized
  }

  private async importedDisplayName(tenantId: string, requestedName: string): Promise<string> {
    const base = requestedName.trim() || 'Imported connection'
    const existing = await (this.db as any)
      .selectFrom('uconnector_connection')
      .select(['display_name'])
      .where('tenant_id', '=', tenantId)
      .execute()
    const names = new Set(existing.map((row: any) => String(row.display_name).toLowerCase()))
    if (!names.has(base.toLowerCase())) return base

    const stamp = new Date().toISOString().slice(0, 10)
    for (let index = 1; index <= 100; index += 1) {
      const candidate = `${base} (imported ${stamp}${index === 1 ? '' : ` ${index}`})`
      if (!names.has(candidate.toLowerCase())) return candidate
    }
    return `${base} (imported ${Date.now()})`
  }

  private async connectionVerificationCandidates(
    tenantId: string,
    connectionId: string,
    connection?: any
  ): Promise<ConnectionVerificationPlan> {
    if (
      connection?.canonical_connector_key &&
      connection.canonical_connector_key !== 'legacy.uconnector'
    ) {
      const revisionId = connection.canonical_definition_revision_id
      if (!revisionId || !connection.canonical_account_id) {
        return { candidates: [], manifest: null }
      }
      const revision = await new ConnectorDefinitionRepository(this.db)
        .getPublishedByIdVisibleToTenant(tenantId, String(revisionId))
      if (
        !revision ||
        revision.id !== revisionId ||
        revision.content_hash !== connection.canonical_definition_hash ||
        revision.connector_key !== connection.canonical_connector_key
      ) {
        return { candidates: [], manifest: null }
      }
      const manifest = parseConnectorDefinition(revision.manifest_json)
      const candidates: ConnectionVerificationCandidate[] = []
      for (const [operationKey, operation] of Object.entries(manifest.operations)) {
        if (
          operation.effect !== 'read' ||
          operation.path_parameters.length > 0 ||
          !manifest.bindings.some((binding) => binding.operation === operationKey)
        ) {
          continue
        }
        const fingerprint = operationSearchText({ method: operation.method, path: operation.path, operation_id: operationKey })
        let score = /\b(list|get|index|search)\b/.test(fingerprint) ? 15 : 0
        if (/\b(health|status|version|docs?|swagger|openapi)\b/.test(fingerprint)) score -= 100
        score -= Math.max(0, operation.path.split('/').filter(Boolean).length - 3) * 2
        candidates.push({
          resource_key: operationKey,
          operation: {
            method: operation.method,
            path: operation.path,
            operation_id: operationKey,
            summary: operationKey,
          },
          score,
        })
      }
      return {
        candidates: candidates
          .sort(
            (left, right) =>
              right.score - left.score || left.operation.path.localeCompare(right.operation.path)
          ),
        manifest,
      }
    }

    const rows = await this.listResources(tenantId, connectionId)
    const candidates: ConnectionVerificationCandidate[] = []
    for (const row of rows) {
      const operations = Array.isArray(row.operations_json) ? row.operations_json : []
      for (const raw of operations) {
        const operation = raw as UconnectorResourceOperation
        if (!operation.path || !isSafeReadOperation(operation) || hasRequiredOperationInputs(operation)) continue
        const fingerprint = operationSearchText(operation)
        const security = (operation.schema_json as Record<string, any> | null)?.security
        const responses = (operation.schema_json as Record<string, any> | null)?.responses
        let score = Array.isArray(security) && security.length > 0 ? 100 : 0
        if (responses && (responses['401'] || responses['403'])) score += 40
        if (/\b(me|profile|current|account|user|info)\b/.test(fingerprint)) score += 30
        if (/\b(list|get|index|search)\b/.test(fingerprint)) score += 15
        // Collections and identity reads are better probes than helper/report/factory endpoints.
        score += Math.max(0, 30 - operation.path.split('/').filter(Boolean).length * 8)
        if (/\b(factory|mapper|export|report|download|next)\b/.test(fingerprint)) score -= 40
        if (/\b(health|status|version|docs?|swagger|openapi)\b/.test(fingerprint)) score -= 100
        score -= Math.max(0, operation.path.split('/').filter(Boolean).length - 3) * 2
        candidates.push({ resource_key: row.resource_key, operation, score })
      }
    }
    return {
      candidates: candidates
        .sort(
          (left, right) =>
            right.score - left.score || left.operation.path.localeCompare(right.operation.path)
        ),
      manifest: null,
    }
  }

  private async connectionAuthCandidates(
    tenantId: string,
    connection: any,
    verificationCandidates: ConnectionVerificationCandidate[],
    pinned?: {
      context: ConnectorContext
      account: any
      manifest: VerificationDefinitionManifest
    }
  ): Promise<ConnectionAuthCandidate[]> {
    if (connection.auth_mode === 'none' && !pinned) {
      return [{ mode: 'none', apiKey: null, label: 'Public API without authentication' }]
    }
    if (pinned) {
      const profiles = pinned.manifest.auth_profiles ?? (pinned.manifest.auth ? [pinned.manifest.auth] : [])
      if (connection.credential_api_key_id) {
        const mode = String(connection.auth_mode ?? '').toLowerCase()
        let configuredProfile: (typeof profiles)[number] | undefined
        if (mode === 'api_key_header') {
          configuredProfile = profiles.find(
            (profile) =>
              profile.kind === 'api_key_header' &&
              profile.header_name.toLowerCase() === String(connection.auth_header_name ?? '').toLowerCase()
          )
        } else if (mode === 'api_key_query') {
          configuredProfile = profiles.find(
            (profile) =>
              profile.kind === 'api_key_query' &&
              profile.query_parameter.toLowerCase() ===
                String(connection.auth_query_param_name ?? '').toLowerCase()
          )
        } else if (mode === 'bearer') {
          configuredProfile = profiles.find((profile) => profile.kind === 'bearer')
        }
        if (!configuredProfile) {
          throw new Error('The configured authentication transport is not allowed by the published definition.')
        }
        const locator = await (this.db as any)
          .selectFrom('tenant_api_keys')
          .select('id')
          .where('tenant_id', '=', tenantId)
          .where('id', '=', connection.credential_api_key_id)
          .where('provider_type', '=', 'uconnector')
          .where('provider_name', '=', `uconnector.${connection.id}`)
          .where('is_active', '=', true)
          .executeTakeFirst()
        if (!locator) throw new Error('Connection credential locator is inactive or inconsistent.')
        const credential = await tenantApiKeyService.getTenantApiKey(
          tenantId,
          connection.credential_api_key_id
        )
        return [{
          mode: mode as UconnectorAuthMode,
          headerName: configuredProfile.kind === 'api_key_header'
            ? configuredProfile.header_name
            : null,
          queryParamName: configuredProfile.kind === 'api_key_query'
            ? configuredProfile.query_parameter
            : null,
          valueTemplate: connection.auth_value_template ?? null,
          apiKey: credential.apiKey,
          label: 'Published definition authentication profile',
          baseUrl: connection.base_url,
        }]
      }

      const oauthProfile = profiles.find(
        (profile) =>
          profile.kind === 'oauth2' &&
          profile.provider_profile === 'pipedrive' &&
          pinned.manifest.connector_key === 'pipedrive'
      )
      if (oauthProfile) {
        const status = await integrationAccountService.getPipedriveOAuthGrantStatus({
          tenantId,
          connectionId: pinned.account.id,
        })
        if (!status.credential_present) {
          const error = new Error('Pipedrive OAuth credential is unavailable.') as Error & { code?: string }
          if (status.reason === 'grant_missing') error.code = 'CREDENTIALS_REQUIRED'
          throw error
        }
        const credential = await integrationAccountService.getValidPipedriveOAuthCredential({
          tenantId,
          connectionId: pinned.account.id,
        })
        const currentStatus = await integrationAccountService.getPipedriveOAuthGrantStatus({
          tenantId,
          connectionId: pinned.account.id,
        })
        if (
          credential.accountId !== pinned.account.id ||
          credential.tenantId !== tenantId ||
          !currentStatus.credential_present ||
          credential.credentialRevision !== currentStatus.credential_revision
        ) {
          throw new Error('Pipedrive OAuth credential changed during verification.')
        }
        return [{
          mode: 'bearer',
          apiKey: credential.accessToken,
          label: 'Published Pipedrive OAuth profile',
          baseUrl: credential.apiDomain,
        }]
      }
      const error = new Error(
        'No credential is configured for an allowed published authentication profile.'
      ) as Error & { code?: string }
      error.code = 'CREDENTIALS_REQUIRED'
      throw error
    }

    const configured = await this.resolveAuth(tenantId, connection)
    const candidates: ConnectionAuthCandidate[] = [
      { ...configured, label: 'Configured authentication transport' },
    ]
    for (const verification of verificationCandidates) {
      const schema = readConfigObject(verification.operation.schema_json)
      const schemes = readConfigObject(schema.security_schemes)
      for (const [schemeName, value] of Object.entries(schemes)) {
        const scheme = readConfigObject(value)
        const type = String(scheme.type ?? '').toLowerCase()
        const location = String(scheme.in ?? '').toLowerCase()
        const name = stringConfig(scheme.name)
        if (type === 'http' && String(scheme.scheme ?? '').toLowerCase() === 'bearer') {
          candidates.push({
            mode: 'bearer',
            apiKey: configured.apiKey,
            valueTemplate: null,
            label: `OpenAPI security scheme ${schemeName}`,
          })
        } else if (type === 'apikey' && location === 'header' && name) {
          candidates.push({
            mode: 'api_key_header',
            headerName: name,
            apiKey: configured.apiKey,
            valueTemplate: this.authTemplateFromSecurityScheme(scheme),
            label: `OpenAPI security scheme ${schemeName}`,
          })
        } else if (type === 'apikey' && location === 'query' && name) {
          candidates.push({
            mode: 'api_key_query',
            queryParamName: name,
            apiKey: configured.apiKey,
            label: `OpenAPI security scheme ${schemeName}`,
          })
        }
      }
    }
    // Bearer is an interoperable HTTP authentication scheme. Trying it after
    // documented/configured transports lets imported OpenAPI connections heal
    // without provider-specific code while protected-read proof remains strict.
    candidates.push({
      mode: 'bearer',
      apiKey: configured.apiKey,
      valueTemplate: null,
      label: 'Standard bearer transport',
    })
    const unique = new Map<string, ConnectionAuthCandidate>()
    for (const candidate of candidates) {
      const key = JSON.stringify({
        mode: candidate.mode,
        header: candidate.headerName?.toLowerCase() ?? null,
        query: candidate.queryParamName?.toLowerCase() ?? null,
        template: candidate.valueTemplate ?? null,
      })
      if (!unique.has(key)) unique.set(key, candidate)
    }
    return Array.from(unique.values())
  }

  private fetchVerificationCandidate<T = any>(
    connection: any,
    candidate: ConnectionVerificationCandidate,
    auth: ConnectionAuthCandidate,
    options: UconnectorFetchOptions
  ) {
    if (
      connection.canonical_connector_key &&
      connection.canonical_connector_key !== 'legacy.uconnector'
    ) {
      const base = new URL(auth.baseUrl ?? connection.base_url)
      if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
        throw new Error('Pinned connector verification requires an approved HTTPS origin.')
      }
      const url = new URL(candidate.operation.path, base.origin)
      return this.http.fetchUrl<T>(url.toString(), options)
    }
    return this.http.fetchPath<T>(connection.base_url, candidate.operation.path, options)
  }

  private authTemplateFromSecurityScheme(scheme: Record<string, any>): string | null {
    const description = String(scheme.description ?? '')
    if (!description) return null
    const explicit = description.match(/(?:value|example)\s*[:=]\s*([^\r\n]{1,160})/i)?.[1]
    const source = explicit ?? description
    const placeholder = source.match(
      /(YOUR[_ -]?API[_ -]?KEY|API[_ -]?KEY|YOUR[_ -]?TOKEN|<api[_ -]?key>|\{api[_ -]?key\})/i
    )?.[0]
    if (placeholder) {
      const candidate = source.replace(placeholder, '{api_key}').trim()
      if (candidate.length <= 200 && !/[\r\n]/.test(candidate)) return candidate
    }
    const tokenPrefix = source.match(/\b(Token\s+token=|Bearer\s+)\s*/i)?.[1]
    return tokenPrefix ? `${tokenPrefix}{api_key}` : null
  }

  private visibleConnectionRows(tenantId: string) {
    const currentUserId = getDatabaseTenantContext()?.userId ?? null
    return (this.db as any)
      .selectFrom('uconnector_connection')
      .leftJoin('integration_account as canonical', (join: any) => join
        .onRef('canonical.id', '=', 'uconnector_connection.canonical_account_id')
        .onRef('canonical.tenant_id', '=', 'uconnector_connection.tenant_id'))
      .leftJoin('connector_definition_revision as definition', (join: any) => join
        .onRef('definition.id', '=', 'canonical.connector_definition_revision_id')
        .onRef('definition.connector_key', '=', 'canonical.connector_key')
        .on('definition.state', '=', 'published')
        .on((eb: any) => eb.or([
          eb.and([
            eb('definition.owner_scope', '=', 'platform'),
            eb('definition.tenant_id', 'is', null),
          ]),
          eb.and([
            eb('definition.owner_scope', '=', 'tenant'),
            eb('definition.tenant_id', '=', tenantId),
          ]),
        ])))
      .selectAll('uconnector_connection')
      .select('canonical.connector_key as canonical_connector_key')
      .select('canonical.scope_type as canonical_scope_type')
      .select('canonical.user_id as canonical_owner_user_id')
      .select('canonical.config_revision as canonical_config_revision')
      .select('canonical.connector_definition_revision_id as canonical_definition_revision_id')
      .select('definition.content_hash as canonical_definition_hash')
      .where('uconnector_connection.tenant_id', '=', tenantId)
      .where((eb: any) => eb.or([
        eb('uconnector_connection.canonical_account_id', 'is', null),
        eb.and([
          eb('canonical.status', '!=', 'revoked'),
          eb('canonical.deleted_at', 'is', null),
          eb.or([
            eb.and([
              eb('canonical.scope_type', '=', 'tenant'),
              eb('canonical.user_id', 'is', null),
            ]),
            ...(currentUserId ? [eb.and([
              eb('canonical.scope_type', '=', 'user'),
              eb('canonical.user_id', '=', currentUserId),
            ])] : []),
          ]),
        ]),
      ]))
  }

  private async getConnectionRow(tenantId: string, connectionId: string) {
    const row = await this.visibleConnectionRows(tenantId)
      .where('uconnector_connection.id', '=', connectionId)
      .executeTakeFirst()

    if (!row) {
      throw new Error('Connection not found')
    }

    return this.decorateCredentialStatus(tenantId, row)
  }

  private async decorateCredentialStatus(tenantId: string, row: any) {
    if (row.canonical_connector_key !== 'pipedrive' || row.credential_api_key_id ||
        row.auth_mode !== 'bearer' || !row.canonical_account_id) return row
    const status = await integrationAccountService.getPipedriveOAuthGrantStatus({
      tenantId, connectionId: row.canonical_account_id,
    })
    return { ...row, oauth_credential_present: status.credential_present,
      oauth_credential_reason: status.reason }
  }

  private async publishedDefinitionForRow(tenantId: string, row: any) {
    if (!row.canonical_definition_revision_id) return null
    const revision = await new ConnectorDefinitionRepository(this.db)
      .getPublishedByIdVisibleToTenant(tenantId, row.canonical_definition_revision_id)
    if (!revision || revision.connector_key !== row.canonical_connector_key ||
        revision.content_hash !== row.canonical_definition_hash) {
      throw new Error('CONNECTOR_DEFINITION_UNAVAILABLE: The pinned definition is unavailable.')
    }
    return { revision, manifest: parseConnectorDefinition(revision.manifest_json) }
  }

  private assertConnectionUsable(connection: any): void {
    const projected = mapConnection(connection, [])
    if (isUconnectorConnectionUsable(projected)) return
    const error = new Error(
      `CONNECTION_VERIFICATION_REQUIRED: Connection status is ${projected.overall_status ?? projected.status}.`
    )
    ;(error as Error & { code?: string; safeDetails?: Record<string, any> }).code =
      'CONNECTION_VERIFICATION_REQUIRED'
    ;(error as Error & { safeDetails?: Record<string, any> }).safeDetails = {
      connection_id: projected.id,
      overall_status: projected.overall_status ?? projected.status,
      auth_state: projected.health?.auth_state ?? null,
    }
    throw error
  }

  private isAuthorizedReadOperation(operation: UconnectorResourceOperation, manifest?: VerificationDefinitionManifest): boolean {
    if (!manifest) return isSafeReadOperation(operation)
    return Object.entries(manifest.operations).some(([key, declared]) => declared.effect === 'read' &&
      declared.method === operation.method.toUpperCase() && declared.path === operation.path &&
      manifest.bindings.some(binding => binding.operation === key))
  }

  private async assertOperationWriteAuthorized(
    tenantId: string, connectionId: string, resourceKey: string,
    binding: { method: string; path_template: string },
    expected?: OperationEffectAuthorizationSnapshot | null
  ): Promise<OperationEffectAuthorizationSnapshot> {
    const resource = await this.getResourceRow(tenantId, connectionId, resourceKey)
    const current = await (this.db as any).selectFrom('uconnector_resource').selectAll()
      .where('tenant_id', '=', tenantId).where('connection_id', '=', connectionId).where('id', '=', resource.id)
      .forUpdate().executeTakeFirstOrThrow()
    const operation = (current.operations_json as UconnectorResourceOperation[]).find(candidate =>
      candidate.method.toUpperCase() === binding.method.toUpperCase() && candidate.path === binding.path_template)
    const assessment = operation && authorizedOperationEffect(operation)
    const snapshot = operation && operationEffectAuthorizationSnapshot(operation)
    if (!assessment || !snapshot || assessment.effects.includes('read')) {
      throw Object.assign(new Error('Diese Operation ist nicht freigegeben. Bitte die Wirkung in den uConnector-Verbindungseinstellungen prüfen und dort gegebenenfalls einschalten.'),
        { code: 'OPERATION_EFFECT_DISABLED', statusCode: 409 })
    }
    if (expected && (snapshot.assessment_id !== expected.assessment_id ||
      snapshot.operation_fingerprint !== expected.operation_fingerprint ||
      snapshot.authorization_revision !== expected.authorization_revision)) {
      throw Object.assign(new Error('Die Wirkung oder Freigabe dieser Operation hat sich seit dem Vorschlag geändert. Bitte einen neuen Vorschlag prüfen.'),
        { code: 'OPERATION_EFFECT_REVISION_CONFLICT', statusCode: 409 })
    }
    return snapshot
  }

  private assertConnectionWriteAuthorized(connection: any): void {
    if (connection.mcp_url) throw Object.assign(new Error('Write access is disabled for MCP connections.'),
      { code: 'MCP_WRITE_ACCESS_DISABLED', statusCode: 409 })
    if (connection.auth_mode === 'none') {
      throw Object.assign(new Error(UCONNECTOR_KEYLESS_WRITE_DISABLED_REASON), {
        code: 'CONNECTION_KEYLESS_WRITES_DISABLED', statusCode: 400,
      })
    }
    if (connection.writes_enabled === true) return
    const error = new Error(
      'CONNECTION_WRITE_ACCESS_DISABLED: Enable write access for this connection in uConnector settings.'
    )
    ;(error as Error & { code?: string; safeDetails?: Record<string, any> }).code =
      'CONNECTION_WRITE_ACCESS_DISABLED'
    ;(error as Error & { safeDetails?: Record<string, any> }).safeDetails = {
      connection_id: connection.id,
      write_authorization_revision: Number(connection.write_authorization_revision ?? 0),
    }
    throw error
  }

  private async getResourceRow(tenantId: string, connectionId: string, resourceKey: string) {
    const connection = await this.getConnectionRow(tenantId, connectionId)
    const row = await (this.db as any)
      .selectFrom('uconnector_resource')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('connection_id', '=', connectionId)
      .where('resource_key', '=', resourceKey)
      .executeTakeFirst()

    if (!row) {
      throw new Error('Resource not found')
    }

    const latest = await this.latestSuccessfulDiscovery(tenantId, connectionId)
    if (!this.resourceBelongsToCurrentDiscovery(row, latest, connection)) {
      throw Object.assign(new Error('RESOURCE_DISCOVERY_SUPERSEDED: This retained resource is absent from current discovery. Rediscover and review its activation before use.'),
        { code: 'RESOURCE_DISCOVERY_SUPERSEDED', statusCode: 409 })
    }

    const published = await this.publishedDefinitionForRow(tenantId, connection)
    return this.projectPublishedResource(row, published?.manifest)
  }

  private discoveryConfigurationFingerprint(connection: any): string {
    return hashPayload({ base_url: connection.base_url,
      openapi_url: connection.openapi_url ?? null, postman_url: connection.postman_url ?? null,
      docs_url: connection.docs_url ?? null,
      ...(connection.mcp_url ? {
        mcp_url: connection.mcp_url,
        credential_revision: Number(connection.credential_revision ?? 0),
        auth_config_fingerprint: connection.auth_config_fingerprint ?? null,
      } : {}),
    })
  }

  private async latestSuccessfulDiscovery(tenantId: string, connectionId: string, database = this.db) {
    return (database as any).selectFrom('uconnector_discovery_run')
      .select(['id', 'created_at', 'source_type', 'source_url', 'result_json'])
      .where('tenant_id', '=', tenantId).where('connection_id', '=', connectionId)
      .where('status', '=', 'completed').orderBy('created_at', 'desc').orderBy('id', 'desc')
      .executeTakeFirst()
  }

  private resourceBelongsToCurrentDiscovery(row: any, latest: any, connection: any): boolean {
    if (connection.mcp_url && (row.source_type !== 'mcp' || latest?.source_type !== 'mcp')) return false
    if (row.source_type === 'mcp' && !connection.mcp_url) return false
    if (!latest) return row.discovery_run_id == null
    if (row.discovery_run_id !== latest.id) return false
    const fingerprint = latest.result_json?.connection_configuration_fingerprint
    if (fingerprint) return fingerprint === this.discoveryConfigurationFingerprint(connection)
    // Older snapshots did not store the config fingerprint. Their recorded source still
    // fences provider/document switches; imported/manual rows work until first discovery.
    if (latest.source_type === 'manual') return true
    return latest.source_url === (connection.mcp_url || connection.openapi_url || connection.postman_url || connection.docs_url || null)
  }

  private projectPublishedResource(row: any, manifest?: VerificationDefinitionManifest) {
    if (!manifest || manifest.connector_key !== 'pipedrive' || manifest.profile !== 'managed') return row
    const prefix = ({ persons: 'contact.', deals: 'deal.', notes: 'interaction.' } as Record<string, string>)[row.resource_key]
    if (!prefix) return row
    const publishedReads: UconnectorResourceOperation[] = Object.entries(manifest.operations)
      .flatMap(([key, operation]) => {
        if (!key.startsWith(prefix) || operation.effect !== 'read' ||
          !manifest.bindings.some((binding) => binding.operation === key)) return []
        return [{ method: operation.method, path: operation.path,
          operation_id: key, summary: `Published ${key}`,
          schema_json: { response_root_path: operation.response_root_path, parameters: [
            ...operation.path_parameters.map((name) => ({ in: 'path', name })),
            ...operation.query_parameters.map((name) => ({ in: 'query', name })),
          ] } }]
      })
      .sort((left, right) => Number(left.path.includes('{')) - Number(right.path.includes('{')) ||
        left.path.localeCompare(right.path))
    if (publishedReads.length === 0) return row
    // A managed pin supplies the reviewed core endpoints that older discovery documents may
    // omit. Retain every other discovered operation for inspection; the compiled read resolver
    // continues to reject any operation that is outside the published definition.
    const discovered: UconnectorResourceOperation[] = Array.isArray(row.operations_json) ? row.operations_json : []
    return { ...row, operations_json: [...publishedReads.map((published) => {
      const existing = discovered.find((operation) => operation.method === published.method && operation.path === published.path)
      return { ...published, description: existing?.description,
        documentation: existing?.documentation, effect_assessment: existing?.effect_assessment }
    }), ...discovered.filter((operation) =>
      !publishedReads.some((published) => published.method === operation.method && published.path === operation.path))] }
  }

  private async getActivationRow(
    tenantId: string,
    connectionId: string,
    resourceKey: string,
    required: true
  ): Promise<any>
  private async getActivationRow(
    tenantId: string,
    connectionId: string,
    resourceKey: string,
    required: false
  ): Promise<any | null>
  private async getActivationRow(
    tenantId: string,
    connectionId: string,
    resourceKey: string,
    required: boolean
  ): Promise<any | null> {
    await this.getConnectionRow(tenantId, connectionId)
    const row = await (this.db as any)
      .selectFrom('uconnector_resource_activation')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('connection_id', '=', connectionId)
      .where('resource_key', '=', resourceKey)
      .executeTakeFirst()

    if (!row && required) {
      throw new Error('Resource is not activated')
    }

    return row ?? null
  }

  private async getActivationById(tenantId: string, activationId: string): Promise<any> {
    const row = await (this.db as any)
      .selectFrom('uconnector_resource_activation')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', activationId)
      .executeTakeFirst()

    if (!row) {
      throw new Error('Resource activation not found')
    }

    await this.getConnectionRow(tenantId, row.connection_id)

    return row
  }

  private async getActivationBundle(
    tenantId: string,
    activationId: string
  ): Promise<UconnectorActivationBundle> {
    const activation = await this.getActivationById(tenantId, activationId)
    const [operationRows, fieldRows, syncProfile] = await Promise.all([
      (this.db as any)
        .selectFrom('uconnector_operation_binding')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('activation_id', '=', activationId)
        .orderBy('operation_role', 'asc')
        .execute(),
      (this.db as any)
        .selectFrom('uconnector_field_map')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('activation_id', '=', activationId)
        .orderBy('field_key', 'asc')
        .execute(),
      this.getSyncProfileRow(tenantId, activationId),
    ])

    return {
      activation: mapActivation(activation),
      operation_bindings: operationRows.map(mapOperationBinding),
      field_maps: fieldRows.map(mapFieldMap),
      sync_profile: syncProfile ? mapSyncProfile(syncProfile) : null,
    }
  }

  private resolveOperationBindings(
    rawOperations: UconnectorResourceOperation[],
    input: Partial<Record<UconnectorOperationRole, OperationBindingInput | null>>,
    manifest?: VerificationDefinitionManifest
  ): Array<{
    operation_role: UconnectorOperationRole
    method: UconnectorHttpMethod
    path_template: string
    response_root_path: string | null
  }> {
    const roles: UconnectorOperationRole[] = [
      'list',
      'get',
      'create',
      'update',
      'comment',
      'delete',
    ]
    return roles.flatMap((role) => {
      const explicit = input[role]
      if (explicit === null) return []
      const inferred = explicit
        ? {
            method: explicit.method,
            path: explicit.path_template,
            response_root_path: explicit.response_root_path ?? null,
          }
        : inferOperation(rawOperations, role, operation => this.isAuthorizedReadOperation(operation, manifest))
      if (!inferred) return []

      const method = inferred.method.toUpperCase() as UconnectorHttpMethod
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return []
      if (!operationBindingIsCompatible(role, method)) {
        if (explicit) {
          throw new Error(`Operation binding "${role}" is incompatible with ${method}`)
        }
        return []
      }
      const pathTemplate = (explicit?.path_template ?? inferred.path).trim()
      const declared = rawOperations.find((operation) =>
        operation.method.toUpperCase() === method && operation.path === pathTemplate)
      if (explicit && !declared) {
        throw new Error(`Operation binding "${role}" is absent from current discovery.`)
      }
      if ((role === 'list' || role === 'get') &&
          !this.isAuthorizedReadOperation(declared ?? { method, path: pathTemplate }, manifest)) {
        throw new Error(`Operation binding "${role}" is not a safe read.`)
      }
      if (role === 'delete' && !operationPathUsesExactTarget(pathTemplate)) {
        if (explicit) {
          throw new Error('Delete operation binding requires an exact target path parameter')
        }
        return []
      }
      return [
        {
          operation_role: role,
          method,
          path_template: pathTemplate,
          response_root_path: trimOptional(explicit?.response_root_path),
        },
      ]
    })
  }

  private async replaceOperationBindings(
    tenantId: string,
    activationId: string,
    bindings: Array<{
      operation_role: UconnectorOperationRole
      method: UconnectorHttpMethod
      path_template: string
      response_root_path: string | null
    }>
  ): Promise<void> {
    await (this.db as any)
      .deleteFrom('uconnector_operation_binding')
      .where('tenant_id', '=', tenantId)
      .where('activation_id', '=', activationId)
      .execute()

    if (bindings.length === 0) return

    await (this.db as any)
      .insertInto('uconnector_operation_binding')
      .values(
        bindings.map((binding) => ({
          tenant_id: tenantId,
          activation_id: activationId,
          operation_role: binding.operation_role,
          method: binding.method,
          path_template: binding.path_template,
          response_root_path: binding.response_root_path,
        }))
      )
      .execute()
  }

  private async replaceFieldMaps(
    tenantId: string,
    activationId: string,
    fieldMaps: FieldMapInput[]
  ): Promise<void> {
    await (this.db as any)
      .deleteFrom('uconnector_field_map')
      .where('tenant_id', '=', tenantId)
      .where('activation_id', '=', activationId)
      .execute()

    const normalized = fieldMaps
      .map((field) => ({
        tenant_id: tenantId,
        activation_id: activationId,
        field_key: field.field_key.trim(),
        display_name: trimOptional(field.display_name),
        external_path: field.external_path.trim(),
        value_type: field.value_type ?? 'string',
        direction: field.direction ?? 'read',
        required_for_write: field.required_for_write ?? false,
      }))
      .filter((field) => field.field_key && field.external_path)

    if (normalized.length === 0) return

    await (this.db as any).insertInto('uconnector_field_map').values(normalized).execute()
  }

  private async upsertSyncProfile(
    tenantId: string,
    actorId: string | null,
    activationId: string,
    input: SyncProfileInput
  ): Promise<void> {
    const existing = await this.getSyncProfileRow(tenantId, activationId)
    const config = {
      ...readConfigObject(existing?.config_json),
      ...readConfigObject(input.config_json),
    }
    const values = {
      tenant_id: tenantId,
      activation_id: activationId,
      status: 'enabled',
      date_start_param: trimOptional(input.date_start_param),
      date_end_param: trimOptional(input.date_end_param),
      page_param: trimOptional(input.page_param),
      page_size_param: trimOptional(input.page_size_param),
      page_size: Math.min(Math.max(input.page_size ?? 50, 1), 500),
      response_root_path: trimOptional(input.response_root_path),
      max_pages: Math.min(Math.max(input.max_pages ?? 1, 1), MAX_SYNC_PAGES),
      config_json: jsonb(config),
      updated_by: actorId,
    }

    if (existing) {
      await (this.db as any)
        .updateTable('uconnector_sync_profile')
        .set(values)
        .where('tenant_id', '=', tenantId)
        .where('activation_id', '=', activationId)
        .execute()
      return
    }

    await (this.db as any)
      .insertInto('uconnector_sync_profile')
      .values({
        ...values,
        created_by: actorId,
      })
      .execute()
  }

  private async getSyncProfileRow(tenantId: string, activationId: string): Promise<any | null> {
    const row = await (this.db as any)
      .selectFrom('uconnector_sync_profile')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('activation_id', '=', activationId)
      .executeTakeFirst()
    return row ?? null
  }

  private async getSyncRunRow(tenantId: string, syncRunId: string): Promise<any> {
    const row = await (this.db as any)
      .selectFrom('uconnector_sync_run')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', syncRunId)
      .executeTakeFirst()
    if (!row) {
      throw new Error('Sync run not found')
    }
    await this.getConnectionRow(tenantId, row.connection_id)
    return row
  }

  private async getLatestSyncRunRow(tenantId: string, activationId: string): Promise<any | null> {
    const row = await (this.db as any)
      .selectFrom('uconnector_sync_run')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('activation_id', '=', activationId)
      .orderBy('created_at', 'desc')
      .executeTakeFirst()
    return row ?? null
  }

  private async getLatestCompletedSyncRunRow(
    tenantId: string,
    activationId: string
  ): Promise<any | null> {
    const row = await (this.db as any)
      .selectFrom('uconnector_sync_run')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('activation_id', '=', activationId)
      .where('status', '=', 'completed')
      .orderBy('created_at', 'desc')
      .executeTakeFirst()
    return row ?? null
  }

  private async getActiveSyncRunRow(tenantId: string, activationId: string): Promise<any | null> {
    const staleCutoff = new Date(Date.now() - 30 * 60 * 1000)
    const row = await (this.db as any)
      .selectFrom('uconnector_sync_run')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('activation_id', '=', activationId)
      .where('status', '=', 'running')
      .where('created_at', '>', staleCutoff)
      .orderBy('created_at', 'desc')
      .executeTakeFirst()
    return row ?? null
  }

  private async getActivationCoverage(tenantId: string, activationId: string) {
    const countRow = await (this.db as any)
      .selectFrom('uconnector_record')
      .select((eb: any) => eb.fn.countAll<number>().as('count'))
      .where('tenant_id', '=', tenantId)
      .where('activation_id', '=', activationId)
      .executeTakeFirst()
    const lastRun = await this.getLatestSyncRunRow(tenantId, activationId)
    const mode =
      lastRun?.result_json?.coverage_mode ?? (Number(countRow?.count ?? 0) > 0 ? 'partial' : 'none')
    const warning =
      mode === 'complete'
        ? null
        : 'uConnector cache coverage is incomplete; do not make a confident negative claim.'
    return {
      mode,
      cached_record_count: Number(countRow?.count ?? 0),
      last_sync_run_id: lastRun?.id ?? null,
      warning,
    }
  }

  private async isSyncRunCancelled(tenantId: string, syncRunId: string): Promise<boolean> {
    const row = await (this.db as any)
      .selectFrom('uconnector_sync_run')
      .select(['status'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', syncRunId)
      .executeTakeFirst()
    return row?.status === 'cancelled'
  }

  private async getOperationBinding(
    tenantId: string,
    activationId: string,
    role: UconnectorOperationRole
  ): Promise<any> {
    const row = await (this.db as any)
      .selectFrom('uconnector_operation_binding')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('activation_id', '=', activationId)
      .where('operation_role', '=', role)
      .where('enabled', '=', true)
      .executeTakeFirst()

    if (!row) {
      throw new Error(`Operation binding "${role}" is not configured`)
    }

    const activation = await this.getActivationById(tenantId, activationId)
    const resource = await this.getResourceRow(tenantId, activation.connection_id, activation.resource_key)
    const declared = (resource.operations_json as UconnectorResourceOperation[]).find((operation) =>
      operation.method.toUpperCase() === String(row.method).toUpperCase() && operation.path === row.path_template)
    const connection = await this.getConnectionRow(tenantId, activation.connection_id)
    const published = role === 'list' || role === 'get'
      ? await this.publishedDefinitionForRow(tenantId, connection) : null
    if (!declared || ((role === 'list' || role === 'get') && !this.isAuthorizedReadOperation(declared, published?.manifest))) {
      throw Object.assign(new Error('RESOURCE_OPERATION_SUPERSEDED: The enabled binding is not a current safe operation; review its activation.'),
        { code: 'RESOURCE_OPERATION_SUPERSEDED', statusCode: 409 })
    }

    if (role !== 'list' && role !== 'get') {
      await this.assertOperationWriteAuthorized(tenantId, activation.connection_id, activation.resource_key, row)
    }
    return row
  }

  private async getRecordRow(
    tenantId: string,
    activationId: string,
    recordId: string
  ): Promise<any> {
    const row = await (this.db as any)
      .selectFrom('uconnector_record')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('activation_id', '=', activationId)
      .where('id', '=', recordId)
      .executeTakeFirst()

    if (!row) {
      throw new Error('Record not found')
    }

    return row
  }

  private async getWriteRequestRow(tenantId: string, writeRequestId: string): Promise<any> {
    const row = await (this.db as any)
      .selectFrom('uconnector_write_request')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', writeRequestId)
      .executeTakeFirst()

    if (!row) {
      throw new Error('Write request not found')
    }

    await this.getConnectionRow(tenantId, row.connection_id)

    return row
  }

  private async getFieldTypes(
    tenantId: string,
    activationId: string
  ): Promise<Map<string, UconnectorFieldValueType>> {
    const rows = await (this.db as any)
      .selectFrom('uconnector_field_map')
      .select(['field_key', 'value_type'])
      .where('tenant_id', '=', tenantId)
      .where('activation_id', '=', activationId)
      .execute()

    return new Map(rows.map((row: any) => [row.field_key, row.value_type]))
  }

  private buildFieldFilterSql(
    tenantId: string,
    activationId: string,
    filter: UconnectorRecordQueryFilter,
    valueType: UconnectorFieldValueType = 'string'
  ) {
    const fieldKey = filter.field_key.trim()
    const operator = filter.operator
    const textValue =
      filter.value === null || typeof filter.value === 'undefined'
        ? ''
        : String(filter.value).trim()
    const normalizedValue = textValue.toLowerCase()

    const existsPrefix = sql`
      EXISTS (
        SELECT 1
        FROM public.uconnector_record_field_index idx
        WHERE idx.record_id = uconnector_record.id
          AND idx.tenant_id = ${tenantId}
          AND idx.activation_id = ${activationId}
          AND idx.field_key = ${fieldKey}
    `

    if (operator === 'is_empty') {
      return sql<boolean>`
        NOT EXISTS (
          SELECT 1
          FROM public.uconnector_record_field_index idx
          WHERE idx.record_id = uconnector_record.id
            AND idx.tenant_id = ${tenantId}
            AND idx.activation_id = ${activationId}
            AND idx.field_key = ${fieldKey}
            AND idx.normalized_value IS NOT NULL
            AND idx.normalized_value <> ''
        )
      `
    }

    if (operator === 'not_empty') {
      return sql<boolean>`
        ${existsPrefix}
          AND idx.normalized_value IS NOT NULL
          AND idx.normalized_value <> ''
        )
      `
    }

    if (valueType === 'number' || valueType === 'currency') {
      const numberValue = Number(textValue.replace(/\s/g, '').replace(',', '.'))
      if (!Number.isFinite(numberValue)) {
        throw new Error(`Filter "${fieldKey}" requires a numeric value`)
      }
      return sql<boolean>`
        ${existsPrefix}
          AND ${this.buildNumberFilterSql(operator, numberValue)}
        )
      `
    }

    if (valueType === 'date' || valueType === 'datetime') {
      const dateValue = new Date(textValue)
      if (Number.isNaN(dateValue.getTime())) {
        throw new Error(`Filter "${fieldKey}" requires a date value`)
      }
      return sql<boolean>`
        ${existsPrefix}
          AND ${this.buildDateFilterSql(operator, dateValue)}
        )
      `
    }

    if (valueType === 'boolean') {
      const boolValue = ['true', '1', 'yes', 'y', 'ja'].includes(normalizedValue)
        ? true
        : ['false', '0', 'no', 'n', 'nein'].includes(normalizedValue)
          ? false
          : null
      if (boolValue === null) {
        throw new Error(`Filter "${fieldKey}" requires a boolean value`)
      }
      return sql<boolean>`
        ${existsPrefix}
          AND idx.value_bool = ${boolValue}
        )
      `
    }

    if (operator === 'contains') {
      return sql<boolean>`
        ${existsPrefix}
          AND idx.normalized_value ILIKE ${`%${normalizedValue}%`}
        )
      `
    }

    if (operator !== 'eq') {
      throw new Error(`Filter "${fieldKey}" does not support operator "${operator}"`)
    }

    return sql<boolean>`
      ${existsPrefix}
        AND idx.normalized_value = ${normalizedValue}
      )
    `
  }

  private buildNumberFilterSql(operator: UconnectorRecordFieldFilterOperator, value: number) {
    if (operator === 'eq') return sql`idx.value_number = ${value}`
    if (operator === 'gt') return sql`idx.value_number > ${value}`
    if (operator === 'gte') return sql`idx.value_number >= ${value}`
    if (operator === 'lt') return sql`idx.value_number < ${value}`
    if (operator === 'lte') return sql`idx.value_number <= ${value}`
    throw new Error(`Numeric filters do not support operator "${operator}"`)
  }

  private buildDateFilterSql(operator: UconnectorRecordFieldFilterOperator, value: Date) {
    if (operator === 'eq') return sql`idx.value_date = ${value}`
    if (operator === 'gt') return sql`idx.value_date > ${value}`
    if (operator === 'gte') return sql`idx.value_date >= ${value}`
    if (operator === 'lt') return sql`idx.value_date < ${value}`
    if (operator === 'lte') return sql`idx.value_date <= ${value}`
    throw new Error(`Date filters do not support operator "${operator}"`)
  }

  private buildFieldSortSql(
    tenantId: string,
    activationId: string,
    sort: UconnectorRecordQuerySort,
    valueType: UconnectorFieldValueType = 'string'
  ) {
    const fieldKey = sort.field_key?.trim()
    if (!fieldKey) return sql`uconnector_record.updated_at`

    if (valueType === 'number' || valueType === 'currency') {
      return sql`
        (
          SELECT idx.value_number
          FROM public.uconnector_record_field_index idx
          WHERE idx.record_id = uconnector_record.id
            AND idx.tenant_id = ${tenantId}
            AND idx.activation_id = ${activationId}
            AND idx.field_key = ${fieldKey}
          LIMIT 1
        )
      `
    }

    if (valueType === 'date' || valueType === 'datetime') {
      return sql`
        (
          SELECT idx.value_date
          FROM public.uconnector_record_field_index idx
          WHERE idx.record_id = uconnector_record.id
            AND idx.tenant_id = ${tenantId}
            AND idx.activation_id = ${activationId}
            AND idx.field_key = ${fieldKey}
          LIMIT 1
        )
      `
    }

    return sql`
      (
        SELECT idx.normalized_value
        FROM public.uconnector_record_field_index idx
        WHERE idx.record_id = uconnector_record.id
          AND idx.tenant_id = ${tenantId}
          AND idx.activation_id = ${activationId}
          AND idx.field_key = ${fieldKey}
        LIMIT 1
      )
    `
  }

  private async upsertRecord(
    tenantId: string,
    activation: any,
    connection: any,
    syncRunId: string | null,
    payload: Record<string, unknown>
  ): Promise<UconnectorRecord> {
    const externalValue = getValueAtPath(payload, activation.external_id_path)
    const externalId = valueToDisplayString(externalValue, '').trim()
    if (!externalId) {
      throw new Error(`Record is missing external id path "${activation.external_id_path}"`)
    }

    const displayValue = getValueAtPath(payload, activation.display_path)
    const displayName = valueToDisplayString(displayValue, externalId)
    const payloadHash = hashPayload(payload)
    const existing = await (this.db as any)
      .selectFrom('uconnector_record')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('activation_id', '=', activation.id)
      .where('external_id', '=', externalId)
      .executeTakeFirst()

    let row: any
    let changeType: 'inserted' | 'updated' | 'snapshot' = 'snapshot'
    if (existing) {
      changeType = existing.payload_hash === payloadHash ? 'snapshot' : 'updated'
      row = await (this.db as any)
        .updateTable('uconnector_record')
        .set({
          display_name: displayName,
          payload_hash: payloadHash,
          payload_json: jsonb(payload),
          last_sync_run_id: syncRunId,
          last_seen_at: new Date(),
          last_synced_at: new Date(),
          deleted_remote_at: null,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', existing.id)
        .returningAll()
        .executeTakeFirstOrThrow()
    } else {
      changeType = 'inserted'
      row = await (this.db as any)
        .insertInto('uconnector_record')
        .values({
          tenant_id: tenantId,
          connection_id: connection.id,
          activation_id: activation.id,
          resource_key: activation.resource_key,
          external_id: externalId,
          display_name: displayName,
          payload_hash: payloadHash,
          payload_json: jsonb(payload),
          last_sync_run_id: syncRunId,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
    }

    if (changeType !== 'snapshot') {
      await (this.db as any)
        .insertInto('uconnector_record_version')
        .values({
          tenant_id: tenantId,
          record_id: row.id,
          sync_run_id: syncRunId,
          change_type: changeType,
          payload_hash: payloadHash,
          payload_json: jsonb(payload),
        })
        .execute()
    }

    const objectRefId = await this.ensureObjectRefForRecord(tenantId, activation, connection, row)
    if (row.object_ref_id !== objectRefId) {
      row = await (this.db as any)
        .updateTable('uconnector_record')
        .set({ object_ref_id: objectRefId })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', row.id)
        .returningAll()
        .executeTakeFirstOrThrow()
    }

    await this.replaceRecordFieldIndex(tenantId, activation, connection, row.id, payload)

    return mapRecord(row)
  }

  private async replaceRecordFieldIndex(
    tenantId: string,
    activation: any,
    connection: any,
    recordId: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    const fieldMaps = await (this.db as any)
      .selectFrom('uconnector_field_map')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('activation_id', '=', activation.id)
      .where('direction', '!=', 'write')
      .execute()

    const fullText = buildFullText(payload)
    const indexRows = [
      ...buildFieldIndexRows(fieldMaps, payload),
      ...(fullText ? buildFullTextIndexRows(fullText) : []),
    ]
    await (this.db as any)
      .deleteFrom('uconnector_record_field_index')
      .where('tenant_id', '=', tenantId)
      .where('record_id', '=', recordId)
      .execute()

    if (indexRows.length === 0) return

    await (this.db as any)
      .insertInto('uconnector_record_field_index')
      .values(
        indexRows.map((row) => ({
          tenant_id: tenantId,
          connection_id: connection.id,
          activation_id: activation.id,
          record_id: recordId,
          resource_key: activation.resource_key,
          field_key: row.field_key,
          field_path: row.field_path,
          value_type: row.value_type,
          value_text: row.value_text,
          value_number: row.value_number,
          value_date: row.value_date,
          value_bool: row.value_bool,
          value_json:
            row.value_json === null || row.value_json === undefined ? null : jsonb(row.value_json),
          normalized_value: row.normalized_value,
        }))
      )
      .execute()
  }

  private async ensureObjectRefForRecord(
    tenantId: string,
    activation: any,
    connection: any,
    record: any
  ): Promise<string> {
    const existing = await (this.db as any)
      .selectFrom('object_ref')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', activation.object_type)
      .where('object_id', '=', record.id)
      .executeTakeFirst()

    const primaryHatId = await this.getPrimaryHatId(tenantId, connection.id)
    const ownerUserId = connection.canonical_scope_type === 'user' ? connection.canonical_owner_user_id : null
    if (connection.canonical_scope_type === 'user' && !ownerUserId) {
      throw new Error('CONNECTOR_PRIVATE_OWNER_REQUIRED: The personal source owner is missing.')
    }
    const visibilityScope = ownerUserId ? 'private' : 'tenant'
    if (existing) {
      if (existing.source_hash !== record.payload_hash || existing.owner_user_id !== ownerUserId ||
          existing.visibility_scope !== visibilityScope || existing.source_account_id !== connection.canonical_account_id) {
        await (this.db as any)
          .updateTable('object_ref')
          .set({
            source_hash: record.payload_hash,
            source_version: existing.source_version + 1,
            ai_enrichment_state: 'stale',
            source_external_id: record.external_id,
            active_hat_id: primaryHatId,
            owner_user_id: ownerUserId,
            visibility_scope: visibilityScope,
            source_account_id: connection.canonical_account_id ?? null,
          })
          .where('tenant_id', '=', tenantId)
          .where('id', '=', existing.id)
          .execute()
      }
      return existing.id
    }

    const row = await (this.db as any)
      .insertInto('object_ref')
      .values({
        tenant_id: tenantId,
        object_type: activation.object_type,
        object_id: record.id,
        source_kind: 'provider_synced',
        source_provider: 'uconnector',
        source_account_id: connection.canonical_account_id ?? null,
        owner_user_id: ownerUserId,
        visibility_scope: visibilityScope,
        source_external_id: record.external_id,
        active_hat_id: primaryHatId,
        source_hash: record.payload_hash,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow()

    return row.id
  }

  private async getPrimaryHatId(tenantId: string, connectionId: string): Promise<string | null> {
    const row = await (this.db as any)
      .selectFrom('uconnector_hat_assignment')
      .select(['hat_id'])
      .where('tenant_id', '=', tenantId)
      .where('connection_id', '=', connectionId)
      .orderBy('created_at', 'asc')
      .executeTakeFirst()

    return row?.hat_id ?? null
  }

  private async getHatIds(tenantId: string, connectionId: string): Promise<string[]> {
    const rows = await (this.db as any)
      .selectFrom('uconnector_hat_assignment')
      .select(['hat_id'])
      .where('tenant_id', '=', tenantId)
      .where('connection_id', '=', connectionId)
      .orderBy('created_at', 'asc')
      .execute()

    return rows.map((row: any) => row.hat_id)
  }

  private async resolveAuth(tenantId: string, connection: any) {
    const credentialId = connection.auth_mode === 'none' ? null : connection.credential_api_key_id
    const credential = credentialId
      ? await tenantApiKeyService.getTenantApiKey(tenantId, credentialId)
      : null

    return {
      mode: connection.auth_mode as UconnectorAuthMode,
      headerName: connection.auth_header_name,
      queryParamName: connection.auth_query_param_name,
      valueTemplate: connection.auth_value_template,
      apiKey: credential?.apiKey ?? null,
    }
  }

  private resolveStaticHeaders(connection: any): Record<string, string> {
    return sanitizeStaticHeaders(connection.metadata_json?.static_headers_json)
  }

  private async markConnectionVerification(
    tenantId: string,
    connectionId: string,
    authState: UconnectorAuthState,
    input: {
      context?: ConnectorContext
      auth?: ConnectionAuthCandidate
      fingerprint?: string
      probe?: Record<string, any>
      error?: Record<string, any>
      verifiedAt?: Date
      expected?: ConnectionVerificationFence
    }
  ): Promise<boolean> {
    const connection = await this.getConnectionRow(tenantId, connectionId)
    if (connection.canonical_connector_key && connection.canonical_connector_key !== 'legacy.uconnector') {
      const context = input.context
      const databaseContext = getDatabaseTenantContext()
      if (
        !context || context.tenant_id !== tenantId || databaseContext?.tenantId !== tenantId ||
        (context.principal.kind === 'human' && databaseContext.userId !== context.principal.id)
      ) {
        throw new Error('CONNECTOR_ACTOR_CONTEXT_REQUIRED: Verification requires the current server actor.')
      }
      return this.connections.recordGenericVerificationResult({
        context,
        legacyConnectionId: connectionId,
        expectedConfigRevision: input.expected?.configRevision ?? Number(connection.canonical_config_revision),
        expectedVerificationFence: {
          credential_api_key_id: input.expected?.credentialApiKeyId ?? connection.credential_api_key_id ?? null,
          credential_revision: input.expected?.credentialRevision ?? Number(connection.credential_revision ?? 0),
          auth_config_fingerprint: input.expected?.authConfigFingerprint ?? connection.auth_config_fingerprint ?? null,
        },
        result: {
          authState,
          auth: input.auth ? {
            mode: input.auth.mode,
            headerName: input.auth.headerName,
            queryParamName: input.auth.queryParamName,
            valueTemplate: input.auth.valueTemplate,
          } : undefined,
          fingerprint: input.fingerprint,
          probe: input.probe,
          error: input.error,
          verifiedAt: input.verifiedAt,
        },
      })
    }
    const verifiedAt = input.verifiedAt ?? (authState === 'verified' ? new Date() : null)
    const status =
      connection.status === 'paused'
        ? 'paused'
        : authState === 'verified'
          ? 'connected'
          : authState === 'rejected' || authState === 'unreachable'
            ? 'error'
            : 'draft'
    const statusMessage =
      authState === 'verified'
        ? null
        : authState === 'missing'
          ? 'Credentials are required before verification.'
          : authState === 'rejected'
            ? 'Authentication verification failed.'
            : authState === 'unreachable'
              ? 'Provider was unreachable during verification.'
              : authState === 'limited_permissions'
                ? 'Credentials cannot read the verification resource.'
                : authState === 'verifying'
                  ? connection.auth_mode === 'none' ? 'Verifying a public read.' : 'Verifying a protected authenticated read.'
                  : connection.auth_mode === 'none'
                    ? 'Connection requires a public read verification.'
                    : 'Connection requires a protected authenticated read verification.'
    const fingerprint = input.fingerprint ?? connection.auth_config_fingerprint ?? null
    const set: Record<string, any> = {
      auth_state: authState,
      status,
      status_message: statusMessage,
      health_checked_at: new Date(),
      last_tested_at: new Date(),
      health_probe_json: jsonb(input.probe ?? {}),
      health_error_json: input.error ? jsonb(input.error) : null,
      last_error_json: input.error ? jsonb(input.error) : null,
    }
    if (input.auth) {
      set.auth_mode = input.auth.mode
      set.auth_header_name = input.auth.mode === 'api_key_header' ? input.auth.headerName : null
      set.auth_query_param_name =
        input.auth.mode === 'api_key_query' ? input.auth.queryParamName : null
      set.auth_value_template = input.auth.valueTemplate ?? null
      set.auth_config_fingerprint = fingerprint
    }
    if (authState === 'verified' && verifiedAt) {
      set.auth_verified_revision = Number(connection.credential_revision ?? 0)
      set.auth_verified_config_fingerprint = fingerprint
      set.auth_verified_at = verifiedAt
      // Verification remains current until credentials/configuration change or
      // a later protected read rejects access. A future health worker may set
      // auth_stale_at explicitly; an arbitrary process-local TTL must not make
      // healthy connections disappear from the Capability Graph overnight.
      set.auth_stale_at = null
    } else if (authState !== 'verifying') {
      set.auth_verified_revision = null
      set.auth_verified_config_fingerprint = null
      set.auth_verified_at = null
      set.auth_stale_at = null
    }
    try {
      await this.connections.updateLegacyConnection({
        tenantId,
        actorId: null,
        connectionId,
        patch: set,
        ...(connection.mcp_url ? { expectedConfigRevision: input.expected?.configRevision } : {}),
        expectedVerificationFence: input.expected ? {
          credential_api_key_id: input.expected.credentialApiKeyId,
          credential_revision: input.expected.credentialRevision,
          auth_config_fingerprint: input.expected.authConfigFingerprint,
        } : undefined,
      })
      return true
    } catch (error) {
      if (['CONNECTION_VERIFICATION_INVALIDATED', 'CONNECTION_REVISION_CONFLICT']
        .includes((error as { code?: string }).code ?? '')) return false
      throw error
    }
  }

  private async recordProviderReadFailure(
    tenantId: string,
    connectionId: string,
    status: number,
    probe: Record<string, any>,
    expected?: ConnectionVerificationFence,
    context?: ConnectorContext
  ): Promise<void> {
    if (status !== 401 && status !== 403) return
    await this.markConnectionVerification(
      tenantId,
      connectionId,
      status === 401 ? 'rejected' : 'limited_permissions',
      {
        context,
        error: {
          code: status === 401 ? 'AUTHENTICATION_REJECTED' : 'LIMITED_PERMISSIONS',
          message:
            status === 401
              ? 'The provider rejected the configured credential.'
              : 'The provider denied access to this protected resource.',
        },
        probe: { ...probe, status },
        expected,
      }
    )
  }

  private async recordProviderReadSuccess(
    tenantId: string,
    connectionId: string,
    probe: Record<string, any>,
    expected?: ConnectionVerificationFence,
    context?: ConnectorContext
  ): Promise<void> {
    const connection = await this.getConnectionRow(tenantId, connectionId)
    if (connection.canonical_connector_key && connection.canonical_connector_key !== 'legacy.uconnector') {
      if (authStateForRow(connection) !== 'verified') return
      await this.markConnectionVerification(tenantId, connectionId, 'verified', {
        context,
        expected,
        probe,
        verifiedAt: connection.auth_verified_at ? new Date(connection.auth_verified_at) : undefined,
      })
      return
    }
    try {
      await this.connections.updateLegacyConnection({
        tenantId,
        actorId: null,
        connectionId,
        patch: {
          status: 'connected',
          status_message: null,
          health_checked_at: new Date(),
          health_probe_json: jsonb(probe),
          health_error_json: null,
          last_error_json: null,
        },
        expectedAuthState: 'verified',
        expectedVerificationFence: expected ? {
          credential_api_key_id: expected.credentialApiKeyId,
          credential_revision: expected.credentialRevision,
          auth_config_fingerprint: expected.authConfigFingerprint,
        } : undefined,
      })
    } catch (error) {
      if ((error as { code?: string }).code !== 'CONNECTION_VERIFICATION_INVALIDATED') throw error
    }
  }

  private async setConnectionError(
    tenantId: string,
    connectionId: string,
    errorJson: Record<string, any>
  ): Promise<void> {
    const connection = await this.getConnectionRow(tenantId, connectionId)
    const verified = authStateForRow(connection) === 'verified'
    await this.connections.updateLegacyConnection({
      tenantId,
      actorId: null,
      connectionId,
      patch: {
        status: verified ? 'connected' : 'draft',
        status_message: verified
          ? 'API access remains verified, but the latest discovery attempt failed.'
          : 'Discovery failed before API access was verified.',
        last_error_json: jsonb(errorJson),
      },
    })
  }

  private async replaceResources(
    tenantId: string,
    connectionId: string,
    discoveryRunId: string,
    resources: Array<Record<string, any>>,
    expectedConfigurationFingerprint?: string
  ): Promise<void> {
    const uniqueResources = Array.from(
      new Map(resources.map((resource) => [String(resource.resource_key), resource])).values()
    )

    await this.db.transaction().execute(async (trx) => {
      const connection = await (trx as any).selectFrom('uconnector_connection').selectAll()
        .where('tenant_id', '=', tenantId).where('id', '=', connectionId).forUpdate().executeTakeFirstOrThrow()
      const run = await (trx as any).selectFrom('uconnector_discovery_run').select(['id', 'created_at'])
        .where('tenant_id', '=', tenantId).where('connection_id', '=', connectionId)
        .where('id', '=', discoveryRunId).executeTakeFirstOrThrow()
      if (resources.length === 0 && !connection.mcp_url) {
        throw new Error('DISCOVERY_EMPTY: A successful discovery must contain usable operations.')
      }
      if (expectedConfigurationFingerprint &&
          expectedConfigurationFingerprint !== this.discoveryConfigurationFingerprint(connection)) {
        throw Object.assign(new Error('DISCOVERY_CONFIGURATION_CHANGED: The connection changed while discovery was running.'),
          { code: 'DISCOVERY_CONFIGURATION_CHANGED', statusCode: 409 })
      }
      const latest = await this.latestSuccessfulDiscovery(tenantId, connectionId, trx)
      if (latest && latest.id !== run.id &&
          (new Date(latest.created_at).getTime() > new Date(run.created_at).getTime() ||
            (new Date(latest.created_at).getTime() === new Date(run.created_at).getTime() && latest.id > run.id))) {
        throw Object.assign(new Error('DISCOVERY_SUPERSEDED: A newer discovery already completed.'),
          { code: 'DISCOVERY_SUPERSEDED', statusCode: 409 })
      }
      for (const resource of uniqueResources) {
        // Keep an owner's current opt-in/out when documentation is unchanged, including a
        // toggle committed while classification was running. Changed documentation never inherits it.
        const previous = await (trx as any).selectFrom('uconnector_resource')
          .select(['operations_json', 'discovery_run_id'])
          .where('tenant_id', '=', tenantId).where('connection_id', '=', connectionId)
          .where('resource_key', '=', resource.resource_key).forUpdate().executeTakeFirst()
        const sameMcpScope = !connection.mcp_url || (
          latest?.source_type === 'mcp' && previous?.discovery_run_id === latest.id &&
          latest.result_json?.connection_configuration_fingerprint === expectedConfigurationFingerprint
        )
        const operations = (resource.operations_json ?? []).map((operation: UconnectorResourceOperation) => {
          if (!sameMcpScope) return operation
          const old = (previous?.operations_json as UconnectorResourceOperation[] | undefined)?.find(candidate =>
            currentOperationEffect(candidate)?.operation_fingerprint === operationEffectFingerprint(operation))
          return old ? { ...operation, effect_assessment: old.effect_assessment } : operation
        })
        const values = {
          tenant_id: tenantId,
          connection_id: connectionId,
          discovery_run_id: discoveryRunId,
          resource_key: resource.resource_key,
          display_name: resource.display_name,
          description: resource.description ?? null,
          source_type: resource.source_type,
          sample_path: resource.sample_path ?? null,
          operations_json: jsonb(operations),
          schema_json: jsonb(resource.schema_json ?? {}),
          raw_json: jsonb(resource.raw_json ?? {}),
        }

        await (trx as any)
          .insertInto('uconnector_resource')
          .values(values)
          .onConflict((conflict: any) =>
            conflict.columns(['tenant_id', 'connection_id', 'resource_key']).doUpdateSet({
              discovery_run_id: discoveryRunId,
              display_name: values.display_name,
              description: values.description,
              source_type: values.source_type,
              sample_path: values.sample_path,
              operations_json: values.operations_json,
              schema_json: values.schema_json,
              raw_json: values.raw_json,
            })
          )
          .execute()
      }
      // Publish the snapshot together with all upserts. Retained historical resources
      // and activations are never deleted; current readers select this completed run.
      await (trx as any).updateTable('uconnector_discovery_run')
        .set({ status: 'completed', completed_at: new Date() })
        .where('tenant_id', '=', tenantId).where('connection_id', '=', connectionId)
        .where('id', '=', discoveryRunId).execute()
    })
  }

  private capPreview(data: any, limit: number): any {
    if (Array.isArray(data)) {
      return data.slice(0, limit)
    }
    if (Array.isArray(data?.data)) {
      return {
        ...data,
        data: data.data.slice(0, limit),
      }
    }
    if (Array.isArray(data?.items)) {
      return {
        ...data,
        items: data.items.slice(0, limit),
      }
    }
    return data
  }
}

export const universalConnectorService = new UniversalConnectorService()
