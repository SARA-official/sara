import { z } from 'zod'
import {
  AttemptStateSchema,
  DispatchStateSchema,
  HandlerKeySchema,
  IdempotencySchema,
  InvocationTypeSchema,
  JsonValueSchema,
  MAX_INLINE_PAYLOAD_BYTES,
  MAX_INLINE_RESULT_BYTES,
  PluginErrorSchema,
  Sha256Schema,
  TimestampSchema,
  UuidSchema,
  addSerializedJsonLimitIssue,
  serializedJsonBytes,
} from './common'
import { sha256CanonicalJson } from './canonical-json'
import type { PluginHandler } from './manifest'
import { PermissionSnapshotSchema, PluginActorContextSchema } from './runtime'

const IdempotencyKeySchema = z.string().min(1).max(300)

export const DispatchRequestSchema = z
  .object({
    handler: HandlerKeySchema,
    invocation_type: InvocationTypeSchema,
    mode: z.enum(['sync', 'async']),
    input: JsonValueSchema,
    idempotency_key: IdempotencyKeySchema.optional(),
    timeout_ms: z.number().int().min(100).max(120_000).optional(),
  })
  .strict()
  .superRefine((request, ctx) => {
    addSerializedJsonLimitIssue(
      request.input,
      MAX_INLINE_PAYLOAD_BYTES,
      ctx,
      'PLUGIN_PAYLOAD_LIMIT_EXCEEDED'
    )
  })
export type DispatchRequest = z.infer<typeof DispatchRequestSchema>

export const validateDispatchRequestForHandler = (
  value: unknown,
  handler: {
    readonly key: PluginHandler['key']
    readonly invocation_types: readonly PluginHandler['invocation_types'][number][]
    readonly idempotency: PluginHandler['idempotency']
  }
):
  | { success: true; data: DispatchRequest }
  | { success: false; code: 'PLUGIN_VALIDATION_FAILED' | 'PLUGIN_IDEMPOTENCY_CONFLICT' } => {
  const parsed = DispatchRequestSchema.safeParse(value)
  if (
    !parsed.success ||
    parsed.data.handler !== handler.key ||
    !handler.invocation_types.includes(parsed.data.invocation_type)
  ) {
    return { success: false, code: 'PLUGIN_VALIDATION_FAILED' }
  }
  if (handler.idempotency === 'required' && !parsed.data.idempotency_key) {
    return { success: false, code: 'PLUGIN_IDEMPOTENCY_CONFLICT' }
  }
  if (handler.idempotency === 'not_applicable' && parsed.data.idempotency_key) {
    return { success: false, code: 'PLUGIN_IDEMPOTENCY_CONFLICT' }
  }
  return { success: true, data: parsed.data }
}

const DispatchResultBaseSchema = z.object({
  dispatch_id: UuidSchema,
  attempts: z.number().int().nonnegative(),
})

const PendingDispatchResultSchema = DispatchResultBaseSchema.extend({
  status: z.enum(['queued', 'claimed', 'running']),
  retryable: z.literal(true),
  poll_after_ms: z.number().int().min(50).max(60_000),
}).strict()

const SucceededDispatchResultSchema = DispatchResultBaseSchema.extend({
  status: z.literal('succeeded'),
  retryable: z.literal(false),
  result: JsonValueSchema,
  result_sha256: Sha256Schema,
})
  .strict()
  .superRefine((result, ctx) => {
    addSerializedJsonLimitIssue(
      result.result,
      MAX_INLINE_RESULT_BYTES,
      ctx,
      'PLUGIN_RESULT_LIMIT_EXCEEDED'
    )
    if (sha256CanonicalJson(result.result) !== result.result_sha256) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
        path: ['result_sha256'],
      })
    }
  })

const FailedDispatchResultSchema = DispatchResultBaseSchema.extend({
  status: z.enum(['failed', 'timed_out', 'cancelled', 'dead_letter']),
  retryable: z.boolean(),
  error: PluginErrorSchema,
}).strict()

export const DispatchResultSchema = z.discriminatedUnion('status', [
  PendingDispatchResultSchema,
  SucceededDispatchResultSchema,
  FailedDispatchResultSchema,
])
export type DispatchResult = z.infer<typeof DispatchResultSchema>

export const CapabilityScopeSnapshotSchema = PermissionSnapshotSchema

