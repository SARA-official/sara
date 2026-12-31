import { createHash } from 'node:crypto'
import { z } from 'zod'
import { canonicalJson } from '../capabilities/CapabilityGraphContracts'

export const TOOL_BROKER_WRITE_PROPOSAL_SCHEMA = 'sara.toolbroker.write-proposal.v1' as const
export const TOOL_BROKER_WRITE_COMMAND_SCHEMA = 'sara.toolbroker.write-command.v1' as const
export const TOOL_BROKER_WRITE_POLICY_VERSION = 'sara.toolbroker.write-policy.v1' as const
export const TOOL_BROKER_WRITE_COMPENSATION_SCHEMA =
  'sara.toolbroker.write-compensation.v1' as const

export const TOOL_BROKER_WRITE_LIMITS = {
  originBytes: 32 * 1024,
  parametersBytes: 32 * 1024,
  preconditionsBytes: 16 * 1024,
  previewBytes: 24 * 1024,
  mechanicsBytes: 32 * 1024,
  resultBytes: 64 * 1024,
  maxDepth: 12,
  maxObjectKeys: 250,
  maxArrayItems: 250,
  minLifetimeSeconds: 60,
  defaultLifetimeSeconds: 5 * 60,
  maxLifetimeSeconds: 60 * 60,
} as const

export type ToolBrokerWriteRisk = 'mutation' | 'destructive' | 'external'
export type ToolBrokerWriteProposalStatus =
  | 'awaiting_confirmation'
  | 'confirmed'
  | 'executing'
  | 'succeeded'
  | 'failed'
  | 'ambiguous'
  | 'cancelled'
  | 'expired'
  | 'stale'
export type ToolBrokerWriteCommandStatus =
  | 'confirmed'
  | 'executing'
  | 'succeeded'
  | 'failed'
  | 'ambiguous'
  | 'cancelled'
  | 'expired'
  | 'stale'

export const toolBrokerWriteActorSchema = z
  .object({
    type: z.enum(['human', 'agent', 'system']),
    id: z.string().uuid(),
  })
  .strict()

const semanticTargetSchema = z
  .object({
    provider_key: z.string().trim().min(1).max(160),
    connection_id: z.string().uuid(),
    resource_key: z.string().trim().min(1).max(180),
    action_key: z.string().trim().min(1).max(180),
  })
  .strict()

const capabilityRefSchema = z
  .object({
    id: z.string().trim().min(1).max(220),
    version: z.string().trim().min(1).max(120),
    graph_snapshot_id: z.string().uuid(),
    graph_hash: z.string().trim().length(64),
  })
  .strict()

const writeOriginSchema = z
  .object({
    source: z.enum(['chat', 'agent', 'automation', 'ui']),
    requested_by_user_id: z.string().uuid().nullable(),
    active_hat_id: z.string().uuid(),
    agent_session_id: z.string().uuid().nullable().default(null),
    agent_session_run_id: z.string().uuid().nullable().default(null),
    thread_id: z.string().uuid().nullable().default(null),
    user_message_id: z.string().uuid().nullable().default(null),
    broker_run_id: z.string().uuid().nullable().default(null),
    tool_session_id: z.string().uuid().nullable().default(null),
    trace_id: z.string().uuid().nullable().default(null),
    intent_text: z.string().trim().min(1).max(4_000),
    selected_refs: z.array(z.string().trim().min(1).max(300)).max(50).default([]),
    evidence_refs: z.array(z.string().trim().min(1).max(300)).max(50).default([]),
  })
  .strict()

const previewSchema = z
  .object({
    summary: z.string().trim().min(1).max(2_000),
    changes: z
      .array(
        z
          .object({
            field: z.string().trim().min(1).max(180),
            before: z.unknown().optional(),
            after: z.unknown().optional(),
          })
          .strict()
      )
      .max(50)
      .default([]),
    warnings: z.array(z.string().trim().min(1).max(500)).max(20).default([]),
    affected_refs: z.array(z.string().trim().min(1).max(300)).max(50).default([]),
  })
  .strict()

