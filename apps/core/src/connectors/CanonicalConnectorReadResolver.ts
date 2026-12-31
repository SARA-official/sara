import type { Kysely } from 'kysely'
import { getDatabase } from '../config/database'
import type { CapabilityGraphService } from '../toolbroker/capabilities/CapabilityGraphService'
import {
  compilePublishedConnectorDefinition,
  parseConnectorDefinition,
  type CompiledConnectorDefinition,
  type CompiledConnectorReadBinding,
  type CompiledConnectorReadOperation,
  type ConnectorDefinitionRevision,
  type ConnectorReadBindingSelection,
} from './ConnectorDefinitionCompiler'
import { ConnectorDefinitionRepository } from './ConnectorDefinitionRepository'
import {
  ConnectorCredentialResolver,
  type AuthorizedCredentialUse,
} from './ConnectorCredentialResolver'
import {
  ConnectionRepository,
  type ConnectionAccountIdentity,
} from './ConnectionRepository'
import { assertConnectorReadEnabled, type ConnectorContext, type ReadBinding } from './contracts'
import type {
  AuthorizedGenericHttpReadResolution,
  AuthorizedGenericHttpReadResolver,
} from './adapters/GenericHttpAdapter'
import { joinBasePath } from '../services/uconnector/urlSafety'

export interface CanonicalConnectorReadResolverOptions {
  /** Server-owned source/Hat/mailbox access policy. There is no default allow path. */
  authorizeUse: (input: AuthorizedCredentialUse) => Promise<void>
  db?: Kysely<any>
  connections?: ConnectionRepository
  definitions?: ConnectorDefinitionRepository
  capabilityGraph?: CapabilityGraphService
}

export interface PreparedCanonicalConnectorReadBinding {
  binding: ReadBinding
  /** Exact decoded path values to pass as GenericHttpAdapter parameters. */
  parameters: Readonly<Record<string, string>>
  operation: CompiledConnectorReadOperation
}

interface LegacyReadSnapshot {
  id: string
  tenant_id: string
  canonical_account_id: string | null
  base_url: string
  auth_mode: string
  auth_header_name: string | null
  auth_query_param_name: string | null
  auth_value_template: string | null
  status: string
  reads_enabled: boolean
  read_authorization_revision: number
  auth_state: string | null
  credential_revision: number | string | null
  auth_config_fingerprint: string | null
  auth_verified_revision: number | string | null
  auth_verified_config_fingerprint: string | null
  auth_verified_at: Date | string | null
  auth_stale_at: Date | string | null
}

interface CurrentReadState {
  handle: { kind: 'legacy_uconnector'; id: string }
  account: ConnectionAccountIdentity
  legacy: LegacyReadSnapshot
  credentialRevision: number
  baseOrigin: string
  revision: ConnectorDefinitionRevision
  definition: CompiledConnectorDefinition
}

function assertCurrentVerification(row: LegacyReadSnapshot): number {
  const credentialRevision = Number(row.credential_revision)
  const verifiedRevision = Number(row.auth_verified_revision)
  const verifiedAt = row.auth_verified_at
    ? new Date(String(row.auth_verified_at)).getTime()
    : Number.NaN
  const staleAt = row.auth_stale_at ? new Date(String(row.auth_stale_at)).getTime() : null
  if (
    row.status !== 'connected' ||
    row.auth_state !== 'verified' ||
    !Number.isSafeInteger(credentialRevision) ||
    credentialRevision < 1 ||
    verifiedRevision !== credentialRevision ||
    typeof row.auth_config_fingerprint !== 'string' ||
    row.auth_config_fingerprint.length === 0 ||
    row.auth_verified_config_fingerprint !== row.auth_config_fingerprint ||
    !Number.isFinite(verifiedAt) ||
    verifiedAt > Date.now() ||
    (staleAt !== null && (!Number.isFinite(staleAt) || staleAt <= Date.now()))
  ) {
    throw new Error('Connection authentication verification is missing, stale, or invalidated.')
  }
  return credentialRevision
}

function assertPinnedGenericAccount(
  account: ConnectionAccountIdentity,
  context: ConnectorContext,
  legacyConnectionId: string
): string {
  const revisionId = account.connector_definition_revision_id
  if (
    !account.id ||
    account.tenant_id !== context.tenant_id ||
    !(
      (account.scope_type === 'tenant' && account.user_id === null) ||
      (account.scope_type === 'user' &&
        ((context.principal.kind === 'human' &&
          context.principal.on_behalf_of_user_id === null &&
          account.user_id === context.principal.id) ||
         (context.principal.kind === 'agent' &&
          account.user_id === context.principal.on_behalf_of_user_id)))
    ) ||
    account.provider !== null ||
    account.status !== 'active' ||
    !account.connector_key ||
    account.connector_key === 'legacy.uconnector' ||
    !revisionId ||
    !Number.isSafeInteger(account.config_revision) ||
    account.config_revision < 1
  ) {
    throw new Error('Connection is not an active, definition-pinned generic account.')
  }
  if (!legacyConnectionId.trim()) throw new Error('Legacy connector connection id is required.')
  return revisionId
}

