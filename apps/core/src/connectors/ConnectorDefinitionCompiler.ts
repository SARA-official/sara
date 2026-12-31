import { z } from 'zod'
import { hashCapabilityGraphValue } from '../toolbroker/capabilities/CapabilityGraphContracts'
import { pathTemplateTargetsSingleRecord } from '../services/uconnector/recordUtils'

export const CONNECTOR_DEFINITION_SCHEMA = 'sara.connector-definition.v1' as const

const safeKey = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/
const customKey = /^custom\.[a-z0-9][a-z0-9-]{0,62}$/
const managedKey = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/
const semanticVersion =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const pathSegment = /^[A-Za-z0-9_-]+$/
const parameterName = /^[A-Za-z_][A-Za-z0-9_.-]*$/

function isPath(value: string): boolean {
  if (!value.startsWith('/') || value.startsWith('//') || /[?#]/.test(value)) return false
  if (value.includes('://') || value.includes('\\')) return false
  const placeholders = [...value.matchAll(/\{([^{}]+)\}/g)].map((match) => match[1]!)
  const withoutPlaceholders = value.replace(/\{[^{}]+\}/g, 'x')
  return (
    !/[{}]/.test(withoutPlaceholders) &&
    withoutPlaceholders
      .split('/')
      .every((segment) => segment === '' || pathSegment.test(segment)) &&
    placeholders.every((placeholder) => parameterName.test(placeholder))
  )
}

function isDottedPath(value: string): boolean {
  return value.length <= 240 && value.split('.').every((segment) => pathSegment.test(segment))
}

const nonEmptyString = z.string().trim().min(1).max(240)
const dottedPath = nonEmptyString.refine(isDottedPath, 'must be a dotted property path')
const uniqueNames = z
  .array(z.string().regex(parameterName).max(80))
  .max(40)
  .refine((values) => new Set(values).size === values.length, 'must contain unique names')
const optionalNames = uniqueNames.default([])
const authProfileSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('bearer') }).strict(),
  z
    .object({ kind: z.literal('api_key_header'), header_name: z.string().min(1).max(80) })
    .strict()
    .refine(
      (auth) =>
        /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(auth.header_name) &&
        !['authorization', 'host', 'cookie', 'proxy-authorization'].includes(
          auth.header_name.toLowerCase()
        ),
      'header_name must be a safe non-privileged HTTP token header'
    ),
  z
    .object({ kind: z.literal('api_key_query'), query_parameter: z.string().regex(parameterName) })
    .strict(),
  z
    .object({ kind: z.literal('oauth2'), provider_profile: z.string().regex(safeKey).max(120) })
    .strict(),
])

const paginationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }).strict(),
  z
    .object({
      kind: z.literal('cursor'),
      request_parameter: z.string().regex(parameterName).max(80),
      response_cursor_path: dottedPath,
      response_has_more_path: dottedPath.optional(),
      // Keep absent on existing manifests so their immutable content hashes stay unchanged.
      cursor_absent_means_end: z.boolean().optional(),
      terminal_when: z.literal('cursor_is_null'),
    })
    .strict(),
])

export const PIPEDRIVE_DEAL_DISCUSSION_COMPOSITION = {
  kind: 'pipedrive_deal_discussion',
  comments_operation: 'interaction.comments',
  connected_user_operation: 'user.me',
  authors_operation: 'user.list',
  mention_parameter: 'mentioned_user_id',
} as const

export const PIPEDRIVE_ASSIGNED_ACTIVITIES_COMPOSITION = {
  kind: 'pipedrive_assigned_activities',
  connected_user_operation: 'user.me',
  assignment_parameter: 'owner_id',
} as const

export const PIPEDRIVE_OWNED_DEALS_COMPOSITION = {
  kind: 'pipedrive_owned_deals',
  connected_user_operation: 'user.me',
  assignment_parameter: 'owner_id',
} as const

