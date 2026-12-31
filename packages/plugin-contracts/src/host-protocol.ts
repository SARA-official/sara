import { createHash, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import {
  Base64SignatureSchema,
  Ed25519PublicKeyBase64Schema,
  JsonValueSchema,
  MAX_HOST_EVENT_BATCH_BYTES,
  MAX_INLINE_PAYLOAD_BYTES,
  SemverSchema,
  Sha256Schema,
  TimestampSchema,
  UuidSchema,
  addSerializedJsonLimitIssue,
  serializedJsonBytes,
  type JsonValue,
} from './common'
import { canonicalizeJson, sha256CanonicalJson } from './canonical-json'

const ProjectKeySchema = z
  .string()
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/)
  .max(100)
const EventIdSchema = z.string().min(16).max(200)
const HostProtocolErrorCodeSchema = z.enum([
  'VALIDATION_ERROR',
  'DUPLICATE_EVENT',
  'SEQUENCE_GAP',
  'HOST_REVOKED',
  'PROTOCOL_UNSUPPORTED',
  'PAYLOAD_LIMIT_EXCEEDED',
])

const HOST_REQUEST_PATHS = {
  heartbeat: '/bridge/v1/heartbeat',
  event_batch: '/bridge/v1/events',
  command_result: '/bridge/v1/commands/result',
  reconciliation_request: '/bridge/v1/reconcile',
} as const

export const HostAuthSchema = z
  .object({
    protocol_version: z.literal(1),
    host_id: UuidSchema,
    method: z.literal('POST'),
    path: z.enum(Object.values(HOST_REQUEST_PATHS)),
    timestamp_unix_ms: z.number().int().nonnegative(),
    nonce: z.string().min(16).max(300),
    body_sha256: Sha256Schema,
    signature_algorithm: z.literal('ed25519'),
    key_id: z.string().min(1).max(200),
    signature: Base64SignatureSchema,
  })
  .strict()
export type HostAuth = z.infer<typeof HostAuthSchema>

export const buildHostRequestSigningPayload = (auth: Omit<HostAuth, 'signature'>): string =>
  [
    'DEVCTRL1',
    auth.method,
    auth.path,
    String(auth.timestamp_unix_ms),
    auth.nonce,
    auth.body_sha256,
    auth.host_id,
  ].join('\n')

export const HostEnrollmentRequestSchema = z
  .object({
    message_type: z.literal('enrollment_request'),
    protocol_version: z.literal(1),
    enrollment_token: z.string().min(32).max(500),
    public_key_ed25519: Ed25519PublicKeyBase64Schema,
    host: z
      .object({
        stable_key: z.string().min(8).max(200),
        name: z.string().min(1).max(200),
        hostname: z.string().min(1).max(253),
        operating_system: z.string().min(1).max(120),
        architecture: z.string().min(1).max(80),
        bridge_version: SemverSchema,
        build_sha256: Sha256Schema,
      })
      .strict(),
  })
  .strict()

export const HostEnrollmentResponseSchema = z
  .object({
    message_type: z.literal('enrollment_response'),
    protocol_version: z.literal(1),
    host_id: UuidSchema,
    producer_id: z.string().min(1).max(200),
    command_key: z
      .object({
        algorithm: z.literal('ed25519'),
        key_id: z.string().min(1).max(200),
        public_key_base64: Ed25519PublicKeyBase64Schema,
      })
      .strict(),
    enrolled_at: TimestampSchema,
    enrollment_token_consumed: z.literal(true),
  })
  .strict()

