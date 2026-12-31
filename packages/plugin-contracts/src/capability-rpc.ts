import { z } from 'zod'
import {
  JsonValueSchema,
  MAX_INLINE_PAYLOAD_BYTES,
  PluginErrorSchema,
  TimestampSchema,
  UuidSchema,
  VersionedTypeSchema,
  addSerializedJsonLimitIssue,
  serializedJsonBytes,
  type JsonValue,
} from './common'
import { MAX_CAPABILITY_FRAME_BYTES } from './runtime'

export const RpcIdSchema = z.string().regex(/^rpc_[A-Za-z0-9_-]{8,200}$/)
/**
 * Upper bound for the child-stable operation tag. It is replay identity, not telemetry: the tag
 * only has to span the operations one deterministic child execution issues per method, and byte
 * limits (frame size, per-attempt log bytes) already bound realistic counts far below this.
 */
export const MAX_CAPABILITY_OPERATION_SEQUENCE_V1 = 1_000_000
/**
 * Child-stable operation tag. RPC IDs legitimately change between attempt retries, so a
 * deterministic child re-executing after a retry reproduces its per-method call sequence
 * (first call of a method = 1, second = 2, ...) and therefore the same replay identity. Absent
 * tag means exactly one operation per method per invocation (the pre-tag wire contract).
 */
export const CapabilityOperationSequenceV1Schema = z
  .number()
  .int()
  .min(1)
  .max(MAX_CAPABILITY_OPERATION_SEQUENCE_V1)
export type CapabilityOperationSequenceV1 = z.infer<typeof CapabilityOperationSequenceV1Schema>
export const CapabilityMethodSchema = z.enum([
  'runtime.log.v1',
  'storage.query.v1',
  'storage.transaction.v1',
  'secrets.get.v1',
  'network.fetch.v1',
  'events.emit.v1',
  'core.tasks.read.v1',
  'core.tasks.command.v1',
  'core.notifications.create.v1',
  'core.entities.open_link.v1',
  'core.ai.generate.v1',
])
export type CapabilityMethodV1 = z.infer<typeof CapabilityMethodSchema>

const NO_SECRET_REFERENCE_POSITIONS_V1 = Object.freeze([] as const)
/**
 * The only positions where a structured SecretReferenceV1 may appear. Encoded or transformed
 * strings are ordinary data and MUST NOT be decoded or resolved as secret references.
 */
export const CAPABILITY_SECRET_REFERENCE_POSITIONS_V1 = Object.freeze({
  'runtime.log.v1': NO_SECRET_REFERENCE_POSITIONS_V1,
  'storage.query.v1': NO_SECRET_REFERENCE_POSITIONS_V1,
  'storage.transaction.v1': NO_SECRET_REFERENCE_POSITIONS_V1,
  'secrets.get.v1': NO_SECRET_REFERENCE_POSITIONS_V1,
  'network.fetch.v1': Object.freeze(['params.authorization.secret_reference'] as const),
  'events.emit.v1': NO_SECRET_REFERENCE_POSITIONS_V1,
  'core.tasks.read.v1': NO_SECRET_REFERENCE_POSITIONS_V1,
  'core.tasks.command.v1': NO_SECRET_REFERENCE_POSITIONS_V1,
  'core.notifications.create.v1': NO_SECRET_REFERENCE_POSITIONS_V1,
  'core.entities.open_link.v1': NO_SECRET_REFERENCE_POSITIONS_V1,
  'core.ai.generate.v1': NO_SECRET_REFERENCE_POSITIONS_V1,
}) satisfies Readonly<Record<CapabilityMethodV1, readonly string[]>>

export const CapabilityRpcRequestSchema = z
  .object({
    v: z.literal(1),
    id: RpcIdSchema,
    method: CapabilityMethodSchema,
    operation_sequence: CapabilityOperationSequenceV1Schema.optional(),
    params: z.record(z.string(), JsonValueSchema),
  })
  .strict()
  .superRefine((request, ctx) => {
    addSerializedJsonLimitIssue(
      request,
      MAX_CAPABILITY_FRAME_BYTES,
      ctx,
      'PLUGIN_PAYLOAD_LIMIT_EXCEEDED'
    )
  })

