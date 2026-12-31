import type { ConnectorContext, ConnectorReadTotal, ReadBinding } from '../contracts'
import { readPipedriveDealDiscussion } from './PipedriveDiscussionRead'
import type {
  CompiledConnectorDefinition,
  CompiledConnectorReadBinding,
  CompiledConnectorReadOperation,
  CompiledConnectorDealUpdateDefinition,
  CompiledConnectorDealStatusUpdateOperation,
  ConnectorDefinitionAuthProfile,
} from '../ConnectorDefinitionCompiler'
import { hashToolBrokerWriteValue } from '../../toolbroker/writes/contracts'
import { ToolBrokerWriteError } from '../../toolbroker/writes/errors'
import { ToolBrokerError } from '../../toolbroker/errors/ToolBrokerError'
import {
  applyPathTemplate,
  appendQueryParams,
  checkSingleRecordReadResult,
  extractRecordsFromResponse,
  getValueAtPath,
  normalizeFieldIndexValue,
  pathTemplateTargetsSingleRecord,
  requestedSingleRecordId,
} from '../../services/uconnector/recordUtils'
import {
  UniversalConnectorHttpClient,
  universalConnectorHttpClient,
  type UconnectorFetchResult,
  type UconnectorHttpAuth,
} from '../../services/uconnector/UniversalConnectorHttpClient'

export interface AuthorizedGenericHttpReadConnection {
  id: string
  tenantId: string
  connectorKey: string
  definitionRevisionId: string
  baseOrigin: string
  configRevision: number
  credentialRevision: number | null
}

export interface AuthorizedGenericHttpReadResolution {
  connection: AuthorizedGenericHttpReadConnection
  compiledDefinition: CompiledConnectorDefinition
  /** Ephemeral credential material returned only after the resolver authorizes this read. */
  auth: UconnectorHttpAuth
}

export interface AuthorizedGenericHttpReadResolver {
  resolveRead(input: {
    context: ConnectorContext
    binding: ReadBinding
  }): Promise<AuthorizedGenericHttpReadResolution>
}

export interface GenericHttpDealUpdateBinding {
  /** Canonical account identity used by the confirmed mechanics. */
  connection_id: string
  /** Exact legacy transport row resolved from that canonical account. */
  legacy_connection_id: string
  capability: { id: 'crm.deal.update'; version: '1.0.0' }
  definition: { id: string; hash: string }
  adapter: { id: string; version: string; manifest_hash: string }
  operation_key: 'deal.update'
  external_target: { resource_key: 'deal'; external_id: string }
  config_revision: number
  credential_revision: number
  /** Legacy auth_verified_revision, separately bound from credential_revision. */
  auth_verified_revision: number
  auth_config_fingerprint: string
  write_authorization_revision: number
  parameters: { status: 'open' | 'won' | 'lost' }
  /** Historical proposals may lack a preimage; dispatch requires one. */
  preimage?: GenericHttpDealStatusPreimage
}

export interface GenericHttpDealStatusPreimage {
  values: { status: 'open' | 'won' | 'lost' }
  /** SHA-256 of the complete provider Deal record, not only the status field. */
  remote_hash: string
  observed_at: string
}

export interface AuthorizedGenericHttpDealUpdateResolution {
  /** `id` is the canonical account ID; legacy transport identity is a separate field below. */
  connection: AuthorizedGenericHttpReadConnection
  legacyConnectionId: string
  compiledDefinition: CompiledConnectorDealUpdateDefinition
  /** Mechanics reopened from the confirmed artifact under the active dispatch fence. */
  persistedBinding: GenericHttpDealUpdateBinding
  /** Revisions are re-read by the authorization owner before ephemeral credentials are returned. */
  authVerifiedRevision: number
  authConfigFingerprint: string
  writeAuthorizationRevision: number
  auth: UconnectorHttpAuth
}

export interface AuthorizedGenericHttpDealUpdateResolver {
  resolveDealUpdate(input: {
    context: ConnectorContext
    binding: GenericHttpDealUpdateBinding
  }): Promise<AuthorizedGenericHttpDealUpdateResolution>
}

export interface GenericHttpDealStatusUpdateResult {
  connection_id: string
  connector_key: string
  definition_id: string
  definition_hash: string
  operation_key: string
  external_target: { resource_key: 'deal'; external_id: string }
  status: number
  ok: boolean
  response_url: string
  response_body_bytes: number
  observed_at: string
}

export interface GenericHttpReadInput {
  context: ConnectorContext
  binding: ReadBinding
  /** Provider-independent values. Only compiled path/query names are dispatched. */
  parameters: Readonly<Record<string, unknown>>
  /** Decoded internal provider cursor; callers must sign/validate cursors before exposing them. */
  cursor: string | null
  signal?: AbortSignal
}

export interface GenericHttpReadResult {
  connection_id: string
  connector_key: string
  definition_id: string
  definition_hash: string
  operation_key: string
  response: Pick<UconnectorFetchResult<unknown>, 'status' | 'url' | 'bodyBytes' | 'data'>
  records: Record<string, unknown>[]
  /** Canonical projection from the exact compiled field maps; raw provider records remain intact. */
  canonical_records: Record<string, unknown>[]
  has_more: boolean | null
  /** Internal provider cursor. The caller must bind it to the read context before returning it. */
  continuation: { kind: 'provider_cursor'; value: string } | null
  applied_parameters: string[]
  unsupported_parameters: string[]
  total?: ConnectorReadTotal
  observed_at: string
  coverage: {
    status: 'complete' | 'partial' | 'unknown'
    negative_claim_allowed: boolean
    reason: 'provider_has_more_pages' | 'pagination_unknown' | 'unsupported_parameters' | null
  }
}

function assertRecordObjects(
  records: readonly unknown[]
): asserts records is Record<string, unknown>[] {
  if (records.some((record) => !record || typeof record !== 'object' || Array.isArray(record))) {
    throw new Error('Provider response contains non-object record entries')
  }
}