export const HostHeartbeatSchema = z
  .object({
    message_type: z.literal('heartbeat'),
    auth: HostAuthSchema,
    host_id: UuidSchema,
    sent_at: TimestampSchema,
    status: z.enum(['ready', 'busy', 'degraded']),
    bridge_version: SemverSchema,
    build_sha256: Sha256Schema,
    uptime_seconds: z.number().int().nonnegative(),
    active_projects: z.number().int().nonnegative().max(10_000),
    active_sessions: z.number().int().nonnegative().max(100_000),
    spool_depth: z.number().int().nonnegative().max(1_000_000),
    last_inventory_at: TimestampSchema.nullable(),
    clock_offset_ms: z.number().int().min(-300_000).max(300_000),
    error_summary: z.string().max(1000).nullable(),
  })
  .strict()
  .superRefine((heartbeat, ctx) => {
    if (heartbeat.host_id !== heartbeat.auth.host_id) {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_HOST_MISMATCH', path: ['host_id'] })
    }
    if (heartbeat.auth.path !== HOST_REQUEST_PATHS.heartbeat) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
        path: ['auth', 'path'],
      })
    }
    if (Math.abs(Date.parse(heartbeat.sent_at) - heartbeat.auth.timestamp_unix_ms) > 60_000) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
        path: ['sent_at'],
      })
    }
    if (
      heartbeat.last_inventory_at &&
      Date.parse(heartbeat.last_inventory_at) > Date.parse(heartbeat.sent_at)
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
        path: ['last_inventory_at'],
      })
    }
  })

export const HostEventSchema = z
  .object({
    schema_version: z.literal(1),
    event_id: EventIdSchema,
    event_type: z
      .string()
      .regex(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*\.v[1-9][0-9]*$/)
      .max(200),
    occurred_at: TimestampSchema,
    producer: z
      .object({
        host_id: UuidSchema,
        producer_id: z.string().min(1).max(200),
        sequence: z.number().int().positive(),
        bridge_version: SemverSchema,
      })
      .strict(),
    project_key: ProjectKeySchema,
    correlation_id: z.string().min(1).max(200),
    causation_id: z.string().max(200).nullable().optional(),
    data: z.record(z.string(), JsonValueSchema),
  })
  .strict()
  .superRefine((event, ctx) => {
    addSerializedJsonLimitIssue(
      event,
      MAX_INLINE_PAYLOAD_BYTES,
      ctx,
      'PLUGIN_PAYLOAD_LIMIT_EXCEEDED'
    )
  })
export type HostEvent = z.infer<typeof HostEventSchema>

export const sha256HostEventV1 = (event: HostEvent): string =>
  createHash('sha256')
    .update(canonicalizeJson(HostEventSchema.parse(event) as JsonValue), 'utf8')
    .digest('hex')

export const HostEventBatchSchema = z
  .object({
    message_type: z.literal('event_batch'),
    batch_id: UuidSchema,
    auth: HostAuthSchema,
    host_id: UuidSchema,
    sent_at: TimestampSchema,
    events: z.array(HostEventSchema).min(1).max(100),
  })
  .strict()
  .superRefine((batch, ctx) => {
    if (
      batch.host_id !== batch.auth.host_id ||
      batch.events.some((event) => event.producer.host_id !== batch.auth.host_id)
    ) {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_HOST_MISMATCH', path: ['events'] })
    }
    if (batch.auth.path !== HOST_REQUEST_PATHS.event_batch) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
        path: ['auth', 'path'],
      })
    }
    const ids = batch.events.map(({ event_id }) => event_id)
    const sequences = batch.events.map(({ producer }) => producer.sequence)
    if (new Set(ids).size !== ids.length || new Set(sequences).size !== sequences.length) {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_SEQUENCE_INVALID', path: ['events'] })
    }
    if (sequences.some((sequence, index) => index > 0 && sequence <= sequences[index - 1]!)) {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_SEQUENCE_INVALID', path: ['events'] })
    }
    if (serializedJsonBytes(batch) > MAX_HOST_EVENT_BATCH_BYTES) {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_PAYLOAD_LIMIT_EXCEEDED' })
    }
  })

