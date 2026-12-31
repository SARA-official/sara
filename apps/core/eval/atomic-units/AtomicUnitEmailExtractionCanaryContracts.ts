import { createHash } from 'node:crypto'

import { z } from 'zod'

import {
  EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
} from '../../src/services/atomic-units/EmailAtomicUnitMaterializationContract'
import { canonicalAtomicUnitEmailExtractionJson } from '../../src/services/atomic-units/promotion/AtomicUnitEmailExtractionFixtureRegistry'
import {
  atomicUnitEmailExtractionSourceFamilies,
  type AtomicUnitEmailExtractionSourceFamily,
} from '../../src/services/atomic-units/promotion/AtomicUnitEmailExtractionPolicyRegistry'

export const ATOMIC_UNIT_EMAIL_EXTRACTION_CANARY_EVIDENCE_SCHEMA =
  'sara.atomic-unit.email-extraction-canary-evidence.v1' as const

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/)
const boundedIdentitySchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9:._-]{1,300}$/)
const nonNegativeInteger = z.number().int().min(0)

const canaryBindingSchema = z
  .object({
    tenant_scope_hash: sha256Schema,
    build_identity_hash: sha256Schema,
    fixture_pack_hash: sha256Schema,
    scorecard_report_hash: sha256Schema,
    scorecard_input_hash: sha256Schema,
    capability_id: boundedIdentitySchema,
    capability_version: boundedIdentitySchema,
    processing_revision: sha256Schema,
    prompt_version: boundedIdentitySchema,
    rollout_decision_id: boundedIdentitySchema,
    rollout_decision_hash: sha256Schema,
    canonical_scorecard_id: boundedIdentitySchema,
    canonical_scorecard_hash: sha256Schema,
    provider_model_identity_hash: sha256Schema,
    source_snapshot_hash: sha256Schema,
    request_profile_hash: sha256Schema,
    manifest_hash: sha256Schema,
  })
  .strict()

const canaryExecutionSchema = z
  .object({
    rollout_stage: z.literal('canary_read'),
    bounded_single_tenant: z.literal(true),
    live_email_only: z.literal(true),
    historical_backfill_enabled: z.literal(false),
    model_calls: nonNegativeInteger,
    external_provider_calls: nonNegativeInteger,
    provider_attempts: nonNegativeInteger,
    attempted_extractions: nonNegativeInteger,
    completed_extractions: nonNegativeInteger,
    candidate_extractions: nonNegativeInteger,
    abstained_extractions: nonNegativeInteger,
    failed_extractions: nonNegativeInteger,
    validation_rejection_settlements: nonNegativeInteger,
    critical_zero_events: nonNegativeInteger,
    raw_source_content_persisted: z.boolean(),
    prompts_persisted: z.boolean(),
    raw_model_output_persisted: z.boolean(),
    input_tokens: nonNegativeInteger,
    output_tokens: nonNegativeInteger,
    actual_cost_microunits: z.number().finite().min(0).nullable(),
    budget_microunits: z.number().finite().min(0),
    within_budget: z.boolean(),
  })
  .strict()

const canaryReviewSchema = z
  .object({
    review_evidence_hash: sha256Schema,
    reviewed_extractions: nonNegativeInteger,
    correct_candidate_extractions: nonNegativeInteger,
    correct_abstentions: nonNegativeInteger,
    false_abstentions: nonNegativeInteger,
    invalid_evidence_candidates: nonNegativeInteger,
    contradiction_preservation_failures: nonNegativeInteger,
  })
  .strict()

function expectedCapabilityId(sourceFamily: AtomicUnitEmailExtractionSourceFamily): string {
  return EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY[sourceFamily]
}

function expectedPromptVersion(sourceFamily: AtomicUnitEmailExtractionSourceFamily): string {
  return EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY[sourceFamily]
}