export const DispatchEnvelopeSchema = z
  .object({
    schema_version: z.literal(1),
    dispatch_id: UuidSchema,
    tenant_id: UuidSchema,
    actor: PluginActorContextSchema,
    installation_id: UuidSchema,
    immutable_release_id: UuidSchema,
    plugin_version_id: UuidSchema,
    permission_epoch: z.number().int().nonnegative(),
    capability_scope: CapabilityScopeSnapshotSchema,
    handler: HandlerKeySchema,
    invocation_type: InvocationTypeSchema,
    idempotency_requirement: IdempotencySchema,
    idempotency_key: IdempotencyKeySchema.nullable(),
    request_hash: Sha256Schema,
    input: JsonValueSchema,
    input_sha256: Sha256Schema,
    enqueued_at: TimestampSchema,
    deadline_at: TimestampSchema,
  })
  .strict()
  .superRefine((envelope, ctx) => {
    addSerializedJsonLimitIssue(
      envelope.input,
      MAX_INLINE_PAYLOAD_BYTES,
      ctx,
      'PLUGIN_PAYLOAD_LIMIT_EXCEEDED'
    )
    if (envelope.idempotency_requirement === 'required' && !envelope.idempotency_key) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_IDEMPOTENCY_CONFLICT',
        path: ['idempotency_key'],
      })
    }
    if (
      envelope.idempotency_requirement === 'not_applicable' &&
      envelope.idempotency_key !== null
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_IDEMPOTENCY_CONFLICT',
        path: ['idempotency_key'],
      })
    }
    if (envelope.permission_epoch !== envelope.capability_scope.permission_epoch) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
        path: ['permission_epoch'],
      })
    }
    if (Date.parse(envelope.enqueued_at) >= Date.parse(envelope.deadline_at)) {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_VALIDATION_FAILED', path: ['deadline_at'] })
    }
  })

const RetryPolicySchema = z
  .object({
    max_attempts: z.number().int().min(1).max(10),
    backoff: z.enum(['fixed', 'exponential']),
    base_delay_ms: z.number().int().min(0).max(3_600_000),
    max_delay_ms: z.number().int().min(0).max(86_400_000),
  })
  .strict()
  .refine((policy) => policy.max_delay_ms >= policy.base_delay_ms, 'PLUGIN_VALIDATION_FAILED')

const ReconciliationProvenanceSchema = z
  .object({
    reconciled_at: TimestampSchema,
    reconciler_instance_id: UuidSchema,
    reason: z.enum(['lease_expired', 'runner_restart', 'state_repair']),
    previous_attempt_id: UuidSchema.nullable(),
    previous_claim_owner_id: UuidSchema.nullable(),
  })
  .strict()

const DeadLetterProvenanceSchema = z
  .object({
    dead_lettered_at: TimestampSchema,
    source_attempt_id: UuidSchema,
    reason_code: z.string().min(1).max(200),
    replayed_from_dispatch_id: UuidSchema.nullable(),
  })
  .strict()

export const DispatchRecordSchema = z
  .object({
    id: UuidSchema,
    tenant_id: UuidSchema,
    actor_id: UuidSchema.nullable(),
    installation_id: UuidSchema,
    immutable_release_id: UuidSchema,
    plugin_version_id: UuidSchema,
    handler: HandlerKeySchema,
    invocation_type: InvocationTypeSchema,
    state: DispatchStateSchema,
    idempotency_requirement: IdempotencySchema,
    idempotency_key: IdempotencyKeySchema.nullable(),
    request_hash: Sha256Schema,
    payload_sha256: Sha256Schema,
    payload_bytes: z.number().int().nonnegative().max(MAX_INLINE_PAYLOAD_BYTES),
    capability_snapshot_sha256: Sha256Schema,
    permission_epoch: z.number().int().nonnegative(),
    retry_policy: RetryPolicySchema,
    attempts_started: z.number().int().nonnegative(),
    next_attempt_at: TimestampSchema.nullable(),
    created_at: TimestampSchema,
    available_at: TimestampSchema,
    updated_at: TimestampSchema,
    terminal_at: TimestampSchema.nullable(),
    reconciliation: ReconciliationProvenanceSchema.nullable(),
    dead_letter: DeadLetterProvenanceSchema.nullable(),
  })
  .strict()
  .superRefine((record, ctx) => {
    if (record.idempotency_requirement === 'required' && !record.idempotency_key) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_IDEMPOTENCY_CONFLICT',
        path: ['idempotency_key'],
      })
    }
    if ((record.state === 'dead_letter') !== (record.dead_letter !== null)) {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_VALIDATION_FAILED', path: ['dead_letter'] })
    }
    const terminal = ['succeeded', 'cancelled', 'dead_letter'].includes(record.state)
    if (terminal !== (record.terminal_at !== null)) {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_VALIDATION_FAILED', path: ['terminal_at'] })
    }
  })

