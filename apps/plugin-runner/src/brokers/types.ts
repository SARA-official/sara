import {
  PermissionSnapshotSchema,
  PluginActorContextSchema,
  PluginSlugSchema,
  TimestampSchema,
  UuidSchema,
  MAX_INLINE_PAYLOAD_BYTES,
  sha256CanonicalJson,
  type CapabilityMethodV1,
  type CapabilityRpcRequestV1,
  type CapabilityRpcResponse,
  type JsonValue,
  type PermissionSnapshot,
  type PluginActorContext,
} from '@sara/plugin-contracts'

export type BrokerRequestFor<M extends CapabilityMethodV1> = Extract<
  CapabilityRpcRequestV1,
  { readonly method: M }
>

/** A trusted adapter returned after a side effect but violated its completion contract. */
export class BrokerIndeterminateExecutionError extends Error {
  readonly name = 'BrokerIndeterminateExecutionError'

  constructor() {
    super('Capability completion is indeterminate.')
  }
}

/**
 * A stable idempotency key was re-presented with a different canonical record digest: the caller
 * duplicated a request, which is a mundane conflict and never a security event. A port MUST reject
 * with this BEFORE it invokes `operation`, so a route that sees it knows no side effect was
 * committed. A conflict discovered after `operation` ran is an indeterminate completion instead.
 */
export class BrokerIdempotencyConflictError extends Error {
  readonly name = 'BrokerIdempotencyConflictError'

  constructor(message = 'Idempotency key was reused for a different operation.') {
    super(message)
  }
}

export interface BrokerInvocationContextInput {
  readonly tenantId: string
  readonly installationId: string
  readonly pluginId: string
  readonly pluginSlug: string
  readonly actor: PluginActorContext
  readonly permissionSnapshot: PermissionSnapshot
  readonly dispatchId: string
  readonly attemptId: string
  readonly idempotencyKey: string | null
  readonly deadlineAt: string
  readonly signal: AbortSignal
}

declare const brokerInvocationContextBrand: unique symbol
declare const storageScopeBrand: unique symbol

/** Opaque runner-created authority. Child RPC values cannot construct or substitute this context. */
export interface BrokerInvocationContext extends BrokerInvocationContextInput {
  readonly [brokerInvocationContextBrand]: true
}

const verifiedBrokerContexts = new WeakSet<object>()

export const createBrokerInvocationContext = (
  input: BrokerInvocationContextInput
): BrokerInvocationContext => {
  const tenantId = UuidSchema.parse(input.tenantId)
  const installationId = UuidSchema.parse(input.installationId)
  const pluginId = UuidSchema.parse(input.pluginId)
  const pluginSlug = PluginSlugSchema.parse(input.pluginSlug)
  const dispatchId = UuidSchema.parse(input.dispatchId)
  const attemptId = UuidSchema.parse(input.attemptId)
  const deadlineAt = TimestampSchema.parse(input.deadlineAt)
  if (
    input.idempotencyKey !== null &&
    (typeof input.idempotencyKey !== 'string' ||
      input.idempotencyKey.length < 1 ||
      input.idempotencyKey.length > 300)
  ) {
    throw new TypeError('Canonical invocation idempotency key is malformed.')
  }
  const actor = PluginActorContextSchema.parse(input.actor)
  const permissionSnapshot = PermissionSnapshotSchema.parse(input.permissionSnapshot)
  if (!(input.signal instanceof AbortSignal))
    throw new TypeError('A runner-owned signal is required.')

  const context = Object.freeze({
    tenantId,
    installationId,
    pluginId,
    pluginSlug,
    dispatchId,
    attemptId,
    idempotencyKey: input.idempotencyKey,
    deadlineAt,
    actor,
    permissionSnapshot,
    signal: input.signal,
  }) as BrokerInvocationContext
  verifiedBrokerContexts.add(context)
  return context
}

export const isBrokerInvocationContext = (value: unknown): value is BrokerInvocationContext =>
  typeof value === 'object' && value !== null && verifiedBrokerContexts.has(value)

export const canonicalInvocationIdempotencyKey = (context: BrokerInvocationContext): string => {
  if (context.idempotencyKey === null)
    throw new TypeError('A canonical invocation idempotency key is required.')
  return context.idempotencyKey
}

export interface BrokerVerifiedSubject {
  readonly tenantId: string
  readonly installationId: string
  readonly pluginId: string
  readonly pluginSlug: string
  readonly actor: PluginActorContext
  readonly permissionEpoch: number
  readonly dispatchId: string
  readonly attemptId: string
}