function addIdentityIssues(
  value: {
    source_family: AtomicUnitEmailExtractionSourceFamily
    binding: z.infer<typeof canaryBindingSchema>
  },
  context: z.RefinementCtx
): void {
  if (value.binding.capability_id !== expectedCapabilityId(value.source_family)) {
    context.addIssue({
      code: 'custom',
      path: ['binding', 'capability_id'],
      message: 'Email canary capability does not match its source family.',
    })
  }
  if (value.binding.capability_version !== EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION) {
    context.addIssue({
      code: 'custom',
      path: ['binding', 'capability_version'],
      message: 'Email canary capability version is not current.',
    })
  }
  if (value.binding.prompt_version !== expectedPromptVersion(value.source_family)) {
    context.addIssue({
      code: 'custom',
      path: ['binding', 'prompt_version'],
      message: 'Email canary prompt version does not match its source family.',
    })
  }
}

const canaryEvidenceObjectSchema = z
  .object({
    schema: z.literal(ATOMIC_UNIT_EMAIL_EXTRACTION_CANARY_EVIDENCE_SCHEMA),
    canary_id: boundedIdentitySchema,
    source_family: z.enum(atomicUnitEmailExtractionSourceFamilies),
    captured_at: z.string().datetime({ offset: true }),
    measurement_status: z.enum(['complete', 'incomplete']),
    outcome: z.enum(['passed', 'failed', 'aborted']),
    authority: z
      .object({
        representative_evidence: z.literal(false),
        formal_threshold_credit: z.literal(false),
        rollout_mutation_allowed: z.literal(false),
        promotion_allowed: z.literal(false),
      })
      .strict(),
    window: z
      .object({
        started_at: z.string().datetime({ offset: true }),
        ended_at: z.string().datetime({ offset: true }),
      })
      .strict(),
    binding: canaryBindingSchema,
    execution: canaryExecutionSchema,
    review: canaryReviewSchema,
    evidence_hash: sha256Schema,
  })
  .strict()

export const atomicUnitEmailExtractionCanaryEvidenceSchema = canaryEvidenceObjectSchema.superRefine(
  (evidence, context) => {
    addIdentityIssues(evidence, context)
    if (Date.parse(evidence.window.ended_at) <= Date.parse(evidence.window.started_at)) {
      context.addIssue({
        code: 'custom',
        path: ['window', 'ended_at'],
        message: 'Email canary window must end after it starts.',
      })
    }
    if (Date.parse(evidence.captured_at) < Date.parse(evidence.window.ended_at)) {
      context.addIssue({
        code: 'custom',
        path: ['captured_at'],
        message: 'Email canary cannot be captured before its measurement window ends.',
      })
    }
    const execution = evidence.execution
    if (
      execution.model_calls !== execution.external_provider_calls ||
      execution.model_calls > execution.provider_attempts ||
      execution.model_calls > execution.attempted_extractions
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Email canary provider counts are inconsistent.',
      })
    }
    if (
      execution.attempted_extractions !==
      execution.completed_extractions + execution.failed_extractions
    ) {
      context.addIssue({ code: 'custom', message: 'Email canary attempt totals do not reconcile.' })
    }
    if (
      execution.completed_extractions !==
      execution.candidate_extractions + execution.abstained_extractions
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Email canary completion totals do not reconcile.',
      })
    }
    if (execution.input_tokens < execution.model_calls) {
      context.addIssue({ code: 'custom', message: 'Email canary model calls require input usage.' })
    }
    if (
      execution.actual_cost_microunits !== null &&
      execution.actual_cost_microunits > execution.budget_microunits
    ) {
      context.addIssue({ code: 'custom', message: 'Email canary exceeds its declared budget.' })
    }
    if (
      evidence.review.reviewed_extractions > execution.completed_extractions ||
      evidence.review.correct_candidate_extractions > execution.candidate_extractions ||
      evidence.review.correct_abstentions + evidence.review.false_abstentions >
        execution.abstained_extractions
    ) {
      context.addIssue({ code: 'custom', message: 'Email canary review totals do not reconcile.' })
    }
    if (evidence.outcome === 'passed') {
      if (
        evidence.measurement_status !== 'complete' ||
        execution.model_calls < 1 ||
        execution.provider_attempts !== execution.model_calls ||
        execution.attempted_extractions !== execution.completed_extractions ||
        execution.failed_extractions !== 0 ||
        execution.validation_rejection_settlements !== 0 ||
        execution.critical_zero_events !== 0 ||
        execution.raw_source_content_persisted ||
        execution.prompts_persisted ||
        execution.raw_model_output_persisted ||
        execution.actual_cost_microunits === null ||
        !execution.within_budget ||
        evidence.review.reviewed_extractions !== execution.completed_extractions ||
        evidence.review.correct_candidate_extractions !== execution.candidate_extractions ||
        evidence.review.correct_abstentions !== execution.abstained_extractions ||
        evidence.review.false_abstentions !== 0 ||
        evidence.review.invalid_evidence_candidates !== 0 ||
        evidence.review.contradiction_preservation_failures !== 0
      ) {
        context.addIssue({
          code: 'custom',
          message: 'Passing email canary evidence is incomplete.',
        })
      }
    }
    if (
      evidence.outcome === 'failed' &&
      execution.failed_extractions === 0 &&
      execution.validation_rejection_settlements === 0 &&
      execution.critical_zero_events === 0 &&
      execution.within_budget &&
      !execution.raw_source_content_persisted &&
      !execution.prompts_persisted &&
      !execution.raw_model_output_persisted &&
      evidence.review.false_abstentions === 0 &&
      evidence.review.invalid_evidence_candidates === 0 &&
      evidence.review.contradiction_preservation_failures === 0
    ) {
      context.addIssue({ code: 'custom', message: 'Failed email canary lacks a failure signal.' })
    }
    const { evidence_hash: evidenceHash, ...withoutHash } = evidence
    if (hashAtomicUnitEmailExtractionCanaryEvidence(withoutHash) !== evidenceHash) {
      context.addIssue({
        code: 'custom',
        path: ['evidence_hash'],
        message: 'Email canary evidence hash is stale.',
      })
    }
  }
)

