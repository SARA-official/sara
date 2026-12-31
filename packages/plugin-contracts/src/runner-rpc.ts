import { z } from 'zod'

import {
  CapabilityMethodSchema,
  CapabilityOperationSequenceV1Schema,
  StorageQueryV1ParamsSchema,
  StorageTransactionV1ParamsSchema,
} from './capability-rpc'
import {
  JsonValueSchema,
  MAX_LOG_BYTES_PER_ATTEMPT,
  PermissionKeySchema,
  PluginErrorSchema,
  PluginSlugSchema,
  Sha256Schema,
  TimestampSchema,
  UuidSchema,
} from './common'
import { AttemptRecordSchema, DispatchEnvelopeSchema, DispatchRecordSchema } from './dispatch'
import { CoreReleaseVerificationAttestationSchema } from './manifest'
import {
  PluginActorContextSchema,
  PluginInvocationEnvelopeSchema,
  PluginResultEnvelopeSchema,
} from './runtime'

/**
 * TD-046 S2: the wire contract between the plugin runner (a separate service from S3 on) and Core.
 *
 * Transport (decision D3): loopback TCP, `POST` + JSON, one `Authorization: Bearer` service
 * credential per runner deployment, guarded exactly like the plugin gateway's internal routes. The
 * credential authenticates the runner PROCESS; it authorizes nothing by itself.
 *
 * What authorizes a call is the claim: Core mints a 32-byte `claim_token` when it hands out an
 * attempt (`claims/next`, pull-based), keeps only its SHA-256, and binds it to a registry entry
 * (dispatch, attempt, tenant, installation, plugin, permission epoch, lease expiry, fence). Every
 * later request carries `attempt_id` + `claim_token` + `fence`; Core rebuilds the subject from its
 * registry and never from the request. A request whose `subject` disagrees with the registry is
 * denied and audited. The token is dead after the terminal outcome commit or a lost lease.
 *
 * Granularity (decision D5): one RPC per Core-owned broker port. The capability router, its
 * policies and the idempotency protocol stay in the runner; Core serves ports, never plugin
 * requests. DNS, network egress, scratch, process and release resolution are runner-local.
 *
 * Nothing on this wire is a secret except `claim_token` (and, from S3 on, the service credential in
 * the header). Neither may be logged.
 */

export const RUNNER_RPC_PREFIX = '/internal/plugin-runner/v1' as const

export const RUNNER_RPC_ROUTES = Object.freeze({
  claimNext: `${RUNNER_RPC_PREFIX}/claims/next`,
  defer: `${RUNNER_RPC_PREFIX}/attempts/defer`,
  markRunning: `${RUNNER_RPC_PREFIX}/attempts/mark-running`,
  renewLease: `${RUNNER_RPC_PREFIX}/attempts/lease/renew`,
  commitOutcome: `${RUNNER_RPC_PREFIX}/attempts/outcome`,
  appendAudit: `${RUNNER_RPC_PREFIX}/attempts/audit`,
  appendLog: `${RUNNER_RPC_PREFIX}/attempts/log`,
  permissionsReauthorize: `${RUNNER_RPC_PREFIX}/brokers/permissions/reauthorize`,
  storageScope: `${RUNNER_RPC_PREFIX}/brokers/storage/scope`,
  storageQuery: `${RUNNER_RPC_PREFIX}/brokers/storage/query`,
  storageTransaction: `${RUNNER_RPC_PREFIX}/brokers/storage/transaction`,
  secretsGet: `${RUNNER_RPC_PREFIX}/brokers/secrets/get`,
  coreExecute: `${RUNNER_RPC_PREFIX}/brokers/core/execute`,
  idempotencyReserve: `${RUNNER_RPC_PREFIX}/brokers/idempotency/reserve`,
  idempotencyCommit: `${RUNNER_RPC_PREFIX}/brokers/idempotency/commit`,
} as const)
export type RunnerRpcRouteName = keyof typeof RUNNER_RPC_ROUTES