export const AttemptRecordSchema = z
  .object({
    id: UuidSchema,
    dispatch_id: UuidSchema,
    attempt: z.number().int().positive(),
    state: AttemptStateSchema,
    claim_owner_id: UuidSchema,
    claim_token_sha256: Sha256Schema,
    claimed_at: TimestampSchema,
    lease_expires_at: TimestampSchema,
    lease_renewed_at: TimestampSchema.nullable(),
    lease_renewal_count: z.number().int().nonnegative(),
    started_at: TimestampSchema.nullable(),
    finished_at: TimestampSchema.nullable(),
    duration_ms: z.number().int().nonnegative().nullable(),
    exit_code: z.number().int().nullable(),
    termination_signal: z
      .enum(['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGQUIT', 'SIGABRT', 'SIGSEGV'])
      .nullable(),
    result: JsonValueSchema.nullable(),
    result_sha256: Sha256Schema.nullable(),
    result_bytes: z.number().int().nonnegative().max(MAX_INLINE_RESULT_BYTES).nullable(),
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
    retry_scheduled_at: TimestampSchema.nullable(),
    reconciliation: ReconciliationProvenanceSchema.nullable(),
  })
  .strict()
  .superRefine((record, ctx) => {
    const terminal = ['succeeded', 'failed', 'timed_out', 'crashed', 'cancelled'].includes(
      record.state
    )
    const claimedAt = Date.parse(record.claimed_at)
    const leaseExpiresAt = Date.parse(record.lease_expires_at)
    const startedAt = record.started_at === null ? null : Date.parse(record.started_at)
    const finishedAt = record.finished_at === null ? null : Date.parse(record.finished_at)
    const issue = (path: string): void => {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID', path: [path] })
    }

    if (claimedAt >= leaseExpiresAt) issue('lease_expires_at')
    if ((record.lease_renewal_count === 0) !== (record.lease_renewed_at === null)) {
      issue('lease_renewed_at')
    }
    if (
      record.lease_renewed_at !== null &&
      (Date.parse(record.lease_renewed_at) < claimedAt ||
        Date.parse(record.lease_renewed_at) >= leaseExpiresAt)
    ) {
      issue('lease_renewed_at')
    }

    if (record.state === 'claimed' && startedAt !== null) issue('started_at')
    if (record.state !== 'claimed' && record.state !== 'cancelled' && startedAt === null) {
      issue('started_at')
    }
    if (startedAt !== null && startedAt < claimedAt) issue('started_at')
    if (terminal !== (finishedAt !== null) || terminal !== (record.duration_ms !== null)) {
      issue('finished_at')
    }
    if (
      startedAt !== null &&
      finishedAt !== null &&
      (finishedAt < startedAt || record.duration_ms !== finishedAt - startedAt)
    ) {
      issue('duration_ms')
    }
    if (
      startedAt === null &&
      finishedAt !== null &&
      (finishedAt < claimedAt || record.duration_ms !== 0)
    ) {
      issue('duration_ms')
    }

    if (!terminal) {
      if (
        record.exit_code !== null ||
        record.termination_signal !== null ||
        record.result !== null ||
        record.result_sha256 !== null ||
        record.result_bytes !== null ||
        record.error !== null ||
        record.cancellation_reason !== null ||
        record.retry_scheduled_at !== null
      ) {
        issue('state')
      }
      return
    }

    if (record.state === 'succeeded') {
      if (
        record.exit_code !== 0 ||
        record.termination_signal !== null ||
        record.result_sha256 === null ||
        record.result_bytes === null ||
        record.error !== null ||
        record.cancellation_reason !== null ||
        record.retry_scheduled_at !== null
      ) {
        issue('state')
        return
      }
      if (
        sha256CanonicalJson(record.result) !== record.result_sha256 ||
        serializedJsonBytes(record.result) !== record.result_bytes
      ) {
        issue('result_sha256')
      }
      return
    }

    if (
      record.result !== null ||
      record.result_sha256 !== null ||
      record.result_bytes !== null ||
      record.error === null
    ) {
      issue('state')
    }
    if (record.state === 'failed' && record.termination_signal !== null) issue('termination_signal')
    if (
      record.state === 'crashed' &&
      (record.exit_code === null || record.exit_code === 0) &&
      record.termination_signal === null
    ) {
      issue('exit_code')
    }
    // OPS-702: a crashed attempt is either a generic runner crash or the runner's own,
    // non-retryable V8 heap-ceiling kill (PLUGIN_MEMORY_LIMIT) -- both are `crashed`-state
    // terminations distinguished only by cause, not by any other field on this record.
    if (
      record.state === 'crashed' &&
      record.error?.code !== 'PLUGIN_RUNNER_CRASH' &&
      record.error?.code !== 'PLUGIN_MEMORY_LIMIT'
    ) {
      issue('error')
    }
    if (record.state === 'timed_out' && record.error?.code !== 'PLUGIN_DISPATCH_TIMEOUT') {
      issue('error')
    }
    if (record.state === 'timed_out' && record.termination_signal === null) {
      issue('termination_signal')
    }
    if (record.state === 'cancelled') {
      const isPreStartCancellation = startedAt === null
      const hasCleanExit = record.exit_code === 0 && record.termination_signal === null
      const hasCancellationSignal =
        record.exit_code === null &&
        (record.termination_signal === 'SIGTERM' || record.termination_signal === 'SIGKILL')
      const terminationEvidenceIsValid = isPreStartCancellation
        ? record.exit_code === null && record.termination_signal === null
        : hasCleanExit || hasCancellationSignal
      if (
        !terminationEvidenceIsValid ||
        record.error?.code !== 'PLUGIN_DISPATCH_CANCELLED' ||
        record.error.retryable ||
        record.cancellation_reason === null ||
        isPreStartCancellation !== (record.cancellation_reason === 'requested_before_start')
      ) {
        issue('cancellation_reason')
      }
    } else if (record.cancellation_reason !== null) {
      issue('cancellation_reason')
    }
    if (
      !['failed', 'timed_out', 'crashed'].includes(record.state) &&
      record.retry_scheduled_at !== null
    ) {
      issue('retry_scheduled_at')
    }
  })

