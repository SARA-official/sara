import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { SubprocessDelegationEnvelope } from './contracts'
import type { SubprocessTerminalStatus } from './state'
import type { SubprocessResultOutboxState } from './outbox'
import {
  assertBoundedCanonicalSubprocessJson,
  SUBPROCESS_RESULT_MAX_JSON_BYTES,
  subprocessResultJsonSchema,
} from './boundedJson'

const idSchema = z.string().uuid()
const boundedRefSchema = z.string().trim().min(1).max(512)
const boundedCodeSchema = z.string().trim().min(1).max(160)

export const subprocessEvidenceRefSchema = z
  .object({
    evidence_ref: boundedRefSchema,
    version_ref: z.string().trim().min(1).max(256).optional(),
  })
  .strict()

export const subprocessArtifactRefSchema = z
  .object({
    artifact_ref: boundedRefSchema,
  })
  .strict()

export const subprocessCreatedRefSchema = z
  .object({
    created_ref: boundedRefSchema,
    created_type: boundedCodeSchema,
  })
  .strict()

export const subprocessUnresolvedRefSchema = z
  .object({
    unresolved_ref: boundedRefSchema,
    reason_code: boundedCodeSchema,
  })
  .strict()

export const subprocessNextActionRefSchema = z
  .object({
    action_ref: boundedRefSchema,
    action_code: boundedCodeSchema,
  })
  .strict()

export const subprocessTerminalStatusSchema = z.enum([
  'completed',
  'failed',
  'needs_input',
  'budget_exhausted',
  'deadline_exceeded',
  'cancelled',
])

export const subprocessTerminalResultCandidateSchema = z
  .object({
    id: idSchema,
    tenant_id: idSchema,
    subprocess_id: idSchema,
    terminal_status: subprocessTerminalStatusSchema,
    result_json: subprocessResultJsonSchema,
    evidence_refs: z.array(subprocessEvidenceRefSchema).max(256),
    artifact_refs: z.array(subprocessArtifactRefSchema).max(256),
    created_refs: z.array(subprocessCreatedRefSchema).max(256),
    unresolved: z.array(subprocessUnresolvedRefSchema).max(256),
    next_actions: z.array(subprocessNextActionRefSchema).max(256),
  })
  .strict()
  .superRefine((value, context) => {
    if (!Object.hasOwn(value, 'result_json')) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['result_json'],
        message: 'result_json is required, including for non-completed terminal states',
      })
    }
  })

export type SubprocessTerminalResultCandidate = z.infer<
  typeof subprocessTerminalResultCandidateSchema
>

export interface ExpectedOutputValidation {
  valid: boolean
  issueRefs: readonly string[]
}

/** Adapter boundary for the repository's eventual full JSON Schema implementation. */
export interface ExpectedOutputContractValidator {
  validate(input: {
    expectedOutputSchema: Readonly<Record<string, unknown>>
    output: unknown
  }): ExpectedOutputValidation
}

export interface ValidatedSubprocessTerminalResult extends SubprocessTerminalResultCandidate {
  schema_valid: boolean
  schema_issue_refs: readonly string[]
  outbox_state: SubprocessResultOutboxState
}

export function validateSubprocessTerminalResult(input: {
  dispatch: Readonly<SubprocessDelegationEnvelope>
  candidate: unknown
  expectedOutputValidator: ExpectedOutputContractValidator
}): Readonly<ValidatedSubprocessTerminalResult> {
  const candidate = subprocessTerminalResultCandidateSchema.parse(input.candidate)
  if (
    candidate.tenant_id !== input.dispatch.tenant_id ||
    candidate.subprocess_id !== input.dispatch.lineage.subprocess_id
  ) {
    throw new Error('SUBPROCESS_PRINCIPAL_MISMATCH: result does not belong to dispatch')
  }

  const validation =
    candidate.terminal_status === 'completed'
      ? input.expectedOutputValidator.validate({
          expectedOutputSchema: input.dispatch.expected_output_schema_json,
          output: candidate.result_json,
        })
      : { valid: false, issueRefs: [] }

  if (candidate.terminal_status === 'completed' && !validation.valid) {
    throw new Error(
      `SUBPROCESS_RESULT_SCHEMA_INVALID${
        validation.issueRefs.length > 0 ? `: ${validation.issueRefs.join(',')}` : ''
      }`
    )
  }

  return Object.freeze({
    ...candidate,
    schema_valid: validation.valid,
    schema_issue_refs: Object.freeze([...validation.issueRefs]),
    outbox_state: 'pending',
  })
}

export interface SubprocessResultBinding {
  resultId: string
  tenantId: string
  subprocessId: string
  terminalStatus: SubprocessTerminalStatus
}

export interface ServerDerivedSubprocessDeliveryTarget {
  targetType: 'owner_parent_session'
  tenantId: string
  ownerEmployeeId: string
  parentSessionId: string
}

/** No caller-supplied recipient exists in this input by design. */
export function deriveSubprocessDeliveryTarget(input: {
  dispatch: Readonly<SubprocessDelegationEnvelope>
  result: Readonly<SubprocessResultBinding>
}): Readonly<ServerDerivedSubprocessDeliveryTarget> {
  if (
    input.result.tenantId !== input.dispatch.tenant_id ||
    input.result.subprocessId !== input.dispatch.lineage.subprocess_id
  ) {
    throw new Error('SUBPROCESS_REPORTING_TARGET_INVALID: cross-tenant or foreign result binding')
  }
  return Object.freeze({
    targetType: 'owner_parent_session',
    tenantId: input.dispatch.tenant_id,
    ownerEmployeeId: input.dispatch.owner_employee_id,
    parentSessionId: input.dispatch.lineage.parent_session_id,
  })
}

export function subprocessBusinessDeliveryIdentity(input: {
  dispatch: Readonly<SubprocessDelegationEnvelope>
  result: Readonly<SubprocessResultBinding>
}): string {
  const target = deriveSubprocessDeliveryTarget(input)
  return [
    'subprocess-result-delivery.v1',
    target.tenantId,
    input.result.resultId,
    input.result.subprocessId,
    target.ownerEmployeeId,
    target.parentSessionId,
  ].join(':')
}

export interface SubprocessReviewedResultIdentity {
  result_kind: string
  review_revision_hash: string
}

/**
 * Binds publication to the exact persisted, validated result revision rather than its delivery
 * lease. Callers must supply the canonical stored result JSON, never a rendered/prose projection.
 */
export function subprocessReviewedResultIdentity(
  reviewedResultJson: unknown
): Readonly<SubprocessReviewedResultIdentity> {
  const canonicalResult = assertBoundedCanonicalSubprocessJson(reviewedResultJson, {
    label: 'reviewed_result_json',
    maxBytes: SUBPROCESS_RESULT_MAX_JSON_BYTES,
  })
  const resultKind =
    reviewedResultJson &&
    typeof reviewedResultJson === 'object' &&
    !Array.isArray(reviewedResultJson)
      ? (reviewedResultJson as Record<string, unknown>).schema
      : null
  if (typeof resultKind !== 'string' || resultKind.length === 0 || resultKind.length > 128) {
    throw new Error('SUBPROCESS_REVIEWED_RESULT_INVALID: result kind is unavailable')
  }
  return Object.freeze({
    result_kind: resultKind,
    review_revision_hash: `sha256:${createHash('sha256').update(canonicalResult).digest('hex')}`,
  })
}