/** Request body limits, enforced by Core before parsing (413) and mirrored by the runner client. */
export const RUNNER_RPC_CONTROL_BODY_BYTES = 8 * 1024
export const RUNNER_RPC_AUDIT_BODY_BYTES = 32 * 1024
export const RUNNER_RPC_LOG_BODY_BYTES = MAX_LOG_BYTES_PER_ATTEMPT * 2 + 4 * 1024
export const RUNNER_RPC_BROKER_BODY_BYTES = 512 * 1024
export const RUNNER_RPC_RESULT_BODY_BYTES = 1024 * 1024
/** The runner refuses a Core response larger than this rather than buffering it. */
export const RUNNER_RPC_MAX_RESPONSE_BYTES = 4 * 1024 * 1024

export const RUNNER_RPC_BODY_LIMITS: Readonly<Record<RunnerRpcRouteName, number>> = Object.freeze({
  claimNext: RUNNER_RPC_CONTROL_BODY_BYTES,
  defer: RUNNER_RPC_CONTROL_BODY_BYTES,
  markRunning: RUNNER_RPC_CONTROL_BODY_BYTES,
  renewLease: RUNNER_RPC_CONTROL_BODY_BYTES,
  commitOutcome: RUNNER_RPC_RESULT_BODY_BYTES,
  appendAudit: RUNNER_RPC_AUDIT_BODY_BYTES,
  appendLog: RUNNER_RPC_LOG_BODY_BYTES,
  permissionsReauthorize: RUNNER_RPC_CONTROL_BODY_BYTES,
  storageScope: RUNNER_RPC_CONTROL_BODY_BYTES,
  storageQuery: RUNNER_RPC_BROKER_BODY_BYTES,
  storageTransaction: RUNNER_RPC_BROKER_BODY_BYTES,
  secretsGet: RUNNER_RPC_CONTROL_BODY_BYTES,
  coreExecute: RUNNER_RPC_BROKER_BODY_BYTES,
  idempotencyReserve: RUNNER_RPC_BROKER_BODY_BYTES,
  idempotencyCommit: RUNNER_RPC_RESULT_BODY_BYTES,
})

/**
 * Error bodies Core answers with. `404` (guard refusal) is Fastify's own not-found body and is not
 * listed: the prefix is never advertised.
 */
export const RunnerRpcErrorCodeSchema = z.enum([
  /** 400: the body does not parse against this contract. */
  'invalid_request',
  /** 409: unknown attempt, wrong token or fence, terminal claim, or expired lease. */
  'claim_rejected',
  /** 403: the request's subject disagrees with the registry. Audited. */
  'subject_mismatch',
  /** 409: an idempotency key was re-presented with a different record digest. */
  'idempotency_conflict',
  /** 422: the Core-side port refused; `indeterminate` says whether an effect may have happened. */
  'capability_failed',
  /** 503: overload (with `Retry-After`) or unconfigured service credential. */
  'unavailable',
])
export type RunnerRpcErrorCode = z.infer<typeof RunnerRpcErrorCodeSchema>

export const RunnerRpcErrorBodySchema = z
  .object({ error: RunnerRpcErrorCodeSchema, indeterminate: z.boolean().optional() })
  .strict()
export type RunnerRpcErrorBody = z.infer<typeof RunnerRpcErrorBodySchema>

/** 32 random bytes, lowercase hex. Core keeps only `sha256(claim_token)`. */
export const RunnerClaimTokenSchema = z.string().regex(/^[a-f0-9]{64}$/u)
export const RunnerFenceSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)
/** The attempt record's `claim_owner_id`: a runner identity is a UUID. */
export const RunnerIdSchema = UuidSchema

/** Carried by every request after `claims/next`. */
export const RunnerClaimCredentialSchema = z
  .object({
    attempt_id: UuidSchema,
    claim_token: RunnerClaimTokenSchema,
    fence: RunnerFenceSchema,
  })
  .strict()
export type RunnerClaimCredential = z.infer<typeof RunnerClaimCredentialSchema>

/**
 * The runner's view of who it is acting for. Core compares it field by field with the registry and
 * denies (and audits) any difference; it is never used as authority.
 */
export const RunnerRpcSubjectSchema = z
  .object({
    tenant_id: UuidSchema,
    installation_id: UuidSchema,
    plugin_id: UuidSchema,
    plugin_slug: PluginSlugSchema,
    actor: PluginActorContextSchema,
    permission_epoch: z.number().int().nonnegative(),
    dispatch_id: UuidSchema,
    attempt_id: UuidSchema,
  })
  .strict()