const pipedriveDiscussionCompositionSchema = z.object({
  kind: z.literal('pipedrive_deal_discussion'),
  comments_operation: z.literal('interaction.comments'),
  connected_user_operation: z.literal('user.me'),
  authors_operation: z.literal('user.list'),
  mention_parameter: z.literal('mentioned_user_id'),
}).strict()

const pipedriveAssignedActivitiesCompositionSchema = z.object({
  kind: z.literal('pipedrive_assigned_activities'),
  connected_user_operation: z.literal('user.me'),
  assignment_parameter: z.literal('owner_id'),
}).strict()

const pipedriveOwnedDealsCompositionSchema = pipedriveAssignedActivitiesCompositionSchema.extend({
  kind: z.literal('pipedrive_owned_deals'),
}).strict()

const readOperationSchema = z
  .object({
    effect: z.literal('read'),
    method: z.literal('GET'),
    path: z.string().min(1).max(500).refine(isPath, 'must be an origin-relative path'),
    path_parameters: optionalNames,
    query_parameters: optionalNames,
    response_root_path: dottedPath.nullable(),
    pagination: paginationSchema,
    response_shape: z.literal('record').optional(),
    read_composition: z.discriminatedUnion('kind', [pipedriveDiscussionCompositionSchema,
      pipedriveAssignedActivitiesCompositionSchema, pipedriveOwnedDealsCompositionSchema]).optional(),
  })
  .strict()
  .superRefine((operation, context) => {
    const placeholders = [...operation.path.matchAll(/\{([^{}]+)\}/g)].map((match) => match[1]!)
    const declared = new Set(operation.path_parameters)
    if (placeholders.length !== declared.size || placeholders.some((name) => !declared.has(name))) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['path_parameters'],
        message: 'must exactly match the path placeholders',
      })
    }
    if (
      operation.pagination.kind === 'cursor' &&
      !operation.query_parameters.includes(operation.pagination.request_parameter)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pagination', 'request_parameter'],
        message: 'must be declared in query_parameters',
      })
    }
  })

const writeDealStatusOperationSchema = z
  .object({
    effect: z.literal('write'),
    role: z.literal('update'),
    method: z.literal('PATCH'),
    path: z.string().min(1).max(500).refine(isPath, 'must be an origin-relative path'),
    path_parameters: optionalNames,
    target: z
      .object({
        resource_key: z.literal('deal'),
        path_parameter: z.string().regex(parameterName).max(80),
      })
      .strict(),
    body_fields: z
      .array(
        z
          .object({
            canonical_field: z.literal('status'),
            body_field: z.string().regex(parameterName).max(80),
            value_type: z.literal('enum'),
            allowed_values: z.array(z.enum(['open', 'won', 'lost'])).min(1).max(3),
          })
          .strict()
      )
      .length(1),
  })
  .strict()
  .superRefine((operation, context) => {
    const placeholders = [...operation.path.matchAll(/\{([^{}]+)\}/g)].map((match) => match[1]!)
    const declared = new Set(operation.path_parameters)
    const segments = operation.path.split('/').filter(Boolean)
    const terminalSegment = segments[segments.length - 1]
    if (
      placeholders.length !== 1 ||
      declared.size !== 1 ||
      placeholders[0] !== operation.target.path_parameter ||
      !declared.has(operation.target.path_parameter) ||
      terminalSegment !== `{${operation.target.path_parameter}}` ||
      operation.body_fields.some((field) => field.body_field === operation.target.path_parameter)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['target'],
        message: 'must map the single declared path placeholder to the exact deal target',
      })
    }
  })

const operationSchema = z.discriminatedUnion('effect', [
  readOperationSchema,
  writeDealStatusOperationSchema,
])

const fieldMapSchema = z
  .object({
    field_key: z.string().regex(safeKey).max(120),
    external_path: dottedPath,
    value_type: z.enum([
      'string',
      'number',
      'boolean',
      'date',
      'datetime',
      'currency',
      'array',
      'object',
      'json',
    ]),
  })
  .strict()

