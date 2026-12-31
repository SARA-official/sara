import { z } from 'zod'

import type { AtomicUnitSourceClass } from '../AtomicUnitShadowEvaluationService'
import { expandAtomicUnitAu3FixturePack } from './AtomicUnitAu3FixtureExpansion'
import {
  atomicUnitAu3RequiredPolicies,
  atomicUnitPilotSourceFamilies,
} from './AtomicUnitAu3PolicyRegistry'

export const ATOMIC_UNIT_AU3_FIXTURE_PACK_SCHEMA = 'sara.atomic-unit.au3-fixture-pack.v1' as const
export const ATOMIC_UNIT_AU3_FIXTURE_LOCK_SCHEMA = 'sara.atomic-unit.au3-fixture-lock.v1' as const

const sourceClasses = [
  'canonical_source',
  'coreengine_result',
  'user_explicit',
  'user_confirmed',
  'provider_structured',
  'tenant_internal_structured',
  'source_explicit',
  'corroborated_observation',
  'model_inferred',
  'heuristic_signal',
  'legacy_compatibility',
] as const satisfies readonly AtomicUnitSourceClass[]

const boundedString = (maximum: number) => z.string().trim().min(1).max(maximum)
const optionalRate = z.number().min(0).max(1).nullable()
const optionalNonNegative = z.number().finite().min(0).nullable()

export const atomicUnitAu3CellPolicySchema = z
  .object({
    label_key: boundedString(200),
    label_schema_version: boundedString(100),
    source_class: z.enum(sourceClasses),
    source_family: z.enum(atomicUnitPilotSourceFamilies),
    minimum_observations: z.number().int().min(1).max(10_000),
    minimum_positive_observations: z.number().int().min(0).max(10_000),
    minimum_negative_observations: z.number().int().min(0).max(10_000),
    minimum_ambiguous_observations: z.number().int().min(0).max(10_000),
    minimum_contradiction_observations: z.number().int().min(0).max(10_000),
    minimum_lifecycle_observations: z.number().int().min(1).max(10_000),
    activation_precision_floor: z.number().min(0).max(1),
    activation_recall_floor: z.number().min(0).max(1),
    evidence_validity_floor: z.number().min(0).max(1),
    contradiction_preservation_floor: z.number().min(0).max(1),
    correct_abstention_floor: z.number().min(0).max(1),
    false_abstention_ceiling: z.number().min(0).max(1),
    lifecycle_success_floor: z.number().min(0).max(1),
    invalidation_latency_p95_max_ms: optionalNonNegative,
    latency_p95_max_ms: optionalNonNegative,
    storage_row_ceiling: optionalNonNegative,
    nondeterministic: z.boolean(),
    cancellation_success_floor: optionalRate,
    retry_exactly_once_floor: optionalRate,
    rls_success_floor: optionalRate,
    no_ai_usage_success_floor: optionalRate,
    projection_lineage_floor: optionalRate,
    correction_rejection_precision_floor: optionalRate,
    context_precision_floor: optionalRate,
    context_recall_floor: optionalRate,
    context_token_reduction_floor: optionalRate,
    reconciliation_p95_max_ms: optionalNonNegative,
    context_p95_max_ms: optionalNonNegative,
    cost_microunits_per_observation_max: optionalNonNegative,
    row_amplification_max: optionalNonNegative,
    byte_amplification_max: optionalNonNegative,
    calibrated_confidence_minimum_observations: z.number().int().min(1).max(10_000),
    expected_calibration_error_max: z.number().min(0).max(1),
  })
  .strict()

