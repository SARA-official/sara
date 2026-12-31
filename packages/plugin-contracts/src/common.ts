import { z } from 'zod'

export const PLUGIN_CONTRACTS_VERSION = 1 as const
export const PLUGIN_API_VERSION = 1 as const
export const MAX_INLINE_PAYLOAD_BYTES = 128 * 1024
export const MAX_INLINE_RESULT_BYTES = 256 * 1024
export const MAX_LOG_BYTES_PER_ATTEMPT = 256 * 1024
export const MAX_EVENT_BATCH_SIZE = 100
export const MAX_RPC_PARALLELISM = 8
export const MAX_HOST_EVENT_BATCH_BYTES = 1024 * 1024
export const MAX_UI_SESSION_TTL_SECONDS = 5 * 60
export const MAX_UI_SESSION_LIFETIME_SECONDS = 30 * 60

export const UuidSchema = z.string().uuid()
export const TimestampSchema = z.string().datetime({ offset: true })
export const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/)

const isCanonicalBase64OfByteLength = (value: string, byteLength: number): boolean => {
  try {
    const decoded = Buffer.from(value, 'base64')
    return decoded.length === byteLength && decoded.toString('base64') === value
  } catch {
    return false
  }
}

export const Base64SignatureSchema = z
  .string()
  .length(88)
  .regex(/^[A-Za-z0-9+/]{85}[AQgw]==$/)
  .refine((value) => isCanonicalBase64OfByteLength(value, 64), 'PLUGIN_VALIDATION_FAILED')

export const Ed25519PublicKeyBase64Schema = z
  .string()
  .length(44)
  .regex(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/)
  .refine((value) => isCanonicalBase64OfByteLength(value, 32), 'PLUGIN_VALIDATION_FAILED')
export const SemverSchema = z
  .string()
  .regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/)
export const PluginSlugSchema = z
  .string()
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/)
  .max(100)
export const VersionedTypeSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*\.v[1-9][0-9]*$/)
  .max(240)
export const Node22RangeSchema = z.literal('>=22 <23')

const BUNDLE_PATH_PATTERN =
  /^(?!\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._-]+)*$/
const SQL_BUNDLE_PATH_PATTERN =
  /^(?!\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._-]+)*\.sql$/
const NORMALIZED_UI_ROUTE_PATTERN =
  /^\/(?!\/)(?:(?!\.{1,2}(?:\/|$))[:*A-Za-z0-9][A-Za-z0-9._~:*{}-]*(?:\/(?!\.{1,2}(?:\/|$))[:*A-Za-z0-9][A-Za-z0-9._~:*{}-]*)*)?$/
const hasControlCharacters = (value: string): boolean =>
  [...value].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0
    return codePoint <= 0x1f || codePoint === 0x7f
  })

export const isSafeBundleRelativePath = (value: string): boolean => {
  if (!BUNDLE_PATH_PATTERN.test(value)) return false
  if (value.startsWith('/') || value.includes('\\') || value.includes('?') || value.includes('#'))
    return false
  if (/^[A-Za-z]:/.test(value) || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) return false
  if (hasControlCharacters(value)) return false
  return value
    .split('/')
    .every((segment) => segment !== '.' && segment !== '..' && segment.length > 0)
}

export const BundleRelativePathSchema = z
  .string()
  .min(1)
  .max(500)
  .regex(BUNDLE_PATH_PATTERN, 'PLUGIN_UNSAFE_BUNDLE_PATH')

export const SqlBundleRelativePathSchema = z
  .string()
  .min(5)
  .max(500)
  .regex(SQL_BUNDLE_PATH_PATTERN, 'PLUGIN_MIGRATION_INVALID')

export const isNormalizedUiRoute = (value: string): boolean => {
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return false
  if (value.includes('?') || value.includes('#') || hasControlCharacters(value)) return false
  if (value === '/') return true
  const segments = value.slice(1).split('/')
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..'))
    return false
  return segments.every((segment) => /^[:*A-Za-z0-9][A-Za-z0-9._~:*{}-]*$/.test(segment))
}

export const NormalizedUiRouteSchema = z
  .string()
  .min(1)
  .max(240)
  .regex(NORMALIZED_UI_ROUTE_PATTERN, 'PLUGIN_UI_ROUTE_INVALID')

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue }
export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ])
)

export const serializedJsonBytes = (value: unknown): number => {
  const serialized = JSON.stringify(value)
  return serialized === undefined ? Number.POSITIVE_INFINITY : Buffer.byteLength(serialized, 'utf8')
}

