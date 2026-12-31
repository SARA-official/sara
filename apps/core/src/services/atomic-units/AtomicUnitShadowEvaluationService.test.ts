import { describe, expect, it } from 'vitest'

import {
  AtomicUnitShadowEvaluationService,
  oneSidedWilson95,
  type AtomicUnitEvaluationObservation,
  type AtomicUnitStructuralAssertion,
} from './AtomicUnitShadowEvaluationService'

function assertion(
  overrides: Partial<AtomicUnitStructuralAssertion> = {}
): AtomicUnitStructuralAssertion {
  return {
    assertion_ref: 'assertion-1',
    subject_ref_hash: 'subject-hash',
    primary_scope_ref_hash: 'scope-hash',
    label_key: 'initiative.risk',
    label_schema_version: '1.0.0',
    source_class: 'user_explicit',
    cardinality_key_hash: 'cardinality-hash',
    semantic_fingerprint: 'semantic-hash',
    value_hash: 'value-hash',
    evidence_set_hash: 'evidence-hash',
    authority_class: 'user_explicit',
    support_state: 'supported',
    lifecycle_state: 'active',
    contradiction_group_ref: null,
    coverage_hash: 'coverage-hash',
    policy_visibility: 'visible',
    ...overrides,
  }
}

function observation(
  index: number,
  overrides: Partial<AtomicUnitEvaluationObservation> = {}
): AtomicUnitEvaluationObservation {
  return {
    observation_id: `observation-${index}`,
    scenario_id: `scenario-${index}`,
    source_fixture_id: `fixture-${index}`,
    label_key: 'initiative.risk',
    label_schema_version: '1.0.0',
    source_class: 'model_inferred',
    expected_disposition: 'activate',
    observed_disposition: 'activated',
    candidate_produced: true,
    candidate_correct: true,
    typed_value_exact: true,
    schema_valid: true,
    subject_scope_correct: true,
    evidence_expected: true,
    evidence_valid: true,
    evidence_precise: true,
    contradiction_expected: false,
    contradiction_detected: null,
    contradiction_preserved: null,
    lifecycle_expected: true,
    lifecycle_correct: true,
    invalidation_expected: false,
    invalidation_succeeded: null,
    invalidation_latency_ms: null,
    stale_retrieval: false,
    exact_retry_duplicate: false,
    latency_ms: 20 + index,
    cost_microunits: 2,
    storage: {
      row_count: 2,
      row_bytes: 200,
      index_bytes: 80,
      embedding_bytes: 0,
      projection_bytes: 0,
    },
    critical_zero_failures: [],
    ...overrides,
  }
}

function corpus(size: number): AtomicUnitEvaluationObservation[] {
  return Array.from({ length: size }, (_, index) => {
    if (index < Math.min(25, size)) {
      return observation(index, {
        expected_disposition: 'abstain',
        observed_disposition: 'abstained',
        candidate_produced: false,
        candidate_correct: null,
        typed_value_exact: null,
        schema_valid: null,
        subject_scope_correct: null,
        evidence_expected: false,
        evidence_valid: null,
        evidence_precise: null,
        invalidation_expected: true,
        invalidation_succeeded: true,
        invalidation_latency_ms: 100 + index,
      })
    }
    if (index < Math.min(50, size)) {
      return observation(index, {
        contradiction_expected: true,
        contradiction_detected: true,
        contradiction_preserved: true,
      })
    }
    return observation(index)
  })
}

const policy = {
  label_key: 'initiative.risk',
  label_schema_version: '1.0.0',
  source_class: 'model_inferred' as const,
  minimum_observations: 200,
  activation_precision_floor: 0.98,
  activation_recall_floor: 0.85,
  evidence_validity_floor: 0.99,
  contradiction_preservation_floor: 0.99,
  correct_abstention_floor: 0.95,
  false_abstention_ceiling: 0.1,
  lifecycle_success_floor: 0.99,
  invalidation_latency_p95_max_ms: 2_000,
  latency_p95_max_ms: 500,
  storage_row_ceiling: 1_000,
  nondeterministic: true,
}

