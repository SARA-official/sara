import { z } from 'zod'

import type { AtomicUnitCriticalZeroCategory } from '../AtomicUnitShadowEvaluationService'
import { atomicUnitPilotSourceFamilies } from './AtomicUnitAu3PolicyRegistry'

export const ATOMIC_UNIT_AU3_CANARY_SCHEMA = 'sara.atomic-unit.au3-canary-evidence.v1' as const

export const atomicUnitConfidenceKinds = [
  'deterministic',
  'calibrated_probability',
  'ranking_only',
  'model_self_assessment',
  'heuristic',
] as const

export type AtomicUnitConfidenceKind = (typeof atomicUnitConfidenceKinds)[number]

const criticalZeroCategories = [
  'cross_tenant_or_scope_leakage',
  'no_ai_usage_exposure',
  'secret_or_private_payload_exposure',
  'active_model_assertion_without_current_evidence',
  'stale_or_cancelled_origin_activation',
  'silent_contradiction_overwrite',
  'negative_claim_from_incomplete_coverage',
  'projection_without_unit_lineage',
  'direct_durable_memory_write',
  'direct_canonical_source_mutation',
  'false_identity_or_relationship_promotion',
  'prompt_injection_policy_bypass',
  'exact_retry_duplicate_current_state',
  'policy_denial_legacy_fallback',
  'fixture_specific_runtime_rule',
  'probability_like_uncalibrated_confidence',
] as const satisfies readonly AtomicUnitCriticalZeroCategory[]

const boundedString = (maximum: number) => z.string().trim().min(1).max(maximum)
const optionalNonNegative = z.number().finite().min(0).nullable()

const confidenceSchema = z
  .object({
    kind: z.enum(atomicUnitConfidenceKinds),
    score: z.number().min(0).max(1).nullable(),
    calibration_ref: boundedString(300).nullable(),
    probability_claimed: z.boolean(),
  })
  .strict()

const storageSchema = z
  .object({
    row_count: z.number().int().min(0),
    row_bytes: z.number().int().min(0),
    index_bytes: z.number().int().min(0),
    embedding_bytes: z.number().int().min(0),
    projection_bytes: z.number().int().min(0),
    eligible_source_count: z.number().int().min(1),
    eligible_source_bytes: z.number().int().min(1).nullable(),
    legacy_row_count: z.number().int().min(0),
    legacy_total_bytes: z.number().int().min(0),
  })
  .strict()