export const HostBatchAckSchema = z
  .object({
    message_type: z.literal('event_batch_ack'),
    batch_id: UuidSchema,
    host_id: UuidSchema,
    accepted: z.array(EventIdSchema).max(100),
    duplicates: z.array(EventIdSchema).max(100),
    rejected: z
      .array(
        z
          .object({
            event_id: EventIdSchema,
            code: HostProtocolErrorCodeSchema,
            retryable: z.boolean(),
          })
          .strict()
      )
      .max(100),
    highest_contiguous_sequence: z.number().int().nonnegative(),
    missing_sequences: z.array(z.number().int().positive()).max(1000),
    received_at: TimestampSchema,
    signed_body_sha256: Sha256Schema,
    signature_algorithm: z.literal('ed25519'),
    key_id: z.string().min(1).max(200),
    signature: Base64SignatureSchema,
  })
  .strict()
  .superRefine((ack, ctx) => {
    const ids = [
      ...ack.accepted,
      ...ack.duplicates,
      ...ack.rejected.map(({ event_id }) => event_id),
    ]
    if (
      new Set(ids).size !== ids.length ||
      new Set(ack.missing_sequences).size !== ack.missing_sequences.length
    ) {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_SEQUENCE_INVALID' })
    }
    if (ack.missing_sequences.some((sequence) => sequence <= ack.highest_contiguous_sequence)) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_SEQUENCE_INVALID',
        path: ['missing_sequences'],
      })
    }
    if (sha256CanonicalJson(getHostServerResponseSignedBody(ack)) !== ack.signed_body_sha256) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
        path: ['signed_body_sha256'],
      })
    }
  })

export const HostReconciliationRequestSchema = z
  .object({
    message_type: z.literal('reconciliation_request'),
    auth: HostAuthSchema,
    reconciliation_id: UuidSchema,
    host_id: UuidSchema,
    requested_at: TimestampSchema,
    last_acknowledged_sequence: z.number().int().nonnegative(),
    next_local_sequence: z.number().int().positive(),
    pending_event_ids: z.array(EventIdSchema).max(1000),
    last_completed_command_id: UuidSchema.nullable(),
  })
  .strict()
  .superRefine((request, ctx) => {
    if (request.host_id !== request.auth.host_id) {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_HOST_MISMATCH', path: ['host_id'] })
    }
    if (request.auth.path !== HOST_REQUEST_PATHS.reconciliation_request) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
        path: ['auth', 'path'],
      })
    }
    if (request.next_local_sequence <= request.last_acknowledged_sequence) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_SEQUENCE_INVALID',
        path: ['next_local_sequence'],
      })
    }
    if (new Set(request.pending_event_ids).size !== request.pending_event_ids.length) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_SEQUENCE_INVALID',
        path: ['pending_event_ids'],
      })
    }
  })

export const HostReconciliationResponseSchema = z
  .object({
    message_type: z.literal('reconciliation_response'),
    reconciliation_id: UuidSchema,
    host_id: UuidSchema,
    reconciled_at: TimestampSchema,
    authoritative_highest_contiguous_sequence: z.number().int().nonnegative(),
    resend_sequences: z.array(z.number().int().positive()).max(1000),
    stale_event_ids: z.array(EventIdSchema).max(1000),
    provenance: z
      .object({
        reconciler_instance_id: UuidSchema,
        event_ledger_head_sha256: Sha256Schema,
        command_ledger_head_sha256: Sha256Schema,
      })
      .strict(),
    signed_body_sha256: Sha256Schema,
    signature_algorithm: z.literal('ed25519'),
    key_id: z.string().min(1).max(200),
    signature: Base64SignatureSchema,
  })
  .strict()
  .superRefine((response, ctx) => {
    if (
      new Set(response.resend_sequences).size !== response.resend_sequences.length ||
      new Set(response.stale_event_ids).size !== response.stale_event_ids.length
    ) {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_SEQUENCE_INVALID' })
    }
    if (
      response.resend_sequences.some(
        (sequence) => sequence <= response.authoritative_highest_contiguous_sequence
      )
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_SEQUENCE_INVALID',
        path: ['resend_sequences'],
      })
    }
    if (
      sha256CanonicalJson(getHostServerResponseSignedBody(response)) !== response.signed_body_sha256
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
        path: ['signed_body_sha256'],
      })
    }
  })

