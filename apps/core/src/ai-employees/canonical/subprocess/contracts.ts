import { z } from 'zod'
import { subprocessExpectedOutputSchemaJsonSchema } from './boundedJson'

export const SUBPROCESS_CONTRACT_VERSION = 'agent_subprocess.v1' as const
export const SUBPROCESS_SPAWN_INTENT = 'agent_coordination.subprocess.spawn' as const
export const SUBPROCESS_SPAWN_ACTION = 'subprocess.spawn' as const
export const SUBPROCESS_CANCEL_INTENT = 'agent_coordination.subprocess.cancel' as const
export const SUBPROCESS_CANCEL_ACTION = 'subprocess.cancel' as const

const idSchema = z.string().uuid()
const keySchema = z.string().trim().min(1).max(256)
const nameSchema = z.string().trim().min(1).max(160)

export const subprocessExplicitRefSchema = z
  .object({
    ref_type: nameSchema,
    ref_id: z.string().trim().min(1).max(512),
    version_ref: z.string().trim().min(1).max(256).optional(),
  })
  .strict()

export type SubprocessExplicitRef = z.infer<typeof subprocessExplicitRefSchema>

export const subprocessBudgetSchema = z
  .object({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
    tool_calls: z.number().int().nonnegative(),
    cost_micros: z.number().int().nonnegative(),
  })
  .strict()

export type SubprocessBudget = z.infer<typeof subprocessBudgetSchema>

export const EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID = 'workspace.evidence-research' as const
export const EVIDENCE_RESEARCH_CHILD_CAPABILITY_VERSION = '2.0.0' as const
export const EVIDENCE_RESEARCH_CHILD_SELECTOR_REF = {
  ref_type: 'capability',
  ref_id: EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID,
  version_ref: EVIDENCE_RESEARCH_CHILD_CAPABILITY_VERSION,
} as const
export const EVIDENCE_RESEARCH_CHILD_SOURCE_TURN_REF_TYPE = 'source_chat_turn' as const
export const EVIDENCE_RESEARCH_CHILD_CAPABILITY_GRAPH_REF_TYPE =
  'capability_graph_snapshot' as const

/**
 * Private, server-derived identity passed from an explicitly opted-in Chat subprocess into the
 * existing Evidence Research Broker/WorkPlanner DAG. None of these fields is model-selected; the
 * values are reconstructed from the fenced dispatch, its parent Chat turn and the current run.
 */
export const evidenceResearchChildBindingSchema = z
  .object({
    schema: z.literal('sara.evidence-research.child-binding.v1'),
    tenant_id: idSchema,
    agent_id: idSchema,
    dispatch_id: idSchema,
    child_session_id: idSchema,
    child_run_id: idSchema,
    parent_session_id: idSchema,
    parent_run_id: idSchema,
    source_chat_turn_id: idSchema,
    requested_by_user_id: idSchema,
    capability_graph_snapshot_id: idSchema,
    capability_id: z.literal(EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID),
    capability_version: z.literal(EVIDENCE_RESEARCH_CHILD_CAPABILITY_VERSION),
    data_scopes: z.array(nameSchema).max(256),
    budget_reserved: subprocessBudgetSchema,
    deadline_at: z.string().datetime(),
  })
  .strict()

export type EvidenceResearchChildBinding = z.infer<typeof evidenceResearchChildBindingSchema>

export const subprocessAuthoritySchema = z
  .object({
    allowed_tools: z.array(nameSchema).max(256),
    denied_tools: z.array(nameSchema).max(256),
    data_scopes: z.array(nameSchema).max(256),
    write_scopes: z.array(nameSchema).max(256).default([]),
  })
  .strict()

export type SubprocessAuthority = z.infer<typeof subprocessAuthoritySchema>

/** Authority subset a parent may safely offer as a correction for an overbroad child request. */
export interface SubprocessPermittedAuthority {
  allowed_tools: string[]
  data_scopes: string[]
  write_scopes: string[]
}

/**
 * Model-selected portion of a subprocess dispatch. Identity, lineage, policy, correlation, and
 * idempotency are deliberately absent: the canonical governed authority injects them from the
 * current fenced step. A model cannot nominate a different principal or reporting target.
 */
