import { createHash, randomUUID } from 'node:crypto'
import { Kysely, sql } from 'kysely'
import { getDatabase } from '../../config/database'
import { CONNECTOR_READ_ACCESS_DISABLED_REASON } from '../../connectors/contracts'
import { AIModelGateway } from '../../ai-runtime/gateway'
import { textBlock, type SaraModelMessage } from '../../ai-runtime/messages'
import { tenantApiKeyService } from '../TenantApiKeyService'
import {
  appendQueryParams,
  authorizedOperationEffect,
  extractRecordsFromResponse,
  getValueAtPath,
  inferOperation,
  isSafeReadOperation,
  hasRequiredOperationInputs,
  operationBindingIsCompatible,
  operationPathUsesExactTarget,
} from './recordUtils'
import {
  universalConnectorHttpClient,
  UniversalConnectorHttpClient,
  type UconnectorHttpAuth,
} from './UniversalConnectorHttpClient'
import { joinBasePath, parseSafeHttpUrl } from './urlSafety'
import { documentFetchOptions, parseOpenApiDocument } from './discoveryDocument'
import { universalConnectorService, UniversalConnectorService } from './UniversalConnectorService'
import type {
  UconnectorAuthMode,
  UconnectorFieldValueType,
  UconnectorHttpMethod,
  UconnectorOperationRole,
  UconnectorResource,
  UconnectorResourceOperation,
  UconnectorWriteOperationRole,
} from './types'

type SetupRunStatus = 'draft' | 'running' | 'completed' | 'failed' | 'applied'
type SetupTraceLevel = 'info' | 'warning' | 'error'

interface StaticHeaderInput {
  [key: string]: string | number | boolean | null | undefined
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
  static_headers_json?: StaticHeaderInput | null
}

export interface UconnectorSetupApplyInput {
  selected_resource_keys?: string[] | null
}

export interface UconnectorRecipeImportInput {
  recipe: unknown
  display_name?: string | null
  base_url?: string | null
  api_key?: string | null
  hat_ids?: string[]
  apply_resource_keys?: string[] | null
}

interface SetupTraceEntry {
  step: string
  level: SetupTraceLevel
  message: string
  detail?: Record<string, unknown>
  at: string
}

interface AuthCandidate {
  mode: UconnectorAuthMode
  headerName?: string | null
  queryParamName?: string | null
  valueTemplate?: string | null
  label: string
}

interface AuthDetectionResult {
  candidate: AuthCandidate
  test_path: string
  status: number
  shape: Record<string, unknown>
}

interface SetupConnectionDefaults {
  baseUrl: string
  authHeaderName: string | null
  authMode: UconnectorAuthMode
  authQueryParamName: string | null
  authValueTemplate: string | null
  openapiUrl: string | null
  postmanUrl: string | null
  docsUrl: string | null
  mcpUrl: string | null
  providerHint: 'dolibarr' | null
}

interface SourceDetectionResult {
  source_type: 'openapi' | 'postman' | 'html_docs' | 'manual'
  source_url: string | null
  status: 'completed' | 'needs_approval' | 'failed'
  resources: UconnectorResource[]
  docs_resources?: UconnectorProposalResource[]
  result_json: Record<string, unknown>
}

interface OpenApiSourceCandidate {
  url: string
  title: string | null
  version: string | null
}

interface UconnectorProposalResource {
  discovery_run_id?: string | null
  resource_key: string
  display_name: string
  source_type: 'openapi' | 'postman' | 'html_docs' | 'manual'
  sample_path: string | null
  operations_json: UconnectorResourceOperation[]
  activation: {
    external_id_path: string
    display_path: string | null
    date_filter_path?: string | null
    object_type: string
    operations: Partial<
      Record<
        'list' | 'get' | UconnectorWriteOperationRole,
        {
          method: UconnectorHttpMethod
          path_template: string
          response_root_path?: string | null
        }
      >
    >
    field_maps: Array<{
      field_key: string
      external_path: string
      display_name?: string | null
      value_type: UconnectorFieldValueType
      direction: 'read' | 'write' | 'both'
      required_for_write?: boolean
    }>
    sync_profile: {
      date_start_param: string | null
      date_end_param: string | null
      page_param: string | null
      page_size_param: string | null
      page_size: number
      response_root_path: string | null
      max_pages: number
    }
  }
  validation: Record<string, unknown>
  risk: Record<string, unknown>
}

interface UconnectorSetupProposal {
  schema: 'uconnector.setup_proposal.v1'
  mode: 'proposal_first'
  provider: {
    key: string
    label: string
    confidence: 'high' | 'medium' | 'low'
    evidence: string[]
  }
  connection_patch: {
    auth_mode: UconnectorAuthMode
    auth_header_name: string | null
    auth_query_param_name: string | null
    auth_value_template: string | null
    openapi_url: string | null
    postman_url: string | null
    docs_url: string | null
    static_headers_json: Record<string, string>
  }
  resources: UconnectorProposalResource[]
  unsupported_operations: Array<{
    resource_key: string
    method: string
    path: string
    reason: string
  }>
  ai_suggestions: Record<string, unknown> | null
  trace_summary: Array<Record<string, unknown>>
}

interface UconnectorRecipeV1Resource {
  resource_key: string
  display_name: string
  activation: UconnectorProposalResource['activation']
}

interface UconnectorRecipeV1 {
  schema: 'uconnector.recipe.v1'
  provider: UconnectorSetupProposal['provider']
  auth: {
    mode: UconnectorAuthMode
    header_name: string | null
    query_param_name: string | null
    value_template?: string | null
    required_user_fields: string[]
  }
  static_headers: Record<string, string>
  discovery: {
    openapi_url: string | null
    postman_url: string | null
    docs_url: string | null
  }
  operation_policies: Record<string, unknown>
  resources: UconnectorRecipeV1Resource[]
  generated_from_setup_run_id?: string | null
}

interface UconnectorRecipeImportPlan {
  display_name: string
  recipe_key: string
  selected_resource_keys: string[]
  recipe: UconnectorRecipeV1
  preview: {
    schema: 'uconnector.recipe_import_preview.v1'
    recipe_key: string
    display_name: string
    provider_key: string
    provider_label: string
    auth_mode: UconnectorAuthMode
    auth_header_name: string | null
    auth_query_param_name: string | null
    static_header_names: string[]
    discovery: UconnectorRecipeV1['discovery']
    selected_resource_keys: string[]
    resource_count: number
  }
}