function assertHttpsOrigin(baseUrl: string): string {
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    throw new Error('Authorized connector origin is invalid.')
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Generic connector reads require an approved HTTPS origin.')
  }
  return url.origin
}

function compiledSemanticBinding(
  definition: CompiledConnectorDefinition,
  operationKey: string,
  binding: Pick<ReadBinding, 'capability_id' | 'capability_version' | 'adapter_id' | 'adapter_version'>
): CompiledConnectorReadBinding | null {
  return (
    definition.operations[operationKey]?.bindings.find(
      (candidate) =>
        candidate.capability_id === binding.capability_id &&
        candidate.capability_version === binding.capability_version &&
        candidate.adapter_id === binding.adapter_id &&
        candidate.adapter_version === binding.adapter_version &&
        candidate.operation === operationKey
    ) ?? null
  )
}

function matchOriginRelativeTemplate(
  template: string,
  requestedPathname: string
): Record<string, string> | null {
  const expectedSegments = template.split('/')
  const actualSegments = requestedPathname.split('/')
  if (expectedSegments.length !== actualSegments.length) return null
  const parameters: Record<string, string> = {}
  for (let index = 0; index < expectedSegments.length; index += 1) {
    let actual: string
    try {
      actual = decodeURIComponent(actualSegments[index] ?? '')
    } catch {
      return null
    }
    const expected = expectedSegments[index] ?? ''
    const parameter = /^\{([A-Za-z_][A-Za-z0-9_.-]*)\}$/.exec(expected)
    if (parameter) {
      if (!actual || actual === '.' || actual === '..' || /[\u0000-\u001f\u007f]/.test(actual)) {
        return null
      }
      parameters[parameter[1]!] = actual
    } else if (actual !== expected) {
      return null
    }
  }
  return parameters
}

/** Resolves a pinned legacy connection through canonical identity, semantic authority, and credential policy. */
export class CanonicalConnectorReadResolver implements AuthorizedGenericHttpReadResolver {
  private readonly db: Kysely<any>
  private readonly connections: ConnectionRepository
  private readonly definitions: ConnectorDefinitionRepository
  private capabilityGraph?: CapabilityGraphService
  private readonly credentials: ConnectorCredentialResolver

  constructor(private readonly options: CanonicalConnectorReadResolverOptions) {
    if (typeof options?.authorizeUse !== 'function') {
      throw new Error('CanonicalConnectorReadResolver requires a server authorization adapter.')
    }
    this.db = options.db ?? (getDatabase() as any)
    this.connections = options.connections ?? new ConnectionRepository(this.db)
    this.definitions = options.definitions ?? new ConnectorDefinitionRepository(this.db)
    this.capabilityGraph = options.capabilityGraph
    this.credentials = new ConnectorCredentialResolver({
      authorizeUse: options.authorizeUse,
      db: this.db,
      connections: this.connections,
    })
  }