export const CapabilityRpcSuccessSchema = z
  .object({ v: z.literal(1), id: RpcIdSchema, ok: z.literal(true), result: JsonValueSchema })
  .strict()
  .superRefine((response, ctx) => {
    addSerializedJsonLimitIssue(
      response,
      MAX_CAPABILITY_FRAME_BYTES,
      ctx,
      'PLUGIN_RESULT_LIMIT_EXCEEDED'
    )
  })
export const CapabilityRpcFailureSchema = z
  .object({ v: z.literal(1), id: RpcIdSchema, ok: z.literal(false), error: PluginErrorSchema })
  .strict()
export const CapabilityRpcResponseSchema = z.discriminatedUnion('ok', [
  CapabilityRpcSuccessSchema,
  CapabilityRpcFailureSchema,
])
export type CapabilityRpcRequest = z.infer<typeof CapabilityRpcRequestSchema>
export type CapabilityRpcResponse = z.infer<typeof CapabilityRpcResponseSchema>

/**
 * The original permissive request/response schemas above remain exported until SDK and runner
 * cutover. PLAT-201 consumers should opt into the strict v1 method contracts below.
 */
export const MAX_CAPABILITY_OPAQUE_JSON_BYTES = 64 * 1024
export const MAX_CAPABILITY_OPAQUE_JSON_DEPTH = 16
export const MAX_CAPABILITY_OPAQUE_JSON_NODES = 4096
export const SECRET_HANDLE_V1_ENTROPY_BYTES = 32
export const SECRET_HANDLE_V1_PREFIX = 'sr1_' as const

const SECRET_HANDLE_V1_PATTERN = /^sr1_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/
const SECRET_HANDLE_V1_SUBSTRING_PATTERN = /sr1_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]/
const SECRET_HANDLE_FREE_STRING_PATTERN =
  /^(?![\s\S]*sr1_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048])[\s\S]*$/

/**
 * A 256-bit canonical base64url identity. Parsing proves shape only: only the broker's private,
 * per-attempt issuance registry can establish that an identity was actually issued.
 */
export const SecretHandleIdV1Schema = z.string().length(47).regex(SECRET_HANDLE_V1_PATTERN)

export const SecretReferenceV1Schema = z
  .object({
    reference_version: z.literal(1),
    kind: z.literal('secret_handle'),
    handle_id: SecretHandleIdV1Schema,
    issued_for_rpc_id: RpcIdSchema,
    tenant_id: UuidSchema,
    installation_id: UuidSchema,
    attempt_id: UuidSchema,
    permission_epoch: z.number().int().nonnegative(),
  })
  .strict()
  .readonly()
export type SecretReferenceV1 = z.infer<typeof SecretReferenceV1Schema>

export const SecretReferenceResolutionContextV1Schema = z
  .object({
    tenant_id: UuidSchema,
    installation_id: UuidSchema,
    attempt_id: UuidSchema,
    permission_epoch: z.number().int().nonnegative(),
  })
  .strict()
  .readonly()
export type SecretReferenceResolutionContextV1 = z.infer<
  typeof SecretReferenceResolutionContextV1Schema
>

/**
 * Non-authoritative shape/context comparison only. A true result does NOT prove that the handle
 * was issued or that it may be resolved. Resolution additionally requires the broker's private,
 * runtime-nominal per-attempt issuance registry; this package exports no registry, mint, or
 * issuance validator.
 */
export const secretReferenceV1MatchesContextShape = (
  value: unknown,
  expectedContext: unknown
): boolean => {
  const reference = SecretReferenceV1Schema.safeParse(value)
  const context = SecretReferenceResolutionContextV1Schema.safeParse(expectedContext)
  return (
    reference.success &&
    context.success &&
    reference.data.tenant_id === context.data.tenant_id &&
    reference.data.installation_id === context.data.installation_id &&
    reference.data.attempt_id === context.data.attempt_id &&
    reference.data.permission_epoch === context.data.permission_epoch
  )
}