interface ResourceLikeForProposal {
  discovery_run_id?: string | null
  resource_key: string
  display_name: string
  source_type: 'openapi' | 'postman' | 'html_docs' | 'manual'
  sample_path: string | null
  operations_json: UconnectorResourceOperation[]
  schema_json?: Record<string, unknown> | null
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value ?? null)}::jsonb`
}

function nullableJsonb(value: unknown) {
  return value == null ? null : jsonb(value)
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : value
}

function normalizeKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80)
}

function titleize(value: string): string {
  return value
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase())
    .trim()
}

function trimOptional(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

function setupInputHaystack(input: UconnectorSetupRunInput): string {
  return [
    input.display_name,
    input.base_url,
    input.target_use_case,
    input.openapi_url,
    input.postman_url,
    input.docs_url,
  ]
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
    .toLowerCase()
}

function looksLikeDolibarrSetup(input: UconnectorSetupRunInput): boolean {
  const haystack = setupInputHaystack(input)
  if (haystack.includes('dolibarr')) return true

  try {
    const url = parseSafeHttpUrl(input.base_url, 'Base URL')
    const path = url.pathname.replace(/\/+$/, '').toLowerCase()
    return path.endsWith('/htdocs/api/index.php') || path.endsWith('/htdocs')
  } catch {
    return false
  }
}

function normalizeDolibarrApiBaseUrl(baseUrl: string): string {
  const url = parseSafeHttpUrl(baseUrl, 'Base URL')
  const trimmedPath = url.pathname.replace(/\/+$/, '')
  const lowerPath = trimmedPath.toLowerCase()

  if (lowerPath.endsWith('/api/index.php')) {
    url.pathname = trimmedPath
  } else if (lowerPath.endsWith('/api')) {
    url.pathname = `${trimmedPath}/index.php`
  } else {
    url.pathname = `${trimmedPath}/api/index.php`
  }

  url.search = ''
  url.hash = ''
  return url.toString().replace(/\/$/, '')
}

function setupAuthDefaults(input: UconnectorSetupRunInput, defaultHeaderName: string) {
  const authMode = input.auth_mode ?? 'api_key_header'
  return {
    authMode,
    authHeaderName: authMode === 'api_key_header'
      ? (trimOptional(input.auth_header_name) ?? defaultHeaderName) : null,
    authQueryParamName: authMode === 'api_key_query'
      ? (trimOptional(input.auth_query_param_name) ?? 'api_token') : null,
    authValueTemplate: authMode === 'none' ? null : trimOptional(input.auth_value_template),
  }
}

function buildSetupConnectionDefaults(input: UconnectorSetupRunInput): SetupConnectionDefaults {
  const explicitOpenApiUrl = trimOptional(input.openapi_url)
  const postmanUrl = trimOptional(input.postman_url)
  const docsUrl = trimOptional(input.docs_url)
  const mcpUrl = trimOptional(input.mcp_url)

  if (!mcpUrl && looksLikeDolibarrSetup(input)) {
    const baseUrl = normalizeDolibarrApiBaseUrl(input.base_url)
    return {
      baseUrl,
      ...setupAuthDefaults(input, 'DOLAPIKEY'),
      openapiUrl: explicitOpenApiUrl ?? joinBasePath(baseUrl, '/explorer/swagger.json'),
      postmanUrl,
      docsUrl,
      mcpUrl,
      providerHint: 'dolibarr',
    }
  }

  return {
    baseUrl: input.base_url,
    ...setupAuthDefaults(input, 'x-api-key'),
    openapiUrl: explicitOpenApiUrl,
    postmanUrl,
    docsUrl,
    mcpUrl,
    providerHint: null,
  }
}

function safeJsonObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function sanitizeHeaderName(value: string): string {
  const trimmed = value.trim()
  if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(trimmed)) {
    throw new Error(`Static header "${value}" is invalid`)
  }
  return trimmed
}

function sanitizeStaticHeaders(
  value: StaticHeaderInput | null | undefined
): Record<string, string> {
  if (!value) return {}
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
  for (const [rawKey, rawValue] of Object.entries(value)) {
    if (rawValue === null || typeof rawValue === 'undefined') continue
    const key = sanitizeHeaderName(rawKey)
    if (blocked.has(key.toLowerCase())) {
      throw new Error(`Static header "${key}" is not allowed; use API key auth instead`)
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

function shapeSummary(value: unknown): Record<string, unknown> {
  if (Array.isArray(value)) {
    const first = value.find((item) => item && typeof item === 'object' && !Array.isArray(item))
    return {
      type: 'array',
      length: value.length,
      first_item_keys: first ? Object.keys(first as Record<string, unknown>) : [],
    }
  }
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>
    const arrayRoots = Object.entries(object)
      .filter(([, item]) => Array.isArray(item))
      .map(([key, item]) => ({ key, length: (item as unknown[]).length }))

    return {
      type: 'object',
      keys: Object.keys(object),
      array_roots: arrayRoots,
    }
  }
  return { type: typeof value }
}

function inferValueType(value: unknown, key: string): UconnectorFieldValueType {
  const normalizedKey = key.toLowerCase()
  if (typeof value === 'number') {
    return /(amount|price|total|sum|cost|balance|paid|currency)/.test(normalizedKey)
      ? 'currency'
      : 'number'
  }
  if (typeof value === 'boolean') return 'boolean'
  if (Array.isArray(value)) return 'array'
  if (value && typeof value === 'object') return 'object'
  if (typeof value === 'string') {
    if (/(date|time|created|updated|modified|valid|due)/.test(normalizedKey)) {
      return value.includes('T') ? 'datetime' : 'date'
    }
    if (/^-?\d+([.,]\d+)?$/.test(value.trim())) {
      return /(amount|price|total|sum|cost|balance|paid|currency)/.test(normalizedKey)
        ? 'currency'
        : 'number'
    }
  }
  return 'string'
}

function choosePath(sample: Record<string, unknown>, candidates: string[]): string | null {
  for (const candidate of candidates) {
    const value = getValueAtPath(sample, candidate)
    if (value !== null && typeof value !== 'undefined' && String(value).trim()) {
      return candidate
    }
  }
  return null
}

function collectSampleFieldPaths(
  sample: Record<string, unknown>,
  prefix = '',
  depth = 0
): Array<{ path: string; value: unknown }> {
  const entries: Array<{ path: string; value: unknown }> = []
  for (const key of Object.keys(sample)) {
    const path = prefix ? `${prefix}.${key}` : key
    const value = sample[key]
    if (value && typeof value === 'object' && !Array.isArray(value) && depth < 2) {
      const nested = collectSampleFieldPaths(value as Record<string, unknown>, path, depth + 1)
      if (nested.length > 0) {
        entries.push(...nested)
        continue
      }
    }
    entries.push({ path, value })
  }
  return entries
}

function buildFieldMaps(sample: Record<string, unknown>) {
  return collectSampleFieldPaths(sample)
    .map(({ path, value }) => ({
      field_key: normalizeKey(path) || path,
      external_path: path,
      display_name: titleize(path.split('.').at(-1) ?? path),
      value_type: inferValueType(value, path),
      direction: 'read' as const,
      required_for_write: false,
    }))
}

function sampleRecordFromResponse(value: unknown, responseRootPath?: string | null) {
  return extractRecordsFromResponse(value, responseRootPath)[0] ?? null
}

function responseRootCandidate(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  for (const key of ['data', 'items', 'results', 'records', 'objects']) {
    if (Array.isArray((value as Record<string, unknown>)[key])) return key
  }
  return null
}

function hasPathParams(path: string): boolean {
  return /\{[^}]+\}|:[A-Za-z0-9_]+/.test(path)
}

function operationToBinding(operation: UconnectorResourceOperation | null) {
  if (!operation) return null
  const method = operation.method.toUpperCase()
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return null
  return {
    method: method as UconnectorHttpMethod,
    path_template: operation.path,
    response_root_path: null,
  }
}

function providerFromEvidence(input: {
  baseUrl: string
  sourceResult: SourceDetectionResult
  authResult: AuthDetectionResult
}) {
  const evidence: string[] = []
  const title = String(input.sourceResult.result_json.title ?? '').trim()
  const host = new URL(input.baseUrl).host
  const authHeader = input.authResult.candidate.headerName ?? ''
  const haystack =
    `${title} ${host} ${input.sourceResult.source_url ?? ''} ${authHeader}`.toLowerCase()
  let key = 'generic_rest'
  let label = 'Generic REST API'
  let confidence: 'high' | 'medium' | 'low' = 'medium'

  if (title) evidence.push(`OpenAPI title: ${title}`)
  evidence.push(`Auth test path: ${input.authResult.test_path}`)
  if (input.sourceResult.source_type !== 'manual') {
    evidence.push(`Discovery source: ${input.sourceResult.source_type}`)
  }

  if (haystack.includes('dolibarr') || authHeader.toLowerCase() === 'dolapikey') {
    key = 'dolibarr'
    label = 'Dolibarr ERP CRM'
    confidence = 'high'
  } else if (title) {
    key = normalizeKey(title) || 'generic_rest'
    label = title
    confidence = 'medium'
  } else {
    const hostKey = normalizeKey(host.split('.').slice(-3).join('_'))
    key = hostKey ? `generic_${hostKey}` : 'generic_rest'
    confidence = 'low'
  }

  return { key, label, confidence, evidence }
}

function operationRisk(
  resourceKey: string,
  operations: UconnectorResourceOperation[]
): UconnectorSetupProposal['unsupported_operations'] {
  return operations.flatMap((operation) => {
    if (authorizedOperationEffect(operation)?.effects.includes('delete')) {
      return [
        {
          resource_key: resourceKey,
          method: operation.method,
          path: operation.path,
          reason:
            'Löschen erfordert einen Vorschlag für genau das Ziel, deine Bestätigung und die kontrollierte Ausführung.',
        },
      ]
    }
    if (!authorizedOperationEffect(operation) || operation.effect_assessment?.effects.some(effect =>
      effect === 'irreversible' || effect === 'send_to_third_parties' || effect === 'unknown')) {
      return [
        {
          resource_key: resourceKey,
          method: operation.method,
          path: operation.path,
          reason:
            'Die Operation ist nicht freigegeben oder unumkehrbar/versendend. Wirkung und Freigabe in den Verbindungseinstellungen prüfen.',
        },
      ]
    }
    return []
  })
}

function parameterName(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null
  const object = value as Record<string, unknown>
  const rawName = object.name ?? object.key
  return typeof rawName === 'string' && rawName.trim() ? rawName.trim() : null
}

function isQueryParameter(value: unknown): boolean {
  if (!value || typeof value !== 'object') return true
  const location = (value as Record<string, unknown>).in
  return !location || String(location).toLowerCase() === 'query'
}

function collectParameterObjects(
  operations: UconnectorResourceOperation[],
  resourceSchema?: Record<string, unknown> | null
): unknown[] {
  const schemas = [resourceSchema, ...operations.map((operation) => operation.schema_json)].map(
    safeJsonObject
  )
  return schemas.flatMap((schema) => {
    const output: unknown[] = []
    if (Array.isArray(schema.parameters)) output.push(...schema.parameters)
    if (Array.isArray(schema.query)) output.push(...schema.query)
    return output
  })
}

function firstParameterName(
  operations: UconnectorResourceOperation[],
  names: string[],
  resourceSchema?: Record<string, unknown> | null
): string | null {
  const params = collectParameterObjects(operations, resourceSchema).filter(isQueryParameter)
  const lower = new Set(names.map((name) => name.toLowerCase()))
  const normalized = new Set(names.map((name) => normalizeKey(name)))

  for (const param of params) {
    const name = parameterName(param)
    if (name && lower.has(name.toLowerCase())) return name
  }
  for (const param of params) {
    const name = parameterName(param)
    if (name && normalized.has(normalizeKey(name))) return name
  }
  for (const operation of operations) {
    const query = operation.path.split('?')[1]
    if (!query) continue
    const search = new URLSearchParams(query)
    for (const name of names) {
      if (search.has(name)) return name
    }
  }
  return null
}

function recipeKey(providerKey: string, setupRunId: string): string {
  return `${normalizeKey(providerKey) || 'generic_rest'}.${setupRunId.slice(0, 8)}`
}

const recipeOperationRoles: UconnectorOperationRole[] = [
  'list',
  'get',
  'create',
  'update',
  'comment',
  'delete',
]
const recipeValueTypes: UconnectorFieldValueType[] = [
  'string',
  'number',
  'boolean',
  'date',
  'datetime',
  'currency',
  'array',
  'object',
  'json',
]
const recipeDirections = ['read', 'write', 'both'] as const
const blockedSecretKeyNames = new Set([
  'apikey',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'clientsecret',
  'secret',
  'password',
  'authorization',
  'cookie',
  'setcookie',
  'proxyauthorization',
  'dolapikey',
  'xapikey',
  'xapitoken',
])

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`
  }
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`
      )
      .join(',')}}`
  }
  const encoded = JSON.stringify(value)
  return typeof encoded === 'string' ? encoded : 'null'
}

function shortHash(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex').slice(0, 12)
}

function importedRecipeKey(
  providerKey: string,
  recipe: UconnectorRecipeV1,
  displayName: string
): string {
  const provider = normalizeKey(providerKey) || 'generic_rest'
  const name = normalizeKey(displayName).slice(0, 48)
  const suffix = shortHash(recipe)
  return name ? `${provider}.${name}.${suffix}` : `${provider}.${suffix}`
}

function secretKeyName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function isAllowedSecretMetadataPath(path: string[]): boolean {
  const dotted = path.join('.')
  return (
    dotted === 'auth.header_name' ||
    dotted === 'auth.query_param_name' ||
    dotted.startsWith('auth.required_user_fields.')
  )
}

function looksLikeSecretValue(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed) return false
  return (
    /\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/i.test(trimmed) ||
    /\bbasic\s+[A-Za-z0-9+/=-]{8,}/i.test(trimmed) ||
    /(api[_-]?key|access[_-]?token|refresh[_-]?token|x-api-key|x-api-token|dolapikey)\s*[:=]\s*[^&\s]{4,}/i.test(
      trimmed
    ) ||
    /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(trimmed) ||
    /^(sk-|ghp_|xox[baprs]-)[A-Za-z0-9_-]{8,}/i.test(trimmed)
  )
}

