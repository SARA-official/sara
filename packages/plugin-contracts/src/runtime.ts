import { z } from 'zod'
import {
  BundleRelativePathSchema,
  HandlerKeySchema,
  IdempotencySchema,
  InvocationTypeSchema,
  JsonValueSchema,
  MAX_INLINE_PAYLOAD_BYTES,
  MAX_INLINE_RESULT_BYTES,
  PermissionKeySchema,
  PluginErrorSchema,
  PluginSlugSchema,
  SemverSchema,
  Sha256Schema,
  TimestampSchema,
  UuidSchema,
  addSerializedJsonLimitIssue,
} from './common'
import {
  CoreReleaseVerificationAttestationSchema,
  sha256CoreReleaseVerificationAttestationV1,
} from './manifest'

export const PLUGIN_CAPABILITY_REQUEST_FD = 3 as const
export const PLUGIN_CAPABILITY_RESPONSE_FD = 4 as const
export const MAX_INVOCATION_FRAME_BYTES = MAX_INLINE_PAYLOAD_BYTES
export const MAX_RESULT_FRAME_BYTES = MAX_INLINE_RESULT_BYTES
export const MAX_CAPABILITY_FRAME_BYTES = 256 * 1024

export const PluginActorContextSchema = z
  .object({
    actor_id: UuidSchema.nullable(),
    actor_type: z.enum(['user', 'system', 'host']),
    scopes: z.array(PermissionKeySchema).readonly(),
  })
  .strict()
  .readonly()
export type PluginActorContext = z.infer<typeof PluginActorContextSchema>

export const PermissionSnapshotSchema = z
  .object({
    snapshot_id: UuidSchema,
    permission_epoch: z.number().int().nonnegative(),
    declared: z.array(PermissionKeySchema).readonly(),
    installation_grants_sha256: Sha256Schema,
    actor_scopes: z.array(PermissionKeySchema).readonly(),
    platform_limits_sha256: Sha256Schema,
    effective_capabilities: z.array(PermissionKeySchema).readonly(),
    snapshot_sha256: Sha256Schema,
    created_at: TimestampSchema,
  })
  .strict()
  .readonly()
export type PermissionSnapshot = z.infer<typeof PermissionSnapshotSchema>

export const RunnerLaunchAuthorizationSchema = z
  .object({
    schema_version: z.literal(1),
    authorization_id: UuidSchema,
    issuer: z.literal('sara-core'),
    issued_at: TimestampSchema,
    expires_at: TimestampSchema,
    tenant_id: UuidSchema,
    installation_id: UuidSchema,
    plugin_id: UuidSchema,
    plugin_version_id: UuidSchema,
    plugin_slug: PluginSlugSchema,
    plugin_version: SemverSchema,
    immutable_release_id: UuidSchema,
    bundle_sha256: Sha256Schema,
    content_tree_sha256: Sha256Schema,
    manifest_sha256: Sha256Schema,
    release_verification_attestation_id: UuidSchema,
    release_verification_attestation_sha256: Sha256Schema,
    backend_entrypoint: BundleRelativePathSchema,
    backend_entrypoint_sha256: Sha256Schema,
    permission_snapshot_sha256: Sha256Schema,
  })
  .strict()
  .superRefine((authorization, ctx) => {
    const issuedAt = Date.parse(authorization.issued_at)
    const expiresAt = Date.parse(authorization.expires_at)
    if (issuedAt >= expiresAt || expiresAt - issuedAt > 5 * 60_000) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_RELEASE_ATTESTATION_INVALID',
        path: ['expires_at'],
      })
    }
  })
  .readonly()
export type RunnerLaunchAuthorization = z.infer<typeof RunnerLaunchAuthorizationSchema>

/**
 * Pure, non-authoritative release binding comparison. It proves only exact field and canonical
 * digest equality between two strict values. The supplied attestation is not trusted by this
 * helper; authenticated Core transport and runtime-nominal Core authority remain required.
 */