const bindingSchema = z
  .object({
    capability_id: z.string().regex(safeKey).max(160),
    capability_version: nonEmptyString,
    operation: z.string().regex(safeKey).max(120),
    normalized_schema: nonEmptyString,
    field_maps: z.array(fieldMapSchema).max(120).optional(),
    filter_strategy: z
      .enum(['scan_authorized_pages_then_filter', 'provider_filter_only'])
      .optional(),
    unsupported_filters: z.enum(['reject', 'surface_as_unsupported']).optional(),
  })
  .strict()
  .superRefine((binding, context) => {
    const fields = binding.field_maps ?? []
    const keys = fields.map((field) => field.field_key)
    if (new Set(keys).size !== keys.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['field_maps'],
        message: 'must not map the same normalized field more than once',
      })
    }
    if ((binding.filter_strategy === undefined) !== (binding.unsupported_filters === undefined)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['filter_strategy'],
        message: 'filter_strategy and unsupported_filters must be declared together',
      })
    }
  })

const authSchema = authProfileSchema

const connectorDefinitionSchema = z
  .object({
    schema: z.literal(CONNECTOR_DEFINITION_SCHEMA),
    connector_key: z.string().min(1).max(128),
    version: z.string().regex(semanticVersion),
    profile: z.enum(['managed', 'custom']),
    owner: z
      .object({ scope: z.literal('tenant') })
      .strict()
      .optional(),
    supported_owner_scopes: z
      .array(z.enum(['tenant', 'user']))
      .min(1)
      .max(2)
      .optional(),
    auth: authSchema.optional(),
    auth_profiles: z.array(authProfileSchema).min(1).max(4).optional(),
    transport: z
      .object({
        kind: z.literal('http_json'),
        path_resolution: z.literal('origin_relative'),
        require_https: z.literal(true),
      })
      .strict(),
    operations: z
      .record(z.string().regex(safeKey).max(120), operationSchema)
      .refine(
        (operations) => Object.keys(operations).length > 0 && Object.keys(operations).length <= 80,
        'must contain 1 to 80 operations'
      ),
    bindings: z.array(bindingSchema).max(120),
  })
  .strict()
  .superRefine((definition, context) => {
    if (definition.profile === 'custom') {
      if (!definition.auth || definition.auth_profiles !== undefined) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['auth'],
          message:
            'custom definitions require one auth profile and cannot declare managed auth_profiles',
        })
      }
      if (
        definition.supported_owner_scopes &&
        new Set(definition.supported_owner_scopes).size !== definition.supported_owner_scopes.length
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['supported_owner_scopes'],
          message: 'must contain unique scopes',
        })
      }
      if (!customKey.test(definition.connector_key)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['connector_key'],
          message: 'tenant definitions must use the custom.<slug> namespace',
        })
      }
      if (definition.owner?.scope !== 'tenant') {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['owner', 'scope'],
          message: 'custom definitions must declare tenant scope',
        })
      }
      if (definition.auth?.kind === 'oauth2') {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['auth'],
          message: 'tenant custom definitions cannot select a platform OAuth profile',
        })
      }
    } else {
      if (!definition.auth_profiles || definition.auth !== undefined) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['auth_profiles'],
          message: 'managed definitions require an explicit auth_profiles allowlist',
        })
      }
      if (
        definition.supported_owner_scopes &&
        new Set(definition.supported_owner_scopes).size !== definition.supported_owner_scopes.length
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['supported_owner_scopes'],
          message: 'must contain unique scopes',
        })
      }
      if (!managedKey.test(definition.connector_key) || customKey.test(definition.connector_key)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['connector_key'],
          message: 'managed definitions cannot use the custom namespace',
        })
      }
      if (definition.owner) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['owner'],
          message: 'managed ownership is server controlled',
        })
      }
    }

    for (const [operationKey, operation] of Object.entries(definition.operations)) {
      // A detail endpoint may return the record as the JSON body (e.g. HubSpot).
      // Keep it on the adapter's exact-record path, which validates the requested ID.
      if (
        operation.effect === 'read' &&
        operation.response_root_path === null &&
        !(
          pathTemplateTargetsSingleRecord(operation.path) &&
          operation.pagination.kind === 'none' &&
          operation.response_shape === undefined
        )
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['operations', operationKey, 'response_root_path'],
          message: 'read operations require a declared response root except exact single-record reads',
        })
      }
    }

    const bindingKeys = definition.bindings.map(
      (binding) =>
        `${binding.capability_id}\u0000${binding.capability_version}\u0000${binding.operation}`
    )
    if (new Set(bindingKeys).size !== bindingKeys.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['bindings'],
        message: 'must not repeat a capability/version/operation binding',
      })
    }
    for (const [index, binding] of definition.bindings.entries()) {
      if (!(binding.operation in definition.operations)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['bindings', index, 'operation'],
          message: 'must reference a declared operation',
        })
        continue
      }
      const operation = definition.operations[binding.operation]!
      if (operation.effect === 'write') {
        if (
          binding.capability_id !== 'crm.deal.update' ||
          binding.capability_version !== '1.0.0' ||
          binding.normalized_schema !== 'crm.deal.v1' ||
          binding.field_maps !== undefined ||
          binding.filter_strategy !== undefined ||
          binding.unsupported_filters !== undefined
        ) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['bindings', index],
            message: 'deal status writes require the exact crm.deal.update@1.0.0 semantic binding',
          })
        }
      }
    }
  })