  /** Returns null only for an unpinned legacy compatibility connection. */
  async prepareReadBinding(input: {
    context: ConnectorContext
    legacyConnectionId: string
    operation: { method: string; path: string }
    requestedBinding?: Pick<ReadBinding,
      'capability_id' | 'capability_version' | 'adapter_id' | 'adapter_version'>
  }): Promise<PreparedCanonicalConnectorReadBinding | null> {
    const handle = { kind: 'legacy_uconnector' as const, id: input.legacyConnectionId }
    const account = await this.connections.resolveHandle({
      context: input.context,
      handle,
      use: 'read',
    })
    if (
      account.connector_key === 'legacy.uconnector' &&
      account.connector_definition_revision_id === null
    ) {
      return null
    }

    const state = await this.loadCurrentReadState(
      input.context, input.legacyConnectionId, account, input.requestedBinding, input.operation
    )
    if (input.operation.method.toUpperCase() !== 'GET') {
      throw new Error('Pinned connector reads support only compiled GET operations.')
    }
    let resolved:
      | {
          operation: CompiledConnectorReadOperation
          binding: CompiledConnectorReadBinding
          parameters: Record<string, string>
        }
      | undefined
    // Published paths are origin-relative; legacy resources may retain an API prefix.
    const requestedUrls = [
      new URL(input.operation.path, `${state.baseOrigin}/`),
      new URL(joinBasePath(state.legacy.base_url, input.operation.path)),
    ]
    if (requestedUrls.some((url) => url.origin !== state.baseOrigin || url.search || url.hash)) {
      throw new Error('Connector read paths must stay on the approved origin without query or fragment data.')
    }
    for (const operation of Object.values(state.definition.operations)) {
      if (operation.method !== 'GET') continue
      const parameters = requestedUrls
        .map((url) => matchOriginRelativeTemplate(operation.path, url.pathname))
        .find((matched) => matched !== null)
      if (!parameters) continue
      // Compilation admits only bindings returned by the trusted CapabilityGraphService seam.
      const bindings = operation.bindings.filter((candidate) => !input.requestedBinding || (
        candidate.capability_id === input.requestedBinding.capability_id &&
        candidate.capability_version === input.requestedBinding.capability_version &&
        candidate.adapter_id === input.requestedBinding.adapter_id &&
        candidate.adapter_version === input.requestedBinding.adapter_version
      ))
      if (bindings.length > 1) {
        throw new Error('Requested connector operation requires an exact semantic binding.')
      }
      const semanticBinding = bindings[0]
      if (!semanticBinding) continue
      if (resolved) throw new Error('Requested connector path matches multiple compiled read operations.')
      resolved = { operation, binding: semanticBinding, parameters }
    }
    if (!resolved) throw new Error('Requested connector operation is not an exact compiled read path.')

    const binding: ReadBinding = {
      connection_id: state.account.id,
      connection_handle: { kind: 'integration_account', id: state.account.id },
      capability_id: resolved.binding.capability_id,
      capability_version: resolved.binding.capability_version,
      definition_id: state.revision.id,
      definition_hash: state.revision.content_hash,
      operation_key: resolved.operation.key,
      adapter_id: resolved.binding.adapter_id,
      adapter_version: resolved.binding.adapter_version,
      config_revision: state.account.config_revision,
      credential_revision: state.credentialRevision,
    }
    return { binding, parameters: resolved.parameters, operation: resolved.operation }
  }

  async resolveRead(input: {
    context: ConnectorContext
    binding: ReadBinding
  }): Promise<AuthorizedGenericHttpReadResolution> {
    const handle = input.binding.connection_handle
    if (!handle || handle.id !== input.binding.connection_id) {
      throw new Error('Connector read binding requires an explicit connection identity handle.')
    }
    const account = await this.connections.resolveHandle({
      context: input.context,
      handle,
      use: 'read',
    })
    const legacyId = handle.kind === 'legacy_uconnector'
      ? handle.id
      : (await (this.db as any)
          .selectFrom('uconnector_connection')
          .select('id')
          .where('tenant_id', '=', input.context.tenant_id)
          .where('canonical_account_id', '=', account.id)
          .executeTakeFirst())?.id
    if (!legacyId) throw new Error('Connection has no authorized generic runtime mapping.')
    const state = await this.loadCurrentReadState(input.context, legacyId, account, input.binding)
    const semanticBinding = compiledSemanticBinding(
      state.definition,
      input.binding.operation_key,
      input.binding
    )
    if (
      input.binding.connection_id !== (handle.kind === 'integration_account' ? state.account.id : state.legacy.id) ||
      input.binding.definition_id !== state.revision.id ||
      input.binding.definition_hash !== state.revision.content_hash ||
      input.binding.config_revision !== state.account.config_revision ||
      input.binding.credential_revision !== state.credentialRevision ||
      state.definition.revision.connector_key !== state.account.connector_key ||
      !semanticBinding
    ) {
      throw new Error('Connector read binding is stale or does not match the compiled account pin.')
    }

    const credentialUse = await this.credentials.resolve({
      context: input.context,
      handle: state.handle,
      use: 'read',
    })
    if (
      credentialUse.account.id !== state.account.id ||
      credentialUse.account.tenant_id !== state.account.tenant_id ||
      credentialUse.account.connector_key !== state.account.connector_key ||
      credentialUse.account.connector_definition_revision_id !==
        state.account.connector_definition_revision_id ||
      credentialUse.account.config_revision !== state.account.config_revision ||
      credentialUse.account.status !== 'active' ||
      credentialUse.credential.kind !== 'http' ||
      credentialUse.credential.credentialRevision !== state.credentialRevision ||
      credentialUse.credential.auth.mode !== state.legacy.auth_mode ||
      (credentialUse.credential.auth.headerName ?? null) !== state.legacy.auth_header_name ||
      (credentialUse.credential.auth.queryParamName ?? null) !==
        state.legacy.auth_query_param_name ||
      (credentialUse.credential.auth.valueTemplate ?? null) !== state.legacy.auth_value_template
    ) {
      throw new Error('Connection changed while its read credential was being resolved.')
    }

    return {
      connection: {
        id: input.binding.connection_id,
        tenantId: state.legacy.tenant_id,
        connectorKey: state.account.connector_key!,
        definitionRevisionId: state.revision.id,
        baseOrigin: state.baseOrigin,
        configRevision: state.account.config_revision,
        credentialRevision: state.credentialRevision,
      },
      compiledDefinition: state.definition,
      auth: credentialUse.credential.auth,
    }
  }