const CommandBase = {
  message_type: z.literal('command'),
  schema_version: z.literal(1),
  command_id: UuidSchema,
  issued_at: TimestampSchema,
  expires_at: TimestampSchema,
  host_id: UuidSchema,
  project_key: ProjectKeySchema,
  authority: z.enum(['operator', 'decider', 'admin', 'system']),
  idempotency_key: z.string().min(1).max(300),
  payload_sha256: Sha256Schema,
  signed_body_sha256: Sha256Schema,
  signature_algorithm: z.literal('ed25519'),
  key_id: z.string().min(1).max(200),
  signature: Base64SignatureSchema,
}

const SessionKeySchema = z.string().min(1).max(300)

const projectCommand = <T extends z.ZodType>(commandType: string, payload: T) =>
  z
    .object({
      ...CommandBase,
      command_type: z.literal(commandType),
      session_key: z.null(),
      payload,
    })
    .strict()

const sessionCommand = <T extends z.ZodType>(commandType: string, payload: T) =>
  z
    .object({
      ...CommandBase,
      command_type: z.literal(commandType),
      session_key: SessionKeySchema,
      payload,
    })
    .strict()

const SessionReasonPayloadSchema = z
  .object({ reason: z.string().min(1).max(500), grace_ms: z.number().int().min(0).max(30_000) })
  .strict()

export const HostCommandEnvelopeSchema = z
  .discriminatedUnion('command_type', [
    projectCommand(
      'inventory.refresh',
      z
        .object({
          scope: z.enum(['all', 'project', 'workspace']),
          project_key: ProjectKeySchema.optional(),
        })
        .strict()
        .superRefine((payload, ctx) => {
          if ((payload.scope === 'project') !== (payload.project_key !== undefined)) {
            ctx.addIssue({
              code: 'custom',
              message: 'PLUGIN_VALIDATION_FAILED',
              path: ['project_key'],
            })
          }
        })
    ),
    projectCommand(
      'adapter.probe',
      z.object({ engine: z.enum(['claude_code', 'codex', 'custom']) }).strict()
    ),
    projectCommand(
      'session.start',
      z
        .object({
          engine: z.enum(['claude_code', 'codex']),
          workspace_key: z.string().min(1).max(200),
          worktree_key: z.string().min(1).max(200),
          objective: z.string().min(1).max(20_000),
          mode: z.enum(['headless', 'interactive']),
          profile_key: z
            .string()
            .regex(/^[a-z][a-z0-9_-]*$/)
            .max(200),
          claims: z.array(z.string().min(1).max(300)).max(100),
        })
        .strict()
    ),
    sessionCommand(
      'session.message',
      z
        .object({
          message_type: z.enum([
            'instruction',
            'decision',
            'clarification',
            'status_request',
            'handoff_request',
          ]),
          body: z.string().min(1).max(100_000),
          structured_payload: z.record(z.string(), JsonValueSchema),
          requires_ack: z.boolean(),
        })
        .strict()
    ),
    sessionCommand('session.pause', SessionReasonPayloadSchema),
    sessionCommand('session.resume', SessionReasonPayloadSchema),
    sessionCommand('session.stop', SessionReasonPayloadSchema),
    sessionCommand('session.snapshot', z.object({ reason: z.string().min(1).max(500) }).strict()),
    projectCommand(
      'artifact.collect',
      z
        .object({
          artifact_type: z.enum(['handoff', 'test_report', 'diff_stat', 'log_excerpt']),
          canonical_root: z.enum(['project_workspace', 'project_worktree', 'bridge_runtime']),
          limits: z.object({ max_bytes: z.number().int().min(1).max(262_144) }).strict(),
          redaction_profile: z.literal('default'),
        })
        .strict()
    ),
    sessionCommand(
      'handoff.request',
      z
        .object({
          format: z.enum(['markdown', 'json']),
          max_bytes: z.number().int().min(1).max(262_144),
        })
        .strict()
    ),
  ])
  .superRefine((value, ctx) => {
    const issuedAt = Date.parse(value.issued_at)
    const expiresAt = Date.parse(value.expires_at)
    if (issuedAt >= expiresAt || expiresAt - issuedAt > 5 * 60_000) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
        path: ['expires_at'],
      })
    }
    addSerializedJsonLimitIssue(
      value.payload,
      MAX_INLINE_PAYLOAD_BYTES,
      ctx,
      'PLUGIN_PAYLOAD_LIMIT_EXCEEDED'
    )
  })