export const brokerVerifiedSubject = (context: BrokerInvocationContext): BrokerVerifiedSubject =>
  Object.freeze({
    tenantId: context.tenantId,
    installationId: context.installationId,
    pluginId: context.pluginId,
    pluginSlug: context.pluginSlug,
    actor: context.actor,
    permissionEpoch: context.permissionSnapshot.permission_epoch,
    dispatchId: context.dispatchId,
    attemptId: context.attemptId,
  })

export interface PermissionReauthorizationResult {
  readonly decision: 'allow' | 'deny'
  readonly tenantId: string
  readonly installationId: string
  readonly pluginId: string
  readonly actor: PluginActorContext
  readonly permissionEpoch: number
  readonly permission: string
  readonly declared: boolean
  readonly granted: boolean
  readonly revoked: boolean
}

export interface PermissionReauthorizationPort {
  reauthorize(input: {
    readonly subject: BrokerVerifiedSubject
    readonly permission: string
    readonly signal: AbortSignal
  }): Promise<PermissionReauthorizationResult>
}

export interface StorageScope {
  readonly scopeId: string
  readonly authorityRevision: string
  readonly [storageScopeBrand]: true
}

export interface StorageScopeEligibilityPort {
  resolveEligibleScope(input: {
    readonly subject: BrokerVerifiedSubject
    readonly signal: AbortSignal
  }): Promise<StorageScope | null>
}

export interface StorageExecutionPort {
  /** Rejections must prove no effect; unknown completion must use BrokerIndeterminateExecutionError. */
  query(input: {
    readonly subject: BrokerVerifiedSubject
    readonly scope: StorageScope
    readonly statement: BrokerRequestFor<'storage.query.v1'>['params']
    readonly idempotencyKey: string
    /** The child-stable operation tag of the request envelope, when the child sent one. */
    readonly operationSequence?: number
    readonly signal: AbortSignal
  }): Promise<unknown>
  /** Track A owns the database transaction and its durable retry/DLQ semantics. */
  transaction(input: {
    readonly subject: BrokerVerifiedSubject
    readonly scope: StorageScope
    readonly transaction: BrokerRequestFor<'storage.transaction.v1'>['params']
    readonly idempotencyKey: string
    /** The child-stable operation tag of the request envelope, when the child sent one. */
    readonly operationSequence?: number
    readonly signal: AbortSignal
  }): Promise<unknown>
}

export interface SecretAccessPort {
  get(input: {
    readonly subject: BrokerVerifiedSubject
    readonly key: string
    readonly signal: AbortSignal
  }): Promise<{ readonly value: string } | null>
}

export interface DnsResolutionPort {
  resolve(input: {
    readonly hostname: string
    readonly signal: AbortSignal
  }): Promise<readonly string[]>
}

export interface NetworkExecutionRequest {
  readonly subject: BrokerVerifiedSubject
  readonly url: string
  readonly address: string
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  readonly headers: Readonly<Record<string, string>>
  readonly body: Uint8Array | null
  readonly timeoutMs: number
  readonly maximumResponseBytes: number
  readonly idempotencyKey: string
  readonly signal: AbortSignal
}

export type NetworkExecutionResult =
  | {
      readonly kind: 'response'
      readonly connectedAddress: string
      readonly status: number
      readonly headers: Readonly<Record<string, readonly string[]>>
      readonly body: Uint8Array
      readonly truncated: boolean
    }
  | {
      readonly kind: 'redirect'
      readonly connectedAddress: string
      readonly status: 301 | 302 | 303 | 307 | 308
      readonly location: string
    }

/** Implementations must connect to `address` and must not follow redirects automatically. */
export interface NetworkExecutionPort {
  /** Rejections must mean no connection-side effect occurred; indeterminate outcomes are results. */
  execute(request: NetworkExecutionRequest): Promise<NetworkExecutionResult>
}

export interface CoreExecutionPort {
  /**
   * `subject` is authoritative; identity-looking fields inside `input` are untrusted data. For
   * events.emit.v1, `input` is only the emitter intent and Core constructs the authoritative event
   * envelope. Rejections must prove no effect; unknown completion uses the indeterminate error.
   */
  execute(input: {
    readonly subject: BrokerVerifiedSubject
    readonly method:
      | 'runtime.log.v1'
      | 'events.emit.v1'
      | 'core.tasks.read.v1'
      | 'core.tasks.command.v1'
      | 'core.notifications.create.v1'
      | 'core.entities.open_link.v1'
      | 'core.ai.generate.v1'
    readonly input: JsonValue
    readonly idempotencyKey: string
    readonly signal: AbortSignal
  }): Promise<unknown>
}