export type ConnectorDefinitionV1 = z.infer<typeof connectorDefinitionSchema>
export type ConnectorDefinitionAuthProfile = z.infer<typeof authProfileSchema>
export type ConnectorDefinitionOperationV1 = z.infer<typeof operationSchema>
export type ConnectorDefinitionReadOperationV1 = z.infer<typeof readOperationSchema>
export type ConnectorDefinitionDealStatusUpdateOperationV1 = z.infer<
  typeof writeDealStatusOperationSchema
>
export type ConnectorDefinitionBindingV1 = z.infer<typeof bindingSchema>

export interface ConnectorDefinitionRevision {
  id: string
  owner_scope: 'platform' | 'tenant'
  tenant_id: string | null
  connector_key: string
  version: string
  state: 'draft' | 'published' | 'retired'
  manifest_json: unknown
  content_hash: string
  created_by: string | null
  created_at: Date | string
  published_by: string | null
  published_at: Date | string | null
}

export interface ConnectorDefinitionBindingAuthority {
  capability_id: string
  capability_version: string
  normalized_schema: string
  adapter_id: string
  adapter_version: string
  adapter_manifest_hash: string
  canonical_fields: readonly string[]
  allowed_parameters: Readonly<
    Record<
      string,
      {
        path_parameters: readonly string[]
        query_parameters: readonly string[]
        required_pagination?: ConnectorDefinitionReadOperationV1['pagination']
        /** Canonical fields required for this trusted semantic operation to be useful. */
        required_fields?: readonly string[]
        required_path?: string
        response_shape?: 'record'
        read_composition?: typeof PIPEDRIVE_DEAL_DISCUSSION_COMPOSITION | typeof PIPEDRIVE_ASSIGNED_ACTIVITIES_COMPOSITION | typeof PIPEDRIVE_OWNED_DEALS_COMPOSITION
      }
    >
  >
  /** Write authority is a separate canonical grant; read parameter authority never implies it. */
  allowed_write_operations?: Readonly<
    Record<
      string,
      {
        effect: 'write'
        role: 'update'
        method: 'PATCH'
        path: string
        target: { resource_key: 'deal'; path_parameter: string }
        body_fields: readonly {
          canonical_field: 'status'
          body_field: string
          value_type: 'enum'
          allowed_values: readonly ('open' | 'won' | 'lost')[]
        }[]
      }
    >
  >
}

export type ConnectorReadBindingSelection = Pick<
  ConnectorDefinitionBindingV1,
  'capability_id' | 'capability_version'
>

export class ConnectorReadBindingNotAdmittedError extends Error {
  readonly code = 'CONNECTOR_READ_BINDING_NOT_ADMITTED'