export type HostCommandEnvelope = z.infer<typeof HostCommandEnvelopeSchema>

const CommandResultBase = {
  message_type: z.literal('command_result'),
  auth: HostAuthSchema,
  host_id: UuidSchema,
  command_id: UuidSchema,
  command_payload_sha256: Sha256Schema,
  idempotency_key: z.string().min(1).max(300),
  received_at: TimestampSchema,
  updated_at: TimestampSchema,
}

const CommandInProgressResultSchema = z
  .object({
    ...CommandResultBase,
    status: z.enum(['accepted', 'running']),
    progress: z.number().min(0).max(1).nullable(),
  })
  .strict()
const CommandSucceededResultSchema = z
  .object({
    ...CommandResultBase,
    status: z.literal('succeeded'),
    result: z.record(z.string(), JsonValueSchema),
    result_sha256: Sha256Schema,
    completed_at: TimestampSchema,
  })
  .strict()
  .superRefine((result, ctx) => {
    if (sha256CanonicalJson(result.result) !== result.result_sha256) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
        path: ['result_sha256'],
      })
    }
  })
const CommandFailedResultSchema = z
  .object({
    ...CommandResultBase,
    status: z.enum(['failed', 'rejected', 'expired']),
    error: z
      .object({
        code: z.string().min(1).max(200),
        message: z.string().min(1).max(1000),
        retryable: z.boolean(),
      })
      .strict(),
    completed_at: TimestampSchema,
  })
  .strict()

export const HostCommandResultSchema = z
  .discriminatedUnion('status', [
    CommandInProgressResultSchema,
    CommandSucceededResultSchema,
    CommandFailedResultSchema,
  ])
  .superRefine((result, ctx) => {
    if (result.host_id !== result.auth.host_id) {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_HOST_MISMATCH', path: ['host_id'] })
    }
    if (result.auth.path !== HOST_REQUEST_PATHS.command_result) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
        path: ['auth', 'path'],
      })
    }
    if (Date.parse(result.received_at) > Date.parse(result.updated_at)) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
        path: ['updated_at'],
      })
    }
    if (
      'completed_at' in result &&
      Date.parse(result.updated_at) > Date.parse(result.completed_at)
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
        path: ['completed_at'],
      })
    }
  })

export const HostProtocolMessageSchema = z.union([
  HostEnrollmentRequestSchema,
  HostEnrollmentResponseSchema,
  HostHeartbeatSchema,
  HostEventBatchSchema,
  HostBatchAckSchema,
  HostReconciliationRequestSchema,
  HostReconciliationResponseSchema,
  HostCommandEnvelopeSchema,
  HostCommandResultSchema,
])

const withoutAuth = (value: Record<string, unknown>): JsonValue => {
  const body = { ...value }
  delete body.auth
  return body as JsonValue
}

const hashesEqual = (left: string, right: string): boolean => {
  const leftBytes = Buffer.from(left, 'hex')
  const rightBytes = Buffer.from(right, 'hex')
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes)
}

type HostServerSignedResponse =
  | z.infer<typeof HostBatchAckSchema>
  | z.infer<typeof HostReconciliationResponseSchema>

export const getHostServerResponseSignedBody = (response: HostServerSignedResponse): JsonValue => {
  const signed = { ...response }
  delete (signed as Partial<HostServerSignedResponse>).signature
  delete (signed as Partial<HostServerSignedResponse>).signed_body_sha256
  return signed as JsonValue
}