export type RunnerRpcSubject = z.infer<typeof RunnerRpcSubjectSchema>

// ---------------------------------------------------------------------------------------------
// Supervisor ports: claims, lease, outcome, audit, log
// ---------------------------------------------------------------------------------------------

export const RunnerClaimNextRequestSchema = z
  .object({ runner_id: RunnerIdSchema, requested_lease_expires_at: TimestampSchema })
  .strict()
export type RunnerClaimNextRequest = z.infer<typeof RunnerClaimNextRequestSchema>

export const RunnerWireClaimSchema = z
  .object({
    credential: RunnerClaimCredentialSchema,
    lease_expires_at: TimestampSchema,
    plugin_id: UuidSchema,
    settings_sha256: Sha256Schema,
    installation_maximum_concurrent: z.number().int().min(1).max(1000),
    handler_concurrency_key: z.string().min(1).max(200).nullable(),
    scratch_quota_bytes: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    scratch_quota_files: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    dispatch: DispatchRecordSchema,
    attempt: AttemptRecordSchema,
    dispatch_envelope: DispatchEnvelopeSchema,
    invocation: PluginInvocationEnvelopeSchema,
    /**
     * TD-046 S3: the release-verification attestation Core issued the launch authorization against.
     * A runner in its own process has no attestation store of its own; its release resolver binds
     * this value to the authorization (id + canonical SHA-256) and still re-hashes the entrypoint
     * it executes from its own bundle root. Not a secret. Optional: a runner refuses a claim whose
     * release it cannot bind rather than trusting an absent value.
     */
    release_attestation: CoreReleaseVerificationAttestationSchema.optional(),
  })
  .strict()
export type RunnerWireClaim = z.infer<typeof RunnerWireClaimSchema>

export const RunnerClaimNextResponseSchema = z
  .object({ claim: RunnerWireClaimSchema.nullable() })
  .strict()
export type RunnerClaimNextResponse = z.infer<typeof RunnerClaimNextResponseSchema>

export const RunnerDeferRequestSchema = z
  .object({ credential: RunnerClaimCredentialSchema })
  .strict()
export const RunnerDeferResponseSchema = z.object({ status: z.literal('deferred') }).strict()

export const RunnerMarkRunningRequestSchema = z
  .object({ credential: RunnerClaimCredentialSchema, started_at: TimestampSchema })
  .strict()
export const RunnerMarkRunningResponseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('running') }).strict(),
  z
    .object({ status: z.literal('cancelled'), reason: z.literal('requested_before_start') })
    .strict(),
  z.object({ status: z.literal('lost') }).strict(),
])

export const RunnerRuntimeCancellationReasonSchema = z.enum([
  'user_requested',
  'release_revoked',
  'installation_disabled',
  'system_shutdown',
])

export const RunnerLeaseRenewRequestSchema = z
  .object({
    credential: RunnerClaimCredentialSchema,
    requested_lease_expires_at: TimestampSchema,
  })
  .strict()
export const RunnerLeaseRenewResponseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('renewed'), lease_expires_at: TimestampSchema }).strict(),
  z
    .object({ status: z.literal('cancelled'), reason: RunnerRuntimeCancellationReasonSchema })
    .strict(),
  z.object({ status: z.literal('lost') }).strict(),
])
export type RunnerLeaseRenewResponse = z.infer<typeof RunnerLeaseRenewResponseSchema>

const ChildSignalSchema = z.enum(['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGQUIT', 'SIGABRT', 'SIGSEGV'])

export const RunnerWireCompletionSchema = z
  .object({
    attempt_state: z.enum(['succeeded', 'failed', 'timed_out', 'crashed', 'cancelled']),
    finished_at: TimestampSchema,
    duration_ms: z.number().int().nonnegative(),
    exit: z
      .object({ code: z.number().int().nullable(), signal: ChildSignalSchema.nullable() })
      .strict()
      .nullable(),
    result: JsonValueSchema.nullable(),
    result_sha256: Sha256Schema.nullable(),
    result_bytes: z.number().int().nonnegative().nullable(),
    error: PluginErrorSchema.nullable(),
    cancellation_reason: z
      .enum([
        'requested_before_start',
        'user_requested',
        'release_revoked',
        'installation_disabled',
        'system_shutdown',
      ])
      .nullable(),
    retryable_hint: z.boolean(),
  })
  .strict()