  constructor(binding: ConnectorReadBindingSelection) {
    super(`Connector definition binding ${binding.capability_id}@${binding.capability_version} is not admitted`)
    this.name = 'ConnectorReadBindingNotAdmittedError'
  }
}

export interface ConnectorDefinitionAuthorityResolver {
  resolve(
    binding: ConnectorDefinitionBindingV1
  ): Promise<ConnectorDefinitionBindingAuthority | null>
}

export interface CompiledConnectorReadBinding {
  capability_id: string
  capability_version: string
  normalized_schema: string
  adapter_id: string
  adapter_version: string
  adapter_manifest_hash: string
  operation: string
  field_maps: NonNullable<ConnectorDefinitionBindingV1['field_maps']>
  filter_strategy: ConnectorDefinitionBindingV1['filter_strategy']
  unsupported_filters: ConnectorDefinitionBindingV1['unsupported_filters']
}

export interface CompiledConnectorReadOperation {
  key: string
  method: 'GET'
  path: string
  path_parameters: string[]
  query_parameters: string[]
  response_root_path: string | null
  pagination: ConnectorDefinitionReadOperationV1['pagination']
  response_shape?: 'record'
  read_composition?: NonNullable<ConnectorDefinitionReadOperationV1['read_composition']>
  bindings: CompiledConnectorReadBinding[]
}

export interface CompiledConnectorWriteBinding {
  capability_id: string
  capability_version: string
  normalized_schema: string
  adapter_id: string
  adapter_version: string
  adapter_manifest_hash: string
  operation: string
}

export interface CompiledConnectorDealStatusUpdateOperation {
  key: string
  effect: 'write'
  role: 'update'
  method: 'PATCH'
  path: string
  path_parameters: string[]
  target: { resource_key: 'deal'; path_parameter: string }
  body_fields: {
    canonical_field: 'status'
    body_field: string
    value_type: 'enum'
    allowed_values: ('open' | 'won' | 'lost')[]
  }[]
  bindings: CompiledConnectorWriteBinding[]
}

export interface CompiledConnectorDefinition {
  revision: {
    id: string
    owner_scope: 'platform' | 'tenant'
    tenant_id: string | null
    connector_key: string
    version: string
    content_hash: string
  }
  auth_profiles: ConnectorDefinitionAuthProfile[]
  require_https: true
  operations: Record<string, CompiledConnectorReadOperation>
}

export interface CompiledConnectorDealUpdateDefinition extends CompiledConnectorDefinition {
  write_operations: Record<string, CompiledConnectorDealStatusUpdateOperation>
}

function assertBoundedDefinitionInput(value: unknown): void {
  let serialized: string
  try {
    serialized = JSON.stringify(value)
  } catch {
    throw new Error('Connector definition must be a finite JSON document')
  }
  if (serialized === undefined || Buffer.byteLength(serialized, 'utf8') > 262_144) {
    throw new Error('Connector definition exceeds the 256 KiB document bound')
  }
  let visited = 0
  const visit = (node: unknown, depth: number): void => {
    visited += 1
    if (visited > 20_000 || depth > 16) {
      throw new Error('Connector definition exceeds the structural complexity bound')
    }
    if (node && typeof node === 'object') {
      for (const child of Array.isArray(node) ? node : Object.values(node)) visit(child, depth + 1)
    }
  }
  visit(value, 0)
}

function sameNames(actual: readonly string[], allowed: readonly string[]): boolean {
  return actual.length === allowed.length && actual.every((name) => allowed.includes(name))
}

function samePagination(
  actual: ConnectorDefinitionReadOperationV1['pagination'],
  required: ConnectorDefinitionReadOperationV1['pagination']
): boolean {
  if (actual.kind !== required.kind) return false
  if (actual.kind === 'none') return true
  if (required.kind === 'none') return false
  return (
    actual.request_parameter === required.request_parameter &&
    actual.response_cursor_path === required.response_cursor_path &&
    actual.response_has_more_path === required.response_has_more_path &&
    actual.terminal_when === required.terminal_when
  )
}

