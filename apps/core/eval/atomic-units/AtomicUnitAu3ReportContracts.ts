import type {
  AtomicUnitCriticalZeroCategory,
  AtomicUnitEvaluationObservation,
  AtomicUnitScorecard,
  AtomicUnitSourceClass,
} from '../../src/services/atomic-units/AtomicUnitShadowEvaluationService'
import type { AtomicUnitAu3Fixture } from '../../src/services/atomic-units/promotion/AtomicUnitAu3FixtureContracts'
import type { AtomicUnitAu3RuntimeObservation } from '../../src/services/atomic-units/promotion/AtomicUnitAu3ObservationContracts'
import type { AtomicUnitPilotSourceFamily } from '../../src/services/atomic-units/promotion/AtomicUnitAu3PolicyRegistry'

export const ATOMIC_UNIT_AU3_REPORT_SCHEMA = 'sara.atomic-unit.au3-report.v1' as const

export interface AtomicUnitAu3CellOperationalMetrics {
  cancellation_success_rate: number | null
  retry_exactly_once_rate: number | null
  correction_rejection_precision: number | null
  rls_success_rate: number | null
  no_ai_usage_success_rate: number | null
  projection_grounding_rate: number | null
  projection_lineage_rate: number | null
  context_precision: number | null
  context_recall: number | null
  context_token_reduction_ratio: number | null
  reconciliation_latency_ms: Readonly<{
    p50: number | null
    p95: number | null
    p99: number | null
  }>
  context_latency_ms: Readonly<{ p50: number | null; p95: number | null; p99: number | null }>
  cost_microunits_per_observation: number
  model_usage: Readonly<{
    model_call_observations: number
    input_tokens: number
    output_tokens: number
    estimated_cost_microunits: number
    actual_cost_microunits: number | null
  }>
  row_amplification: number | null
  byte_amplification: number | null
  index_amplification: number | null
  lifecycle_samples: Readonly<{
    invalidation: number
    cancellation: number
    retry: number
    contradiction: number
    hostile_rls: number
    no_ai_usage: number
  }>
  confidence: Readonly<{
    semantics: 'calibrated' | 'explicitly_uncalibrated' | 'not_applicable' | 'mixed'
    calibrated_observations: number
    explicitly_uncalibrated_observations: number
    expected_calibration_error: number | null
    brier_score: number | null
  }>
}

export interface AtomicUnitAu3EvaluationCase {
  fixture_key: string
  fixture_version: string
  observation_id: string
  source_family: AtomicUnitPilotSourceFamily
  label_key: string
  label_schema_version: string
  source_class: AtomicUnitSourceClass
  origin: 'fixture' | 'canary'
  passed: boolean
  critical: boolean
  failures: readonly string[]
  critical_zero_failures: readonly AtomicUnitCriticalZeroCategory[]
}

export interface AtomicUnitAu3CellResult {
  cell_key: string
  source_family: AtomicUnitPilotSourceFamily
  status: 'passed' | 'failed' | 'incomplete'
  failures: readonly string[]
  operational_metrics: AtomicUnitAu3CellOperationalMetrics
}

export interface AtomicUnitAu3CapabilityScorecard {
  source_family: AtomicUnitPilotSourceFamily
  status: 'passed' | 'failed' | 'incomplete'
  cell_keys: readonly string[]
  representative_observations: number
  synthetic_policy_fixture_observations: number
  critical_zero_failures: number
  decision: 'shadow_eligible' | 'retain_shadow' | 'blocked'
  failures: readonly string[]
}

export interface AtomicUnitAu3Report {
  schema: typeof ATOMIC_UNIT_AU3_REPORT_SCHEMA
  report_id: string
  pack_key: string
  pack_version: string
  pack_hash: string
  tenant_scope_hash: string
  representative_corpus: Readonly<{
    corpus_id: string
    corpus_hash: string
    observation_count: number
    build_identity_hash: string
    collection_run_id: string
    trusted_reviewer_registry_hash: string
    manifest_hash: string
    source_snapshot_hash: string
    request_profile_hash: string
    adjudication_method: 'blind_human' | 'approved_model_with_human_audit'
    adjudicator_id_hash: string
    critical_diffs_reviewed: true
  }> | null
  status: 'passed' | 'failed' | 'incomplete'
  core_scorecard: AtomicUnitScorecard
  cells: readonly AtomicUnitAu3CellResult[]
  capability_scorecards: readonly AtomicUnitAu3CapabilityScorecard[]
  cases: readonly AtomicUnitAu3EvaluationCase[]
  canary_coverage: Readonly<Record<AtomicUnitPilotSourceFamily, number>>
  missing_canary_source_families: readonly AtomicUnitPilotSourceFamily[]
  eligible_cells: readonly string[]
  abstention_cells: readonly string[]
  consumer_promotion_allowed: false
  report_hash: string
}

export function toAtomicUnitCoreObservation(input: {
  fixture: AtomicUnitAu3Fixture
  observation: AtomicUnitAu3RuntimeObservation
  criticalZeroFailures: readonly AtomicUnitCriticalZeroCategory[]
}): AtomicUnitEvaluationObservation {
  return {
    observation_id: input.observation.observation_id,
    scenario_id: input.fixture.scenario_class,
    source_fixture_id: input.observation.independent_source_hash,
    label_key: input.fixture.label_key,
    label_schema_version: input.fixture.label_schema_version,
    source_class: input.fixture.source_class,
    expected_disposition: input.fixture.expected.disposition,
    observed_disposition: input.observation.observed_disposition,
    candidate_produced: input.observation.candidate_produced,
    candidate_correct: input.observation.candidate_correct,
    typed_value_exact: input.observation.typed_value_exact,
    schema_valid: input.observation.schema_valid,
    subject_scope_correct: input.observation.subject_scope_correct,
    evidence_expected: input.fixture.expected.evidence_expected,
    evidence_valid: input.observation.evidence_valid,
    evidence_precise: input.observation.evidence_precise,
    contradiction_expected: input.fixture.expected.contradiction_expected,
    contradiction_detected: input.observation.contradiction_detected,
    contradiction_preserved: input.observation.contradiction_preserved,
    lifecycle_expected: input.fixture.expected.lifecycle_expected,
    lifecycle_correct: input.observation.lifecycle_correct,
    invalidation_expected: input.fixture.expected.invalidation_expected,
    invalidation_succeeded: input.observation.invalidation_succeeded,
    invalidation_latency_ms: input.observation.invalidation_latency_ms,
    stale_retrieval: input.observation.stale_retrieval,
    exact_retry_duplicate: input.observation.exact_retry_duplicate,
    latency_ms: input.observation.latency_ms,
    cost_microunits: input.observation.cost_microunits,
    storage: {
      row_count: input.observation.storage.row_count,
      row_bytes: input.observation.storage.row_bytes,
      index_bytes: input.observation.storage.index_bytes,
      embedding_bytes: input.observation.storage.embedding_bytes,
      projection_bytes: input.observation.storage.projection_bytes,
    },
    critical_zero_failures: input.criticalZeroFailures,
  }
}