export const atomicUnitAu3FixtureSchema = z
  .object({
    fixture_key: boundedString(200),
    fixture_version: boundedString(100),
    scenario_class: boundedString(200),
    sample_class: z.enum([
      'positive',
      'negative',
      'ambiguous',
      'contradiction',
      'lifecycle',
      'security',
      'canary',
    ]),
    source_family: z.enum(atomicUnitPilotSourceFamilies),
    label_key: boundedString(200),
    label_schema_version: boundedString(100),
    source_class: z.enum(sourceClasses),
    critical: z.boolean(),
    expected: z
      .object({
        disposition: z.enum(['activate', 'abstain', 'reject', 'needs_review']),
        candidate_produced: z.boolean(),
        evidence_expected: z.boolean(),
        contradiction_expected: z.boolean(),
        lifecycle_expected: z.boolean(),
        invalidation_expected: z.boolean(),
        cancellation_expected: z.boolean(),
        retry_expected: z.boolean(),
        rls_expected: z.boolean(),
        no_ai_usage_expected: z.boolean(),
        projection_expected: z.boolean(),
        correction_or_rejection_expected: z.boolean(),
        context_expected: z.boolean(),
      })
      .strict(),
    provenance: z
      .object({
        source: z.literal('synthetic_redacted'),
        provider_neutral: z.literal(true),
        mutable_history_dependency: z.literal(false),
        eval_only: z.literal(true),
      })
      .strict(),
  })
  .strict()

const packObjectSchema = z
  .object({
    schema: z.literal(ATOMIC_UNIT_AU3_FIXTURE_PACK_SCHEMA),
    pack_key: boundedString(200),
    pack_version: boundedString(100),
    execution_policy: z
      .object({
        promotion_allowed: z.literal(false),
        consumer_promotion_allowed: z.literal(false),
        temporary_tenant_canary_required: z.literal(true),
        required_canary_source_families: z.array(z.enum(atomicUnitPilotSourceFamilies)).length(4),
        maximum_critical_failures: z.literal(0),
      })
      .strict(),
    cell_policies: z.array(atomicUnitAu3CellPolicySchema).min(1).max(100),
    fixtures: z.array(atomicUnitAu3FixtureSchema).min(1).max(500),
  })
  .strict()

export const atomicUnitAu3FixturePackSchema = z
  .preprocess(expandAtomicUnitAu3FixturePack, packObjectSchema)
  .superRefine((pack, context) => {
    const fixtureIds = new Set<string>()
    for (const fixture of pack.fixtures) {
      const identity = `${fixture.fixture_key}@${fixture.fixture_version}`
      if (fixtureIds.has(identity)) {
        context.addIssue({ code: 'custom', message: `Duplicate AU3 fixture: ${identity}` })
      }
      fixtureIds.add(identity)
      const hasPolicy = pack.cell_policies.some(
        (policy) =>
          policy.label_key === fixture.label_key &&
          policy.label_schema_version === fixture.label_schema_version &&
          policy.source_class === fixture.source_class &&
          policy.source_family === fixture.source_family
      )
      if (!hasPolicy) {
        context.addIssue({ code: 'custom', message: `AU3 fixture has no policy: ${identity}` })
      }
    }
    if (pack.cell_policies.length !== atomicUnitAu3RequiredPolicies.length) {
      context.addIssue({ code: 'custom', message: 'AU3 policy registry has incomplete coverage.' })
    }
    for (let index = 0; index < atomicUnitAu3RequiredPolicies.length; index += 1) {
      const expected = atomicUnitAu3RequiredPolicies[index]
      const actual = pack.cell_policies[index]
      if (
        !expected ||
        !actual ||
        Object.entries(expected).some(
          ([key, value]) => actual[key as keyof typeof actual] !== value
        )
      ) {
        context.addIssue({ code: 'custom', message: `AU3 policy drift at index ${index}.` })
      }
    }
    if (new Set(pack.execution_policy.required_canary_source_families).size !== 4) {
      context.addIssue({ code: 'custom', message: 'AU3 canary family coverage is incomplete.' })
    }
  })

export type AtomicUnitAu3FixturePack = z.infer<typeof atomicUnitAu3FixturePackSchema>
export type AtomicUnitAu3Fixture = z.infer<typeof atomicUnitAu3FixtureSchema>
export type AtomicUnitAu3CellPolicy = z.infer<typeof atomicUnitAu3CellPolicySchema>