function assertPublishedRevisionIdentity(
  revision: ConnectorDefinitionRevision
): ConnectorDefinitionV1 {
  if (revision.state === 'retired') throw new Error('Connector definition revision is retired')
  if (revision.state !== 'published' || !revision.published_at ||
      (!revision.published_by && (revision.owner_scope !== 'platform' ||
        revision.tenant_id !== null || revision.created_by !== null))) {
    throw new Error('Connector definition revision is not published')
  }
  if (revision.owner_scope !== 'platform' && revision.owner_scope !== 'tenant') {
    throw new Error('Connector definition revision owner scope is invalid')
  }
  const definition = parseConnectorDefinition(revision.manifest_json)
  if (
    definition.connector_key !== revision.connector_key ||
    definition.version !== revision.version ||
    !/^[a-f0-9]{64}$/.test(revision.content_hash) ||
    connectorDefinitionContentHash(definition) !== revision.content_hash
  ) {
    throw new Error('Connector definition revision content does not match its immutable identity')
  }
  if (
    (revision.owner_scope === 'tenant' &&
      (!revision.tenant_id ||
        definition.profile !== 'custom' ||
        definition.owner?.scope !== 'tenant')) ||
    (revision.owner_scope === 'platform' &&
      (revision.tenant_id !== null ||
        definition.profile !== 'managed' ||
        definition.owner !== undefined))
  ) {
    throw new Error('Connector definition revision owner does not match its document')
  }
  return definition
}

function assertCanonicalBindingAuthority(
  authority: ConnectorDefinitionBindingAuthority,
  binding: ConnectorDefinitionBindingV1
): void {
  if (
    authority.capability_id !== binding.capability_id ||
    authority.capability_version !== binding.capability_version ||
    authority.normalized_schema !== binding.normalized_schema ||
    !authority.adapter_id ||
    !authority.adapter_version ||
    !/^[a-f0-9]{64}$/.test(authority.adapter_manifest_hash)
  ) {
    throw new Error('Connector definition binding does not match canonical adapter authority')
  }
}