function isScalarParameter(value: unknown): value is string | number | boolean {
  return (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
}

function assertAllowedAuthProfile(
  auth: UconnectorHttpAuth,
  profiles: readonly ConnectorDefinitionAuthProfile[]
): void {
  if (!auth.apiKey?.trim()) throw new Error('Connector credentials are unavailable for this read')

  const matches = profiles.some((profile) => {
    if (profile.kind === 'api_key_header') {
      return (
        auth.mode === 'api_key_header' &&
        auth.headerName?.trim().toLowerCase() === profile.header_name.toLowerCase()
      )
    }
    if (profile.kind === 'api_key_query') {
      const queryParameter = auth.queryParamName?.trim() || 'api_token'
      return auth.mode === 'api_key_query' && queryParameter === profile.query_parameter
    }
    if (profile.kind === 'bearer' || profile.kind === 'oauth2') {
      // OAuth access tokens use the existing bearer transport after the resolver handles the
      // provider profile and refresh lifecycle.
      return auth.mode === 'bearer'
    }
    return false
  })

  if (!matches)
    throw new Error('Resolved connector authentication is not allowed by its definition')
}

function assertOriginOnlyHttps(baseOrigin: string): URL {
  let origin: URL
  try {
    origin = new URL(baseOrigin)
  } catch {
    throw new Error('Authorized connector origin is invalid')
  }
  if (
    origin.protocol !== 'https:' ||
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash
  ) {
    throw new Error('Generic connector reads require an approved HTTPS origin without a base path')
  }
  return origin
}

function assertCompiledBinding(
  resolution: AuthorizedGenericHttpReadResolution,
  input: GenericHttpReadInput
): {
  connection: AuthorizedGenericHttpReadConnection
  definition: CompiledConnectorDefinition
  operation: CompiledConnectorReadOperation
  semanticBinding: CompiledConnectorReadBinding
  origin: URL
} {
  const { connection, compiledDefinition: definition } = resolution
  const binding = input.binding
  if (
    input.context.tenant_id !== connection.tenantId ||
    binding.connection_id !== connection.id ||
    binding.definition_id !== connection.definitionRevisionId ||
    definition.revision.id !== connection.definitionRevisionId ||
    definition.revision.id !== binding.definition_id ||
    definition.revision.content_hash !== binding.definition_hash ||
    definition.revision.connector_key !== connection.connectorKey ||
    connection.configRevision !== binding.config_revision ||
    connection.credentialRevision !== binding.credential_revision
  ) {
    throw new Error('Connector read binding is stale or does not match the authorized connection')
  }
  if (
    definition.revision.owner_scope === 'tenant' &&
    definition.revision.tenant_id !== input.context.tenant_id
  ) {
    throw new Error('Connector definition is not visible to the authorized tenant')
  }
  if (definition.require_https !== true) {
    throw new Error('Generic connector reads require HTTPS')
  }

  const operation = definition.operations[binding.operation_key]
  if (!operation) throw new Error('Connector operation is not present in the compiled definition')
  const semanticBinding = operation.bindings.find(
    (candidate) =>
      candidate.capability_id === binding.capability_id &&
      candidate.capability_version === binding.capability_version &&
      candidate.adapter_id === binding.adapter_id &&
      candidate.adapter_version === binding.adapter_version &&
      candidate.operation === binding.operation_key
  )
  if (!semanticBinding) {
    throw new Error('Connector operation is not bound to this canonical capability and adapter')
  }
  return {
    connection,
    definition,
    operation,
    semanticBinding,
    origin: assertOriginOnlyHttps(connection.baseOrigin),
  }
}

function assertExactObjectKeys(value: Record<string, unknown>, expected: readonly string[]): void {
  const actual = Object.keys(value).sort()
  const sortedExpected = [...expected].sort()
  if (
    actual.length !== sortedExpected.length ||
    actual.some((key, index) => key !== sortedExpected[index])
  ) {
    throw new Error('Connector update contains undeclared fields')
  }
}

function assertExactDealUpdateBindingShape(binding: GenericHttpDealUpdateBinding): void {
  const expectedKeys = [
    'connection_id',
    'legacy_connection_id',
    'capability',
    'definition',
    'adapter',
    'operation_key',
    'external_target',
    'config_revision',
    'credential_revision',
    'auth_verified_revision',
    'auth_config_fingerprint',
    'write_authorization_revision',
    'parameters',
  ]
  if (Object.hasOwn(binding, 'preimage')) expectedKeys.push('preimage')
  assertExactObjectKeys(binding as unknown as Record<string, unknown>, expectedKeys)
  assertExactObjectKeys(binding.capability, ['id', 'version'])
  assertExactObjectKeys(binding.definition, ['id', 'hash'])
  assertExactObjectKeys(binding.adapter, ['id', 'version', 'manifest_hash'])
  assertExactObjectKeys(binding.external_target, ['resource_key', 'external_id'])
  assertExactObjectKeys(binding.parameters as unknown as Record<string, unknown>, ['status'])
  if (binding.preimage) {
    assertExactObjectKeys(binding.preimage as unknown as Record<string, unknown>, [
      'values',
      'remote_hash',
      'observed_at',
    ])
    assertExactObjectKeys(binding.preimage.values as unknown as Record<string, unknown>, ['status'])
    const observedAt = new Date(binding.preimage.observed_at)
    if (
      !['open', 'won', 'lost'].includes(binding.preimage.values.status) ||
      !/^[a-f0-9]{64}$/.test(binding.preimage.remote_hash) ||
      !Number.isFinite(observedAt.getTime()) ||
      observedAt.toISOString() !== binding.preimage.observed_at
    ) {
      throw new Error('Connector Deal status preimage is invalid')
    }
  }
  assertDealUpdateMechanicsShape(binding)
}

function assertDealUpdateMechanicsShape(binding: GenericHttpDealUpdateBinding): void {
  const externalId = binding.external_target.external_id
  if (
    binding.capability.id !== 'crm.deal.update' ||
    binding.capability.version !== '1.0.0' ||
    binding.operation_key !== 'deal.update' ||
    binding.external_target.resource_key !== 'deal' ||
    !binding.connection_id ||
    !binding.legacy_connection_id ||
    !binding.definition.id ||
    !/^[a-f0-9]{64}$/.test(binding.definition.hash) ||
    !binding.adapter.id ||
    !binding.adapter.version ||
    !/^[a-f0-9]{64}$/.test(binding.adapter.manifest_hash) ||
    !Number.isSafeInteger(binding.config_revision) ||
    !Number.isSafeInteger(binding.credential_revision) ||
    !Number.isSafeInteger(binding.auth_verified_revision) ||
    !Number.isSafeInteger(binding.write_authorization_revision) ||
    binding.config_revision < 1 ||
    binding.credential_revision < 1 ||
    binding.auth_verified_revision !== binding.credential_revision ||
    binding.auth_verified_revision < 0 ||
    binding.write_authorization_revision < 0 ||
    !/^[a-f0-9]{64}$/.test(binding.auth_config_fingerprint) ||
    typeof externalId !== 'string' ||
    externalId.length === 0 ||
    externalId.length > 500 ||
    externalId.trim() !== externalId ||
    externalId === '.' ||
    externalId === '..' ||
    /[\\/?#\u0000-\u001f\u007f]/.test(externalId)
  ) {
    throw new Error('Connector update mechanics are not a valid exact deal status binding')
  }
}

function assertSameDealUpdateBinding(
  input: GenericHttpDealUpdateBinding,
  persisted: GenericHttpDealUpdateBinding
): void {
  const same =
    input.connection_id === persisted.connection_id &&
    input.legacy_connection_id === persisted.legacy_connection_id &&
    input.capability.id === persisted.capability.id &&
    input.capability.version === persisted.capability.version &&
    input.definition.id === persisted.definition.id &&
    input.definition.hash === persisted.definition.hash &&
    input.adapter.id === persisted.adapter.id &&
    input.adapter.version === persisted.adapter.version &&
    input.adapter.manifest_hash === persisted.adapter.manifest_hash &&
    input.operation_key === persisted.operation_key &&
    input.external_target.resource_key === persisted.external_target.resource_key &&
    input.external_target.external_id === persisted.external_target.external_id &&
    input.config_revision === persisted.config_revision &&
    input.credential_revision === persisted.credential_revision &&
    input.auth_verified_revision === persisted.auth_verified_revision &&
    input.auth_config_fingerprint === persisted.auth_config_fingerprint &&
    input.write_authorization_revision === persisted.write_authorization_revision &&
    input.parameters.status === persisted.parameters.status &&
    ((!input.preimage && !persisted.preimage) ||
      (Boolean(input.preimage && persisted.preimage) &&
        hashToolBrokerWriteValue(input.preimage) === hashToolBrokerWriteValue(persisted.preimage)))
  if (!same) {
    throw new Error('Connector update does not match the confirmed persisted mechanics')
  }
}

function assertCompiledDealStatusUpdate(
  resolution: AuthorizedGenericHttpDealUpdateResolution,
  input: GenericHttpDealStatusUpdateInput
): {
  connection: AuthorizedGenericHttpReadConnection
  definition: CompiledConnectorDealUpdateDefinition
  operation: CompiledConnectorDealStatusUpdateOperation
  origin: URL
} {
  const { connection, compiledDefinition: definition } = resolution
  const { binding } = input
  if (
    input.context.tenant_id !== connection.tenantId ||
    binding.connection_id !== connection.id ||
    binding.legacy_connection_id !== resolution.legacyConnectionId ||
    binding.definition.id !== connection.definitionRevisionId ||
    definition.revision.id !== connection.definitionRevisionId ||
    definition.revision.id !== binding.definition.id ||
    definition.revision.content_hash !== binding.definition.hash ||
    definition.revision.connector_key !== connection.connectorKey ||
    connection.configRevision !== binding.config_revision ||
    connection.credentialRevision !== binding.credential_revision ||
    resolution.authVerifiedRevision !== binding.auth_verified_revision ||
    resolution.authConfigFingerprint !== binding.auth_config_fingerprint ||
    resolution.writeAuthorizationRevision !== binding.write_authorization_revision
  ) {
    throw new Error('Connector write binding is stale or does not match the authorized connection')
  }
  if (
    definition.revision.owner_scope === 'tenant' &&
    definition.revision.tenant_id !== input.context.tenant_id
  ) {
    throw new Error('Connector definition is not visible to the authorized tenant')
  }
  if (definition.require_https !== true) {
    throw new Error('Generic connector writes require HTTPS')
  }
  if (
    binding.capability.id !== 'crm.deal.update' ||
    binding.capability.version !== '1.0.0' ||
    binding.operation_key !== 'deal.update' ||
    binding.external_target.resource_key !== 'deal'
  ) {
    throw new Error('Connector write is not the exact authorized deal status update')
  }
  const operation = definition.write_operations[binding.operation_key]
  if (!operation) throw new Error('Connector deal update is not present in the compiled definition')
  const semanticBinding = operation.bindings.find(
    (candidate) =>
      candidate.capability_id === binding.capability.id &&
      candidate.capability_version === binding.capability.version &&
      candidate.adapter_id === binding.adapter.id &&
      candidate.adapter_version === binding.adapter.version &&
      candidate.adapter_manifest_hash === binding.adapter.manifest_hash &&
      candidate.operation === binding.operation_key
  )
  if (!semanticBinding) {
    throw new Error('Connector deal update is not bound to the authorized canonical adapter')
  }
  if (operation.method !== 'PATCH' || operation.role !== 'update') {
    throw new Error('Connector deal update must use its compiled PATCH update operation')
  }
  if (
    operation.path_parameters.length !== 1 ||
    operation.path_parameters[0] !== operation.target.path_parameter ||
    operation.target.resource_key !== binding.external_target.resource_key ||
    !operation.body_fields.some((field) => field.canonical_field === 'status')
  ) {
    throw new Error('Compiled connector update does not identify one exact deal target and status')
  }
  const externalId = binding.external_target.external_id
  if (
    typeof externalId !== 'string' ||
    externalId.length === 0 ||
    externalId.length > 500 ||
    externalId.trim() !== externalId ||
    externalId === '.' ||
    externalId === '..' ||
    /[\\/?#\u0000-\u001f\u007f]/.test(externalId)
  ) {
    throw new Error('Connector deal target must be one exact safe path segment')
  }
  const origin = assertOriginOnlyHttps(connection.baseOrigin)
  return { connection, definition, operation, origin }
}

export interface GenericHttpDealStatusUpdateInput {
  context: ConnectorContext
  binding: GenericHttpDealUpdateBinding
  signal?: AbortSignal
}

function targetRecordReadFailure(): ToolBrokerWriteError {
  return new ToolBrokerWriteError(
    'WRITE_REVALIDATION_FAILED',
    'The exact provider Deal could not be verified before the status update.',
    {
      issues: [
        {
          code: 'TARGET_RECORD_READ_FAILED',
          field: 'target_record',
          message: 'The exact provider Deal could not be read and verified.',
        },
      ],
    }
  )
}

function targetRecordChanged(): ToolBrokerWriteError {
  return new ToolBrokerWriteError(
    'WRITE_REVALIDATION_FAILED',
    'The exact provider Deal changed after the proposal was prepared.',
    {
      issues: [
        {
          code: 'TARGET_RECORD_CHANGED',
          field: 'target_record',
          message: 'The exact provider Deal no longer matches its confirmed preimage.',
        },
      ],
    }
  )
}

function targetRecordPreimageMissing(): ToolBrokerWriteError {
  return new ToolBrokerWriteError(
    'WRITE_REVALIDATION_FAILED',
    'The historical proposal has no provider Deal preimage and cannot be executed safely.',
    {
      issues: [
        {
          code: 'TARGET_RECORD_PREIMAGE_MISSING',
          field: 'target_record',
          message: 'The confirmed proposal does not contain a verified provider Deal preimage.',
        },
      ],
    }
  )
}

function assertDealReadOperation(
  definition: CompiledConnectorDealUpdateDefinition
): { operation: CompiledConnectorReadOperation; binding: CompiledConnectorReadBinding } {
  const operation = definition.operations['deal.get']
  const binding = operation?.bindings.find(
    (candidate) =>
      candidate.capability_id === 'crm.deal.read' &&
      candidate.capability_version === '1.0.0' &&
      candidate.normalized_schema === 'crm.deal.v1' &&
      candidate.adapter_id === 'pipedrive.crm.deal.read' &&
      candidate.adapter_version === '1.0.0' &&
      candidate.operation === 'deal.get'
  )
  if (
    !operation ||
    !binding ||
    operation.method !== 'GET' ||
    operation.path_parameters.length !== 1 ||
    operation.path_parameters[0] !== 'id' ||
    operation.query_parameters.length !== 0 ||
    operation.pagination.kind !== 'none' ||
    !pathTemplateTargetsSingleRecord(operation.path)
  ) {
    throw targetRecordReadFailure()
  }
  return { operation, binding }
}

function buildOperationUrl(input: {
  origin: URL
  operation: CompiledConnectorReadOperation
  parameters: Readonly<Record<string, unknown>>
  cursor: string | null
  auth: UconnectorHttpAuth
  semanticBinding: CompiledConnectorReadBinding
}): { url: URL; pathParameters: Record<string, string>; applied: string[]; unsupported: string[] } {
  const pathNames = input.operation.path_parameters
  const queryNames = input.operation.query_parameters
  if (pathNames.some((name) => queryNames.includes(name))) {
    throw new Error('Connector operation reuses a parameter as both path and query input')
  }

  const authQueryName =
    input.auth.mode === 'api_key_query' ? input.auth.queryParamName?.trim() || 'api_token' : null
  if (authQueryName && queryNames.includes(authQueryName)) {
    throw new Error('Connector API-key query parameter conflicts with an operation parameter')
  }

  const pagination = input.operation.pagination
  if (pagination.kind === 'none' && input.cursor !== null) {
    throw new Error('This connector operation does not support cursor continuation')
  }
  if (pagination.kind === 'cursor' && !queryNames.includes(pagination.request_parameter)) {
    throw new Error('Compiled connector pagination cursor is outside its query allowlist')
  }
  const cursorName = pagination.kind === 'cursor' ? pagination.request_parameter : null
  const pathParameters: Record<string, string> = {}
  const queryParameters: Record<string, string | number | boolean> = {}
  const applied: string[] = []
  const unsupported: string[] = []
  const declared = new Set([...pathNames, ...queryNames])

  for (const [name, value] of Object.entries(input.parameters)) {
    if (name === cursorName) {
      throw new Error('Pagination cursors must use the dedicated cursor input')
    }
    if (!declared.has(name)) {
      if (input.semanticBinding.unsupported_filters !== 'surface_as_unsupported') {
        throw new Error(`Connector operation does not support parameter "${name}"`)
      }
      unsupported.push(name)
      continue
    }
    if (!isScalarParameter(value) || value === '') {
      throw new Error(`Connector operation parameter "${name}" must be a non-empty scalar`)
    }
    if (pathNames.includes(name)) {
      const pathValue = String(value)
      if (pathValue === '.' || pathValue === '..') {
        throw new Error(`Connector path parameter \"${name}\" must be one safe path segment`)
      }
      pathParameters[name] = pathValue
    } else {
      queryParameters[name] = value
    }
    applied.push(name)
  }

  const missingPath = pathNames.filter((name) => !(name in pathParameters))
  if (missingPath.length > 0) {
    throw new Error(`Connector operation is missing path parameter "${missingPath[0]}"`)
  }
  if (cursorName && input.cursor !== null) {
    if (!input.cursor.trim()) throw new Error('Connector pagination cursor is invalid')
    queryParameters[cursorName] = input.cursor
    applied.push(cursorName)
  }

  const path = applyPathTemplate(input.operation.path, pathParameters)
  const queryPath = appendQueryParams(path, queryParameters)
  const url = new URL(queryPath, input.origin)
  if (url.origin !== input.origin.origin || url.protocol !== 'https:') {
    throw new Error('Connector operation escaped its authorized HTTPS origin')
  }
  return { url, pathParameters, applied, unsupported }
}

function readRecords(
  data: unknown,
  operation: CompiledConnectorReadOperation,
  pathParameters: Record<string, string>,
  connectorKey?: string
): Record<string, unknown>[] {
  const rooted = getValueAtPath(data, operation.response_root_path)
  // The measured Pipedrive comments response uses null for an explicitly terminal empty list.
  if (rooted === null && connectorKey === 'pipedrive' &&
    operation.key === 'interaction.comments' && operation.path === '/api/v1/notes/{id}/comments' &&
    getValueAtPath(data, 'success') === true && operation.pagination.kind === 'cursor' &&
    operation.pagination.response_has_more_path &&
    getValueAtPath(data, operation.pagination.response_has_more_path) === false) return []
  if (typeof rooted === 'undefined' || rooted === null) {
    throw new Error('Provider response is missing the declared response root')
  }

  let records: Record<string, unknown>[]
  if (operation.response_shape === 'record') {
    if (typeof rooted !== 'object' || Array.isArray(rooted)) {
      throw new Error('Provider record response root must be an object')
    }
    return [rooted as Record<string, unknown>]
  }
  if (pathTemplateTargetsSingleRecord(operation.path)) {
    records = extractRecordsFromResponse(rooted, undefined, true)
    assertRecordObjects(records)
    const violation = checkSingleRecordReadResult(
      records,
      requestedSingleRecordId(operation.path, pathParameters)
    )
    if (violation) {
      throw new Error(
        `Provider detail response failed exact-record validation (${violation.reason})`
      )
    }
    return records
  }

  if (!Array.isArray(rooted)) {
    throw new Error('Provider list response root must be an array of records')
  }
  assertRecordObjects(rooted)
  records = extractRecordsFromResponse(rooted)
  if (records.length !== rooted.length) {
    throw new Error('Provider list response contains non-record entries')
  }
  return records
}

function assertMappedFieldTypes(
  records: readonly Record<string, unknown>[],
  binding: CompiledConnectorReadBinding
): void {
  for (const [index, record] of records.entries()) {
    for (const field of binding.field_maps) {
      const raw = getValueAtPath(record, field.external_path)
      if (typeof raw === 'undefined') {
        throw new Error(
          `Provider response record ${index + 1} is missing mapped field "${field.field_key}"`
        )
      }
      if (raw === null) continue

      const normalized = normalizeFieldIndexValue(field, record)
      const valid =
        field.value_type === 'string'
          ? typeof raw === 'string'
          : field.value_type === 'number' || field.value_type === 'currency'
            ? normalized?.value_number !== null && normalized?.value_number !== undefined
            : field.value_type === 'boolean'
              ? normalized?.value_bool !== null && normalized?.value_bool !== undefined
              : field.value_type === 'date' || field.value_type === 'datetime'
                ? normalized?.value_date !== null && normalized?.value_date !== undefined
                : field.value_type === 'array'
                  ? Array.isArray(raw)
                  : field.value_type === 'object'
                    ? typeof raw === 'object' && !Array.isArray(raw)
                    : true
      if (!valid) {
        throw new Error(
          `Provider response mapped field "${field.field_key}" does not match its declared type`
        )
      }
    }
  }
}

function projectCanonicalRecords(
  records: readonly Record<string, unknown>[],
  binding: CompiledConnectorReadBinding
): Record<string, unknown>[] {
  return records.map((record) => {
    const projection: Record<string, unknown> = {}
    for (const field of binding.field_maps) {
      const value = getValueAtPath(record, field.external_path)
      // Missing values are rejected by assertMappedFieldTypes before this projection. Preserve
      // explicit nulls because null has different semantics from an absent provider field.
      projection[field.field_key] = value
    }
    return projection
  })
}

function readPagination(
  data: unknown,
  operation: CompiledConnectorReadOperation
): { hasMore: boolean | null; continuation: GenericHttpReadResult['continuation'] } {
  if (operation.pagination.kind === 'none') return { hasMore: false, continuation: null }
  if (operation.pagination.response_has_more_path) {
    const hasMore = getValueAtPath(data, operation.pagination.response_has_more_path)
    if (typeof hasMore !== 'boolean') {
      throw new ToolBrokerError({
        code: 'PROVIDER_RESPONSE_INVALID',
        message: 'Our connector adapter rejected the response because its declared pagination metadata is missing or invalid.',
        retryable: false,
        safe_details: {
          fault_origin: 'response_contract_validation',
          operation_key: operation.key,
          operation_path_template: operation.path,
          pagination_metadata_path: operation.pagination.response_has_more_path,
          pagination_metadata_type: hasMore === null ? 'null' : typeof hasMore,
        },
      })
    }
    if (!hasMore) return { hasMore: false, continuation: null }

    const cursor = getValueAtPath(data, operation.pagination.response_cursor_path)
    if (typeof cursor === 'string' && cursor.trim()) {
      return { hasMore: true, continuation: { kind: 'provider_cursor', value: cursor } }
    }
    if (typeof cursor === 'number' && Number.isFinite(cursor)) {
      return { hasMore: true, continuation: { kind: 'provider_cursor', value: String(cursor) } }
    }
    throw new ToolBrokerError({
      code: 'PROVIDER_RESPONSE_INVALID',
      message: 'Our connector adapter rejected the response because it declares another page without a valid continuation cursor.',
      retryable: false,
      safe_details: {
        fault_origin: 'response_contract_validation',
        operation_key: operation.key,
        operation_path_template: operation.path,
        pagination_metadata_path: operation.pagination.response_cursor_path,
        pagination_metadata_type: cursor === null ? 'null' : typeof cursor,
      },
    })
  }
  const cursor = getValueAtPath(data, operation.pagination.response_cursor_path)
  if (typeof cursor === 'undefined') {
    return {
      hasMore: operation.pagination.cursor_absent_means_end === true ? false : null,
      continuation: null,
    }
  }
  if (cursor === null) return { hasMore: false, continuation: null }
  if (typeof cursor === 'string' && cursor.trim()) {
    return { hasMore: true, continuation: { kind: 'provider_cursor', value: cursor } }
  }
  if (typeof cursor === 'number' && Number.isFinite(cursor)) {
    return { hasMore: true, continuation: { kind: 'provider_cursor', value: String(cursor) } }
  }
  return { hasMore: null, continuation: null }
}

function coverageFor(input: {
  hasMore: boolean | null
  unsupported: readonly string[]
}): GenericHttpReadResult['coverage'] {
  if (input.unsupported.length > 0) {
    return {
      status: 'partial',
      negative_claim_allowed: false,
      reason: 'unsupported_parameters',
    }
  }
  if (input.hasMore === null) {
    return { status: 'unknown', negative_claim_allowed: false, reason: 'pagination_unknown' }
  }
  if (input.hasMore) {
    return { status: 'partial', negative_claim_allowed: false, reason: 'provider_has_more_pages' }
  }
  return { status: 'complete', negative_claim_allowed: true, reason: null }
}

/**
 * Executes compiled reads and a bounded Deal status update through injected authorization owners.
 * The update transport is reserved for the existing confirmed-write fence; it adds no gateway.
 * Provider-specific normalization remains with ProviderAdapter.normalize().
 */
export class GenericHttpAdapter {
  constructor(
    private readonly resolver: AuthorizedGenericHttpReadResolver,
    private readonly http: UniversalConnectorHttpClient = universalConnectorHttpClient,
    private readonly dealUpdateResolver?: AuthorizedGenericHttpDealUpdateResolver
  ) {}

  async executeRead(input: GenericHttpReadInput): Promise<GenericHttpReadResult> {
    const resolution = await this.resolver.resolveRead({ context: input.context, binding: input.binding })
    const authorized = assertCompiledBinding(resolution, input)
    if (!authorized.operation.read_composition) {
      if (authorized.connection.connectorKey === 'pipedrive' &&
        authorized.operation.key === 'deal.list' && authorized.operation.path === '/api/v2/deals') {
        return this.executeCountedPipedriveRead(input, resolution, 'deals')
      }
      return this.executeReadPage(input, resolution)
    }
    assertAllowedAuthProfile(resolution.auth, authorized.definition.auth_profiles)
    const request = buildOperationUrl({
      origin: authorized.origin, operation: authorized.operation, parameters: input.parameters,
      cursor: input.cursor, auth: resolution.auth, semanticBinding: authorized.semanticBinding,
    })
    const composition = authorized.operation.read_composition
    if (composition.kind === 'pipedrive_assigned_activities' || composition.kind === 'pipedrive_owned_deals') {
      const parameters = { ...input.parameters }
      // Account-wide results also need this identity to establish which assignees/creators
      // are the connected provider user. Resolving it does not narrow the requested scope.
      const me = await this.executeReadPage({
        ...input, binding: { ...input.binding, operation_key: composition.connected_user_operation },
        parameters: {}, cursor: null,
      }, resolution)
      const connectedUser = me.records[0]
      if (getValueAtPath(me.response.data, 'success') !== true || me.records.length !== 1 ||
        typeof connectedUser?.id !== 'number' || !Number.isSafeInteger(connectedUser.id) || connectedUser.id < 1) {
        throw new Error('Pipedrive connected user response has no valid user id')
      }
      if (parameters[composition.assignment_parameter] === 'me') {
        parameters[composition.assignment_parameter] = connectedUser.id
      }
      const scope = composition.kind === 'pipedrive_owned_deals' ? 'deals' : 'activities'
      const page = await this.executeCountedPipedriveRead({ ...input, parameters }, resolution, scope)
      const records = page.records.map((record) => ({ ...record,
        ...(scope === 'activities' && record.owner_id === connectedUser.id ? { assigned_user_name: connectedUser.name } : {}),
      }))
      return { ...page, records, canonical_records: projectCanonicalRecords(records, authorized.semanticBinding),
        total: { ...page.total!, connected_user_id: connectedUser.id },
      }
    }
    const discussion = await readPipedriveDealDiscussion({
      operation: authorized.operation, parameters: input.parameters, cursor: input.cursor,
      readPage: async (operation, parameters, cursor) => {
        const page = await this.executeReadPage({
          ...input, binding: { ...input.binding, operation_key: operation }, parameters, cursor,
        }, resolution)
        if (getValueAtPath(page.response.data, 'success') !== true) {
          throw new Error('Pipedrive discussion response did not report provider success')
        }
        return page
      },
    })
    assertMappedFieldTypes(discussion.records, authorized.semanticBinding)
    return {
      ...discussion.page,
      operation_key: authorized.operation.key,
      records: discussion.records,
      canonical_records: projectCanonicalRecords(discussion.records, authorized.semanticBinding),
      has_more: discussion.has_more, continuation: discussion.continuation, total: discussion.total,
      applied_parameters: request.applied, unsupported_parameters: request.unsupported,
      coverage: coverageFor({ hasMore: discussion.has_more, unsupported: request.unsupported }),
    }
  }

  /** Carries the observed row total with the provider cursor under the Broker's existing seal. */
  private async executeCountedPipedriveRead(input: GenericHttpReadInput,
    resolution: AuthorizedGenericHttpReadResolution, scope: 'deals' | 'activities'): Promise<GenericHttpReadResult> {
    const prefix = 'pipedrive-count-v1:'
    let cursor = input.cursor
    let previousCount = 0
    let prefixCountKnown = cursor === null
    if (cursor?.startsWith(prefix)) {
      const state = JSON.parse(cursor.slice(prefix.length)) as { provider_cursor?: unknown; count?: unknown; prefix_count_known?: unknown }
      if (typeof state?.provider_cursor !== 'string' || !state.provider_cursor ||
        !Number.isSafeInteger(state.count) || Number(state.count) < 0) {
        throw new Error('Invalid Pipedrive counted continuation')
      }
      cursor = state.provider_cursor
      previousCount = Number(state.count)
      prefixCountKnown = state.prefix_count_known === true
    }
    const page = await this.executeReadPage({ ...input, cursor }, resolution)
    if (getValueAtPath(page.response.data, 'success') !== true) {
      throw new Error('Pipedrive paged read did not report provider success')
    }
    const count = previousCount + page.records.length
    const ownerId = Number(input.parameters.owner_id)
    return { ...page,
      continuation: page.continuation ? { kind: 'provider_cursor', value: prefix + JSON.stringify({
        provider_cursor: page.continuation.value, count, prefix_count_known: prefixCountKnown,
      }) } : null,
      total: { count, kind: page.has_more === false && prefixCountKnown ? 'exact' : 'lower_bound', scope,
        mentioned_user_id: null,
        ...(scope === 'activities'
          ? { assigned_user_id: Number.isSafeInteger(ownerId) && ownerId > 0 ? ownerId : null }
          : { owner_id: Number.isSafeInteger(ownerId) && ownerId > 0 ? ownerId : null }),
      },
    }
  }

  private async executeReadPage(input: GenericHttpReadInput,
    currentResolution?: AuthorizedGenericHttpReadResolution): Promise<GenericHttpReadResult> {
    const resolution = currentResolution ?? await this.resolver.resolveRead({
      context: input.context,
      binding: input.binding,
    })
    const authorized = assertCompiledBinding(resolution, input)
    assertAllowedAuthProfile(resolution.auth, authorized.definition.auth_profiles)

    const request = buildOperationUrl({
      origin: authorized.origin,
      operation: authorized.operation,
      parameters: input.parameters,
      cursor: input.cursor,
      auth: resolution.auth,
      semanticBinding: authorized.semanticBinding,
    })
    const response = await this.http.fetchUrl(request.url.toString(), {
      auth: resolution.auth,
      signal: input.signal,
      logContext: {
        tenantId: input.context.tenant_id,
        connectionId: authorized.connection.id,
        provider: authorized.connection.connectorKey,
      },
    })
    if (!response.ok) {
      const code =
        response.status === 401
          ? 'PROVIDER_AUTH_REJECTED'
          : response.status === 403
            ? 'PROVIDER_PERMISSION_DENIED'
            : response.status === 429
              ? 'PROVIDER_RATE_LIMITED'
              : 'PROVIDER_REQUEST_FAILED'
      throw Object.assign(
        new Error(`${code}: Provider returned HTTP ${response.status}.`),
        { code, status: response.status, operation_key: authorized.operation.key,
          // The transport exposes only this allowlisted response header; never forward all headers.
          retry_after: (response as typeof response & { retryAfter?: string | null }).retryAfter,
        }
      )
    }

    const pagination = readPagination(response.data, authorized.operation)
    const records = readRecords(response.data, authorized.operation, request.pathParameters,
      authorized.connection.connectorKey)
    assertMappedFieldTypes(records, authorized.semanticBinding)
    const canonicalRecords = projectCanonicalRecords(records, authorized.semanticBinding)
    const observedAt = new Date().toISOString()
    return {
      connection_id: authorized.connection.id,
      connector_key: authorized.connection.connectorKey,
      definition_id: authorized.definition.revision.id,
      definition_hash: authorized.definition.revision.content_hash,
      operation_key: authorized.operation.key,
      response: {
        status: response.status,
        url: response.url,
        bodyBytes: response.bodyBytes,
        data: response.data,
      },
      records,
      canonical_records: canonicalRecords,
      has_more: pagination.hasMore,
      continuation: pagination.continuation,
      applied_parameters: request.applied,
      unsupported_parameters: request.unsupported,
      observed_at: observedAt,
      coverage: coverageFor({ hasMore: pagination.hasMore, unsupported: request.unsupported }),
    }
  }

  /**
   * Reads the exact Deal through its published crm.deal.read / deal.get binding and returns only
   * the status plus a hash of the complete record. The write owner persists this small preimage;
   * provider payload fields are not copied into the proposal.
   */
  async readDealStatusPreimage(
    input: GenericHttpDealStatusUpdateInput
  ): Promise<GenericHttpDealStatusPreimage> {
    if (!this.dealUpdateResolver) {
      throw new Error('Authorized connector deal update resolver is unavailable')
    }
    assertExactDealUpdateBindingShape(input.binding)
    const bindingSnapshot = structuredClone(input.binding)
    const contextSnapshot = structuredClone(input.context)
    const resolution = await this.dealUpdateResolver.resolveDealUpdate({
      context: contextSnapshot,
      binding: bindingSnapshot,
    })
    const persistedBinding = structuredClone(resolution.persistedBinding)
    assertExactDealUpdateBindingShape(persistedBinding)
    assertSameDealUpdateBinding(bindingSnapshot, persistedBinding)
    const authorized = assertCompiledDealStatusUpdate(resolution, {
      ...input,
      context: contextSnapshot,
      binding: persistedBinding,
    })
    return this.readDealStatusPreimageWithResolution(
      contextSnapshot,
      persistedBinding,
      resolution,
      authorized.origin,
      input.signal
    )
  }

  private async readDealStatusPreimageWithResolution(
    context: ConnectorContext,
    binding: GenericHttpDealUpdateBinding,
    resolution: AuthorizedGenericHttpDealUpdateResolution,
    origin: URL,
    signal?: AbortSignal
  ): Promise<GenericHttpDealStatusPreimage> {
    try {
      const { operation, binding: semanticBinding } = assertDealReadOperation(
        resolution.compiledDefinition
      )
      assertAllowedAuthProfile(resolution.auth, resolution.compiledDefinition.auth_profiles)
      const request = buildOperationUrl({
        origin,
        operation,
        parameters: { id: binding.external_target.external_id },
        cursor: null,
        auth: resolution.auth,
        semanticBinding,
      })
      const response = await this.http.fetchUrl(request.url.toString(), {
        method: 'GET',
        auth: resolution.auth,
        signal,
        logContext: {
          tenantId: context.tenant_id,
          connectionId: resolution.connection.id,
          provider: resolution.connection.connectorKey,
        },
      })
      if (!response.ok) throw targetRecordReadFailure()
      if (
        !response.data ||
        typeof response.data !== 'object' ||
        Array.isArray(response.data) ||
        (response.data as Record<string, unknown>).success !== true
      ) {
        throw targetRecordReadFailure()
      }
      const records = readRecords(response.data, operation, request.pathParameters)
      if (records.length !== 1) throw targetRecordReadFailure()
      const record = records[0]!
      const externalId = record.id
      const status = record.status
      if (
        (typeof externalId !== 'string' && typeof externalId !== 'number') ||
        String(externalId) !== binding.external_target.external_id ||
        (status !== 'open' && status !== 'won' && status !== 'lost')
      ) {
        throw targetRecordReadFailure()
      }
      return {
        values: { status },
        remote_hash: hashToolBrokerWriteValue(record),
        observed_at: new Date().toISOString(),
      }
    } catch (error) {
      if (error instanceof ToolBrokerWriteError) throw error
      throw targetRecordReadFailure()
    }
  }

  /**
   * Executes only the compiled crm.deal.update status operation. The existing confirmed-write
   * owner must inject a resolver that revalidates the persisted proposal and current write grant;
   * this method is not exposed through ConnectorGateway or a route.
   */
  async executeDealStatusUpdate(
    input: GenericHttpDealStatusUpdateInput
  ): Promise<GenericHttpDealStatusUpdateResult> {
    if (!this.dealUpdateResolver) {
      throw new Error('Authorized connector deal update resolver is unavailable')
    }
    assertExactDealUpdateBindingShape(input.binding)
    if (!input.binding.preimage) throw targetRecordPreimageMissing()
    const requestedStatus = input.binding.parameters.status
    if (requestedStatus !== 'open' && requestedStatus !== 'won' && requestedStatus !== 'lost') {
      throw new Error('Connector deal status must be open, won, or lost')
    }

    // Snapshot the confirmed mechanics/context before awaiting the authorization owner, so a
    // mutable caller object cannot change the target or status after it was checked.
    const bindingSnapshot = structuredClone(input.binding)
    const contextSnapshot = structuredClone(input.context)

    const resolution = await this.dealUpdateResolver.resolveDealUpdate({
      context: contextSnapshot,
      binding: bindingSnapshot,
    })
    const persistedBinding = structuredClone(resolution.persistedBinding)
    assertExactDealUpdateBindingShape(persistedBinding)
    assertSameDealUpdateBinding(bindingSnapshot, persistedBinding)
    const authorized = assertCompiledDealStatusUpdate(resolution, {
      ...input,
      context: contextSnapshot,
      binding: persistedBinding,
    })
    const status = persistedBinding.parameters.status
    const statusField = authorized.operation.body_fields.find(
      (field) => field.canonical_field === 'status'
    )
    if (!statusField || !statusField.allowed_values.includes(status)) {
      throw new Error('Connector deal status is outside the compiled canonical update allowlist')
    }
    const path = applyPathTemplate(authorized.operation.path, {
      [authorized.operation.target.path_parameter]: persistedBinding.external_target.external_id,
    })
    const url = new URL(path, authorized.origin)
    if (
      url.origin !== authorized.origin.origin ||
      url.protocol !== 'https:' ||
      url.search ||
      url.hash ||
      url.username ||
      url.password
    ) {
      throw new Error('Connector deal update escaped its exact authorized HTTPS target')
    }
    const body: Record<string, string> = { [statusField.body_field]: status }
    assertAllowedAuthProfile(resolution.auth, authorized.definition.auth_profiles)

    // Read the full exact target immediately before the one allowed PATCH. Pipedrive does not
    // document a conditional update header, so this optimistic comparison narrows but cannot
    // eliminate the race between this GET and the subsequent mutation.
    const currentPreimage = await this.readDealStatusPreimageWithResolution(
      contextSnapshot,
      persistedBinding,
      resolution,
      authorized.origin,
      input.signal
    )
    if (
      currentPreimage.remote_hash !== persistedBinding.preimage!.remote_hash ||
      currentPreimage.values.status !== persistedBinding.preimage!.values.status
    ) {
      throw targetRecordChanged()
    }

    // The HTTP client uses manual redirects and rejects mutation redirects. This path deliberately
    // makes exactly one request and contains no retry or follow-up mutation behavior.
    let response: UconnectorFetchResult<unknown>
    try {
      response = await this.http.fetchUrl(url.toString(), {
        method: authorized.operation.method,
        body,
        auth: resolution.auth,
        signal: input.signal,
        logContext: {
          tenantId: contextSnapshot.tenant_id,
          connectionId: authorized.connection.id,
          provider: authorized.connection.connectorKey,
        },
      })
    } catch {
      // After entering transport, even a timeout/redirect/DNS error is conservatively ambiguous.
      // The governed write owner can classify it but must never retry this mutation automatically.
      throw Object.assign(new Error('Connector write dispatch outcome is ambiguous'), {
        code: 'CONNECTOR_WRITE_OUTCOME_AMBIGUOUS',
        outcome: 'ambiguous' as const,
      })
    }
    return {
      connection_id: authorized.connection.id,
      connector_key: authorized.connection.connectorKey,
      definition_id: authorized.definition.revision.id,
      definition_hash: authorized.definition.revision.content_hash,
      operation_key: authorized.operation.key,
      external_target: { ...persistedBinding.external_target },
      status: response.status,
      ok: response.ok,
      response_url: response.url,
      response_body_bytes: response.bodyBytes,
      observed_at: new Date().toISOString(),
    }
  }
}