export const spawnSubprocessRequestSchema = z
  .object({
    objective: z.string().trim().min(1).max(8_000),
    expected_output_schema_json: subprocessExpectedOutputSchemaJsonSchema
      .default({ type: 'object' })
      .describe(
        'JSON Schema describing the child result shape. Omit this field to use the default {"type":"object"}; provide a narrower schema with required fields and types when the parent needs specific result fields.'
      ),
    context_refs: z.array(subprocessExplicitRefSchema).max(256).default([]),
    evidence_refs: z.array(subprocessExplicitRefSchema).max(256).default([]),
    allowed_tools: z.array(nameSchema).max(256),
    denied_tools: z.array(nameSchema).max(256).default([]),
    data_scopes: z.array(nameSchema).max(256).default([]),
    write_scopes: z.array(nameSchema).max(256).default([]),
    budget_requested: subprocessBudgetSchema,
    deadline_at: z.string().datetime(),
  })
  .strict()
  .superRefine((request, context) => {
    request.context_refs.forEach((ref, index) => {
      if (
        ref.ref_type === EVIDENCE_RESEARCH_CHILD_SOURCE_TURN_REF_TYPE ||
        ref.ref_type === EVIDENCE_RESEARCH_CHILD_CAPABILITY_GRAPH_REF_TYPE
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['context_refs', index],
          message: 'Evidence Research source-turn and capability-graph refs are server-owned.',
        })
      }
    })
  })

export type SpawnSubprocessRequest = z.infer<typeof spawnSubprocessRequestSchema>

export const subprocessLineageSchema = z
  .object({
    root_session_id: idSchema,
    parent_session_id: idSchema,
    parent_run_id: idSchema,
    parent_step_id: idSchema,
    parent_tool_call_id: z.string().trim().min(1).max(256),
    dispatch_id: idSchema,
    subprocess_id: idSchema,
    child_session_id: idSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.dispatch_id !== value.subprocess_id) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['subprocess_id'],
        message: 'subprocess_id must equal dispatch_id for the v1 dispatch contract',
      })
    }
    if (value.child_session_id === value.parent_session_id) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['child_session_id'],
        message: 'child_session_id must identify an isolated child session',
      })
    }
  })

export type SubprocessLineage = z.infer<typeof subprocessLineageSchema>

export const subprocessDelegationEnvelopeSchema = z
  .object({
    schema_version: z.literal(SUBPROCESS_CONTRACT_VERSION),
    tenant_id: idSchema,
    owner_employee_id: idSchema,
    principal: z
      .object({
        principal_type: z.literal('agent'),
        principal_id: idSchema,
      })
      .strict(),
    reporting_target: z
      .object({
        target_type: z.literal('owner_parent_session'),
        session_id: idSchema,
      })
      .strict(),
    lineage: subprocessLineageSchema,
    objective: z.string().trim().min(1).max(8_000),
    expected_output_schema_json: subprocessExpectedOutputSchemaJsonSchema,
    context_refs: z.array(subprocessExplicitRefSchema).max(256),
    evidence_refs: z.array(subprocessExplicitRefSchema).max(256),
    authority: subprocessAuthoritySchema,
    budget_reserved: subprocessBudgetSchema,
    policy_snapshot_ref: z.string().trim().min(1).max(512),
    idempotency_key: keySchema,
    correlation_id: keySchema,
    deadline_at: z.string().datetime(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.principal.principal_id !== value.owner_employee_id) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['principal', 'principal_id'],
        message: 'a subprocess must retain the owning employee principal',
      })
    }
    if (value.reporting_target.session_id !== value.lineage.parent_session_id) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['reporting_target', 'session_id'],
        message: 'a subprocess may report only to its owner parent session',
      })
    }
  })

export type SubprocessDelegationEnvelope = z.infer<typeof subprocessDelegationEnvelopeSchema>

export interface SpawnSubprocessIntentInput {
  intent: typeof SUBPROCESS_SPAWN_INTENT
  envelope: SubprocessDelegationEnvelope
  idempotencyKey: string
  correlationId: string
}

export interface SpawnSubprocessActionInput {
  type: typeof SUBPROCESS_SPAWN_ACTION
  envelope: SubprocessDelegationEnvelope
  idempotencyKey: string
  correlationId: string
}

export type SpawnSubprocessResult =
  | {
      status: 'accepted' | 'duplicate'
      actionLogId: string
      dispatchId: string
      subprocessId: string
      childSessionId: string
      idempotencyKey: string
      correlationId: string
    }
  | SubprocessCommandRejected

export interface CancelSubprocessIntentInput {
  intent: typeof SUBPROCESS_CANCEL_INTENT
  tenantId: string
  ownerEmployeeId: string
  subprocessId: string
  reasonCode: string
  expectedCancellationVersion: number
  idempotencyKey: string
  correlationId: string
}

export interface CancelSubprocessActionInput extends Omit<CancelSubprocessIntentInput, 'intent'> {
  type: typeof SUBPROCESS_CANCEL_ACTION
}