export const runnerLaunchAuthorizationV1MatchesReleaseAttestationShape = (
  authorizationValue: unknown,
  attestationValue: unknown
): boolean => {
  const authorization = RunnerLaunchAuthorizationSchema.safeParse(authorizationValue)
  const attestation = CoreReleaseVerificationAttestationSchema.safeParse(attestationValue)
  if (!authorization.success || !attestation.success) return false

  return (
    authorization.data.release_verification_attestation_id === attestation.data.attestation_id &&
    authorization.data.release_verification_attestation_sha256 ===
      sha256CoreReleaseVerificationAttestationV1(attestation.data) &&
    authorization.data.immutable_release_id === attestation.data.release_id &&
    authorization.data.plugin_id === attestation.data.plugin_id &&
    authorization.data.plugin_version_id === attestation.data.plugin_version_id &&
    authorization.data.plugin_slug === attestation.data.plugin_slug &&
    authorization.data.plugin_version === attestation.data.plugin_version &&
    authorization.data.manifest_sha256 === attestation.data.manifest_sha256 &&
    authorization.data.content_tree_sha256 === attestation.data.content_tree_sha256 &&
    authorization.data.bundle_sha256 === attestation.data.bundle_sha256
  )
}

export const PluginInvocationEnvelopeSchema = z
  .object({
    schema_version: z.literal(1),
    runtime_api_version: z.literal(1),
    dispatch_id: UuidSchema,
    attempt_id: UuidSchema,
    handler_key: HandlerKeySchema,
    invocation_type: InvocationTypeSchema,
    idempotency_requirement: IdempotencySchema,
    idempotency_key: z.string().min(1).max(300).nullable(),
    deadline_at: TimestampSchema,
    launch_authorization: RunnerLaunchAuthorizationSchema,
    actor: PluginActorContextSchema,
    permission_snapshot: PermissionSnapshotSchema,
    settings: JsonValueSchema,
    input: JsonValueSchema,
  })
  .strict()
  .superRefine((invocation, ctx) => {
    addSerializedJsonLimitIssue(
      invocation,
      MAX_INVOCATION_FRAME_BYTES,
      ctx,
      'PLUGIN_PAYLOAD_LIMIT_EXCEEDED'
    )
    if (
      invocation.permission_snapshot.snapshot_sha256 !==
      invocation.launch_authorization.permission_snapshot_sha256
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
        path: ['permission_snapshot'],
      })
    }
    if (invocation.idempotency_requirement === 'required' && invocation.idempotency_key === null) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_IDEMPOTENCY_CONFLICT',
        path: ['idempotency_key'],
      })
    }
    if (
      invocation.idempotency_requirement === 'not_applicable' &&
      invocation.idempotency_key !== null
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_IDEMPOTENCY_CONFLICT',
        path: ['idempotency_key'],
      })
    }
  })
  .readonly()
export type PluginInvocationEnvelope = z.infer<typeof PluginInvocationEnvelopeSchema>

const PluginResultBase = {
  schema_version: z.literal(1),
  runtime_api_version: z.literal(1),
  dispatch_id: UuidSchema,
  attempt_id: UuidSchema,
}

const PluginResultSuccessSchema = z
  .object({ ...PluginResultBase, ok: z.literal(true), result: JsonValueSchema })
  .strict()
  .superRefine((result, ctx) => {
    addSerializedJsonLimitIssue(result, MAX_RESULT_FRAME_BYTES, ctx, 'PLUGIN_RESULT_LIMIT_EXCEEDED')
  })

const PluginResultFailureSchema = z
  .object({ ...PluginResultBase, ok: z.literal(false), error: PluginErrorSchema })
  .strict()

export const PluginResultEnvelopeSchema = z.discriminatedUnion('ok', [
  PluginResultSuccessSchema,
  PluginResultFailureSchema,
])
export type PluginResultEnvelope = z.infer<typeof PluginResultEnvelopeSchema>

export interface PluginRuntimeRegistry {
  readonly handlers: Readonly<Record<string, (...args: never[]) => unknown>>
}

/** Manifest `export` is pack-time linkage metadata. Runtime registry keys are manifest handler keys. */
export const validatePluginRuntimeRegistry = (
  handlerKeys: readonly string[],
  registry: PluginRuntimeRegistry
):
  | { success: true }
  | { success: false; code: 'PLUGIN_HANDLER_MISSING' | 'PLUGIN_VALIDATION_FAILED' } => {
  const expected = [...handlerKeys].sort()
  const actual = Object.keys(registry.handlers).sort()
  if (new Set(expected).size !== expected.length || new Set(actual).size !== actual.length) {
    return { success: false, code: 'PLUGIN_VALIDATION_FAILED' }
  }
  if (expected.length !== actual.length || expected.some((key, index) => key !== actual[index])) {
    return { success: false, code: 'PLUGIN_HANDLER_MISSING' }
  }
  if (actual.some((key) => typeof registry.handlers[key] !== 'function')) {
    return { success: false, code: 'PLUGIN_VALIDATION_FAILED' }
  }
  return { success: true }
}