export type RunnerWireCompletion = z.infer<typeof RunnerWireCompletionSchema>

const AuditDetailsSchema = z.record(z.string().max(100), JsonValueSchema)

export const RunnerOutcomeCommitRequestSchema = z
  .object({
    credential: RunnerClaimCredentialSchema,
    completion: RunnerWireCompletionSchema,
    result_envelope: PluginResultEnvelopeSchema.nullable(),
    required_audit: z
      .object({
        type: z.enum([
          'attempt.completed',
          'attempt.cancelled',
          'attempt.timed_out',
          'attempt.rejected',
        ]),
        occurred_at: TimestampSchema,
        details: AuditDetailsSchema,
      })
      .strict(),
  })
  .strict()
export type RunnerOutcomeCommitRequest = z.infer<typeof RunnerOutcomeCommitRequestSchema>

export const RunnerOutcomeCommitResponseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('committed'), completion: RunnerWireCompletionSchema }).strict(),
  z.object({ status: z.literal('cancelled'), completion: RunnerWireCompletionSchema }).strict(),
  z.object({ status: z.literal('lost') }).strict(),
])

export const RunnerBrokerAuditTypeSchema = z.enum([
  'capability.authorized',
  'capability.denied',
  'capability.completed',
  'capability.failed',
])

/** Mirrors the runner's `BrokerAuditEvent` field for field; the identity fields are checked. */
export const RunnerWireBrokerAuditSchema = z
  .object({
    type: RunnerBrokerAuditTypeSchema,
    tenant_id: UuidSchema,
    installation_id: UuidSchema,
    plugin_id: UuidSchema,
    actor_id: UuidSchema.nullable(),
    permission_epoch: z.number().int().nonnegative(),
    dispatch_id: UuidSchema,
    attempt_id: UuidSchema,
    request_id: z.string().min(1).max(256),
    method: CapabilityMethodSchema,
    code: z.enum(['PLUGIN_CAPABILITY_DENIED', 'PLUGIN_SECURITY_VIOLATION']).optional(),
  })
  .strict()
export type RunnerWireBrokerAudit = z.infer<typeof RunnerWireBrokerAuditSchema>

/** Runner lifecycle events (`attempt.*`, `capability.requested`, ...) and broker audit events. */
export const RunnerAuditAppendRequestSchema = z
  .object({
    credential: RunnerClaimCredentialSchema,
    event: z.discriminatedUnion('source', [
      z
        .object({
          source: z.literal('runner'),
          type: z.enum([
            'attempt.started',
            'attempt.lease_lost',
            'attempt.cleanup_failed',
            'capability.requested',
            'capability.responded',
            'capability.containment_failed',
          ]),
          occurred_at: TimestampSchema,
          details: AuditDetailsSchema,
        })
        .strict(),
      z.object({ source: z.literal('broker'), audit: RunnerWireBrokerAuditSchema }).strict(),
    ]),
  })
  .strict()
export type RunnerAuditAppendRequest = z.infer<typeof RunnerAuditAppendRequestSchema>

export const RunnerLogAppendRequestSchema = z
  .object({
    credential: RunnerClaimCredentialSchema,
    utf8: z.string().max(MAX_LOG_BYTES_PER_ATTEMPT),
    truncated: z.boolean(),
  })
  .strict()

export const RunnerAckResponseSchema = z.object({ status: z.literal('recorded') }).strict()

// ---------------------------------------------------------------------------------------------
// Core-owned broker ports: one RPC each (D5)
// ---------------------------------------------------------------------------------------------

const brokerRequest = <T extends z.ZodRawShape>(shape: T) =>
  z.object({ credential: RunnerClaimCredentialSchema, subject: RunnerRpcSubjectSchema, ...shape })