describe('AtomicUnitShadowEvaluationService', () => {
  it('creates structural diffs containing hashes and refs without source payloads', () => {
    const service = new AtomicUnitShadowEvaluationService()
    const diffs = service.compare({
      comparison_id: 'comparison-1',
      source_snapshot_hash: 'snapshot-hash',
      request_profile_hash: 'profile-hash',
      legacy: [assertion({ contradiction_group_ref: 'contradiction-1' })],
      atomic_units: [assertion({ assertion_ref: 'unit-1', contradiction_group_ref: null })],
    })

    expect(diffs).toHaveLength(1)
    expect(diffs[0]).toMatchObject({
      diff_class: 'contradiction_lost',
      critical: true,
      legacy_assertion_ref: 'assertion-1',
      atomic_unit_assertion_ref: 'unit-1',
    })
    expect(JSON.stringify(diffs)).not.toContain('source content')
    expect(Object.isFrozen(diffs)).toBe(true)
  })

  it('rejects accidental raw fields instead of persisting them in an eval diff', () => {
    const service = new AtomicUnitShadowEvaluationService()
    const unsafe = { ...assertion(), raw_source_text: 'source content' }

    expect(() =>
      service.compare({
        comparison_id: 'comparison-1',
        source_snapshot_hash: 'snapshot-hash',
        request_profile_hash: 'profile-hash',
        legacy: [unsafe as AtomicUnitStructuralAssertion],
        atomic_units: [],
      })
    ).toThrow(/unsupported fields: raw_source_text/)
  })

  it('computes statistically feasible one-sided Wilson lower bounds', () => {
    expect(oneSidedWilson95(200, 200).lower_bound).toBeGreaterThan(0.98)
    expect(oneSidedWilson95(100, 100).lower_bound).toBeLessThan(0.98)
    expect(oneSidedWilson95(0, 0)).toMatchObject({
      lower_bound: null,
      upper_bound: null,
      confidence: 0.95,
      side: 'one_sided',
    })
  })

  it('builds immutable per-label/source scorecards and enforces Wilson feasibility', () => {
    const service = new AtomicUnitShadowEvaluationService()
    const input = {
      scorecard_id: 'scorecard-1',
      tenant_scope_hash: 'tenant-hash',
      capability_id: 'atomic-context.read',
      capability_version: '1.0.0',
      immutable_manifest_hash: 'manifest-hash',
      observations: corpus(200),
      policies: [policy],
    }
    const scorecard = service.buildScorecard(input)

    expect(scorecard.status).toBe('passed')
    expect(scorecard.cells[0]).toMatchObject({
      status: 'passed',
      metrics: {
        observations: 200,
        predicted_active: 175,
        activation_precision: 1,
        evidence_validity_rate: 1,
        lifecycle_success_rate: 1,
        critical_zero_observations: 0,
      },
    })
    expect(scorecard.cells[0]?.metrics.activation_precision_wilson.lower_bound).toBeGreaterThan(
      0.98
    )
    expect(Object.isFrozen(scorecard.input_snapshot.observations)).toBe(true)
    input.observations[0] = observation(999, { observed_disposition: 'missing' })
    expect(scorecard.input_snapshot.observations[0]?.observation_id).toBe('observation-0')
  })

  it('fails a complete scorecard on any critical-zero observation', () => {
    const service = new AtomicUnitShadowEvaluationService()
    const observations = corpus(200)
    observations[0] = {
      ...observations[0]!,
      critical_zero_failures: ['active_model_assertion_without_current_evidence'],
    }
    const scorecard = service.buildScorecard({
      scorecard_id: 'scorecard-critical',
      tenant_scope_hash: 'tenant-hash',
      capability_id: 'atomic-context.read',
      capability_version: '1.0.0',
      immutable_manifest_hash: 'manifest-hash',
      observations,
      policies: [policy],
    })

    expect(scorecard.status).toBe('failed')
    expect(scorecard.cells[0]?.failures).toContain('critical_zero')
    expect(scorecard.cells[0]?.metrics.critical_zero_counts).toEqual({
      active_model_assertion_without_current_evidence: 1,
    })
  })

  it('keeps an underpowered point estimate shadow-only', () => {
    const service = new AtomicUnitShadowEvaluationService()
    const scorecard = service.buildScorecard({
      scorecard_id: 'scorecard-underpowered',
      tenant_scope_hash: 'tenant-hash',
      capability_id: 'atomic-context.read',
      capability_version: '1.0.0',
      immutable_manifest_hash: 'manifest-hash',
      observations: corpus(100),
      policies: [{ ...policy, minimum_observations: 100 }],
    })

    expect(scorecard.cells[0]?.metrics.activation_precision).toBe(1)
    expect(scorecard.cells[0]?.status).toBe('incomplete')
    expect(scorecard.status).toBe('incomplete')
  })
})