export interface BrokerAuditEvent {
  readonly type:
    | 'capability.authorized'
    | 'capability.denied'
    | 'capability.completed'
    | 'capability.failed'
  readonly tenantId: string
  readonly installationId: string
  readonly pluginId: string
  readonly actorId: string | null
  readonly permissionEpoch: number
  readonly dispatchId: string
  readonly attemptId: string
  readonly requestId: string
  readonly method: CapabilityMethodV1
  readonly code?: 'PLUGIN_CAPABILITY_DENIED' | 'PLUGIN_SECURITY_VIOLATION'
}

/** This deliberately has no payload/details field, preventing secrets or broker values in audit. */
export interface BrokerAuditPort {
  record(event: BrokerAuditEvent): Promise<void>
}

export interface BrokerIdempotencyRecord {
  readonly record_version: 1
  readonly record_context: 'sara.plugin-capability-idempotency.v1'
  readonly tenant_id: string
  readonly installation_id: string
  readonly plugin_id: string
  readonly plugin_slug: string
  readonly actor: PluginActorContext
  readonly permission_snapshot_sha256: string
  readonly dispatch_id: string
  readonly idempotency_key: string
  readonly method: CapabilityMethodV1
  /**
   * Optional child-stable operation tag from the request envelope. Absent for tag-less callers,
   * which keeps exactly one operation per method per invocation; present tags separate the
   * operations of one invocation so deterministic re-execution replays each of them.
   */
  readonly operation_sequence?: number
  readonly policy_authority: JsonValue
  readonly operation: JsonValue
}

const deepFreeze = <T>(value: T): T => {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value
  for (const child of Object.values(value)) deepFreeze(child)
  return Object.freeze(value)
}

const normalizeStatement = (
  statement: BrokerRequestFor<'storage.query.v1'>['params']
): JsonValue => ({
  sql: statement.sql,
  parameters: [...(statement.parameters ?? [])],
  max_rows: statement.max_rows ?? 10_000,
  timeout_ms: statement.timeout_ms ?? 30_000,
})

const normalizeNetworkUrl = (value: string): string => {
  const url = new URL(value)
  const hostname = url.hostname.toLowerCase()
  url.hostname = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname
  return url.href
}

/** Canonicalizes only frozen v1 defaults; opaque application JSON remains byte-semantically intact. */
export const normalizeBrokerLogicalOperation = (request: CapabilityRpcRequestV1): JsonValue => {
  switch (request.method) {
    case 'runtime.log.v1':
      return {
        level: request.params.level,
        message: request.params.message,
        ...(request.params.metadata === undefined ? {} : { metadata: request.params.metadata }),
      }
    case 'storage.query.v1':
      return normalizeStatement(request.params)
    case 'storage.transaction.v1':
      return { statements: request.params.statements.map(normalizeStatement) }
    case 'secrets.get.v1':
      return { key: request.params.key }
    case 'network.fetch.v1':
      return {
        url: normalizeNetworkUrl(request.params.url),
        method: request.params.method ?? 'GET',
        headers: request.params.headers ?? {},
        body_base64: request.params.body_base64 ?? null,
        timeout_ms: request.params.timeout_ms ?? 30_000,
        max_response_bytes: request.params.max_response_bytes ?? MAX_INLINE_PAYLOAD_BYTES,
      }
    case 'events.emit.v1':
      return {
        type: request.params.type,
        subject: request.params.subject ?? null,
        data: request.params.data,
      }
    case 'core.tasks.read.v1':
    case 'core.tasks.command.v1':
    case 'core.notifications.create.v1':
    case 'core.entities.open_link.v1':
    case 'core.ai.generate.v1':
      return { input: request.params.input }
    default: {
      const exhaustive: never = request
      return exhaustive
    }
  }
}