export const RunnerPermissionReauthorizeRequestSchema = brokerRequest({
  permission: PermissionKeySchema,
}).strict()
export const RunnerPermissionReauthorizeResponseSchema = z
  .object({
    decision: z.enum(['allow', 'deny']),
    tenant_id: UuidSchema,
    installation_id: UuidSchema,
    plugin_id: UuidSchema,
    actor: PluginActorContextSchema,
    permission_epoch: z.number().int().nonnegative(),
    permission: PermissionKeySchema,
    declared: z.boolean(),
    granted: z.boolean(),
    revoked: z.boolean(),
  })
  .strict()

export const RunnerStorageScopeWireSchema = z
  .object({
    scope_id: z.string().min(1).max(200),
    authority_revision: z.string().min(1).max(200),
  })
  .strict()
export const RunnerStorageScopeRequestSchema = brokerRequest({}).strict()
export const RunnerStorageScopeResponseSchema = z
  .object({ scope: RunnerStorageScopeWireSchema.nullable() })
  .strict()

const IdempotencyKeySchema = z.string().min(1).max(300)

export const RunnerStorageQueryRequestSchema = brokerRequest({
  scope: RunnerStorageScopeWireSchema,
  statement: StorageQueryV1ParamsSchema,
  idempotency_key: IdempotencyKeySchema,
  operation_sequence: CapabilityOperationSequenceV1Schema.optional(),
}).strict()
export const RunnerStorageTransactionRequestSchema = brokerRequest({
  scope: RunnerStorageScopeWireSchema,
  transaction: StorageTransactionV1ParamsSchema,
  idempotency_key: IdempotencyKeySchema,
  operation_sequence: CapabilityOperationSequenceV1Schema.optional(),
}).strict()
export const RunnerBrokerResultResponseSchema = z.object({ result: JsonValueSchema }).strict()

export const RunnerSecretsGetRequestSchema = brokerRequest({
  key: z.string().regex(/^[A-Z][A-Z0-9_]{0,159}$/u),
}).strict()
export const RunnerSecretsGetResponseSchema = z
  .object({ secret: z.object({ value: z.string() }).strict().nullable() })
  .strict()

export const RunnerCoreExecuteRequestSchema = brokerRequest({
  method: z.enum([
    'runtime.log.v1',
    'events.emit.v1',
    'core.tasks.read.v1',
    'core.tasks.command.v1',
    'core.notifications.create.v1',
    'core.entities.open_link.v1',
    'core.ai.generate.v1',
  ]),
  input: JsonValueSchema,
  idempotency_key: IdempotencyKeySchema,
}).strict()

/**
 * Reservation-based idempotency: `reserve` before the operation, `commit` after it. A replay is
 * answered from the committed record without the operation running again; a different digest under
 * the same key is `409 idempotency_conflict` before any effect. The runner treats a commit it cannot
 * prove as indeterminate.
 */
export const RunnerIdempotencyReserveRequestSchema = brokerRequest({
  key: Sha256Schema,
  record_sha256: Sha256Schema,
  record: JsonValueSchema,
}).strict()

const HandlerResultWireSchema = z
  .object({
    result: JsonValueSchema,
    /** Always empty on this wire: secret plaintexts never cross it (secrets are Core-denied). */
    sensitive_values: z.array(z.string()).max(0),
  })
  .strict()

export const RunnerIdempotencyReserveResponseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('reserved'), reservation_id: UuidSchema }).strict(),
  z
    .object({
      status: z.literal('replayed'),
      record_sha256: Sha256Schema,
      result: HandlerResultWireSchema,
      terminal_audit: RunnerWireBrokerAuditSchema,
    })
    .strict(),
])

export const RunnerIdempotencyCommitRequestSchema = brokerRequest({
  key: Sha256Schema,
  record_sha256: Sha256Schema,
  reservation_id: UuidSchema,
  result: HandlerResultWireSchema,
  terminal_audit: RunnerWireBrokerAuditSchema,
}).strict()
export const RunnerIdempotencyCommitResponseSchema = z
  .object({
    status: z.literal('committed'),
    record_sha256: Sha256Schema,
    result: HandlerResultWireSchema,
    terminal_audit: RunnerWireBrokerAuditSchema,
  })
  .strict()