  private async loadCurrentReadState(
    context: ConnectorContext,
    legacyConnectionId: string,
    resolvedAccount?: ConnectionAccountIdentity,
    requestedBinding?: ConnectorReadBindingSelection,
    requestedOperation?: { method: string; path: string }
  ): Promise<CurrentReadState> {
    const handle = { kind: 'legacy_uconnector' as const, id: legacyConnectionId }
    const account =
      resolvedAccount ??
      (await this.connections.resolveHandle({ context, handle, use: 'read' }))
    const definitionRevisionId = assertPinnedGenericAccount(account, context, legacyConnectionId)
    await this.options.authorizeUse({ context, handle, use: 'read', account })

    const legacy = (await (this.db as any)
      .selectFrom('uconnector_connection')
      .select([
        'id',
        'tenant_id',
        'canonical_account_id',
        'base_url',
        'auth_mode',
        'auth_header_name',
        'auth_query_param_name',
        'auth_value_template',
        'status',
        'reads_enabled',
        'read_authorization_revision',
        'auth_state',
        'credential_revision',
        'auth_config_fingerprint',
        'auth_verified_revision',
        'auth_verified_config_fingerprint',
        'auth_verified_at',
        'auth_stale_at',
      ])
      .where('tenant_id', '=', context.tenant_id)
      .where('id', '=', legacyConnectionId)
      .where('canonical_account_id', '=', account.id)
      .executeTakeFirst()) as LegacyReadSnapshot | undefined
    if (
      !legacy ||
      legacy.tenant_id !== context.tenant_id ||
      legacy.canonical_account_id !== account.id
    ) {
      throw new Error('Legacy connection is not mapped to the authorized canonical account.')
    }
    assertConnectorReadEnabled(legacy)
    const credentialRevision = assertCurrentVerification(legacy)
    const baseOrigin = assertHttpsOrigin(legacy.base_url)

    const revision = await this.definitions.getPublishedByIdVisibleToTenant(
      context.tenant_id,
      definitionRevisionId
    )
    if (
      !revision ||
      revision.id !== account.connector_definition_revision_id ||
      revision.connector_key !== account.connector_key
    ) {
      throw new Error('Connection definition pin is not a visible published revision.')
    }
    let selectedBinding = requestedBinding
    if (!selectedBinding && requestedOperation) {
      const requestedUrls = [
        new URL(requestedOperation.path, `${baseOrigin}/`),
        new URL(joinBasePath(legacy.base_url, requestedOperation.path)),
      ]
      if (requestedUrls.some((url) => url.origin !== baseOrigin || url.search || url.hash)) {
        throw new Error('Connector read paths must stay on the approved origin without query or fragment data.')
      }
      const manifest = parseConnectorDefinition(revision.manifest_json)
      const matchingBindings = manifest.bindings.filter((binding) => {
        const operation = manifest.operations[binding.operation]!
        return requestedOperation.method.toUpperCase() === 'GET' && operation.method === 'GET' &&
          operation.effect === 'read' && requestedUrls.some((url) =>
            matchOriginRelativeTemplate(operation.path, url.pathname) !== null)
      })
      if (matchingBindings.length !== 1) {
        throw new Error('Requested connector operation requires one exact published semantic binding.')
      }
      // Select a view, never authority: the compiler still checks the immutable pin and fresh graph.
      selectedBinding = matchingBindings[0]!
    }
    const capabilityGraph = await this.getCapabilityGraph()
    // Selected bindings in this immutable definition share one fresh current authority view.
    // Each prepare/resolve phase still loads and verifies its own current account and graph.
    const snapshot = await capabilityGraph.getSnapshot(context.tenant_id)
    const definition = await compilePublishedConnectorDefinition(revision, {
      resolve: (binding) =>
        capabilityGraph.resolveConnectorDefinitionBinding({
          tenantId: context.tenant_id,
          legacyConnectionId,
          connectorKey: account.connector_key!,
          definitionVersion: revision.version,
          binding,
        }, snapshot),
    }, selectedBinding)
    return {
      handle,
      account,
      legacy,
      credentialRevision,
      baseOrigin,
      revision,
      definition,
    }
  }

  private async getCapabilityGraph(): Promise<CapabilityGraphService> {
    if (this.capabilityGraph) return this.capabilityGraph
    const { CapabilityGraphService: GraphService } = await import(
      '../toolbroker/capabilities/CapabilityGraphService'
    )
    this.capabilityGraph = new GraphService(this.db)
    return this.capabilityGraph
  }
}