function assertNoRecipeSecrets(value: unknown, path: string[] = []): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoRecipeSecrets(item, [...path, String(index)]))
    return
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const nextPath = [...path, key]
      if (blockedSecretKeyNames.has(secretKeyName(key)) && !isAllowedSecretMetadataPath(nextPath)) {
        throw new Error(`Imported recipe contains a secret-bearing field at ${nextPath.join('.')}`)
      }
      assertNoRecipeSecrets(child, nextPath)
    }
    return
  }
  if (
    typeof value === 'string' &&
    !isAllowedSecretMetadataPath(path) &&
    looksLikeSecretValue(value)
  ) {
    throw new Error(
      `Imported recipe contains an obvious secret value at ${path.join('.') || 'recipe'}`
    )
  }
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`)
  }
  return value as Record<string, unknown>
}

function stringValue(value: unknown, label: string, max = 240): string {
  if (typeof value !== 'string') {
    throw new Error(`${label} must be a string`)
  }
  const trimmed = value.trim()
  if (!trimmed) {
    throw new Error(`${label} is required`)
  }
  if (trimmed.length > max) {
    throw new Error(`${label} is too long`)
  }
  return trimmed
}

function optionalStringValue(value: unknown, label: string, max = 240): string | null {
  if (value === null || typeof value === 'undefined') return null
  return stringValue(value, label, max)
}

function recipeUrlValue(value: unknown, label: string): string | null {
  const raw = optionalStringValue(value, label, 1000)
  if (!raw) return null
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`${label} must be a valid URL`)
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`${label} must use http or https`)
  }
  for (const [key, item] of parsed.searchParams.entries()) {
    if (blockedSecretKeyNames.has(secretKeyName(key)) || looksLikeSecretValue(`${key}=${item}`)) {
      throw new Error(`${label} must not contain credential query parameters`)
    }
  }
  return parsed.toString()
}

function authModeValue(value: unknown): UconnectorAuthMode {
  if (value === 'api_key_header' || value === 'api_key_query' || value === 'bearer' || value === 'none') return value
  throw new Error('Recipe auth mode is invalid')
}

function methodValue(value: unknown, label: string): UconnectorHttpMethod {
  const method = stringValue(value, label, 12).toUpperCase()
  if (
    method === 'GET' ||
    method === 'POST' ||
    method === 'PUT' ||
    method === 'PATCH' ||
    method === 'DELETE'
  ) {
    return method
  }
  throw new Error(`${label} is unsupported`)
}

function directionValue(value: unknown): 'read' | 'write' | 'both' {
  if (typeof value === 'undefined' || value === null) return 'read'
  if (recipeDirections.includes(value as any)) return value as 'read' | 'write' | 'both'
  throw new Error('Recipe field map direction is invalid')
}

function fieldValueType(value: unknown): UconnectorFieldValueType {
  if (typeof value === 'undefined' || value === null) return 'string'
  if (recipeValueTypes.includes(value as UconnectorFieldValueType)) {
    return value as UconnectorFieldValueType
  }
  throw new Error('Recipe field map value_type is invalid')
}

function normalizeRecipeStaticHeaders(value: unknown): Record<string, string> {
  if (value === null || typeof value === 'undefined') return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Recipe static_headers must be an object')
  }
  for (const [key, headerValue] of Object.entries(value)) {
    if (
      headerValue === null ||
      (typeof headerValue !== 'string' &&
        typeof headerValue !== 'number' &&
        typeof headerValue !== 'boolean')
    ) {
      throw new Error(`Static header "${key}" must be a string, number, or boolean`)
    }
  }
  const headers = sanitizeStaticHeaders(value as StaticHeaderInput)
  for (const [key, headerValue] of Object.entries(headers)) {
    if (looksLikeSecretValue(headerValue)) {
      throw new Error(`Static header "${key}" contains an obvious secret value`)
    }
  }
  return headers
}

function normalizeRecipeProvider(value: unknown): UconnectorRecipeV1['provider'] {
  const provider = objectValue(value, 'Recipe provider')
  const key = normalizeKey(stringValue(provider.key, 'Recipe provider key', 120))
  if (!key) throw new Error('Recipe provider key is invalid')
  const label = optionalStringValue(provider.label, 'Recipe provider label', 160) ?? titleize(key)
  const rawConfidence = provider.confidence ?? 'medium'
  const confidence =
    rawConfidence === 'high' || rawConfidence === 'medium' || rawConfidence === 'low'
      ? rawConfidence
      : 'medium'
  const evidence = Array.isArray(provider.evidence)
    ? provider.evidence
        .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
        .map((item) => item.trim())
    : []
  return { key, label, confidence, evidence }
}

function normalizeRecipeAuthTemplate(value: unknown): string | null {
  const template = optionalStringValue(value, 'Auth value template', 240)
  if (template && (!template.includes('{api_key}') || /[\r\n]/.test(template))) {
    throw new Error('Auth value template must contain {api_key} and no line breaks')
  }
  return template
}

function normalizeRecipeAuth(value: unknown): UconnectorRecipeV1['auth'] {
  const auth = objectValue(value, 'Recipe auth')
  const mode = authModeValue(auth.mode)
  const headerName =
    mode === 'api_key_header'
      ? sanitizeHeaderName(stringValue(auth.header_name, 'Auth header name', 120))
      : null
  if (mode === 'api_key_header' && !headerName) {
    throw new Error('Auth header name is required for api_key_header recipes')
  }
  const rawQueryParam =
    mode === 'api_key_query'
      ? stringValue(auth.query_param_name, 'Auth query parameter name', 120)
      : null
  if (rawQueryParam && !/^[A-Za-z0-9_.~-]+$/.test(rawQueryParam)) {
    throw new Error('Auth query parameter name is invalid')
  }
  const requiredUserFields = Array.isArray(auth.required_user_fields)
    ? auth.required_user_fields
        .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
        .map((item) => {
          const field = stringValue(item, 'Recipe required user field', 80)
          if (looksLikeSecretValue(field)) {
            throw new Error('Recipe required_user_fields must contain field names only')
          }
          return field
        })
    : mode === 'none' ? ['base_url'] : ['base_url', 'api_key']
  return {
    mode,
    header_name: headerName,
    query_param_name: mode === 'api_key_query' ? rawQueryParam : null,
    value_template: mode === 'none' ? null : normalizeRecipeAuthTemplate(auth.value_template),
    required_user_fields: mode === 'none' ? ['base_url']
      : requiredUserFields.length ? requiredUserFields : ['base_url', 'api_key'],
  }
}

function normalizeRecipeOperation(value: unknown, label: string) {
  const operation = objectValue(value, label)
  return {
    method: methodValue(operation.method, `${label} method`),
    path_template: stringValue(operation.path_template, `${label} path_template`, 500),
    response_root_path: optionalStringValue(
      operation.response_root_path,
      `${label} response_root_path`,
      160
    ),
  }
}

function normalizeRecipeFieldMap(
  value: unknown,
  label: string
): UconnectorProposalResource['activation']['field_maps'][number] {
  const field = objectValue(value, label)
  return {
    field_key: normalizeKey(stringValue(field.field_key, `${label} field_key`, 120)),
    external_path: stringValue(field.external_path, `${label} external_path`, 240),
    display_name: optionalStringValue(field.display_name, `${label} display_name`, 160),
    value_type: fieldValueType(field.value_type),
    direction: directionValue(field.direction),
    required_for_write: field.required_for_write === true,
  }
}

function normalizeRecipeSyncProfile(
  value: unknown,
  label: string
): UconnectorProposalResource['activation']['sync_profile'] {
  const profile =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  const numberValue = (
    raw: unknown,
    fallback: number,
    min: number,
    max: number,
    numberLabel: string
  ) => {
    if (raw === null || typeof raw === 'undefined') return fallback
    if (!Number.isInteger(raw) || (raw as number) < min || (raw as number) > max) {
      throw new Error(`${numberLabel} is invalid`)
    }
    return raw as number
  }
  return {
    date_start_param: optionalStringValue(
      profile.date_start_param,
      `${label} date_start_param`,
      120
    ),
    date_end_param: optionalStringValue(profile.date_end_param, `${label} date_end_param`, 120),
    page_param: optionalStringValue(profile.page_param, `${label} page_param`, 120),
    page_size_param: optionalStringValue(profile.page_size_param, `${label} page_size_param`, 120),
    page_size: numberValue(profile.page_size, 50, 1, 500, `${label} page_size`),
    response_root_path: optionalStringValue(
      profile.response_root_path,
      `${label} response_root_path`,
      160
    ),
    max_pages: numberValue(profile.max_pages, 1, 1, 25, `${label} max_pages`),
  }
}

function normalizeRecipeResource(value: unknown, index: number): UconnectorRecipeV1Resource {
  const resource = objectValue(value, `Recipe resource ${index + 1}`)
  const resourceKey = normalizeKey(
    stringValue(resource.resource_key, `Recipe resource ${index + 1} key`, 120)
  )
  if (!resourceKey) throw new Error(`Recipe resource ${index + 1} key is invalid`)
  const activation = objectValue(resource.activation, `Recipe resource ${resourceKey} activation`)
  const rawOperations = objectValue(
    activation.operations,
    `Recipe resource ${resourceKey} operations`
  )
  const operations: UconnectorProposalResource['activation']['operations'] = {}
  for (const role of recipeOperationRoles) {
    const rawOperation = rawOperations[role]
    if (rawOperation === null || typeof rawOperation === 'undefined') continue
    const operation = normalizeRecipeOperation(
      rawOperation,
      `Recipe resource ${resourceKey} ${role}`
    )
    if (!operationBindingIsCompatible(role, operation.method)) {
      throw new Error(
        `Recipe resource "${resourceKey}" operation "${role}" is incompatible with ${operation.method}`
      )
    }
    if (role === 'delete' && !operationPathUsesExactTarget(operation.path_template)) {
      throw new Error(
        `Recipe resource "${resourceKey}" delete operation requires an exact target path parameter`
      )
    }
    operations[role] = operation
  }
  if (!operations.list) {
    throw new Error(`Recipe resource "${resourceKey}" requires a list operation`)
  }
  const fieldMaps = Array.isArray(activation.field_maps)
    ? activation.field_maps
        .map((field, fieldIndex) =>
          normalizeRecipeFieldMap(field, `Recipe resource ${resourceKey} field ${fieldIndex + 1}`)
        )
        .filter((field) => field.field_key && field.external_path)
    : []
  return {
    resource_key: resourceKey,
    display_name:
      optionalStringValue(
        resource.display_name,
        `Recipe resource ${resourceKey} display name`,
        160
      ) ?? titleize(resourceKey),
    activation: {
      external_id_path: stringValue(
        activation.external_id_path,
        `Recipe resource ${resourceKey} external_id_path`,
        240
      ),
      display_path: optionalStringValue(
        activation.display_path,
        `Recipe resource ${resourceKey} display_path`,
        240
      ),
      date_filter_path: optionalStringValue(
        activation.date_filter_path,
        `Recipe resource ${resourceKey} date_filter_path`,
        240
      ),
      object_type:
        optionalStringValue(
          activation.object_type,
          `Recipe resource ${resourceKey} object_type`,
          180
        ) ?? `uconnector.${resourceKey}`,
      operations,
      field_maps: fieldMaps,
      sync_profile: normalizeRecipeSyncProfile(
        activation.sync_profile,
        `Recipe resource ${resourceKey} sync_profile`
      ),
    },
  }
}

function validateImportedRecipe(value: unknown): UconnectorRecipeV1 {
  assertNoRecipeSecrets(value)
  const recipe = objectValue(value, 'Recipe')
  if (recipe.schema !== 'uconnector.recipe.v1') {
    throw new Error('Imported recipe schema must be uconnector.recipe.v1')
  }
  const discovery = objectValue(recipe.discovery, 'Recipe discovery')
  const resources = Array.isArray(recipe.resources)
    ? recipe.resources.map(normalizeRecipeResource)
    : null
  if (!resources || resources.length === 0) {
    throw new Error('Imported recipe must contain at least one resource')
  }
  return {
    schema: 'uconnector.recipe.v1',
    provider: normalizeRecipeProvider(recipe.provider),
    auth: normalizeRecipeAuth(recipe.auth),
    static_headers: normalizeRecipeStaticHeaders(recipe.static_headers),
    discovery: {
      openapi_url: recipeUrlValue(discovery.openapi_url, 'Recipe OpenAPI URL'),
      postman_url: recipeUrlValue(discovery.postman_url, 'Recipe Postman URL'),
      docs_url: recipeUrlValue(discovery.docs_url, 'Recipe docs URL'),
    },
    operation_policies: safeJsonObject(recipe.operation_policies),
    resources,
    generated_from_setup_run_id:
      optionalStringValue(
        recipe.generated_from_setup_run_id,
        'Recipe generated_from_setup_run_id',
        80
      ) ?? null,
  }
}

function selectedRecipeResourceKeys(
  recipe: UconnectorRecipeV1,
  selectedResourceKeys: string[] | null | undefined
): string[] {
  if (selectedResourceKeys === null || selectedResourceKeys === undefined) {
    return recipe.resources.map((resource) => resource.resource_key)
  }
  if (selectedResourceKeys.length === 0) {
    throw new Error('At least one recipe resource must be selected')
  }
  const known = new Set(recipe.resources.map((resource) => resource.resource_key))
  const selected: string[] = []
  for (const rawKey of selectedResourceKeys) {
    const key = normalizeKey(rawKey)
    if (!key) continue
    if (!known.has(key)) {
      throw new Error(`Recipe resource "${rawKey}" is not present in this recipe`)
    }
    if (!selected.includes(key)) selected.push(key)
  }
  if (selected.length === 0) {
    throw new Error('At least one recipe resource must be selected')
  }
  return selected
}

function filterRecipeResources(
  recipe: UconnectorRecipeV1,
  selectedResourceKeys: string[]
): UconnectorRecipeV1 {
  const selected = new Set(selectedResourceKeys)
  return {
    ...recipe,
    resources: recipe.resources.filter((resource) => selected.has(resource.resource_key)),
  }
}

function buildRecipeImportPlan(input: {
  recipe: unknown
  display_name?: string | null
  apply_resource_keys?: string[] | null
}): UconnectorRecipeImportPlan {
  const recipe = validateImportedRecipe(input.recipe)
  const selected = selectedRecipeResourceKeys(recipe, input.apply_resource_keys)
  const storedRecipe = filterRecipeResources(recipe, selected)
  const displayName = trimOptional(input.display_name) ?? storedRecipe.provider.label
  const key = importedRecipeKey(storedRecipe.provider.key, storedRecipe, displayName)
  return {
    display_name: displayName,
    recipe_key: key,
    selected_resource_keys: selected,
    recipe: storedRecipe,
    preview: {
      schema: 'uconnector.recipe_import_preview.v1',
      recipe_key: key,
      display_name: displayName,
      provider_key: storedRecipe.provider.key,
      provider_label: storedRecipe.provider.label,
      auth_mode: storedRecipe.auth.mode,
      auth_header_name: storedRecipe.auth.header_name,
      auth_query_param_name: storedRecipe.auth.query_param_name,
      static_header_names: Object.keys(storedRecipe.static_headers),
      discovery: storedRecipe.discovery,
      selected_resource_keys: selected,
      resource_count: storedRecipe.resources.length,
    },
  }
}

function proposalResourceFromImportedRecipe(
  resource: UconnectorRecipeV1Resource
): UconnectorProposalResource {
  const operations = recipeOperationRoles.flatMap((role): UconnectorResourceOperation[] => {
    const operation = resource.activation.operations[role]
    if (!operation) return []
    return [
      {
        method: operation.method,
        path: operation.path_template,
        operation_id: `recipe_${resource.resource_key}_${role}`,
        summary: `${titleize(role)} ${resource.display_name}`,
        schema_json: { source: 'recipe_import', operation_role: role },
      },
    ]
  })
  return {
    resource_key: resource.resource_key,
    display_name: resource.display_name,
    source_type: 'manual',
    sample_path: resource.activation.operations.list?.path_template ?? null,
    operations_json: operations,
    activation: resource.activation,
    validation: { source: 'recipe_import' },
    risk: {},
  }
}

function mapSetupRun(row: any) {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    connection_id: row.connection_id,
    status: row.status as SetupRunStatus,
    stage: row.stage,
    target_use_case: row.target_use_case ?? null,
    detected_provider_key: row.detected_provider_key ?? null,
    detected_provider_label: row.detected_provider_label ?? null,
    detected_provider_confidence: row.detected_provider_confidence ?? null,
    trace_json: row.trace_json ?? [],
    proposal_json: row.proposal_json ?? null,
    error_json: row.error_json ?? null,
    applied_at: toIso(row.applied_at),
    created_at: toIso(row.created_at) || '',
    updated_at: toIso(row.updated_at) || '',
  }
}

export class UniversalConnectorSetupAssistantService {
  constructor(
    private readonly db: Kysely<any> = getDatabase() as any,
    private readonly connector: UniversalConnectorService = universalConnectorService,
    private readonly http: UniversalConnectorHttpClient = universalConnectorHttpClient,
    private readonly gateway: AIModelGateway = new AIModelGateway()
  ) {}

  async createSetupRun(tenantId: string, actorId: string | null, input: UconnectorSetupRunInput) {
    if (!actorId) throw new Error('Authenticated actor is required to create a setup run')
    const existing = input.connection_id
      ? await this.connector.getConnection(tenantId, input.connection_id) : null
    const apiKey = trimOptional(input.api_key)
    if ((input.auth_mode ?? existing?.auth_mode) !== 'none' && !apiKey && !existing?.credential_api_key_id) {
      throw new Error('An API key is required when no stored credential exists')
    }
    const staticHeaders = sanitizeStaticHeaders(
      input.static_headers_json === undefined ? existing?.metadata_json?.static_headers_json : input.static_headers_json
    )
    const defaults = buildSetupConnectionDefaults({
      ...input,
      mcp_url: input.mcp_url === undefined ? existing?.mcp_url : input.mcp_url,
      auth_mode: input.auth_mode ?? existing?.auth_mode,
      auth_header_name: input.auth_header_name === undefined ? existing?.auth_header_name : input.auth_header_name,
      auth_query_param_name: input.auth_query_param_name === undefined ? existing?.auth_query_param_name : input.auth_query_param_name,
      auth_value_template: input.auth_value_template === undefined ? existing?.auth_value_template : input.auth_value_template,
    })
    const runId = randomUUID()
    const setupMetadata = {
      setup_assistant: {
        last_setup_run_id: runId,
        mode: 'proposal_first',
      },
    }
    const connection = input.connection_id
      ? await this.connector.updateConnection(tenantId, actorId, input.connection_id, {
          display_name: input.display_name,
          base_url: defaults.baseUrl,
          auth_mode: defaults.authMode,
          auth_header_name: defaults.authHeaderName,
          auth_query_param_name: defaults.authQueryParamName,
          auth_value_template: defaults.authValueTemplate,
          api_key: apiKey,
          openapi_url: defaults.openapiUrl,
          postman_url: defaults.postmanUrl,
          docs_url: defaults.docsUrl,
          mcp_url: defaults.mcpUrl,
          hat_ids: input.hat_ids,
          static_headers_json: staticHeaders,
          metadata_patch: setupMetadata,
        })
      : await (async () => {
          const created = await this.connector.createConnection(tenantId, actorId, {
            display_name: input.display_name,
            base_url: defaults.baseUrl,
            auth_mode: defaults.authMode,
            auth_header_name: defaults.authHeaderName,
            auth_query_param_name: defaults.authQueryParamName,
            auth_value_template: defaults.authValueTemplate,
            api_key: apiKey,
            openapi_url: defaults.openapiUrl,
            postman_url: defaults.postmanUrl,
            docs_url: defaults.docsUrl,
            mcp_url: defaults.mcpUrl,
            hat_ids: input.hat_ids,
          })
          return this.connector.updateConnection(tenantId, actorId, created.id, {
            static_headers_json: staticHeaders,
            metadata_patch: setupMetadata,
          })
        })()

    const row = await (this.db as any)
      .insertInto('uconnector_setup_run')
      .values({
        id: runId,
        tenant_id: tenantId,
        connection_id: connection.id,
        status: 'draft',
        stage: 'created',
        target_use_case: trimOptional(input.target_use_case),
        trace_json: jsonb([
          this.trace('intake', 'info', 'Setup run created.', {
            has_api_key: Boolean(input.api_key?.trim()),
            has_openapi_url: Boolean(defaults.openapiUrl),
            has_postman_url: Boolean(defaults.postmanUrl),
            has_docs_url: Boolean(defaults.docsUrl),
            ...(defaults.mcpUrl ? { source_type: 'mcp' } : {
              input_base_url: input.base_url,
              normalized_base_url: defaults.baseUrl,
            }),
            auth_mode: defaults.authMode,
            auth_header_name: defaults.authHeaderName,
            auth_query_param_name: defaults.authQueryParamName,
            provider_hint: defaults.providerHint,
            static_header_names: Object.keys(staticHeaders),
          }),
        ]),
        created_by: actorId,
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    return {
      run: mapSetupRun(row),
      connection: await this.connector.getConnection(tenantId, connection.id),
    }
  }

  async getSetupRun(tenantId: string, setupRunId: string) {
    const row = await this.getSetupRunRow(tenantId, setupRunId)
    return mapSetupRun(row)
  }

  async listSetupRunsForConnection(tenantId: string, connectionId: string) {
    const rows = await (this.db as any)
      .selectFrom('uconnector_setup_run')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('connection_id', '=', connectionId)
      .orderBy('created_at', 'desc')
      .execute()
    return rows.map(mapSetupRun)
  }

  async runSetupRun(tenantId: string, actorId: string | null, setupRunId: string) {
    if (!actorId) throw new Error('Authenticated actor is required to run setup discovery')
    const trace: SetupTraceEntry[] = []
    const addTrace = (entry: SetupTraceEntry) => trace.push(entry)
    const run = await this.getSetupRunRow(tenantId, setupRunId)
    await this.connector.assertConnectionManagementActor(tenantId, actorId, run.connection_id)
    await this.updateSetupRun(tenantId, setupRunId, {
      status: 'running',
      stage: 'auth_detection',
      error_json: null,
      proposal_json: null,
    })

    try {
      let connection = await this.connector.getConnection(tenantId, run.connection_id)
      if (connection.mcp_url) {
        await this.updateSetupRun(tenantId, setupRunId, { stage: 'source_discovery' })
        const result = await this.connector.discoverConnection(tenantId, actorId, connection.id)
        if (result.status !== 'completed') {
          throw new Error('MCP discovery did not complete.')
        }
        await this.updateSetupRun(tenantId, setupRunId, {
          status: 'completed',
          stage: 'proposal_ready',
          trace_json: [
            ...(run.trace_json ?? []),
            this.trace('source_discovery', 'info', 'MCP operation proposal ready.', {
              source_type: 'mcp',
              discovery_run_id: result.run_id,
              resource_count: result.resource_count,
            }),
          ],
        })
        return this.getSetupRun(tenantId, setupRunId)
      }
      const credential = connection.auth_mode !== 'none' && connection.credential_api_key_id
        ? await tenantApiKeyService.getTenantApiKey(tenantId, connection.credential_api_key_id)
        : null
      if (connection.auth_mode !== 'none' && !credential?.apiKey) {
        throw new Error('Setup assistant requires an API key credential')
      }

      const staticHeaders = sanitizeStaticHeaders(connection.metadata_json?.static_headers_json)
      let authResult: AuthDetectionResult
      let sourceResult: SourceDetectionResult | null = null
      if (connection.auth_mode === 'none' || connection.openapi_url || connection.postman_url) {
        await this.updateSetupRun(tenantId, setupRunId, { stage: 'source_discovery' })
        sourceResult = await this.discoverSources(
          tenantId, actorId, connection.id, connection.base_url,
          { mode: connection.auth_mode, headerName: connection.auth_header_name, queryParamName: connection.auth_query_param_name, valueTemplate: connection.auth_value_template, apiKey: credential?.apiKey ?? null },
          staticHeaders, { openapiUrl: connection.openapi_url, postmanUrl: connection.postman_url, docsUrl: connection.docs_url }
        )
        if (sourceResult.status === 'needs_approval') {
          await this.updateSetupRun(tenantId, setupRunId, { status: 'draft', stage: 'source_approval_required',
            proposal_json: null, trace_json: [...(run.trace_json ?? []), ...trace] })
          return this.getSetupRun(tenantId, setupRunId)
        }
        if (sourceResult.status !== 'completed' || sourceResult.resources.length === 0) {
          throw new Error('Structured discovery did not produce an installable resource set')
        }
        const verification = await this.connector.testConnection(tenantId, connection.id)
        if (verification.ok !== true) {
          throw new Error(
            `Protected read verification failed: ${String(verification.error_code ?? verification.overall_status ?? 'unknown')}`
          )
        }
        connection = await this.connector.getConnection(tenantId, connection.id)
        const probe =
          verification.probe && typeof verification.probe === 'object'
            ? (verification.probe as Record<string, unknown>)
            : {}
        authResult = {
          candidate: {
            mode: connection.auth_mode,
            headerName: connection.auth_header_name,
            queryParamName: connection.auth_query_param_name,
            valueTemplate: connection.auth_value_template,
            label: 'Verified protected-read transport',
          },
          test_path: String(probe.path ?? ''),
          status: Number(probe.authenticated_status ?? 200),
          shape: {},
        }
      } else {
        sourceResult = await this.discoverSources(tenantId, actorId, connection.id, connection.base_url,
          { mode: connection.auth_mode, headerName: connection.auth_header_name, queryParamName: connection.auth_query_param_name,
            valueTemplate: connection.auth_value_template, apiKey: credential?.apiKey ?? null },
          staticHeaders, { docsUrl: connection.docs_url })
        if (sourceResult.status !== 'completed') {
          if (sourceResult.status === 'needs_approval') {
            await this.updateSetupRun(tenantId, setupRunId, { status: 'draft', stage: 'source_approval_required',
              proposal_json: null, trace_json: [...(run.trace_json ?? []), ...trace] })
            return this.getSetupRun(tenantId, setupRunId)
          }
          throw new Error('Keine bewertete Leseoperation für den Verbindungstest verfügbar. API-Dokumentation prüfen.')
        }
        authResult = await this.detectAuth(
          connection.base_url,
          credential!.apiKey,
          staticHeaders,
          { mode: connection.auth_mode, headerName: connection.auth_header_name, queryParamName: connection.auth_query_param_name, valueTemplate: connection.auth_value_template, label: 'Configured authentication transport' },
          sourceResult.resources.flatMap(resource => resource.operations_json)
        )
      }
      addTrace(
        this.trace('auth_detection', 'info', 'Auth candidate accepted.', {
          auth_mode: authResult.candidate.mode,
          auth_header_name: authResult.candidate.headerName ?? null,
          auth_query_param_name: authResult.candidate.queryParamName ?? null,
          test_path: authResult.test_path,
          status: authResult.status,
          shape: authResult.shape,
        })
      )

      await this.patchConnectionForSetup(tenantId, actorId, connection.id, {
        auth: authResult.candidate,
        staticHeaders,
        openapiUrl: connection.openapi_url,
        postmanUrl: connection.postman_url,
        docsUrl: connection.docs_url,
      })

      await this.updateSetupRun(tenantId, setupRunId, { stage: 'source_discovery' })
      sourceResult ??= await this.discoverSources(
        tenantId,
        actorId,
        connection.id,
        connection.base_url,
        {
          mode: authResult.candidate.mode,
          headerName: authResult.candidate.headerName,
          queryParamName: authResult.candidate.queryParamName,
          valueTemplate: authResult.candidate.valueTemplate,
          apiKey: credential?.apiKey ?? null,
        },
        staticHeaders,
        {
          openapiUrl: connection.openapi_url,
          postmanUrl: connection.postman_url,
          docsUrl: connection.docs_url,
        }
      )
      addTrace(
        this.trace('source_discovery', 'info', 'Discovery source resolved.', {
          source_type: sourceResult.source_type,
          source_url: sourceResult.source_url,
          status: sourceResult.status,
          resource_count:
            sourceResult.resources.length + (sourceResult.docs_resources?.length ?? 0),
          result: sourceResult.result_json,
        })
      )

      if (sourceResult.status === 'needs_approval') {
        await this.updateSetupRun(tenantId, setupRunId, {
          status: 'draft', stage: 'source_approval_required', proposal_json: null,
          trace_json: [...(run.trace_json ?? []), ...trace],
        })
        return this.getSetupRun(tenantId, setupRunId)
      }
      if (sourceResult.status !== 'completed' ||
          sourceResult.resources.length + (sourceResult.docs_resources?.length ?? 0) === 0) {
        throw new Error('Source discovery did not produce an installable resource set')
      }
      // Discovery may have changed auth or source configuration. The canonical verifier
      // owns the durable proof for the final saved configuration, including generic setup.
      let finalConnection = await this.connector.getConnection(tenantId, connection.id)
      if (finalConnection.auth_state !== 'verified') {
        const verification = await this.connector.testConnection(tenantId, connection.id)
        if (verification.ok !== true) {
          throw new Error(`Protected read verification failed: ${String(verification.error_code ?? verification.overall_status ?? 'unknown')}`)
        }
      }

      finalConnection = await this.connector.getConnection(tenantId, connection.id)
      authResult = {
        ...authResult,
        candidate: {
          mode: finalConnection.auth_mode,
          headerName: finalConnection.auth_header_name,
          queryParamName: finalConnection.auth_query_param_name,
          valueTemplate: finalConnection.auth_value_template,
          label: 'Verified protected-read transport',
        },
      }

      await this.updateSetupRun(tenantId, setupRunId, { stage: 'proposal_generation' })
      const proposal = await this.buildProposal({
        tenantId,
        actorId,
        setupRunId,
        connectionId: connection.id,
        baseUrl: connection.base_url,
        targetUseCase: run.target_use_case,
        authResult,
        sourceResult,
        staticHeaders,
        credentialApiKey: credential?.apiKey ?? null,
        trace,
      })

      await this.updateSetupRun(tenantId, setupRunId, {
        status: 'completed',
        stage: 'proposal_ready',
        detected_provider_key: proposal.provider.key,
        detected_provider_label: proposal.provider.label,
        detected_provider_confidence: proposal.provider.confidence,
        proposal_json: proposal,
        trace_json: [...(run.trace_json ?? []), ...trace],
      })

      return this.getSetupRun(tenantId, setupRunId)
    } catch (error) {
      const errorJson = {
        message: error instanceof Error ? error.message : 'Setup assistant failed',
      }
      const failedTrace = [
        ...(run.trace_json ?? []),
        ...trace,
        this.trace('failed', 'error', 'Setup assistant failed.', errorJson),
      ]
      await this.updateSetupRun(tenantId, setupRunId, {
        status: 'failed',
        stage: 'failed',
        error_json: errorJson,
        trace_json: failedTrace,
      })
      throw error
    }
  }

  async applySetupRun(
    tenantId: string,
    actorId: string | null,
    setupRunId: string,
    input: UconnectorSetupApplyInput = {}
  ) {
    if (!actorId) throw new Error('Authenticated actor is required to apply a setup run')
    const run = await this.getSetupRunRow(tenantId, setupRunId)
    await this.connector.assertConnectionManagementActor(tenantId, actorId, run.connection_id)
    const proposal = run.proposal_json as UconnectorSetupProposal | null
    if (!['completed', 'applied'].includes(run.status) || !proposal || proposal.schema !== 'uconnector.setup_proposal.v1') {
      throw new Error('Setup run does not have an installable proposal')
    }
    const connection = await this.connector.getConnection(tenantId, run.connection_id)
    if (connection.mcp_url) {
      throw new Error('Approve MCP reads in the operation effects for this connection.')
    }

    const selected = new Set(
      input.selected_resource_keys == null
        ? proposal.resources.map((resource) => resource.resource_key)
        : input.selected_resource_keys.map((key) => key.trim()).filter(Boolean)
    )
    if (!selected.size) throw new Error('Select at least one proposal resource to apply')
    const available = new Set(proposal.resources.map((resource) => resource.resource_key))
    if ([...selected].some((key) => !available.has(key))) {
      throw new Error('Selected resource is not part of this setup proposal')
    }
    const selectedResources = proposal.resources.filter((item) => selected.has(item.resource_key))
    if (selectedResources.some((resource) => resource.discovery_run_id === undefined)) {
      throw new Error('This proposal predates discovery provenance; run setup again before applying it')
    }
    const appliedResources = []

    for (const resource of selectedResources) {
      await this.ensureProposalResourceRow(tenantId, run.connection_id, resource)
      appliedResources.push(
        await this.connector.activateResource(
          tenantId,
          actorId,
          run.connection_id,
          resource.resource_key,
          { ...resource.activation, expected_discovery_run_id: resource.discovery_run_id }
        )
      )
    }

    const recipe = this.buildRecipe(setupRunId, proposal, Array.from(selected))
    await this.upsertRecipe(tenantId, actorId, run.connection_id, setupRunId, recipe)
    await this.updateSetupRun(tenantId, setupRunId, {
      status: 'applied',
      stage: 'applied',
      applied_by: actorId,
      applied_at: new Date(),
      trace_json: [
        ...(run.trace_json ?? []),
        this.trace('apply', 'info', 'Setup proposal applied.', {
          selected_resource_keys: Array.from(selected),
          applied_resource_count: appliedResources.length,
        }),
      ],
    })

    return {
      run: await this.getSetupRun(tenantId, setupRunId),
      applied_resources: appliedResources,
      recipe,
    }
  }

  async importRecipe(tenantId: string, actorId: string | null, input: UconnectorRecipeImportInput) {
    const plan = buildRecipeImportPlan(input)
    const baseUrl = trimOptional(input.base_url)
    const apiKey = trimOptional(input.api_key)

    if (!baseUrl && !apiKey) {
      await this.upsertImportedRecipe(tenantId, actorId, null, plan)
      return {
        mode: 'stored_preview' as const,
        persisted: true,
        recipe_key: plan.recipe_key,
        display_name: plan.display_name,
        preview: plan.preview,
        recipe: plan.recipe,
        connection: null,
        applied_resources: [],
      }
    }

    if (!baseUrl || (plan.recipe.auth.mode !== 'none' && !apiKey)) {
      throw new Error('Both base_url and api_key are required to apply an imported recipe')
    }
    if (!actorId) throw new Error('Authenticated actor is required to import a recipe connection')

    const connection = await this.connector.createConnection(tenantId, actorId, {
      display_name: plan.display_name,
      base_url: baseUrl,
      auth_mode: plan.recipe.auth.mode,
      auth_header_name:
        plan.recipe.auth.mode === 'api_key_header' ? plan.recipe.auth.header_name : null,
      auth_query_param_name:
        plan.recipe.auth.mode === 'api_key_query' ? plan.recipe.auth.query_param_name : null,
      api_key: apiKey,
      auth_value_template: plan.recipe.auth.value_template ?? null,
      openapi_url: plan.recipe.discovery.openapi_url,
      postman_url: plan.recipe.discovery.postman_url,
      docs_url: plan.recipe.discovery.docs_url,
      hat_ids: input.hat_ids,
    })

    await this.patchImportedConnectionMetadata(
      tenantId,
      actorId,
      connection.id,
      plan.recipe_key,
      plan.recipe.static_headers
    )

    const appliedResources = []
    for (const resource of plan.recipe.resources) {
      const proposalResource = proposalResourceFromImportedRecipe(resource)
      await this.ensureProposalResourceRow(tenantId, connection.id, proposalResource)
      appliedResources.push(
        await this.connector.activateResource(
          tenantId,
          actorId,
          connection.id,
          resource.resource_key,
          resource.activation
        )
      )
    }

    await this.upsertImportedRecipe(tenantId, actorId, connection.id, plan)

    return {
      mode: 'applied' as const,
      persisted: true,
      recipe_key: plan.recipe_key,
      display_name: plan.display_name,
      preview: plan.preview,
      recipe: plan.recipe,
      connection: await this.connector.getConnection(tenantId, connection.id),
      applied_resources: appliedResources,
    }
  }

  async exportRecipe(tenantId: string, setupRunId: string) {
    const run = await this.getSetupRunRow(tenantId, setupRunId)
    const row = await (this.db as any)
      .selectFrom('uconnector_recipe')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('setup_run_id', '=', setupRunId)
      .executeTakeFirst()
    if (row) return row.recipe_json

    const proposal = run.proposal_json as UconnectorSetupProposal | null
    if (!proposal) throw new Error('Setup run has no recipe source')
    return this.buildRecipe(
      setupRunId,
      proposal,
      proposal.resources.map((item) => item.resource_key)
    )
  }

  async exportTraceJsonl(tenantId: string, setupRunId: string) {
    const run = await this.getSetupRunRow(tenantId, setupRunId)
    return (run.trace_json ?? []).map((entry: unknown) => JSON.stringify(entry)).join('\n') + '\n'
  }

  private async detectAuth(
    baseUrl: string,
    apiKey: string,
    staticHeaders: Record<string, string>,
    preferredAuth: AuthCandidate | undefined,
    assessedOperations: UconnectorResourceOperation[]
  ): Promise<AuthDetectionResult> {
    const candidates = this.authCandidates(preferredAuth)
    const paths = [...new Set(assessedOperations.filter(operation =>
      isSafeReadOperation(operation) && !hasRequiredOperationInputs(operation)).map(operation => operation.path))]
    if (paths.length === 0) throw new Error('Keine freigegebene, bewertete Leseoperation für den Verbindungstest verfügbar.')
    const failures: Array<Record<string, unknown>> = []

    for (const candidate of candidates) {
      const auth: UconnectorHttpAuth = {
        mode: candidate.mode,
        headerName: candidate.headerName,
        queryParamName: candidate.queryParamName,
        valueTemplate: candidate.valueTemplate,
        apiKey,
      }
      for (const path of paths) {
        try {
          const response = await this.http.fetchPath(baseUrl, path, {
            auth,
            headers: staticHeaders,
            maxBytes: 250_000,
            timeoutMs: 8000,
          })
          if (response.ok) {
            const anonymous = await this.http.fetchPath(baseUrl, path, {
              auth: { ...auth, apiKey: null },
              headers: staticHeaders,
              maxBytes: 50_000,
              timeoutMs: 8000,
            })
            if (![401, 403].includes(anonymous.status)) {
              failures.push({
                candidate: candidate.label,
                path,
                status: response.status,
                anonymous_status: anonymous.status,
                reason: anonymous.ok ? 'The endpoint is public and cannot verify credentials.' : 'The anonymous response is inconclusive and cannot verify credentials.',
              })
              continue
            }
            return {
              candidate,
              test_path: path,
              status: response.status,
              shape: shapeSummary(response.data),
            }
          }
          failures.push({
            candidate: candidate.label,
            path,
            status: response.status,
            shape: shapeSummary(response.data),
          })
        } catch (error) {
          failures.push({
            candidate: candidate.label,
            path,
            error: error instanceof Error ? error.message : 'request failed',
          })
        }
      }
    }

    throw new Error(`No supported auth transport worked. Attempts: ${failures.length}`)
  }

  private authCandidates(preferredAuth?: AuthCandidate): AuthCandidate[] {
    const baseCandidates: AuthCandidate[] = [
      {
        mode: 'api_key_header',
        headerName: 'x-api-key',
        label: 'API key header x-api-key',
      },
      {
        mode: 'api_key_header',
        headerName: 'x-api-token',
        label: 'API key header x-api-token',
      },
      {
        mode: 'api_key_header',
        headerName: 'X-API-Key',
        label: 'API key header X-API-Key',
      },
      {
        mode: 'api_key_header',
        headerName: 'DOLAPIKEY',
        label: 'API key header DOLAPIKEY',
      },
      { mode: 'bearer', label: 'Bearer token' },
      {
        mode: 'api_key_query',
        queryParamName: 'api_token',
        label: 'API key query api_token',
      },
      {
        mode: 'api_key_query',
        queryParamName: 'api_key',
        label: 'API key query api_key',
      },
      {
        mode: 'api_key_query',
        queryParamName: 'token',
        label: 'API key query token',
      },
    ]

    const candidates = preferredAuth ? [preferredAuth, ...baseCandidates] : baseCandidates
    const seen = new Set<string>()
    return candidates.filter((candidate) => {
      const key = JSON.stringify([candidate.mode, candidate.headerName?.toLowerCase() ?? null, candidate.queryParamName ?? null, candidate.valueTemplate ?? null])
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }

  private async discoverSources(
    tenantId: string,
    actorId: string,
    connectionId: string,
    baseUrl: string,
    auth: UconnectorHttpAuth,
    staticHeaders: Record<string, string>,
    sourceInput: { openapiUrl?: string | null; postmanUrl?: string | null; docsUrl?: string | null }
  ): Promise<SourceDetectionResult> {
    const discovered = !sourceInput.openapiUrl && !sourceInput.postmanUrl
      ? await this.findOpenApiUrl(baseUrl, auth, staticHeaders)
      : null
    const openapiUrl = sourceInput.openapiUrl ?? discovered?.url ?? null
    if (openapiUrl || sourceInput.postmanUrl) {
      await this.patchConnectionForSetup(tenantId, actorId, connectionId, {
        auth,
        staticHeaders,
        openapiUrl,
        postmanUrl: openapiUrl ? null : sourceInput.postmanUrl,
        docsUrl: sourceInput.docsUrl ?? null,
      })
      const result = await this.connector.discoverConnection(tenantId, actorId, connectionId)
      const resources = result.status === 'completed'
        ? await this.connector.listResources(tenantId, connectionId) : []
      return {
        source_type: openapiUrl ? 'openapi' : 'postman',
        source_url: openapiUrl ?? sourceInput.postmanUrl ?? null,
        status: result.status === 'running' ? 'failed' : result.status,
        resources,
        result_json: {
          ...(result.result_json ?? {}),
          resource_count: resources.length,
          discovery_run_id: result.run_id,
        },
      }
    }

    if (sourceInput.docsUrl) {
      const docsResources = await this.resourcesFromHtmlDocs(
        baseUrl,
        sourceInput.docsUrl,
        auth,
        staticHeaders
      )
      return {
        source_type: 'html_docs',
        source_url: sourceInput.docsUrl,
        status: 'needs_approval',
        resources: [],
        docs_resources: docsResources,
        result_json: {
          resource_count: docsResources.length,
          docs_url: sourceInput.docsUrl,
        },
      }
    }

    return {
      source_type: 'manual',
      source_url: null,
      status: 'failed',
      resources: [],
      result_json: { message: 'No structured discovery source found.' },
    }
  }

  private async findOpenApiUrl(
    baseUrl: string,
    auth: UconnectorHttpAuth,
    staticHeaders: Record<string, string>,
    explicitUrl?: string | null
  ): Promise<OpenApiSourceCandidate | null> {
    const candidates = [
      explicitUrl,
      '/api/index.php/explorer/swagger.json',
      '/openapi.json',
      '/swagger.json',
      '/api-docs',
      '/api-docs.json',
      '/docs/openapi.json',
      '/docs/swagger.json',
      '/explorer/swagger.json',
    ].filter(Boolean) as string[]

    for (const candidate of candidates) {
      try {
        const candidateUrl = candidate.startsWith('http')
          ? candidate
          : joinBasePath(baseUrl, candidate)
        const response = candidate.startsWith('http')
          ? await this.http.fetchUrl(candidate, {
              ...documentFetchOptions(baseUrl, candidateUrl, auth, staticHeaders),
              maxBytes: 4_000_000,
            })
          : await this.http.fetchPath(baseUrl, candidate, {
              auth,
              headers: staticHeaders,
              maxBytes: 4_000_000,
            })
        if (!response.ok) continue
        const data = parseOpenApiDocument(response.data)
        if (data.paths && typeof data.paths === 'object') {
          const info = safeJsonObject(data.info)
          return {
            url: candidateUrl,
            title: typeof info.title === 'string' ? info.title : null,
            version: typeof info.version === 'string' ? info.version : null,
          }
        }
      } catch {
        continue
      }
    }
    return null
  }

  private async resourcesFromHtmlDocs(
    baseUrl: string,
    docsUrl: string,
    auth: UconnectorHttpAuth,
    staticHeaders: Record<string, string>
  ): Promise<UconnectorProposalResource[]> {
    const response = await this.http.fetchUrl<string>(docsUrl, {
      ...documentFetchOptions(baseUrl, docsUrl, auth, staticHeaders),
      maxBytes: 1_000_000,
    })
    if (!response.ok) throw new Error(`Documentation source returned HTTP ${response.status}`)
    const text =
      typeof response.data === 'string'
        ? response.data.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ')
        : JSON.stringify(response.data)
    const operations = this.extractOperationsFromText(text)
    const byResource = new Map<string, UconnectorResourceOperation[]>()
    for (const operation of operations) {
      const segment = operation.path.split('/').filter(Boolean)[0] ?? 'root'
      const key = normalizeKey(segment) || 'root'
      byResource.set(key, [...(byResource.get(key) ?? []), operation])
    }
    return Array.from(byResource.entries()).map(([resourceKey, resourceOperations]) =>
      this.proposalFromResourceLike(
        {
          resource_key: resourceKey,
          display_name: titleize(resourceKey),
          source_type: 'html_docs',
          sample_path:
            resourceOperations.find((operation) => operation.method === 'GET')?.path ?? null,
          operations_json: resourceOperations,
        },
        null,
        null
      )
    )
  }

  private extractOperationsFromText(text: string): UconnectorResourceOperation[] {
    const operations: UconnectorResourceOperation[] = []
    const regex =
      /\b(GET|POST|PUT|PATCH|DELETE)\s+((?:\/|https?:\/\/)[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%{}-]+)/gi
    let match: RegExpExecArray | null
    while ((match = regex.exec(text))) {
      let path = match[2]
      if (path.startsWith('http')) {
        try {
          const parsed = new URL(path)
          path = `${parsed.pathname}${parsed.search}`
        } catch {
          continue
        }
      }
      operations.push({
        method: match[1].toUpperCase(),
        path,
        operation_id: normalizeKey(`${match[1]}_${path}`),
        summary: null,
      })
    }
    return operations
  }

  private async buildProposal(input: {
    tenantId: string
    actorId: string | null
    setupRunId: string
    connectionId: string
    baseUrl: string
    targetUseCase?: string | null
    authResult: AuthDetectionResult
    sourceResult: SourceDetectionResult
    staticHeaders: Record<string, string>
    credentialApiKey: string | null
    trace: SetupTraceEntry[]
  }): Promise<UconnectorSetupProposal> {
    const provider = providerFromEvidence({
      baseUrl: input.baseUrl,
      sourceResult: input.sourceResult,
      authResult: input.authResult,
    })
    const sourceResources =
      input.sourceResult.resources.length > 0
        ? input.sourceResult.resources.map((resource) =>
            this.proposalFromResourceLike(resource, null, null)
          )
        : (input.sourceResult.docs_resources ?? [])

    const resources: UconnectorProposalResource[] = []
    const unsupportedOperations: UconnectorSetupProposal['unsupported_operations'] = []
    for (const resource of sourceResources) {
      const probed = await this.probeResource(
        input.tenantId,
        input.connectionId,
        input.baseUrl,
        resource,
        {
          mode: input.authResult.candidate.mode,
          headerName: input.authResult.candidate.headerName,
          queryParamName: input.authResult.candidate.queryParamName,
          valueTemplate: input.authResult.candidate.valueTemplate,
          apiKey: input.credentialApiKey,
        },
        input.staticHeaders
      )
      resources.push(probed)
      unsupportedOperations.push(...operationRisk(resource.resource_key, resource.operations_json))
    }

    const aiSuggestions = await this.aiSuggestions({
      tenantId: input.tenantId,
      actorId: input.actorId,
      setupRunId: input.setupRunId,
      provider,
      targetUseCase: input.targetUseCase,
      resources,
    })

    return {
      schema: 'uconnector.setup_proposal.v1',
      mode: 'proposal_first',
      provider,
      connection_patch: {
        auth_mode: input.authResult.candidate.mode,
        auth_header_name: input.authResult.candidate.headerName ?? null,
        auth_query_param_name: input.authResult.candidate.queryParamName ?? null,
        auth_value_template: input.authResult.candidate.valueTemplate ?? null,
        openapi_url:
          input.sourceResult.source_type === 'openapi' ? input.sourceResult.source_url : null,
        postman_url:
          input.sourceResult.source_type === 'postman' ? input.sourceResult.source_url : null,
        docs_url:
          input.sourceResult.source_type === 'html_docs' ? input.sourceResult.source_url : null,
        static_headers_json: input.staticHeaders,
      },
      resources,
      unsupported_operations: unsupportedOperations,
      ai_suggestions: aiSuggestions,
      trace_summary: input.trace.map((entry) => ({
        step: entry.step,
        level: entry.level,
        message: entry.message,
      })),
    }
  }

  private proposalFromResourceLike(
    resource: ResourceLikeForProposal | UconnectorResource,
    sample: Record<string, unknown> | null,
    responseRootPath: string | null
  ): UconnectorProposalResource {
    if (resource.source_type === 'mcp') {
      throw new Error('MCP operations use the read permissions of the connection.')
    }
    const operations = resource.operations_json ?? []
    const safeReads = operations.filter(isSafeReadOperation)
    const list = inferOperation(safeReads, 'list')
    const get = inferOperation(safeReads, 'get')
    const create = inferOperation(operations, 'create')
    const update = inferOperation(operations, 'update')
    const comment = inferOperation(operations, 'comment')
    const deleteOperation = inferOperation(operations, 'delete')
    const externalIdPath =
      (sample &&
        choosePath(sample, [
          'id',
          'uuid',
          'ref',
          'ref_ext',
          'key',
          'external_id',
          'uid',
          'rowid',
        ])) ||
      'id'
    const displayPath =
      sample &&
      choosePath(sample, [
        'name',
        'label',
        'title',
        'subject',
        'ref',
        'email',
        'display_name',
        'full_name',
        'nom',
        'lastname',
      ])
    const fieldMaps = sample
      ? buildFieldMaps(sample)
      : [
          {
            field_key: 'external_id',
            external_path: externalIdPath,
            display_name: 'External ID',
            value_type: 'string' as UconnectorFieldValueType,
            direction: 'read' as const,
            required_for_write: false,
          },
        ]
    const operationBindings: UconnectorProposalResource['activation']['operations'] = {}
    const listBinding = operationToBinding(list)
    if (listBinding) {
      operationBindings.list = {
        ...listBinding,
        response_root_path: responseRootPath,
      }
    }
    const getBinding = operationToBinding(get)
    if (getBinding) operationBindings.get = getBinding
    const createBinding = operationToBinding(create)
    if (createBinding) operationBindings.create = createBinding
    const updateBinding = operationToBinding(update)
    if (updateBinding) operationBindings.update = updateBinding
    const commentBinding = operationToBinding(comment)
    if (commentBinding) operationBindings.comment = commentBinding
    const deleteBinding = operationToBinding(deleteOperation)
    if (deleteBinding) operationBindings.delete = deleteBinding

    return {
      discovery_run_id: resource.discovery_run_id ?? null,
      resource_key: resource.resource_key,
      display_name: resource.display_name,
      source_type: resource.source_type,
      sample_path: resource.sample_path,
      operations_json: operations,
      activation: {
        external_id_path: externalIdPath,
        display_path: displayPath,
        object_type: `uconnector.${resource.resource_key}`,
        operations: operationBindings,
        field_maps: fieldMaps,
        sync_profile: {
          date_start_param: firstParameterName(
            operations,
            [
              'date_start',
              'date_from',
              'from',
              'start',
              'start_date',
              'since',
              'created_after',
              'updated_after',
              'modified_since',
              'min_date',
              'date_min',
            ],
            resource.schema_json
          ),
          date_end_param: firstParameterName(
            operations,
            [
              'date_end',
              'date_to',
              'to',
              'end',
              'end_date',
              'until',
              'created_before',
              'updated_before',
              'max_date',
              'date_max',
            ],
            resource.schema_json
          ),
          page_param: firstParameterName(operations, ['page', 'p'], resource.schema_json),
          page_size_param: firstParameterName(
            operations,
            ['limit', 'page_size', 'per_page', 'pagesize', 'size', 'count'],
            resource.schema_json
          ),
          page_size: 50,
          response_root_path: responseRootPath,
          max_pages: 1,
        },
      },
      validation: sample
        ? {
            sample_shape: shapeSummary(sample),
            probe_status: 'sample_available',
          }
        : { probe_status: 'not_probed' },
      risk: {
        external_writes: ['create', 'update', 'comment', 'delete'].filter(
          (role) => operationBindings[role as UconnectorWriteOperationRole]
        ),
        delete_governed_only: Boolean(operationBindings.delete),
        high_risk_operations: operationRisk(resource.resource_key, operations),
      },
    }
  }

  private async probeResource(
    tenantId: string,
    connectionId: string,
    baseUrl: string,
    resource: UconnectorProposalResource,
    auth: UconnectorHttpAuth,
    staticHeaders: Record<string, string>
  ): Promise<UconnectorProposalResource> {
    const connection = await this.connector.getConnection(tenantId, connectionId)
    if (connection.read_access?.enabled !== true) {
      return {
        ...resource,
        validation: {
          probe_status: 'not_probed',
          reason_code: 'CONNECTION_READ_ACCESS_DISABLED',
          reason: CONNECTOR_READ_ACCESS_DISABLED_REASON,
        },
      }
    }
    const listOperation = inferOperation(resource.operations_json.filter((operation) =>
      isSafeReadOperation(operation) && !hasPathParams(operation.path) && !hasRequiredOperationInputs(operation)
    ), 'list')
    if (!listOperation) return resource

    try {
      const response = await this.http.fetchPath(
        baseUrl,
        appendQueryParams(listOperation.path, Object.fromEntries(
          ['limit', 'page_size', 'per_page'].filter((name) => firstParameterName([listOperation], [name])).map((name) => [name, 1])
        )),
        {
          auth,
          headers: staticHeaders,
          timeoutMs: 8000,
          maxBytes: 500_000,
        }
      )
      if (!response.ok) {
        return { ...resource, validation: { probe_status: 'failed', status: response.status, response_shape: shapeSummary(response.data) } }
      }
      const root = responseRootCandidate(response.data)
      const sample = sampleRecordFromResponse(response.data, root)
      if (!sample) {
        return {
          ...resource,
          validation: {
            probe_status: response.ok ? 'no_records_in_probe' : 'failed',
            status: response.status,
            response_shape: shapeSummary(response.data),
          },
        }
      }
      return this.proposalFromResourceLike(resource, sample, root)
    } catch (error) {
      return {
        ...resource,
        validation: {
          probe_status: 'failed',
          error: error instanceof Error ? error.message : 'Probe failed',
        },
      }
    }
  }

  private async aiSuggestions(input: {
    tenantId: string
    actorId: string | null
    setupRunId: string
    provider: UconnectorSetupProposal['provider']
    targetUseCase?: string | null
    resources: UconnectorProposalResource[]
  }): Promise<Record<string, unknown> | null> {
    const compactResources = input.resources.map((resource) => ({
      resource_key: resource.resource_key,
      display_name: resource.display_name,
      operations: resource.operations_json.map((operation) => ({
        method: operation.method,
        path: operation.path,
        summary: operation.summary,
      })),
      field_maps: resource.activation.field_maps,
      validation: resource.validation,
      risk: resource.risk,
    }))
    const messages: SaraModelMessage[] = [
      {
        role: 'system',
        content: [
          textBlock(
            [
              'You classify generic REST API connector setup proposals.',
              'Return compact JSON only.',
              'Do not invent provider-specific code paths.',
              'Never recommend executing external writes during setup.',
            ].join(' ')
          ),
        ],
      },
      {
        role: 'user',
        content: [
          textBlock(
            JSON.stringify({
              provider: input.provider,
              target_use_case: input.targetUseCase ?? null,
              resources: compactResources,
              expected_output: {
                recommended_resource_keys: ['string'],
                field_map_notes: [{ resource_key: 'string', notes: ['string'] }],
                risk_notes: ['string'],
              },
            })
          ),
        ],
      },
    ]

    try {
      const result = await this.gateway.generate({
        workload: 'uconnector.setup_assistant',
        runtime_context: {
          tenant_id: input.tenantId,
          user_id: input.actorId ?? undefined,
          runtime_key: 'uconnector.setup_assistant',
          lane: 'settings.uconnector',
          trace_id: input.setupRunId,
          // job_id is what joins a produced suggestion back to the attempt that produced it, and
          // therefore to the model that answered after a failover. The dispatcher only reads it
          // from metadata, so a setup run that does not name itself here is unattributable.
          metadata: { setup_run_id: input.setupRunId, job_id: input.setupRunId },
        },
        messages,
        response_format: { type: 'json_object' },
      })
      return safeJsonObject(JSON.parse(result.final_text))
    } catch (error) {
      return {
        unavailable: true,
        reason: error instanceof Error ? error.message : 'AI suggestion failed',
      }
    }
  }

  private async patchConnectionForSetup(
    tenantId: string,
    actorId: string,
    connectionId: string,
    input: {
      auth: Pick<AuthCandidate, 'mode' | 'headerName' | 'queryParamName' | 'valueTemplate'>
      staticHeaders: Record<string, string>
      openapiUrl?: string | null
      postmanUrl?: string | null
      docsUrl?: string | null
    }
  ): Promise<void> {
    await this.connector.updateConnection(tenantId, actorId, connectionId, {
      auth_mode: input.auth.mode,
      auth_header_name: input.auth.mode === 'api_key_header' ? input.auth.headerName : null,
      auth_query_param_name:
        input.auth.mode === 'api_key_query' ? (input.auth.queryParamName ?? 'api_token') : null,
      auth_value_template: input.auth.valueTemplate ?? null,
      openapi_url: input.openapiUrl ?? null,
      postman_url: input.postmanUrl ?? null,
      docs_url: input.docsUrl ?? null,
      static_headers_json: input.staticHeaders,
      metadata_patch: {
        setup_assistant: {
          mode: 'proposal_first',
          updated_at: new Date().toISOString(),
        },
      },
    })
  }

  private async ensureProposalResourceRow(
    tenantId: string,
    connectionId: string,
    resource: UconnectorProposalResource
  ): Promise<void> {
    const existing = await (this.db as any)
      .selectFrom('uconnector_resource')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('connection_id', '=', connectionId)
      .where('resource_key', '=', resource.resource_key)
      .executeTakeFirst()
    if (existing) return

    await (this.db as any)
      .insertInto('uconnector_resource')
      .values({
        tenant_id: tenantId,
        connection_id: connectionId,
        discovery_run_id: null,
        resource_key: resource.resource_key,
        display_name: resource.display_name,
        description: null,
        source_type: resource.source_type,
        sample_path: resource.sample_path,
        operations_json: jsonb(resource.operations_json),
        schema_json: jsonb({}),
        raw_json: jsonb({ source: 'setup_assistant' }),
      })
      .execute()
  }

  private async patchImportedConnectionMetadata(
    tenantId: string,
    actorId: string,
    connectionId: string,
    importRecipeKey: string,
    staticHeaders: Record<string, string>
  ): Promise<void> {
    await this.connector.updateConnection(tenantId, actorId, connectionId, {
      static_headers_json: staticHeaders,
      metadata_patch: {
        recipe_import: {
          recipe_key: importRecipeKey,
          imported_at: new Date().toISOString(),
        },
      },
    })
  }

  private buildRecipe(
    setupRunId: string,
    proposal: UconnectorSetupProposal,
    selectedResourceKeys: string[]
  ) {
    const selected = new Set(selectedResourceKeys)
    return {
      schema: 'uconnector.recipe.v1',
      provider: proposal.provider,
      auth: {
        mode: proposal.connection_patch.auth_mode,
        header_name: proposal.connection_patch.auth_header_name,
        query_param_name: proposal.connection_patch.auth_query_param_name,
        value_template: proposal.connection_patch.auth_value_template,
        required_user_fields: proposal.connection_patch.auth_mode === 'none' ? ['base_url'] : ['base_url', 'api_key'],
      },
      static_headers: proposal.connection_patch.static_headers_json,
      discovery: {
        openapi_url: proposal.connection_patch.openapi_url,
        postman_url: proposal.connection_patch.postman_url,
        docs_url: proposal.connection_patch.docs_url,
      },
      operation_policies: {
        read: 'allowed_after_connection_test',
        write: 'preview_and_human_approval_required',
        delete: 'exact_target_tool_broker_confirmation_and_coreengine_required',
      },
      resources: proposal.resources
        .filter((resource) => selected.has(resource.resource_key))
        .map((resource) => ({
          resource_key: resource.resource_key,
          display_name: resource.display_name,
          activation: resource.activation,
        })),
      generated_from_setup_run_id: setupRunId,
    }
  }

  private async upsertRecipe(
    tenantId: string,
    actorId: string | null,
    connectionId: string,
    setupRunId: string,
    recipe: Record<string, unknown>
  ): Promise<void> {
    const provider = safeJsonObject(recipe.provider)
    const key = recipeKey(String(provider.key ?? 'generic_rest'), setupRunId)
    await (this.db as any)
      .insertInto('uconnector_recipe')
      .values({
        tenant_id: tenantId,
        setup_run_id: setupRunId,
        connection_id: connectionId,
        recipe_key: key,
        provider_key: provider.key ? String(provider.key) : null,
        display_name: provider.label ? String(provider.label) : key,
        recipe_json: jsonb(recipe),
        created_by: actorId,
        updated_by: actorId,
      })
      .onConflict((oc: any) =>
        oc.columns(['tenant_id', 'recipe_key']).doUpdateSet({
          recipe_json: jsonb(recipe),
          updated_by: actorId,
          updated_at: new Date(),
        })
      )
      .execute()
  }

  private async upsertImportedRecipe(
    tenantId: string,
    actorId: string | null,
    connectionId: string | null,
    plan: UconnectorRecipeImportPlan
  ): Promise<void> {
    const update: Record<string, unknown> = {
      recipe_json: jsonb(plan.recipe),
      display_name: plan.display_name,
      provider_key: plan.recipe.provider.key,
      updated_by: actorId,
      updated_at: new Date(),
    }
    if (connectionId) {
      update.connection_id = connectionId
    }

    await (this.db as any)
      .insertInto('uconnector_recipe')
      .values({
        tenant_id: tenantId,
        setup_run_id: null,
        connection_id: connectionId,
        recipe_key: plan.recipe_key,
        provider_key: plan.recipe.provider.key,
        display_name: plan.display_name,
        recipe_json: jsonb(plan.recipe),
        created_by: actorId,
        updated_by: actorId,
      })
      .onConflict((oc: any) => oc.columns(['tenant_id', 'recipe_key']).doUpdateSet(update))
      .execute()
  }

  private async getSetupRunRow(tenantId: string, setupRunId: string): Promise<any> {
    const row = await (this.db as any)
      .selectFrom('uconnector_setup_run')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', setupRunId)
      .executeTakeFirst()
    if (!row) throw new Error('Setup run not found')
    return row
  }

  private async updateSetupRun(
    tenantId: string,
    setupRunId: string,
    patch: Record<string, unknown>
  ): Promise<void> {
    const values: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(patch)) {
      if (['trace_json', 'proposal_json', 'error_json'].includes(key)) {
        values[key] = nullableJsonb(value)
      } else {
        values[key] = value
      }
    }
    await (this.db as any)
      .updateTable('uconnector_setup_run')
      .set(values)
      .where('tenant_id', '=', tenantId)
      .where('id', '=', setupRunId)
      .execute()
  }

  private trace(
    step: string,
    level: SetupTraceLevel,
    message: string,
    detail?: Record<string, unknown>
  ): SetupTraceEntry {
    return {
      step,
      level,
      message,
      detail,
      at: new Date().toISOString(),
    }
  }
}

export const universalConnectorSetupAssistantService = new UniversalConnectorSetupAssistantService()

export const __uconnectorSetupAssistantTestInternals = {
  sanitizeStaticHeaders,
  shapeSummary,
  nullableJsonb,
  looksLikeDolibarrSetup,
  normalizeDolibarrApiBaseUrl,
  buildSetupConnectionDefaults,
  responseRootCandidate,
  providerFromEvidence,
  buildFieldMaps,
  firstParameterName,
  operationRisk,
  validateImportedRecipe,
  buildRecipeImportPlan,
}