export const addSerializedJsonLimitIssue = (
  value: unknown,
  limit: number,
  ctx: z.RefinementCtx,
  code: 'PLUGIN_PAYLOAD_LIMIT_EXCEEDED' | 'PLUGIN_RESULT_LIMIT_EXCEEDED'
): void => {
  if (serializedJsonBytes(value) > limit) {
    ctx.addIssue({ code: 'custom', message: code })
  }
}

export const InvocationTypeSchema = z.enum([
  'test',
  'core_event',
  'webhook',
  'schedule',
  'ui_request',
  'plugin_command',
  'lifecycle',
])
export type InvocationType = z.infer<typeof InvocationTypeSchema>

export const IdempotencySchema = z.enum(['required', 'recommended', 'not_applicable'])
export const PermissionKeySchema = z
  .string()
  .regex(/^[a-z][a-z0-9]*(?:\.[a-z0-9_-]+)+$/)
  .max(160)
export const HandlerKeySchema = z
  .string()
  .regex(/^[a-z][a-z0-9]*(?:\.[a-z0-9_-]+)+$/)
  .max(160)

export const PluginStateSchema = z.enum([
  'uploaded',
  'validated',
  'released',
  'rejected',
  'revoked',
])
export const ReleaseStateSchema = z.enum([
  'staged',
  'testing',
  'active',
  'failed',
  'retired',
  'rolled_back',
])
export const DispatchStateSchema = z.enum([
  'queued',
  'claimed',
  'running',
  'succeeded',
  'failed',
  'timed_out',
  'cancelled',
  'dead_letter',
])
export const AttemptStateSchema = z.enum([
  'claimed',
  'running',
  'succeeded',
  'failed',
  'timed_out',
  'crashed',
  'cancelled',
])

export const PluginErrorCodeSchema = z.enum([
  'PLUGIN_VALIDATION_FAILED',
  'PLUGIN_NOT_FOUND',
  'PLUGIN_DISABLED',
  'PLUGIN_VERSION_REVOKED',
  'PLUGIN_HANDLER_MISSING',
  'PLUGIN_DISPATCH_TIMEOUT',
  'PLUGIN_DISPATCH_CANCELLED',
  'PLUGIN_RUNNER_CRASH',
  'PLUGIN_MEMORY_LIMIT',
  'PLUGIN_RESULT_LIMIT_EXCEEDED',
  'PLUGIN_PAYLOAD_LIMIT_EXCEEDED',
  'PLUGIN_CAPABILITY_DENIED',
  'PLUGIN_SECRET_MISSING',
  'PLUGIN_SECURITY_VIOLATION',
  'PLUGIN_IDEMPOTENCY_CONFLICT',
  'PLUGIN_MIGRATION_INVALID',
  'PLUGIN_CHECKSUM_MISMATCH',
  'PLUGIN_UI_SESSION_INVALID',
  'PLUGIN_PROTOCOL_UNSUPPORTED',
  'PLUGIN_RATE_LIMITED',
  'PLUGIN_UNSAFE_BUNDLE_PATH',
  'PLUGIN_MANIFEST_REFERENCE_INVALID',
  'PLUGIN_JSON_SCHEMA_INVALID',
  'PLUGIN_NODE_RANGE_UNSUPPORTED',
  'PLUGIN_RELEASE_ATTESTATION_INVALID',
  'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
  'PLUGIN_HOST_MISMATCH',
  'PLUGIN_SEQUENCE_INVALID',
  'PLUGIN_UI_ORIGIN_MISMATCH',
  'PLUGIN_UI_SOURCE_MISMATCH',
  'PLUGIN_UI_SESSION_EXPIRED',
  'PLUGIN_UI_SESSION_REVOKED',
  'PLUGIN_UI_SESSION_BINDING_MISMATCH',
  'PLUGIN_UI_NONCE_INVALID',
  'PLUGIN_UI_NONCE_REPLAY',
  'PLUGIN_UI_URL_TOKEN_FORBIDDEN',
  'PLUGIN_UI_SANDBOX_INVALID',
])
export type PluginErrorCode = z.infer<typeof PluginErrorCodeSchema>

export const PluginErrorSchema = z
  .object({
    code: PluginErrorCodeSchema,
    message: z.string().min(1).max(1000),
    retryable: z.boolean(),
    request_id: UuidSchema.optional(),
    dispatch_id: UuidSchema.optional(),
    details: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
export type PluginError = z.infer<typeof PluginErrorSchema>

export const PluginErrorEnvelopeSchema = z.object({ error: PluginErrorSchema }).strict()
export type PluginErrorEnvelope = z.infer<typeof PluginErrorEnvelopeSchema>