async function compilePublishedReadView(
  revision: ConnectorDefinitionRevision,
  definition: ConnectorDefinitionV1,
  authorityResolver: ConnectorDefinitionAuthorityResolver,
  requestedBinding?: ConnectorReadBindingSelection
): Promise<CompiledConnectorDefinition> {
  const operations: Record<string, CompiledConnectorReadOperation> = {}

  for (const binding of definition.bindings) {
    const operation = definition.operations[binding.operation]!
    // A read view deliberately ignores write bindings. Missing or disabled write authority must
    // not make existing reads from a mixed published definition unavailable.
    if (operation.effect === 'write') continue
    // Compile the requested capability and its same-authority composition dependencies. An
    // unrelated unavailable read must not block this view; every selected binding is still checked.
    if (requestedBinding && (
      binding.capability_id !== requestedBinding.capability_id ||
      binding.capability_version !== requestedBinding.capability_version
    )) continue

    const authority = await authorityResolver.resolve(binding)
    if (!authority) {
      throw new ConnectorReadBindingNotAdmittedError(binding)
    }
    assertCanonicalBindingAuthority(authority, binding)
    const allowedFields = new Set(authority.canonical_fields)
    const fieldMaps = binding.field_maps ?? []
    if (fieldMaps.some((field) => !allowedFields.has(field.field_key))) {
      throw new Error('Connector definition field map references a noncanonical output field')
    }
    const allowedParameters = authority.allowed_parameters[binding.operation]
    if (
      !allowedParameters ||
      !sameNames(operation.path_parameters, allowedParameters.path_parameters) ||
      !sameNames(operation.query_parameters, allowedParameters.query_parameters)
    ) {
      throw new Error(
        'Connector definition operation parameters do not match canonical adapter authority'
      )
    }
    if (
      (allowedParameters.required_path && operation.path !== allowedParameters.required_path) ||
      operation.response_shape !== allowedParameters.response_shape ||
      hashCapabilityGraphValue(operation.read_composition ?? null) !==
        hashCapabilityGraphValue(allowedParameters.read_composition ?? null) ||
      (operation.read_composition &&
        (definition.connector_key !== 'pipedrive' || definition.profile !== 'managed'))
    ) {
      throw new Error('Connector read shape or composition does not match canonical adapter authority')
    }
    if (
      allowedParameters.required_fields &&
      allowedParameters.required_fields.some(
        (requiredField) => !fieldMaps.some((field) => field.field_key === requiredField)
      )
    ) {
      throw new Error(
        'Connector definition is missing canonical fields required by the semantic binding'
      )
    }
    if (
      allowedParameters.required_pagination &&
      !samePagination(operation.pagination, allowedParameters.required_pagination)
    ) {
      throw new Error(
        'Connector definition operation pagination does not match canonical adapter authority'
      )
    }
    const compiledOperation =
      operations[binding.operation] ??
      (operations[binding.operation] = {
        key: binding.operation,
        method: operation.method,
        path: operation.path,
        path_parameters: [...operation.path_parameters],
        query_parameters: [...operation.query_parameters],
        response_root_path: operation.response_root_path,
        pagination: operation.pagination,
        ...(operation.response_shape ? { response_shape: operation.response_shape } : {}),
        ...(operation.read_composition ? { read_composition: operation.read_composition } : {}),
        bindings: [],
      })
    compiledOperation.bindings.push({
      capability_id: authority.capability_id,
      capability_version: authority.capability_version,
      normalized_schema: authority.normalized_schema,
      adapter_id: authority.adapter_id,
      adapter_version: authority.adapter_version,
      adapter_manifest_hash: authority.adapter_manifest_hash,
      operation: binding.operation,
      field_maps: fieldMaps,
      filter_strategy: binding.filter_strategy,
      unsupported_filters: binding.unsupported_filters,
    })
  }

  if (requestedBinding && Object.keys(operations).length === 0) {
    throw new ConnectorReadBindingNotAdmittedError(requestedBinding)
  }

  for (const operation of Object.values(operations)) {
    if (!operation.read_composition) continue
    const dependencies = operation.read_composition.kind === 'pipedrive_deal_discussion'
      ? [operation.read_composition.comments_operation, operation.read_composition.connected_user_operation,
          operation.read_composition.authors_operation]
      : [operation.read_composition.connected_user_operation]
    for (const dependency of dependencies) {
      const required = operations[dependency]
      if (!required || !operation.bindings.every((binding) => required.bindings.some((candidate) =>
        candidate.capability_id === binding.capability_id &&
        candidate.capability_version === binding.capability_version &&
        candidate.adapter_id === binding.adapter_id && candidate.adapter_version === binding.adapter_version))) {
        throw new Error('Pipedrive composed read is missing a compiled dependency with the same authority')
      }
    }
  }

  return {
    revision: {
      id: revision.id,
      owner_scope: revision.owner_scope,
      tenant_id: revision.tenant_id,
      connector_key: revision.connector_key,
      version: revision.version,
      content_hash: revision.content_hash,
    },
    auth_profiles: definition.profile === 'custom' ? [definition.auth!] : definition.auth_profiles!,
    require_https: definition.transport.require_https,
    operations,
  }
}

function sameDealStatusWriteAuthority(
  operation: ConnectorDefinitionDealStatusUpdateOperationV1,
  authority: NonNullable<ConnectorDefinitionBindingAuthority['allowed_write_operations']>[string]
): boolean {
  if (
    authority.effect !== operation.effect ||
    authority.role !== operation.role ||
    authority.method !== operation.method ||
    authority.path !== operation.path ||
    authority.target.resource_key !== operation.target.resource_key ||
    authority.target.path_parameter !== operation.target.path_parameter ||
    authority.body_fields.length !== operation.body_fields.length
  ) {
    return false
  }
  return operation.body_fields.every((field, index) => {
    const allowed = authority.body_fields[index]
    return (
      Boolean(allowed) &&
      allowed!.canonical_field === field.canonical_field &&
      allowed!.body_field === field.body_field &&
      allowed!.value_type === field.value_type &&
      allowed!.allowed_values.length === field.allowed_values.length &&
      new Set(field.allowed_values).size === field.allowed_values.length &&
      field.allowed_values.every((value) => allowed!.allowed_values.includes(value)) &&
      allowed!.allowed_values.every((value) => field.allowed_values.includes(value))
    )
  })
}