export const toolBrokerWriteCompensationSchema = z
  .object({
    schema: z.literal(TOOL_BROKER_WRITE_COMPENSATION_SCHEMA),
    automatic_execution_allowed: z.literal(false),
    requires_new_confirmation: z.literal(true),
    ambiguous_outcome_requires_reconciliation: z.literal(true),
    strategy: z.enum(['delete_created_record', 'restore_previous_state', 'manual_reconciliation']),
    // Optional so historical compensation artifacts remain readable. New connector-bound
    // deal updates require both fields and match them to their captured remote preimage below.
    previous_values: z.object({ status: z.enum(['open', 'won', 'lost']) }).strict().optional(),
    remote_preimage_hash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if ((value.previous_values === undefined) !== (value.remote_preimage_hash === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['previous_values'],
        message: 'previous_values and remote_preimage_hash must be supplied together',
      })
    }
  })

const writePreconditionsSchema = z
  .object({
    expected_decision_id: z.string().uuid().nullable(),
    expected_write_authorization_revision: z.number().int().min(0),
    compensation: toolBrokerWriteCompensationSchema,
  })
  .passthrough()

export const toolBrokerSemanticWriteProposalInputSchema = z
  .object({
    tenant_id: z.string().uuid(),
    created_by: toolBrokerWriteActorSchema,
    origin: writeOriginSchema,
    capability: capabilityRefSchema,
    target: semanticTargetSchema,
    risk: z.enum(['mutation', 'destructive', 'external']),
    parameters: z.record(z.string(), z.unknown()),
    preconditions: writePreconditionsSchema,
    preview: previewSchema,
    idempotency_key: z.string().trim().min(8).max(200),
    expires_in_seconds: z
      .number()
      .int()
      .min(TOOL_BROKER_WRITE_LIMITS.minLifetimeSeconds)
      .max(TOOL_BROKER_WRITE_LIMITS.maxLifetimeSeconds)
      .default(TOOL_BROKER_WRITE_LIMITS.defaultLifetimeSeconds),
  })
  .strict()

const operationEffectAuthorizationSnapshotSchema = z.object({
  assessment_id: z.string().uuid(),
  operation_fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  authorization_revision: z.number().int().min(0),
}).strict()

export const toolBrokerUconnectorWriteMechanicsSchema = z
  .object({
    kind: z.literal('uconnector'),
    connection_id: z.string().uuid(),
    activation_id: z.string().uuid(),
    operation_binding_id: z.string().uuid(),
    operation_role: z.enum(['create', 'update', 'comment', 'delete']),
    credential_revision: z.number().int().min(0),
    write_authorization_revision: z.number().int().min(0),
    // Retained old proposals remain inspectable; dispatch requires a current effect snapshot.
    operation_effect: operationEffectAuthorizationSnapshotSchema.optional(),
    auth_config_fingerprint: z.string().trim().min(1).max(256).nullable(),
    activation_updated_at: z.string().datetime(),
    binding_updated_at: z.string().datetime(),
    target_record_id: z.string().uuid().nullable().default(null),
    target_record_payload_hash: z.string().trim().max(256).nullable().default(null),
    target_external_id: z.string().trim().max(500).nullable().default(null),
    provider_payload: z.record(z.string(), z.unknown()),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.operation_role !== 'create' && !value.target_external_id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['target_external_id'],
        message: 'An exact external target is required for this controlled write.',
      })
    }
  })

/**
 * A confirmed, compiler-bound generic update. This deliberately describes the one admitted
 * operation rather than a caller-provided HTTP request. The old uconnector mechanics above stay
 * byte-compatible for historical artifacts.
 */