const containsSecretHandleIdentity = (value: string): boolean =>
  SECRET_HANDLE_V1_SUBSTRING_PATTERN.test(value)

const SecretHandleFreeJsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string().regex(SECRET_HANDLE_FREE_STRING_PATTERN),
    z.array(SecretHandleFreeJsonValueSchema),
    z.record(z.string().regex(SECRET_HANDLE_FREE_STRING_PATTERN), SecretHandleFreeJsonValueSchema),
  ])
)

const opaqueJsonShapeIsBounded = (value: JsonValue): boolean => {
  const pending: { readonly value: JsonValue; readonly depth: number }[] = [{ value, depth: 0 }]
  let nodes = 0
  while (pending.length > 0) {
    const current = pending.pop()!
    nodes += 1
    if (
      nodes > MAX_CAPABILITY_OPAQUE_JSON_NODES ||
      current.depth > MAX_CAPABILITY_OPAQUE_JSON_DEPTH
    )
      return false
    if (typeof current.value === 'string' && containsSecretHandleIdentity(current.value)) {
      return false
    }
    if (Array.isArray(current.value)) {
      for (const child of current.value) pending.push({ value: child, depth: current.depth + 1 })
    } else if (current.value !== null && typeof current.value === 'object') {
      if (
        current.value.kind === 'secret_handle' ||
        Object.keys(current.value).some((key) => containsSecretHandleIdentity(key))
      ) {
        return false
      }
      for (const child of Object.values(current.value))
        pending.push({ value: child, depth: current.depth + 1 })
    }
  }
  return true
}

export const BoundedCapabilityOpaqueJsonSchema = SecretHandleFreeJsonValueSchema.superRefine(
  (value, ctx) => {
    if (
      serializedJsonBytes(value) > MAX_CAPABILITY_OPAQUE_JSON_BYTES ||
      !opaqueJsonShapeIsBounded(value)
    ) {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_PAYLOAD_LIMIT_EXCEEDED' })
    }
  }
)
export type BoundedCapabilityOpaqueJson = z.infer<typeof BoundedCapabilityOpaqueJsonSchema>

const CanonicalInlineBase64Schema = z
  .string()
  .max(Math.ceil(MAX_INLINE_PAYLOAD_BYTES / 3) * 4)
  .refine((value) => {
    const decoded = Buffer.from(value, 'base64')
    return decoded.byteLength <= MAX_INLINE_PAYLOAD_BYTES && decoded.toString('base64') === value
  }, 'PLUGIN_VALIDATION_FAILED')

export const RuntimeLogV1ParamsSchema = z
  .object({
    level: z.enum(['debug', 'info', 'warn', 'error']),
    message: z.string().min(1).max(4000).regex(SECRET_HANDLE_FREE_STRING_PATTERN),
    metadata: BoundedCapabilityOpaqueJsonSchema.optional(),
  })
  .strict()
  .readonly()
export const RuntimeLogV1ResultSchema = z.null()

const SqlParameterSchema = z.union([
  z.null(),
  z.boolean(),
  z.number().finite(),
  z.string().regex(SECRET_HANDLE_FREE_STRING_PATTERN),
])
const SqlStatementV1Schema = z
  .object({
    sql: z.string().min(1).max(100_000).regex(SECRET_HANDLE_FREE_STRING_PATTERN),
    parameters: z.array(SqlParameterSchema).max(1000).readonly().optional(),
    max_rows: z.number().int().min(1).max(10_000).optional(),
    timeout_ms: z.number().int().min(1).max(30_000).optional(),
  })
  .strict()
  .readonly()

export const StorageQueryV1ParamsSchema = SqlStatementV1Schema
export const StorageQueryV1ResultSchema = z
  .object({
    rows: z
      .array(
        z.record(
          z.string().regex(SECRET_HANDLE_FREE_STRING_PATTERN),
          SecretHandleFreeJsonValueSchema
        )
      )
      .max(10_000)
      .readonly(),
    row_count: z.number().int().nonnegative().max(10_000),
    truncated: z.boolean(),
  })
  .strict()
  .readonly()