export type CancelSubprocessResult =
  | {
      status: 'cancelled' | 'duplicate' | 'already_terminal'
      subprocessId: string
      cancellationVersion: number
      idempotencyKey: string
      correlationId: string
    }
  | SubprocessCommandRejected

export interface SubprocessCommandRejected {
  status: 'rejected'
  code: SubprocessRejectionCode
  message: string
  idempotencyKey: string
  correlationId: string
  /** Present only when an authority-list widening can be corrected without exposing other scope. */
  permittedAuthority?: SubprocessPermittedAuthority
}

export type SubprocessRejectionCode =
  | 'SUBPROCESS_CONTRACT_INVALID'
  | 'SUBPROCESS_IDEMPOTENCY_MISMATCH'
  | 'SUBPROCESS_CORRELATION_MISMATCH'
  | 'SUBPROCESS_PRINCIPAL_MISMATCH'
  | 'SUBPROCESS_REPORTING_TARGET_INVALID'
  | 'SUBPROCESS_SCOPE_WIDENING'
  | 'SUBPROCESS_FORBIDDEN_TOOL'
  | 'SUBPROCESS_BUDGET_EXCEEDED'
  | 'SUBPROCESS_SIBLING_LIMIT_REACHED'
  | 'SUBPROCESS_NESTING_FORBIDDEN'
  | 'SUBPROCESS_STATE_CONFLICT'
  /**
   * The durable relations/columns this path writes are not present, or agent-runtime durability
   * activation is off. Distinct from `SUBPROCESS_STATE_CONFLICT` on purpose: that code is shared by
   * the activation guard and several in-transaction seams, so no caller can tell those apart, and
   * `TD-033` records exactly that indistinguishability defeating a merged proof. A schema refusal is
   * an environment fact rather than a state race, and becomes retryable only once the schema exists.
   */
  | 'SUBPROCESS_SCHEMA_UNAVAILABLE'

/** Reconstructs the immutable envelope from a dispatch row; strict-parsed before any use. */
export function rebuildSubprocessEnvelopeFromDispatchRow(row: {
  id: string
  tenant_id: string
  owner_employee_id: string
  root_session_id: string
  parent_session_id: string
  parent_run_id: string
  parent_step_id: string
  parent_tool_call_id: string
  child_session_id: string
  objective: string
  expected_output_schema_json: unknown
  context_refs_json: unknown
  evidence_refs_json: unknown
  allowed_tools_json: unknown
  denied_tools_json: unknown
  write_scope_json: unknown
  budget_reserved_json: unknown
  policy_snapshot_ref: string
  idempotency_key: string
  deadline_at: Date
}): SubprocessDelegationEnvelope | null {
  const writeScope = z
    .object({ data_scopes: z.array(z.string()), write_scopes: z.array(z.string()) })
    .strict()
    .safeParse(row.write_scope_json)
  if (!writeScope.success) return null
  const candidate = {
    schema_version: SUBPROCESS_CONTRACT_VERSION,
    tenant_id: row.tenant_id,
    owner_employee_id: row.owner_employee_id,
    principal: { principal_type: 'agent', principal_id: row.owner_employee_id },
    reporting_target: {
      target_type: 'owner_parent_session',
      session_id: row.parent_session_id,
    },
    lineage: {
      root_session_id: row.root_session_id,
      parent_session_id: row.parent_session_id,
      parent_run_id: row.parent_run_id,
      parent_step_id: row.parent_step_id,
      parent_tool_call_id: row.parent_tool_call_id,
      dispatch_id: row.id,
      subprocess_id: row.id,
      child_session_id: row.child_session_id,
    },
    objective: row.objective,
    expected_output_schema_json: row.expected_output_schema_json,
    context_refs: row.context_refs_json,
    evidence_refs: row.evidence_refs_json,
    authority: {
      allowed_tools: row.allowed_tools_json,
      denied_tools: row.denied_tools_json,
      data_scopes: writeScope.data.data_scopes,
      write_scopes: writeScope.data.write_scopes,
    },
    budget_reserved: row.budget_reserved_json,
    policy_snapshot_ref: row.policy_snapshot_ref,
    idempotency_key: row.idempotency_key,
    correlation_id: `${row.parent_run_id}:${row.parent_step_id}:${row.parent_tool_call_id}`,
    deadline_at: row.deadline_at.toISOString(),
  }
  const parsed = subprocessDelegationEnvelopeSchema.safeParse(candidate)
  return parsed.success ? parsed.data : null
}