export const toolBrokerConnectorBindingMechanicsSchema = z
  .object({
    kind: z.literal('connector_binding'),
    connection_id: z.string().uuid(),
    legacy_connection_id: z.string().uuid(),
    capability: z.object({ id: z.literal('crm.deal.update'), version: z.literal('1.0.0') }).strict(),
    definition: z.object({ id: z.string().uuid(), hash: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
    adapter: z
      .object({
        id: z.string().trim().min(1).max(220),
        version: z.string().trim().min(1).max(120),
        manifest_hash: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict(),
    operation_key: z.literal('deal.update'),
    external_target: z
      .object({
        resource_key: z.literal('deal'),
        external_id: z.string().trim().min(1).max(500).refine(
          (value) => value !== '.' && value !== '..' && !/[\\/?#\u0000-\u001f\u007f]/.test(value),
          'must be one exact external path segment'
        ),
      })
      .strict(),
    config_revision: z.number().int().positive(),
    credential_revision: z.number().int().positive(),
    auth_verified_revision: z.number().int().positive(),
    auth_config_fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    write_authorization_revision: z.number().int().min(0),
    parameters: z.object({ status: z.enum(['open', 'won', 'lost']) }).strict(),
    // Kept optional at the persistence parser boundary for pre-2074 stored artifacts. New
    // connector-binding proposals are required to provide it by assertResolvedWriteProposalInput.
    // `remote_hash` is SHA-256 over the exact full remote GET record; only the prior status is
    // persisted as a value, so provider content outside the status never enters the artifact.
    preimage: z
      .object({
        values: z.object({ status: z.enum(['open', 'won', 'lost']) }).strict(),
        remote_hash: z.string().regex(/^[a-f0-9]{64}$/),
        observed_at: z.string().datetime(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.auth_verified_revision !== value.credential_revision) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['auth_verified_revision'],
        message: 'must bind the exact credential revision',
      })
    }
  })

export const toolBrokerWriteMechanicsSchema = z.discriminatedUnion('kind', [
  toolBrokerUconnectorWriteMechanicsSchema,
  toolBrokerConnectorBindingMechanicsSchema,
])

export const toolBrokerResolvedWriteProposalInputSchema = z
  .object({
    semantic: toolBrokerSemanticWriteProposalInputSchema,
    mechanics: toolBrokerWriteMechanicsSchema,
  })
  .strict()

export type ToolBrokerWriteActor = z.infer<typeof toolBrokerWriteActorSchema>
export type ToolBrokerSemanticWriteProposalInput = z.infer<
  typeof toolBrokerSemanticWriteProposalInputSchema
>
export type ToolBrokerUconnectorWriteMechanics = z.infer<
  typeof toolBrokerUconnectorWriteMechanicsSchema
>
export type ToolBrokerConnectorBindingMechanics = z.infer<
  typeof toolBrokerConnectorBindingMechanicsSchema
>
export type ToolBrokerConnectorDealPreimage = NonNullable<
  ToolBrokerConnectorBindingMechanics['preimage']
>
export type ToolBrokerWriteMechanics = z.infer<typeof toolBrokerWriteMechanicsSchema>
export type ToolBrokerResolvedWriteProposalInput = z.infer<
  typeof toolBrokerResolvedWriteProposalInputSchema
>
export type ToolBrokerWriteCompensation = z.infer<typeof toolBrokerWriteCompensationSchema>

export interface ToolBrokerWritePolicySnapshot {
  version: typeof TOOL_BROKER_WRITE_POLICY_VERSION
  gate: 'proposal_required'
  explicit_human_confirmation_required: true
  reason: string
  hash: string
}

export interface ToolBrokerWriteProposalArtifact {
  schema: typeof TOOL_BROKER_WRITE_PROPOSAL_SCHEMA
  id: string
  tenant_id: string
  created_by: ToolBrokerWriteActor
  origin: ToolBrokerSemanticWriteProposalInput['origin']
  capability: ToolBrokerSemanticWriteProposalInput['capability']
  target: ToolBrokerSemanticWriteProposalInput['target']
  risk: ToolBrokerWriteRisk
  confirmation_policy: ToolBrokerWritePolicySnapshot
  status: ToolBrokerWriteProposalStatus
  parameters: Record<string, unknown>
  preconditions: Record<string, unknown>
  preview: z.infer<typeof previewSchema>
  idempotency_key: string
  proposal_hash: string
  expires_at: string
  confirmed_by: ToolBrokerWriteActor | null
  confirmed_at: string | null
  cancelled_by: ToolBrokerWriteActor | null
  cancelled_at: string | null
  created_at: string
  updated_at: string
}

export interface ToolBrokerWriteCommandArtifact {
  schema: typeof TOOL_BROKER_WRITE_COMMAND_SCHEMA
  id: string
  tenant_id: string
  proposal_id: string
  status: ToolBrokerWriteCommandStatus
  idempotency_key: string
  command_hash: string
  action_log_id: string | null
  trace_id: string | null
  result: Record<string, unknown> | null
  error: Record<string, unknown> | null
  provider_request_started_at: string | null
  completed_at: string | null
  created_at: string
  updated_at: string
}

export interface ToolBrokerGovernedWriteResult {
  outcome: 'succeeded' | 'failed' | 'ambiguous'
  external_ref: string | null
  safe_result: Record<string, unknown>
  safe_error: Record<string, unknown> | null
}

export function buildToolBrokerWriteCompensation(
  operationRole: ToolBrokerUconnectorWriteMechanics['operation_role'] | 'deal.update',
  previous?: { status: 'open' | 'won' | 'lost'; remote_hash: string }
): ToolBrokerWriteCompensation {
  return {
    schema: TOOL_BROKER_WRITE_COMPENSATION_SCHEMA,
    automatic_execution_allowed: false,
    requires_new_confirmation: true,
    ambiguous_outcome_requires_reconciliation: true,
    strategy:
      operationRole === 'create'
        ? 'delete_created_record'
        : operationRole === 'update' || operationRole === 'deal.update'
          ? 'restore_previous_state'
          : 'manual_reconciliation',
    ...(previous
      ? {
          previous_values: { status: previous.status },
          remote_preimage_hash: previous.remote_hash,
        }
      : {}),
  }
}

const FORBIDDEN_SEMANTIC_KEYS = new Set([
  'authorization',
  'headers',
  'http_headers',
  'http_method',
  'operation_path',
  'api_key',
  'apikey',
  'access_token',
  'refresh_token',
  'password',
  'secret',
  'credential',
  'credentials',
])

function normalizedKey(key: string): string {
  return key.trim().toLowerCase().replaceAll('-', '_')
}

function assertJsonValue(
  value: unknown,
  input: { path: string; depth: number; rejectMechanics: boolean }
): void {
  if (input.depth > TOOL_BROKER_WRITE_LIMITS.maxDepth) {
    throw new Error(`${input.path} exceeds the maximum JSON depth.`)
  }
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return
  }
  if (Array.isArray(value)) {
    if (value.length > TOOL_BROKER_WRITE_LIMITS.maxArrayItems) {
      throw new Error(`${input.path} exceeds the maximum array length.`)
    }
    value.forEach((entry, index) =>
      assertJsonValue(entry, {
        path: `${input.path}[${index}]`,
        depth: input.depth + 1,
        rejectMechanics: input.rejectMechanics,
      })
    )
    return
  }
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error(`${input.path} must contain JSON-compatible values only.`)
  }
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length > TOOL_BROKER_WRITE_LIMITS.maxObjectKeys) {
    throw new Error(`${input.path} exceeds the maximum object key count.`)
  }
  for (const [key, nested] of entries) {
    if (input.rejectMechanics && FORBIDDEN_SEMANTIC_KEYS.has(normalizedKey(key))) {
      throw new Error(`${input.path}.${key} contains provider mechanics or credential material.`)
    }
    assertJsonValue(nested, {
      path: `${input.path}.${key}`,
      depth: input.depth + 1,
      rejectMechanics: input.rejectMechanics,
    })
  }
}

export function assertBoundedWriteJson(input: {
  value: unknown
  field: string
  maxBytes: number
  rejectMechanics?: boolean
}): void {
  assertJsonValue(input.value, {
    path: input.field,
    depth: 0,
    rejectMechanics: input.rejectMechanics === true,
  })
  const bytes = Buffer.byteLength(canonicalJson(input.value), 'utf8')
  if (bytes > input.maxBytes) {
    throw new Error(`${input.field} exceeds the ${input.maxBytes}-byte persistence budget.`)
  }
}

export function hashToolBrokerWriteValue(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

export function assertResolvedWriteProposalInput(
  value: unknown
): ToolBrokerResolvedWriteProposalInput {
  const input = toolBrokerResolvedWriteProposalInputSchema.parse(value)
  const mechanics = input.mechanics
  const targetConnectionId = mechanics.connection_id
  if (input.semantic.target.connection_id !== targetConnectionId) {
    throw new Error('Semantic target and resolved mechanics reference different connections.')
  }
  if (mechanics.kind === 'connector_binding') {
    if (!mechanics.preimage) {
      throw new Error('A connector-bound Deal proposal requires a captured remote preimage.')
    }
    const knownFields = input.semantic.parameters.known_fields
    const targetRef = input.semantic.parameters.target_ref
    const preimage = mechanics.preimage
    const compensation = input.semantic.preconditions.compensation
    const statusChange = input.semantic.preview.changes.find((change) => change.field === 'status')
    if (
      input.semantic.capability.id !== mechanics.capability.id ||
      input.semantic.capability.version !== mechanics.capability.version ||
      !['deal', 'deals'].includes(input.semantic.target.resource_key) ||
      input.semantic.target.action_key !== mechanics.operation_key ||
      input.semantic.risk !== 'external' ||
      input.semantic.parameters.operation_role !== 'update' ||
      !knownFields ||
      typeof knownFields !== 'object' ||
      Array.isArray(knownFields) ||
      Object.keys(knownFields).length !== 1 ||
      (knownFields as Record<string, unknown>).status !== mechanics.parameters.status ||
      targetRef !== mechanics.external_target.external_id ||
      input.semantic.preconditions.target_ref !== targetRef ||
      input.semantic.preconditions.expected_write_authorization_revision !==
        mechanics.write_authorization_revision ||
      !preimage ||
      input.semantic.preview.changes.length !== 1 ||
      !statusChange ||
      statusChange.before !== preimage.values.status ||
      statusChange.after !== mechanics.parameters.status ||
      compensation.strategy !== 'restore_previous_state' ||
      compensation.previous_values?.status !== preimage.values.status ||
      compensation.remote_preimage_hash !== preimage.remote_hash
    ) {
      throw new Error('Semantic target and connector binding mechanics do not match exactly.')
    }
  }
  assertBoundedWriteJson({
    value: input.semantic.origin,
    field: 'origin',
    maxBytes: TOOL_BROKER_WRITE_LIMITS.originBytes,
  })
  assertBoundedWriteJson({
    value: input.semantic.parameters,
    field: 'parameters',
    maxBytes: TOOL_BROKER_WRITE_LIMITS.parametersBytes,
    rejectMechanics: true,
  })
  assertBoundedWriteJson({
    value: input.semantic.preconditions,
    field: 'preconditions',
    maxBytes: TOOL_BROKER_WRITE_LIMITS.preconditionsBytes,
    rejectMechanics: true,
  })
  assertBoundedWriteJson({
    value: input.semantic.preview,
    field: 'preview',
    maxBytes: TOOL_BROKER_WRITE_LIMITS.previewBytes,
    rejectMechanics: true,
  })
  assertBoundedWriteJson({
    value: input.mechanics,
    field: 'mechanics',
    maxBytes: TOOL_BROKER_WRITE_LIMITS.mechanicsBytes,
  })
  return input
}

export function toPublicWriteProposal(
  artifact: ToolBrokerWriteProposalArtifact
): ToolBrokerWriteProposalArtifact {
  return artifact
}