export const StorageTransactionV1ParamsSchema = z
  .object({ statements: z.array(SqlStatementV1Schema).min(1).max(100).readonly() })
  .strict()
  .readonly()
export const StorageTransactionV1ResultSchema = z
  .object({
    statements: z.array(StorageQueryV1ResultSchema).min(1).max(100).readonly(),
  })
  .strict()
  .readonly()

export const SecretsGetV1ParamsSchema = z
  .object({ key: z.string().regex(/^[A-Z][A-Z0-9_]{0,159}$/) })
  .strict()
  .readonly()
export const SecretsGetV1ResultSchema = SecretReferenceV1Schema

export const NetworkAuthorizationV1Schema = z
  .object({
    scheme: z.literal('bearer'),
    secret_reference: SecretReferenceV1Schema,
  })
  .strict()
  .readonly()
export type NetworkAuthorizationV1 = z.infer<typeof NetworkAuthorizationV1Schema>

const LiteralNetworkHeaderNameV1Schema = z
  .string()
  .regex(/^(?!(?:authorization|proxy-authorization|cookie)$)[a-z0-9][a-z0-9-]{0,99}$/)

export const NetworkFetchV1ParamsSchema = z
  .object({
    url: z.string().max(2048).regex(SECRET_HANDLE_FREE_STRING_PATTERN).url(),
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
    headers: z
      .record(
        LiteralNetworkHeaderNameV1Schema,
        z.string().max(8192).regex(SECRET_HANDLE_FREE_STRING_PATTERN)
      )
      .optional(),
    authorization: NetworkAuthorizationV1Schema.optional(),
    body_base64: CanonicalInlineBase64Schema.optional(),
    timeout_ms: z.number().int().min(1).max(30_000).optional(),
    max_response_bytes: z.number().int().min(1).max(MAX_INLINE_PAYLOAD_BYTES).optional(),
  })
  .strict()
  .readonly()
export const NetworkFetchV1ResultSchema = z
  .object({
    status: z.number().int().min(100).max(599),
    headers: z.record(z.string(), z.array(z.string()).max(16).readonly()),
    body_base64: CanonicalInlineBase64Schema,
    truncated: z.boolean(),
  })
  .strict()
  .readonly()

export const PluginEmittedEventTypeV1Schema = VersionedTypeSchema.refine(
  (value) => value.startsWith('plugin.'),
  'PLUGIN_CAPABILITY_DENIED'
)

export const EventsEmitV1ParamsSchema = z
  .object({
    type: PluginEmittedEventTypeV1Schema,
    subject: z.string().max(500).regex(SECRET_HANDLE_FREE_STRING_PATTERN).nullable().optional(),
    data: BoundedCapabilityOpaqueJsonSchema,
  })
  .strict()
  .readonly()
export const EventsEmitV1ResultSchema = z
  .object({ event_id: UuidSchema, accepted: z.literal(true), accepted_at: TimestampSchema })
  .strict()
  .readonly()

export const CoreCapabilityV1ParamsSchema = z
  .object({ input: BoundedCapabilityOpaqueJsonSchema })
  .strict()
  .readonly()
export const CoreCapabilityV1ResultSchema = BoundedCapabilityOpaqueJsonSchema

export const CAPABILITY_RPC_V1_PARAMS_SCHEMAS = Object.freeze({
  'runtime.log.v1': RuntimeLogV1ParamsSchema,
  'storage.query.v1': StorageQueryV1ParamsSchema,
  'storage.transaction.v1': StorageTransactionV1ParamsSchema,
  'secrets.get.v1': SecretsGetV1ParamsSchema,
  'network.fetch.v1': NetworkFetchV1ParamsSchema,
  'events.emit.v1': EventsEmitV1ParamsSchema,
  'core.tasks.read.v1': CoreCapabilityV1ParamsSchema,
  'core.tasks.command.v1': CoreCapabilityV1ParamsSchema,
  'core.notifications.create.v1': CoreCapabilityV1ParamsSchema,
  'core.entities.open_link.v1': CoreCapabilityV1ParamsSchema,
  'core.ai.generate.v1': CoreCapabilityV1ParamsSchema,
}) satisfies Readonly<Record<CapabilityMethodV1, z.ZodType>>