export const buildBrokerIdempotencyRecord = (
  context: BrokerInvocationContext,
  request: CapabilityRpcRequestV1,
  policyAuthority: JsonValue = null
): BrokerIdempotencyRecord => {
  if (context.idempotencyKey === null)
    throw new TypeError('A canonical invocation idempotency key is required.')
  return deepFreeze({
    record_version: 1,
    record_context: 'sara.plugin-capability-idempotency.v1',
    tenant_id: context.tenantId,
    installation_id: context.installationId,
    plugin_id: context.pluginId,
    plugin_slug: context.pluginSlug,
    actor: context.actor,
    permission_snapshot_sha256: context.permissionSnapshot.snapshot_sha256,
    dispatch_id: context.dispatchId,
    idempotency_key: context.idempotencyKey,
    method: request.method,
    // Absent tag MUST keep the record byte-identical to the pre-tag shape (digest compatibility).
    ...(request.operation_sequence === undefined
      ? {}
      : { operation_sequence: request.operation_sequence }),
    policy_authority: policyAuthority,
    operation: normalizeBrokerLogicalOperation(request),
  })
}

/** The digest covers the complete canonical record, including unknown fields if a caller casts one. */
export const sha256BrokerIdempotencyRecord = (record: BrokerIdempotencyRecord): string =>
  sha256CanonicalJson(record as unknown as JsonValue)

/**
 * Stable replay identity for one logical operation. The optional child-stable operation tag is
 * admitted into the key; a tag-less record hashes EXACTLY as before the tag existed, so tag-less
 * callers keep one-operation-per-method semantics and previously committed records keep replaying.
 */
export const sha256BrokerIdempotencyKey = (record: BrokerIdempotencyRecord): string =>
  sha256CanonicalJson({
    record_version: record.record_version,
    record_context: record.record_context,
    tenant_id: record.tenant_id,
    installation_id: record.installation_id,
    dispatch_id: record.dispatch_id,
    idempotency_key: record.idempotency_key,
    method: record.method,
    ...(record.operation_sequence === undefined
      ? {}
      : { operation_sequence: record.operation_sequence }),
  })

export interface BrokerHandlerResult {
  readonly result: unknown
  /**
   * Plaintext issued by this handler. Only `secrets.get.v1` may carry values — exactly the
   * plaintext its opaque-reference response covers — and every other method MUST return an empty
   * array. The runner arms its child-session redaction fence from these values; they never reach
   * the child, which sees only the reference in `result`.
   */
  readonly sensitiveValues: readonly string[]
}

export interface BrokerIdempotencyPort {
  /**
   * Track A must atomically commit the validated result and `requiredTerminalAudit`. A replay must
   * return the previously committed result/audit without invoking `operation`; a stable-key digest
   * mismatch is a conflict and MUST reject with BrokerIdempotencyConflictError before `operation`
   * is invoked. It must invoke `operation` at most once and must not reject after that
   * operation resolves; an adapter that cannot prove completion must recover its durable record or
   * throw BrokerIndeterminateExecutionError. Track A alone owns retries/DLQ. Sensitive results must
   * remain encrypted at rest. The returned digest must be read from the same durable record as the
   * returned result and terminal audit.
   */
  executeAndCommit(input: {
    readonly key: string
    readonly record: BrokerIdempotencyRecord
    readonly recordSha256: string
    readonly signal: AbortSignal
    readonly operation: () => Promise<BrokerHandlerResult>
    readonly requiredTerminalAudit: BrokerAuditEvent & { readonly type: 'capability.completed' }
  }): Promise<{
    readonly status: 'committed' | 'replayed'
    readonly recordSha256: string
    readonly result: BrokerHandlerResult
    readonly terminalAudit: BrokerAuditEvent & { readonly type: 'capability.completed' }
  }>
}

export interface BrokerClockPort {
  now(): Date
}

export interface SensitiveValueContainmentPort {
  /** Scans the complete strict request, including property names and decoded string values. */
  assertRequestSafe(request: CapabilityRpcRequestV1): Promise<boolean>
  /** Must update the session tracker before the secret response can be released to the child. */
  register(values: readonly string[]): Promise<void>
}

export interface BrokerPorts {
  readonly permissions: PermissionReauthorizationPort
  readonly storageScopes: StorageScopeEligibilityPort
  readonly storage: StorageExecutionPort
  readonly secrets: SecretAccessPort
  readonly dns: DnsResolutionPort
  readonly network: NetworkExecutionPort
  readonly core: CoreExecutionPort
  readonly audit: BrokerAuditPort
  readonly idempotency: BrokerIdempotencyPort
  readonly clock: BrokerClockPort
  readonly sensitiveValues: SensitiveValueContainmentPort
}

export type BrokerRouteOutcome =
  | {
      readonly accepted: false
      readonly response: null
      readonly sensitiveValues: readonly []
    }
  | {
      readonly accepted: true
      readonly response: CapabilityRpcResponse
      readonly sensitiveValues: readonly string[]
    }