export const validateHostServerResponseHash = (
  response: unknown
):
  | { success: true; canonicalSignedBody: string }
  | { success: false; code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID' } => {
  const parsed = z.union([HostBatchAckSchema, HostReconciliationResponseSchema]).safeParse(response)
  if (!parsed.success) return { success: false, code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID' }
  const signedBody = getHostServerResponseSignedBody(parsed.data)
  if (!hashesEqual(sha256CanonicalJson(signedBody), parsed.data.signed_body_sha256)) {
    return { success: false, code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID' }
  }
  return { success: true, canonicalSignedBody: canonicalizeJson(signedBody) }
}

export const validateHostAuthenticatedMessageIntegrity = (
  message: unknown,
  now = Date.now(),
  maximumClockSkewMs = 5 * 60_000
):
  | { success: true; signingPayload: string }
  | { success: false; code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID' } => {
  const parsed = z
    .union([
      HostHeartbeatSchema,
      HostEventBatchSchema,
      HostReconciliationRequestSchema,
      HostCommandResultSchema,
    ])
    .safeParse(message)
  if (!parsed.success) return { success: false, code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID' }
  if (Math.abs(now - parsed.data.auth.timestamp_unix_ms) > maximumClockSkewMs) {
    return { success: false, code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID' }
  }
  const bodyHash = sha256CanonicalJson(withoutAuth(parsed.data))
  if (!hashesEqual(bodyHash, parsed.data.auth.body_sha256)) {
    return { success: false, code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID' }
  }
  const authWithoutSignature = { ...parsed.data.auth }
  delete (authWithoutSignature as Partial<HostAuth>).signature
  return { success: true, signingPayload: buildHostRequestSigningPayload(authWithoutSignature) }
}

export const getHostCommandSignedBody = (commandValue: HostCommandEnvelope): JsonValue => {
  const signed = { ...commandValue }
  delete (signed as Partial<HostCommandEnvelope>).signature
  delete (signed as Partial<HostCommandEnvelope>).signed_body_sha256
  return signed as JsonValue
}

export const validateHostCommandHashes = (
  commandValue: unknown
):
  | { success: true; canonicalSignedBody: string }
  | { success: false; code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID' } => {
  const parsed = HostCommandEnvelopeSchema.safeParse(commandValue)
  if (!parsed.success) return { success: false, code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID' }
  const payloadHash = sha256CanonicalJson(parsed.data.payload)
  const signedBody = getHostCommandSignedBody(parsed.data)
  const signedBodyHash = sha256CanonicalJson(signedBody)
  if (
    !hashesEqual(payloadHash, parsed.data.payload_sha256) ||
    !hashesEqual(signedBodyHash, parsed.data.signed_body_sha256)
  ) {
    return { success: false, code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID' }
  }
  return { success: true, canonicalSignedBody: canonicalizeJson(signedBody) }
}

export const validateHostCommandForExecution = (
  commandValue: unknown,
  context: {
    readonly now: number
    readonly hostId: string
    readonly projectKey: string
    readonly sessionKey?: string | null
  }
):
  | { success: true; canonicalSignedBody: string }
  | {
      success: false
      code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID' | 'PLUGIN_HOST_MISMATCH'
    } => {
  const parsed = HostCommandEnvelopeSchema.safeParse(commandValue)
  if (!parsed.success) return { success: false, code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID' }
  if (parsed.data.host_id !== context.hostId)
    return { success: false, code: 'PLUGIN_HOST_MISMATCH' }
  if (
    parsed.data.project_key !== context.projectKey ||
    (parsed.data.session_key === null
      ? context.sessionKey !== undefined && context.sessionKey !== null
      : context.sessionKey === undefined ||
        context.sessionKey === null ||
        parsed.data.session_key !== context.sessionKey)
  ) {
    return { success: false, code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID' }
  }
  if (
    context.now < Date.parse(parsed.data.issued_at) ||
    context.now >= Date.parse(parsed.data.expires_at)
  ) {
    return { success: false, code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID' }
  }
  return validateHostCommandHashes(parsed.data)
}