export type CapabilityRpcV1ParamsByMethod = {
  readonly [M in CapabilityMethodV1]: z.infer<(typeof CAPABILITY_RPC_V1_PARAMS_SCHEMAS)[M]>
}

const strictRequest = <M extends CapabilityMethodV1, P extends z.ZodType>(method: M, params: P) =>
  z
    .object({
      v: z.literal(1),
      id: RpcIdSchema,
      method: z.literal(method),
      /** Optional child-stable operation tag; absent keeps one-operation-per-method semantics. */
      operation_sequence: CapabilityOperationSequenceV1Schema.optional(),
      params,
    })
    .strict()
    .superRefine((request, ctx) => {
      addSerializedJsonLimitIssue(
        request,
        MAX_CAPABILITY_FRAME_BYTES,
        ctx,
        'PLUGIN_PAYLOAD_LIMIT_EXCEEDED'
      )
    })
    .readonly()

export const CapabilityRpcRequestV1Schema = z.discriminatedUnion('method', [
  strictRequest('runtime.log.v1', RuntimeLogV1ParamsSchema),
  strictRequest('storage.query.v1', StorageQueryV1ParamsSchema),
  strictRequest('storage.transaction.v1', StorageTransactionV1ParamsSchema),
  strictRequest('secrets.get.v1', SecretsGetV1ParamsSchema),
  strictRequest('network.fetch.v1', NetworkFetchV1ParamsSchema),
  strictRequest('events.emit.v1', EventsEmitV1ParamsSchema),
  strictRequest('core.tasks.read.v1', CoreCapabilityV1ParamsSchema),
  strictRequest('core.tasks.command.v1', CoreCapabilityV1ParamsSchema),
  strictRequest('core.notifications.create.v1', CoreCapabilityV1ParamsSchema),
  strictRequest('core.entities.open_link.v1', CoreCapabilityV1ParamsSchema),
  strictRequest('core.ai.generate.v1', CoreCapabilityV1ParamsSchema),
])
export type CapabilityRpcRequestV1 = z.infer<typeof CapabilityRpcRequestV1Schema>
export type CapabilityRpcRequestV1For<M extends CapabilityMethodV1> = Extract<
  CapabilityRpcRequestV1,
  { readonly method: M }
>
export type CapabilityRpcParamsV1For<M extends CapabilityMethodV1> =
  CapabilityRpcV1ParamsByMethod[M]

export const validateCapabilityRpcRequestV1 = (value: unknown): boolean =>
  CapabilityRpcRequestV1Schema.safeParse(value).success

export const CAPABILITY_METHOD_PERMISSION_V1 = Object.freeze({
  'runtime.log.v1': null,
  'storage.query.v1': 'storage.query',
  'storage.transaction.v1': 'storage.transaction',
  'secrets.get.v1': 'secrets.get',
  'network.fetch.v1': 'network.fetch',
  'events.emit.v1': 'events.emit',
  'core.tasks.read.v1': 'core.tasks.read',
  'core.tasks.command.v1': 'core.tasks.command',
  'core.notifications.create.v1': 'core.notifications.create',
  'core.entities.open_link.v1': 'core.entities.open_link',
  'core.ai.generate.v1': 'core.ai.generate',
}) satisfies Readonly<Record<CapabilityMethodV1, string | null>>

export const CAPABILITY_RPC_V1_RESULT_SCHEMAS = Object.freeze({
  'runtime.log.v1': RuntimeLogV1ResultSchema,
  'storage.query.v1': StorageQueryV1ResultSchema,
  'storage.transaction.v1': StorageTransactionV1ResultSchema,
  'secrets.get.v1': SecretsGetV1ResultSchema,
  'network.fetch.v1': NetworkFetchV1ResultSchema,
  'events.emit.v1': EventsEmitV1ResultSchema,
  'core.tasks.read.v1': CoreCapabilityV1ResultSchema,
  'core.tasks.command.v1': CoreCapabilityV1ResultSchema,
  'core.notifications.create.v1': CoreCapabilityV1ResultSchema,
  'core.entities.open_link.v1': CoreCapabilityV1ResultSchema,
  'core.ai.generate.v1': CoreCapabilityV1ResultSchema,
}) satisfies Readonly<Record<CapabilityMethodV1, z.ZodType>>