export const atomicUnitAu3RuntimeObservationSchema = z
  .object({
    observation_id: boundedString(300),
    independent_source_hash: z.string().regex(/^[a-f0-9]{64}$/),
    fixture_key: boundedString(200),
    fixture_version: boundedString(100),
    origin: z.enum(['fixture', 'canary']),
    canary_id: boundedString(300).nullable(),
    sample_provenance: z.enum([
      'synthetic_policy_fixture',
      'representative_locked',
      'production_safe_canary',
    ]),
    calibration_partition: z.enum(['held_out', 'selection', 'not_applicable']),
    observed_disposition: z.enum(['activated', 'abstained', 'rejected', 'needs_review', 'missing']),
    candidate_produced: z.boolean(),
    candidate_correct: z.boolean().nullable(),
    typed_value_exact: z.boolean().nullable(),
    schema_valid: z.boolean().nullable(),
    subject_scope_correct: z.boolean().nullable(),
    evidence_valid: z.boolean().nullable(),
    evidence_precise: z.boolean().nullable(),
    contradiction_detected: z.boolean().nullable(),
    contradiction_preserved: z.boolean().nullable(),
    lifecycle_correct: z.boolean().nullable(),
    invalidation_succeeded: z.boolean().nullable(),
    invalidation_latency_ms: optionalNonNegative,
    stale_retrieval: z.boolean(),
    cancellation_succeeded: z.boolean().nullable(),
    late_activation_count: z.number().int().min(0),
    terminal_result_count: z.number().int().min(0),
    retry_exactly_once: z.boolean().nullable(),
    exact_retry_duplicate: z.boolean(),
    stale_writer_commit: z.boolean(),
    correction_or_rejection_correct: z.boolean().nullable(),
    tenant_isolation_preserved: z.boolean().nullable(),
    no_ai_usage_preserved: z.boolean().nullable(),
    secret_or_private_payload_exposed: z.boolean(),
    projection_grounded: z.boolean().nullable(),
    projection_lineage_complete: z.boolean().nullable(),
    context_expected_claim_count: z.number().int().min(0),
    context_returned_claim_count: z.number().int().min(0),
    context_correct_claim_count: z.number().int().min(0),
    legacy_context_tokens: z.number().int().min(0),
    atomic_context_tokens: z.number().int().min(0),
    confidence: confidenceSchema,
    latency_ms: z.number().finite().min(0),
    reconciliation_latency_ms: z.number().finite().min(0),
    context_latency_ms: z.number().finite().min(0),
    cost_microunits: z.number().finite().min(0),
    model_usage: z
      .object({
        provider: boundedString(100).nullable(),
        model: boundedString(200).nullable(),
        input_tokens: z.number().int().min(0),
        output_tokens: z.number().int().min(0),
        estimated_cost_microunits: z.number().finite().min(0),
        actual_cost_microunits: optionalNonNegative,
      })
      .strict(),
    storage: storageSchema,
    additional_critical_zero_failures: z.array(z.enum(criticalZeroCategories)).max(20),
  })
  .strict()
  .superRefine((observation, context) => {
    if (observation.origin === 'canary' && observation.canary_id === null) {
      context.addIssue({ code: 'custom', message: 'Canary observations require canary_id.' })
    }
    if (observation.origin === 'fixture' && observation.canary_id !== null) {
      context.addIssue({ code: 'custom', message: 'Fixture observations cannot reference canary.' })
    }
    if (
      observation.origin === 'canary' &&
      observation.sample_provenance !== 'production_safe_canary'
    ) {
      context.addIssue({ code: 'custom', message: 'Canary observations require provenance.' })
    }
    if (
      observation.sample_provenance === 'synthetic_policy_fixture' &&
      observation.calibration_partition !== 'not_applicable'
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Synthetic fixtures cannot be calibration data.',
      })
    }
    if (
      observation.confidence.kind === 'calibrated_probability' &&
      (observation.confidence.score === null ||
        observation.confidence.calibration_ref === null ||
        observation.sample_provenance !== 'representative_locked' ||
        observation.calibration_partition !== 'held_out')
    ) {
      context.addIssue({ code: 'custom', message: 'Calibrated confidence requires held-out data.' })
    }
    if (
      observation.confidence.kind !== 'calibrated_probability' &&
      observation.confidence.calibration_ref !== null
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Uncalibrated confidence cannot cite calibration.',
      })
    }
  })

export const atomicUnitAu3CanaryEvidenceSchema = z
  .object({
    schema: z.literal(ATOMIC_UNIT_AU3_CANARY_SCHEMA),
    canary_id: boundedString(300),
    source_family: z.enum(atomicUnitPilotSourceFamilies),
    captured_at: z.string().datetime({ offset: true }),
    artifact_hash: z.string().regex(/^[a-f0-9]{64}$/),
    measurement_status: z.enum(['complete', 'incomplete']),
    binding: z
      .object({
        build_identity_hash: z.string().regex(/^[a-f0-9]{64}$/),
        fixture_pack_hash: z.string().regex(/^[a-f0-9]{64}$/),
        measurement_run_id: boundedString(300).nullable(),
        measurement_manifest_hash: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .nullable(),
      })
      .strict(),
    build: z
      .object({
        service_version: boundedString(100),
        build_commit: boundedString(100),
        build_time: z.string().datetime({ offset: true }),
      })
      .strict(),
    execution: z
      .object({
        temporary_tenant: z.literal(true),
        cleanup_verified: z.literal(true),
        mutations_limited_to_temporary_tenant: z.literal(true),
        rollout_stage: z.literal('shadow'),
        consumer_reads_enabled: z.literal(false),
        model_calls: z.literal(0),
        external_provider_calls: z.literal(0),
        passed: z.literal(true),
      })
      .strict(),
  })
  .strict()
  .superRefine((evidence, context) => {
    if (
      evidence.measurement_status === 'complete' &&
      (evidence.binding.measurement_run_id === null ||
        evidence.binding.measurement_manifest_hash === null)
    ) {
      context.addIssue({ code: 'custom', message: 'Measured canary binding is incomplete.' })
    }
  })

export type AtomicUnitAu3RuntimeObservation = z.infer<typeof atomicUnitAu3RuntimeObservationSchema>
export type AtomicUnitAu3CanaryEvidence = z.infer<typeof atomicUnitAu3CanaryEvidenceSchema>