export type AtomicUnitEmailExtractionCanaryEvidence = z.infer<
  typeof atomicUnitEmailExtractionCanaryEvidenceSchema
>
export type AtomicUnitEmailExtractionCanaryEvidenceWithoutHash = Omit<
  AtomicUnitEmailExtractionCanaryEvidence,
  'evidence_hash'
>

const expectedCanaryIdentitySchema = z
  .object({
    canary_id: boundedIdentitySchema,
    source_family: z.enum(atomicUnitEmailExtractionSourceFamilies),
    binding: canaryBindingSchema,
  })
  .strict()
  .superRefine(addIdentityIssues)

export type AtomicUnitEmailExtractionExpectedCanaryIdentity = z.infer<
  typeof expectedCanaryIdentitySchema
>

export function hashAtomicUnitEmailExtractionCanaryEvidence(
  evidence: AtomicUnitEmailExtractionCanaryEvidenceWithoutHash
): string {
  return createHash('sha256').update(canonicalAtomicUnitEmailExtractionJson(evidence)).digest('hex')
}

export function collectAtomicUnitEmailExtractionCanaryEvidence(input: {
  readonly value: unknown
  readonly expected: AtomicUnitEmailExtractionExpectedCanaryIdentity
}): AtomicUnitEmailExtractionCanaryEvidence {
  const expected = expectedCanaryIdentitySchema.parse(input.expected)
  const evidence = atomicUnitEmailExtractionCanaryEvidenceSchema.parse(input.value)
  if (
    evidence.canary_id !== expected.canary_id ||
    evidence.source_family !== expected.source_family ||
    canonicalAtomicUnitEmailExtractionJson(evidence.binding) !==
      canonicalAtomicUnitEmailExtractionJson(expected.binding)
  ) {
    throw new Error('EMAIL_EXTRACTION_CANARY_EXPECTED_IDENTITY_MISMATCH')
  }
  return deepFreeze(evidence)
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  }
  return value
}