export const DispatchTransitionSchema = z
  .object({ from: DispatchStateSchema, to: DispatchStateSchema })
  .strict()
export const AttemptTransitionSchema = z
  .object({ from: AttemptStateSchema, to: AttemptStateSchema })
  .strict()

export const ALLOWED_DISPATCH_TRANSITIONS: ReadonlyArray<
  readonly [z.infer<typeof DispatchStateSchema>, z.infer<typeof DispatchStateSchema>]
> = [
  ['queued', 'claimed'],
  ['claimed', 'running'],
  ['claimed', 'queued'],
  ['running', 'succeeded'],
  ['running', 'failed'],
  ['running', 'timed_out'],
  ['running', 'cancelled'],
  ['failed', 'queued'],
  ['timed_out', 'queued'],
  ['failed', 'dead_letter'],
  ['timed_out', 'dead_letter'],
]

export const ALLOWED_ATTEMPT_TRANSITIONS: ReadonlyArray<
  readonly [z.infer<typeof AttemptStateSchema>, z.infer<typeof AttemptStateSchema>]
> = [
  ['claimed', 'running'],
  ['claimed', 'cancelled'],
  ['running', 'succeeded'],
  ['running', 'failed'],
  ['running', 'timed_out'],
  ['running', 'crashed'],
  ['running', 'cancelled'],
]

export const isAllowedDispatchTransition = (
  from: z.infer<typeof DispatchStateSchema>,
  to: z.infer<typeof DispatchStateSchema>
): boolean =>
  ALLOWED_DISPATCH_TRANSITIONS.some(([current, next]) => current === from && next === to)

export const isAllowedAttemptTransition = (
  from: z.infer<typeof AttemptStateSchema>,
  to: z.infer<typeof AttemptStateSchema>
): boolean => ALLOWED_ATTEMPT_TRANSITIONS.some(([current, next]) => current === from && next === to)

export const IdempotencyConflictSchema = z
  .object({
    code: z.literal('PLUGIN_IDEMPOTENCY_CONFLICT'),
    existing_dispatch_id: UuidSchema,
    request_hash: Sha256Schema,
    existing_hash: Sha256Schema,
  })
  .strict()