export type CapabilityRpcV1ResultByMethod = {
  readonly [M in CapabilityMethodV1]: z.infer<(typeof CAPABILITY_RPC_V1_RESULT_SCHEMAS)[M]>
}

export type CapabilityRpcResultV1For<M extends CapabilityMethodV1> =
  CapabilityRpcV1ResultByMethod[M]

export const getCapabilityMethodPermissionV1 = (method: CapabilityMethodV1): string | null =>
  CAPABILITY_METHOD_PERMISSION_V1[method]

const DEFAULT_STORAGE_MAX_ROWS = 10_000

const storageResultMatchesStatement = (
  statement: z.infer<typeof StorageQueryV1ParamsSchema>,
  resultValue: unknown
): boolean => {
  const result = StorageQueryV1ResultSchema.safeParse(resultValue)
  if (!result.success) return false
  const maximumRows = statement.max_rows ?? DEFAULT_STORAGE_MAX_ROWS
  return (
    result.data.row_count === result.data.rows.length &&
    result.data.row_count <= maximumRows &&
    (!result.data.truncated || result.data.row_count === maximumRows)
  )
}

const successResultMatchesRequest = (
  request: CapabilityRpcRequestV1,
  resultValue: unknown
): boolean => {
  switch (request.method) {
    case 'runtime.log.v1':
      return RuntimeLogV1ResultSchema.safeParse(resultValue).success
    case 'storage.query.v1':
      return storageResultMatchesStatement(request.params, resultValue)
    case 'storage.transaction.v1': {
      const result = StorageTransactionV1ResultSchema.safeParse(resultValue)
      return (
        result.success &&
        result.data.statements.length === request.params.statements.length &&
        result.data.statements.every((statementResult, index) =>
          storageResultMatchesStatement(request.params.statements[index]!, statementResult)
        )
      )
    }
    case 'secrets.get.v1': {
      const result = SecretsGetV1ResultSchema.safeParse(resultValue)
      return result.success && result.data.issued_for_rpc_id === request.id
    }
    case 'network.fetch.v1': {
      const result = NetworkFetchV1ResultSchema.safeParse(resultValue)
      if (!result.success) return false
      const maximumBytes = request.params.max_response_bytes ?? MAX_INLINE_PAYLOAD_BYTES
      const decodedBytes = Buffer.from(result.data.body_base64, 'base64').byteLength
      return (
        decodedBytes <= maximumBytes && (!result.data.truncated || decodedBytes === maximumBytes)
      )
    }
    case 'events.emit.v1': {
      const result = EventsEmitV1ResultSchema.safeParse(resultValue)
      return result.success
    }
    case 'core.tasks.read.v1':
    case 'core.tasks.command.v1':
    case 'core.notifications.create.v1':
    case 'core.entities.open_link.v1':
    case 'core.ai.generate.v1':
      return CoreCapabilityV1ResultSchema.safeParse(resultValue).success
    default: {
      const exhaustive: never = request
      return exhaustive
    }
  }
}

export const validateCapabilityRpcResponseV1 = (
  requestValue: unknown,
  value: unknown
):
  | { readonly success: true; readonly data: CapabilityRpcResponse }
  | { readonly success: false } => {
  const request = CapabilityRpcRequestV1Schema.safeParse(requestValue)
  const envelope = CapabilityRpcResponseSchema.safeParse(value)
  if (!request.success || !envelope.success || envelope.data.id !== request.data.id)
    return { success: false }
  if (!envelope.data.ok) return { success: true, data: envelope.data }
  return successResultMatchesRequest(request.data, envelope.data.result)
    ? { success: true, data: envelope.data }
    : { success: false }
}