export function parseConnectorDefinition(value: unknown): ConnectorDefinitionV1 {
  assertBoundedDefinitionInput(value)
  return connectorDefinitionSchema.parse(value)
}

export function connectorDefinitionContentHash(definition: ConnectorDefinitionV1): string {
  return hashCapabilityGraphValue(definition)
}

/**
 * Resolves a published revision to its read-only view. Write bindings are intentionally excluded,
 * so a missing or unavailable write grant cannot disable existing reads from the same revision.
 * A requested capability selects an explicit read view without changing the immutable revision
 * identity or relaxing any authority, parameter, field, path or composition check.
 */
export async function compilePublishedConnectorDefinition(
  revision: ConnectorDefinitionRevision,
  authorityResolver: ConnectorDefinitionAuthorityResolver,
  requestedBinding?: ConnectorReadBindingSelection
): Promise<CompiledConnectorDefinition> {
  const definition = assertPublishedRevisionIdentity(revision)
  return compilePublishedReadView(revision, definition, authorityResolver, requestedBinding)
}

/**
 * Compiles the one explicitly authorized deal status update without widening the read compiler.
 * The canonical authority must admit the exact method, path, target mapping and status body map.
 */
export async function compilePublishedConnectorDealUpdate(
  revision: ConnectorDefinitionRevision,
  authorityResolver: ConnectorDefinitionAuthorityResolver
): Promise<CompiledConnectorDealUpdateDefinition> {
  const definition = assertPublishedRevisionIdentity(revision)
  const compiledReads = await compilePublishedReadView(revision, definition, authorityResolver)
  const writeBindings = definition.bindings.filter(
    (binding) => definition.operations[binding.operation]?.effect === 'write'
  )
  if (writeBindings.length !== 1) {
    throw new Error('Connector definition must contain exactly one admitted deal status update')
  }

  const binding = writeBindings[0]!
  const operation = definition.operations[binding.operation]!
  if (
    operation.effect !== 'write' ||
    binding.capability_id !== 'crm.deal.update' ||
    binding.capability_version !== '1.0.0' ||
    binding.normalized_schema !== 'crm.deal.v1' ||
    binding.operation !== 'deal.update'
  ) {
    throw new Error('Connector definition write binding is not the exact deal status update')
  }
  const authority = await authorityResolver.resolve(binding)
  if (!authority) {
    throw new Error('Connector deal update is not admitted by canonical write authority')
  }
  assertCanonicalBindingAuthority(authority, binding)
  const writeAuthority = authority.allowed_write_operations?.[binding.operation]
  if (!writeAuthority || !sameDealStatusWriteAuthority(operation, writeAuthority)) {
    throw new Error('Connector deal update does not match exact canonical write authority')
  }

  const compiledOperation: CompiledConnectorDealStatusUpdateOperation = {
    key: binding.operation,
    effect: operation.effect,
    role: operation.role,
    method: operation.method,
    path: operation.path,
    path_parameters: [...operation.path_parameters],
    target: { ...operation.target },
    body_fields: operation.body_fields.map((field) => ({
      ...field,
      allowed_values: [...field.allowed_values],
    })),
    bindings: [
      {
        capability_id: authority.capability_id,
        capability_version: authority.capability_version,
        normalized_schema: authority.normalized_schema,
        adapter_id: authority.adapter_id,
        adapter_version: authority.adapter_version,
        adapter_manifest_hash: authority.adapter_manifest_hash,
        operation: binding.operation,
      },
    ],
  }
  return { ...compiledReads, write_operations: { [binding.operation]: compiledOperation } }
}
