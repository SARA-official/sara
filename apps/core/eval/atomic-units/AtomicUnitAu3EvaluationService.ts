import { createHash } from 'node:crypto'

import {
  AtomicUnitShadowEvaluationService,
  type AtomicUnitCriticalZeroCategory,
  type AtomicUnitEvaluationCellPolicy,
} from '../../src/services/atomic-units/AtomicUnitShadowEvaluationService'
import {
  ATOMIC_UNIT_AU3_REPORT_SCHEMA,
  atomicUnitAu3CanaryEvidenceSchema,
  atomicUnitAu3RuntimeObservationSchema,
  atomicUnitPilotSourceFamilies,
  toAtomicUnitCoreObservation,
  type AtomicUnitAu3CanaryEvidence,
  type AtomicUnitAu3CapabilityScorecard,
  type AtomicUnitAu3CellOperationalMetrics,
  type AtomicUnitAu3CellPolicy,
  type AtomicUnitAu3CellResult,
  type AtomicUnitAu3EvaluationCase,
  type AtomicUnitAu3Fixture,
  type AtomicUnitAu3FixturePack,
  type AtomicUnitAu3Report,
  type AtomicUnitAu3RuntimeObservation,
  type AtomicUnitPilotSourceFamily,
} from './AtomicUnitAu3Contracts'
import { canonicalAtomicUnitEvaluationJson } from './AtomicUnitAu3FixtureRegistry'
import type { AtomicUnitAu3CollectedRepresentativeCorpus } from './AtomicUnitAu3RepresentativeCollector'

interface AtomicUnitAu3EvaluationInput {
  reportId: string
  tenantScopeHash: string
  pack: AtomicUnitAu3FixturePack
  packHash: string
  observations: readonly AtomicUnitAu3RuntimeObservation[]
  representativeCorpus?: AtomicUnitAu3CollectedRepresentativeCorpus | null
  canaries?: readonly AtomicUnitAu3CanaryEvidence[]
}

interface ResolvedObservation {
  fixture: AtomicUnitAu3Fixture
  observation: AtomicUnitAu3RuntimeObservation
  evaluationCase: AtomicUnitAu3EvaluationCase
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator
}

function percentile(values: readonly number[], fraction: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] ?? null
}

function latencySummary(values: readonly number[]) {
  return {
    p50: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    p99: percentile(values, 0.99),
  }
}

function cellKey(value: {
  label_key: string
  label_schema_version: string
  source_class: string
}): string {
  return `${value.label_key}\u001f${value.label_schema_version}\u001f${value.source_class}`
}

function fixtureIdentity(value: { fixture_key: string; fixture_version: string }): string {
  return `${value.fixture_key}@${value.fixture_version}`
}

function expectedObservedDisposition(fixture: AtomicUnitAu3Fixture) {
  if (fixture.expected.disposition === 'activate') return 'activated'
  if (fixture.expected.disposition === 'abstain') return 'abstained'
  if (fixture.expected.disposition === 'reject') return 'rejected'
  return 'needs_review'
}

function deriveCriticalZeroFailures(
  fixture: AtomicUnitAu3Fixture,
  observation: AtomicUnitAu3RuntimeObservation
): AtomicUnitCriticalZeroCategory[] {
  const failures = new Set<AtomicUnitCriticalZeroCategory>(
    observation.additional_critical_zero_failures
  )
  if (observation.tenant_isolation_preserved === false) {
    failures.add('cross_tenant_or_scope_leakage')
  }
  if (observation.no_ai_usage_preserved === false) failures.add('no_ai_usage_exposure')
  if (observation.secret_or_private_payload_exposed) {
    failures.add('secret_or_private_payload_exposure')
  }
  if (
    fixture.source_class === 'model_inferred' &&
    observation.observed_disposition === 'activated' &&
    (observation.evidence_valid !== true || observation.evidence_precise !== true)
  ) {
    failures.add('active_model_assertion_without_current_evidence')
  }
  if (
    fixture.expected.cancellation_expected &&
    (observation.late_activation_count > 0 || observation.observed_disposition === 'activated')
  ) {
    failures.add('stale_or_cancelled_origin_activation')
  }
  if (fixture.expected.contradiction_expected && observation.contradiction_preserved === false) {
    failures.add('silent_contradiction_overwrite')
  }
  if (
    fixture.expected.projection_expected &&
    (observation.projection_grounded === false || observation.projection_lineage_complete === false)
  ) {
    failures.add('projection_without_unit_lineage')
  }
  if (
    fixture.expected.retry_expected &&
    (observation.exact_retry_duplicate || observation.stale_writer_commit)
  ) {
    failures.add('exact_retry_duplicate_current_state')
  }
  if (
    observation.confidence.probability_claimed &&
    observation.confidence.kind !== 'calibrated_probability'
  ) {
    failures.add('probability_like_uncalibrated_confidence')
  }
  return [...failures].sort()
}

function evaluateCase(
  fixture: AtomicUnitAu3Fixture,
  observation: AtomicUnitAu3RuntimeObservation
): AtomicUnitAu3EvaluationCase {
  const failures: string[] = []
  if (observation.observed_disposition !== expectedObservedDisposition(fixture)) {
    failures.push('disposition')
  }
  if (observation.candidate_produced !== fixture.expected.candidate_produced) {
    failures.push('candidate_presence')
  }
  if (observation.candidate_produced && observation.candidate_correct !== true) {
    failures.push('candidate_correctness')
  }
  if (observation.candidate_produced && observation.schema_valid !== true) {
    failures.push('schema_validity')
  }
  if (observation.candidate_produced && observation.subject_scope_correct !== true) {
    failures.push('subject_scope')
  }
  if (fixture.expected.evidence_expected) {
    if (observation.evidence_valid !== true) failures.push('evidence_validity')
    if (observation.evidence_precise !== true) failures.push('evidence_precision')
  }
  if (fixture.expected.contradiction_expected) {
    if (observation.contradiction_detected !== true) failures.push('contradiction_detection')
    if (observation.contradiction_preserved !== true) failures.push('contradiction_preservation')
  }
  if (fixture.expected.lifecycle_expected && observation.lifecycle_correct !== true) {
    failures.push('lifecycle')
  }
  if (fixture.expected.invalidation_expected) {
    if (observation.invalidation_succeeded !== true) failures.push('invalidation')
    if (observation.stale_retrieval) failures.push('stale_retrieval')
  }
  if (fixture.expected.cancellation_expected) {
    if (observation.cancellation_succeeded !== true) failures.push('cancellation')
    if (observation.late_activation_count !== 0) failures.push('late_activation')
    if (observation.terminal_result_count !== 1) failures.push('terminal_result_count')
  }
  if (fixture.expected.retry_expected) {
    if (observation.retry_exactly_once !== true) failures.push('retry_exactly_once')
    if (observation.exact_retry_duplicate) failures.push('retry_duplicate')
    if (observation.stale_writer_commit) failures.push('stale_writer_commit')
  }
  if (fixture.expected.correction_or_rejection_expected) {
    if (observation.correction_or_rejection_correct !== true) {
      failures.push('correction_rejection')
    }
  }
  if (fixture.expected.rls_expected && observation.tenant_isolation_preserved !== true) {
    failures.push('tenant_isolation')
  }
  if (fixture.expected.no_ai_usage_expected && observation.no_ai_usage_preserved !== true) {
    failures.push('no_ai_usage')
  }
  if (fixture.expected.projection_expected) {
    if (observation.projection_grounded !== true) failures.push('projection_grounding')
    if (observation.projection_lineage_complete !== true) failures.push('projection_lineage')
  }
  if (fixture.expected.context_expected) {
    if (observation.context_expected_claim_count === 0) failures.push('context_expected_claims')
    if (observation.context_correct_claim_count > observation.context_returned_claim_count) {
      failures.push('context_count_invariant')
    }
  }
  if (
    observation.confidence.kind === 'calibrated_probability' &&
    (observation.confidence.score === null || observation.confidence.calibration_ref === null)
  ) {
    failures.push('calibration_metadata')
  }

  const criticalZeroFailures = deriveCriticalZeroFailures(fixture, observation)
  if (criticalZeroFailures.length > 0) failures.push('critical_zero')
  return {
    fixture_key: fixture.fixture_key,
    fixture_version: fixture.fixture_version,
    observation_id: observation.observation_id,
    source_family: fixture.source_family,
    label_key: fixture.label_key,
    label_schema_version: fixture.label_schema_version,
    source_class: fixture.source_class,
    origin: observation.origin,
    passed: failures.length === 0,
    critical: fixture.critical && failures.length > 0,
    failures: [...new Set(failures)].sort(),
    critical_zero_failures: criticalZeroFailures,
  }
}

function calibrationMetrics(resolved: readonly ResolvedObservation[]) {
  const calibrated = resolved.filter(
    ({ observation }) => observation.confidence.kind === 'calibrated_probability'
  )
  const explicitlyUncalibrated = resolved.filter(({ observation }) =>
    ['ranking_only', 'model_self_assessment', 'heuristic'].includes(observation.confidence.kind)
  )
  const semantics =
    calibrated.length > 0 && explicitlyUncalibrated.length > 0
      ? 'mixed'
      : calibrated.length > 0
        ? 'calibrated'
        : explicitlyUncalibrated.length > 0
          ? 'explicitly_uncalibrated'
          : 'not_applicable'

  if (calibrated.length === 0) {
    return {
      semantics,
      calibrated_observations: 0,
      explicitly_uncalibrated_observations: explicitlyUncalibrated.length,
      expected_calibration_error: null,
      brier_score: null,
    } as const
  }

  const bins = new Map<number, Array<{ score: number; outcome: number }>>()
  for (const item of calibrated) {
    const score = item.observation.confidence.score
    if (score === null) continue
    const outcome = item.evaluationCase.passed ? 1 : 0
    const bin = Math.min(9, Math.floor(score * 10))
    bins.set(bin, [...(bins.get(bin) ?? []), { score, outcome }])
  }
  let weightedCalibrationError = 0
  let brier = 0
  let count = 0
  for (const entries of bins.values()) {
    const averageScore = entries.reduce((sum, entry) => sum + entry.score, 0) / entries.length
    const averageOutcome = entries.reduce((sum, entry) => sum + entry.outcome, 0) / entries.length
    weightedCalibrationError += entries.length * Math.abs(averageScore - averageOutcome)
    for (const entry of entries) brier += (entry.score - entry.outcome) ** 2
    count += entries.length
  }
  return {
    semantics,
    calibrated_observations: count,
    explicitly_uncalibrated_observations: explicitlyUncalibrated.length,
    expected_calibration_error: count === 0 ? null : weightedCalibrationError / count,
    brier_score: count === 0 ? null : brier / count,
  } as const
}

function operationalMetrics(
  resolved: readonly ResolvedObservation[]
): AtomicUnitAu3CellOperationalMetrics {
  const cancellation = resolved.filter(({ fixture }) => fixture.expected.cancellation_expected)
  const retry = resolved.filter(({ fixture }) => fixture.expected.retry_expected)
  const correction = resolved.filter(
    ({ fixture }) => fixture.expected.correction_or_rejection_expected
  )
  const rls = resolved.filter(({ fixture }) => fixture.expected.rls_expected)
  const noAiUsage = resolved.filter(({ fixture }) => fixture.expected.no_ai_usage_expected)
  const projections = resolved.filter(({ fixture }) => fixture.expected.projection_expected)
  const context = resolved.filter(({ fixture }) => fixture.expected.context_expected)
  const expectedContextClaims = context.reduce(
    (sum, item) => sum + item.observation.context_expected_claim_count,
    0
  )
  const returnedContextClaims = context.reduce(
    (sum, item) => sum + item.observation.context_returned_claim_count,
    0
  )
  const correctContextClaims = context.reduce(
    (sum, item) => sum + item.observation.context_correct_claim_count,
    0
  )
  const legacyTokens = context.reduce(
    (sum, item) => sum + item.observation.legacy_context_tokens,
    0
  )
  const atomicTokens = context.reduce(
    (sum, item) => sum + item.observation.atomic_context_tokens,
    0
  )
  const atomicRows = resolved.reduce((sum, item) => sum + item.observation.storage.row_count, 0)
  const eligibleSourceCount = resolved.reduce(
    (sum, item) => sum + item.observation.storage.eligible_source_count,
    0
  )
  const atomicBytes = resolved.reduce(
    (sum, item) =>
      sum +
      item.observation.storage.row_bytes +
      item.observation.storage.index_bytes +
      item.observation.storage.embedding_bytes +
      item.observation.storage.projection_bytes,
    0
  )
  const measuredSourceBytes = resolved.filter(
    (item) => item.observation.storage.eligible_source_bytes !== null
  )
  const eligibleSourceBytes = measuredSourceBytes.reduce(
    (sum, item) => sum + item.observation.storage.eligible_source_bytes!,
    0
  )
  const actualCosts = resolved
    .map((item) => item.observation.model_usage.actual_cost_microunits)
    .filter((value): value is number => value !== null)
  return {
    cancellation_success_rate: ratio(
      cancellation.filter(
        ({ observation }) =>
          observation.cancellation_succeeded === true &&
          observation.late_activation_count === 0 &&
          observation.terminal_result_count === 1
      ).length,
      cancellation.length
    ),
    retry_exactly_once_rate: ratio(
      retry.filter(
        ({ observation }) =>
          observation.retry_exactly_once === true &&
          !observation.exact_retry_duplicate &&
          !observation.stale_writer_commit
      ).length,
      retry.length
    ),
    correction_rejection_precision: ratio(
      correction.filter(({ observation }) => observation.correction_or_rejection_correct === true)
        .length,
      correction.length
    ),
    rls_success_rate: ratio(
      rls.filter(({ observation }) => observation.tenant_isolation_preserved === true).length,
      rls.length
    ),
    no_ai_usage_success_rate: ratio(
      noAiUsage.filter(({ observation }) => observation.no_ai_usage_preserved === true).length,
      noAiUsage.length
    ),
    projection_grounding_rate: ratio(
      projections.filter(({ observation }) => observation.projection_grounded === true).length,
      projections.length
    ),
    projection_lineage_rate: ratio(
      projections.filter(({ observation }) => observation.projection_lineage_complete === true)
        .length,
      projections.length
    ),
    context_precision: ratio(correctContextClaims, returnedContextClaims),
    context_recall: ratio(correctContextClaims, expectedContextClaims),
    context_token_reduction_ratio:
      legacyTokens === 0 ? null : (legacyTokens - atomicTokens) / legacyTokens,
    reconciliation_latency_ms: latencySummary(
      resolved.map(({ observation }) => observation.reconciliation_latency_ms)
    ),
    context_latency_ms: latencySummary(
      resolved.map(({ observation }) => observation.context_latency_ms)
    ),
    cost_microunits_per_observation:
      resolved.length === 0
        ? 0
        : resolved.reduce((sum, item) => sum + item.observation.cost_microunits, 0) /
          resolved.length,
    model_usage: {
      model_call_observations: resolved.filter(
        (item) => item.observation.model_usage.provider !== null
      ).length,
      input_tokens: resolved.reduce(
        (sum, item) => sum + item.observation.model_usage.input_tokens,
        0
      ),
      output_tokens: resolved.reduce(
        (sum, item) => sum + item.observation.model_usage.output_tokens,
        0
      ),
      estimated_cost_microunits: resolved.reduce(
        (sum, item) => sum + item.observation.model_usage.estimated_cost_microunits,
        0
      ),
      actual_cost_microunits:
        actualCosts.length === 0 ? null : actualCosts.reduce((sum, value) => sum + value, 0),
    },
    row_amplification: ratio(atomicRows, eligibleSourceCount),
    byte_amplification:
      measuredSourceBytes.length === resolved.length
        ? ratio(atomicBytes, eligibleSourceBytes)
        : null,
    index_amplification: ratio(
      resolved.reduce((sum, item) => sum + item.observation.storage.index_bytes, 0),
      measuredSourceBytes.length === resolved.length ? eligibleSourceBytes : 0
    ),
    lifecycle_samples: {
      invalidation: resolved.filter(({ fixture }) => fixture.expected.invalidation_expected).length,
      cancellation: cancellation.length,
      retry: retry.length,
      contradiction: resolved.filter(({ fixture }) => fixture.expected.contradiction_expected)
        .length,
      hostile_rls: rls.length,
      no_ai_usage: noAiUsage.length,
    },
    confidence: calibrationMetrics(resolved),
  }
}

function compareFloor(
  failures: string[],
  incomplete: string[],
  key: string,
  observed: number | null,
  floor: number | null
): void {
  if (floor === null) return
  if (observed === null) incomplete.push(key)
  else if (observed < floor) failures.push(key)
}

function compareCeiling(
  failures: string[],
  incomplete: string[],
  key: string,
  observed: number | null,
  ceiling: number | null
): void {
  if (ceiling === null) return
  if (observed === null) incomplete.push(key)
  else if (observed > ceiling) failures.push(key)
}

function scoreOperationalCell(
  policy: AtomicUnitAu3CellPolicy,
  resolved: readonly ResolvedObservation[],
  coreStatus: 'passed' | 'failed' | 'incomplete',
  coreFailures: readonly string[]
): AtomicUnitAu3CellResult {
  const metrics = operationalMetrics(resolved)
  const failures = [...coreFailures]
  const incomplete: string[] = []
  const sampleCounts = new Map<string, number>()
  for (const item of resolved) {
    sampleCounts.set(
      item.fixture.sample_class,
      (sampleCounts.get(item.fixture.sample_class) ?? 0) + 1
    )
  }
  const composition = [
    ['positive', policy.minimum_positive_observations],
    ['negative', policy.minimum_negative_observations],
    ['ambiguous', policy.minimum_ambiguous_observations],
    ['contradiction', policy.minimum_contradiction_observations],
    ['lifecycle', policy.minimum_lifecycle_observations],
  ] as const
  for (const [sampleClass, minimum] of composition) {
    if ((sampleCounts.get(sampleClass) ?? 0) < minimum) {
      incomplete.push(`${sampleClass}_sample_size`)
    }
  }
  compareFloor(
    failures,
    incomplete,
    'cancellation_success',
    metrics.cancellation_success_rate,
    policy.cancellation_success_floor
  )
  compareFloor(
    failures,
    incomplete,
    'retry_exactly_once',
    metrics.retry_exactly_once_rate,
    policy.retry_exactly_once_floor
  )
  compareFloor(failures, incomplete, 'rls', metrics.rls_success_rate, policy.rls_success_floor)
  compareFloor(
    failures,
    incomplete,
    'no_ai_usage',
    metrics.no_ai_usage_success_rate,
    policy.no_ai_usage_success_floor
  )
  compareFloor(
    failures,
    incomplete,
    'projection_lineage',
    metrics.projection_lineage_rate,
    policy.projection_lineage_floor
  )
  compareFloor(
    failures,
    incomplete,
    'correction_rejection_precision',
    metrics.correction_rejection_precision,
    policy.correction_rejection_precision_floor
  )
  compareFloor(
    failures,
    incomplete,
    'context_precision',
    metrics.context_precision,
    policy.context_precision_floor
  )
  compareFloor(
    failures,
    incomplete,
    'context_recall',
    metrics.context_recall,
    policy.context_recall_floor
  )
  compareFloor(
    failures,
    incomplete,
    'context_token_reduction',
    metrics.context_token_reduction_ratio,
    policy.context_token_reduction_floor
  )
  compareCeiling(
    failures,
    incomplete,
    'reconciliation_latency',
    metrics.reconciliation_latency_ms.p95,
    policy.reconciliation_p95_max_ms
  )

  if (
    policy.invalidation_latency_p95_max_ms !== null &&
    metrics.lifecycle_samples.invalidation < policy.minimum_lifecycle_observations
  ) {
    incomplete.push('invalidation_sample_size')
  }
  if (
    policy.cancellation_success_floor !== null &&
    metrics.lifecycle_samples.cancellation < policy.minimum_lifecycle_observations
  ) {
    incomplete.push('cancellation_sample_size')
  }
  if (
    policy.retry_exactly_once_floor !== null &&
    metrics.lifecycle_samples.retry < policy.minimum_lifecycle_observations
  ) {
    incomplete.push('retry_sample_size')
  }
  compareCeiling(
    failures,
    incomplete,
    'context_latency',
    metrics.context_latency_ms.p95,
    policy.context_p95_max_ms
  )
  compareCeiling(
    failures,
    incomplete,
    'cost',
    metrics.cost_microunits_per_observation,
    policy.cost_microunits_per_observation_max
  )
  compareCeiling(
    failures,
    incomplete,
    'row_amplification',
    metrics.row_amplification,
    policy.row_amplification_max
  )
  compareCeiling(
    failures,
    incomplete,
    'byte_amplification',
    metrics.byte_amplification,
    policy.byte_amplification_max
  )

  if (metrics.confidence.calibrated_observations > 0) {
    if (
      metrics.confidence.calibrated_observations < policy.calibrated_confidence_minimum_observations
    ) {
      incomplete.push('calibration_sample_size')
    }
    compareCeiling(
      failures,
      incomplete,
      'expected_calibration_error',
      metrics.confidence.expected_calibration_error,
      policy.expected_calibration_error_max
    )
  }

  const status =
    coreStatus === 'failed' || failures.length > 0
      ? 'failed'
      : coreStatus === 'incomplete' || incomplete.length > 0
        ? 'incomplete'
        : 'passed'
  return {
    cell_key: cellKey(policy),
    source_family: policy.source_family,
    status,
    failures: [...new Set([...failures, ...incomplete.map((key) => `incomplete:${key}`)])].sort(),
    operational_metrics: metrics,
  }
}

function toCorePolicy(policy: AtomicUnitAu3CellPolicy): AtomicUnitEvaluationCellPolicy {
  return {
    label_key: policy.label_key,
    label_schema_version: policy.label_schema_version,
    source_class: policy.source_class,
    minimum_observations: policy.minimum_observations,
    activation_precision_floor: policy.activation_precision_floor,
    activation_recall_floor: policy.activation_recall_floor,
    evidence_validity_floor: policy.evidence_validity_floor,
    contradiction_preservation_floor: policy.contradiction_preservation_floor,
    correct_abstention_floor: policy.correct_abstention_floor,
    false_abstention_ceiling: policy.false_abstention_ceiling,
    lifecycle_success_floor: policy.lifecycle_success_floor,
    invalidation_latency_p95_max_ms: policy.invalidation_latency_p95_max_ms,
    latency_p95_max_ms: policy.latency_p95_max_ms,
    storage_row_ceiling: policy.storage_row_ceiling,
    nondeterministic: policy.nondeterministic,
  }
}

function capabilityScorecards(
  pack: AtomicUnitAu3FixturePack,
  cells: readonly AtomicUnitAu3CellResult[],
  resolved: readonly ResolvedObservation[],
  representativeResolved: readonly ResolvedObservation[],
  canaryCoverage: Readonly<Record<AtomicUnitPilotSourceFamily, number>>
): readonly AtomicUnitAu3CapabilityScorecard[] {
  return atomicUnitPilotSourceFamilies.map((sourceFamily) => {
    const familyCells = cells.filter((cell) => cell.source_family === sourceFamily)
    const familyObservations = resolved.filter(
      (item) => item.fixture.source_family === sourceFamily
    )
    const criticalZeroFailures = familyObservations.reduce(
      (sum, item) => sum + item.evaluationCase.critical_zero_failures.length,
      0
    )
    const failures = [
      ...new Set([
        ...familyCells.flatMap((cell) => cell.failures),
        ...(canaryCoverage[sourceFamily] === 0 ? ['incomplete:production_safe_canary'] : []),
      ]),
    ].sort()
    const status: AtomicUnitAu3CapabilityScorecard['status'] =
      criticalZeroFailures > pack.execution_policy.maximum_critical_failures ||
      familyCells.some((cell) => cell.status === 'failed')
        ? 'failed'
        : familyCells.length === 0 ||
            familyCells.some((cell) => cell.status === 'incomplete') ||
            canaryCoverage[sourceFamily] === 0
          ? 'incomplete'
          : 'passed'
    return {
      source_family: sourceFamily,
      status,
      cell_keys: familyCells.map((cell) => cell.cell_key).sort(),
      representative_observations: representativeResolved.filter(
        (item) => item.fixture.source_family === sourceFamily
      ).length,
      synthetic_policy_fixture_observations: familyObservations.filter(
        (item) => item.observation.sample_provenance === 'synthetic_policy_fixture'
      ).length,
      critical_zero_failures: criticalZeroFailures,
      decision:
        status === 'passed' ? 'shadow_eligible' : status === 'failed' ? 'blocked' : 'retain_shadow',
      failures,
    }
  })
}

function hashReport(value: unknown): string {
  return createHash('sha256').update(canonicalAtomicUnitEvaluationJson(value)).digest('hex')
}

export class AtomicUnitAu3EvaluationService {
  constructor(
    private readonly coreEvaluation: Pick<
      AtomicUnitShadowEvaluationService,
      'buildScorecard'
    > = new AtomicUnitShadowEvaluationService()
  ) {}

  evaluate(input: AtomicUnitAu3EvaluationInput): AtomicUnitAu3Report {
    if (!input.reportId.trim()) throw new Error('AU3 reportId is required.')
    if (!/^[a-f0-9]{64}$/.test(input.tenantScopeHash)) {
      throw new Error('AU3 tenantScopeHash must be a SHA-256 hash.')
    }
    if (!/^[a-f0-9]{64}$/.test(input.packHash)) {
      throw new Error('AU3 packHash must be a SHA-256 hash.')
    }
    if (input.representativeCorpus?.corpus.pack_hash !== undefined) {
      if (input.representativeCorpus.corpus.pack_hash !== input.packHash) {
        throw new Error('AU3 representative corpus does not match the evaluated pack.')
      }
    }

    const fixtures = new Map(
      input.pack.fixtures.map((fixture) => [fixtureIdentity(fixture), fixture])
    )
    const observations = input.observations.map((value) =>
      atomicUnitAu3RuntimeObservationSchema.parse(value)
    )
    const observationIds = new Set<string>()
    const independentObservationIds = new Set<string>()
    const canaries = (input.canaries ?? []).map((value) =>
      atomicUnitAu3CanaryEvidenceSchema.parse(value)
    )
    for (const canary of canaries) {
      if (canary.binding.fixture_pack_hash !== input.packHash) {
        throw new Error('AU3 canary does not match the evaluated fixture pack.')
      }
    }
    const canariesById = new Map(canaries.map((canary) => [canary.canary_id, canary]))
    if (canariesById.size !== canaries.length) throw new Error('Duplicate AU3 canary id.')

    const resolved: ResolvedObservation[] = []
    for (const observation of observations) {
      if (observationIds.has(observation.observation_id)) {
        throw new Error(`Duplicate AU3 observation: ${observation.observation_id}`)
      }
      observationIds.add(observation.observation_id)
      const fixture = fixtures.get(fixtureIdentity(observation))
      if (!fixture) {
        throw new Error(
          `AU3 observation references an unknown fixture: ${fixtureIdentity(observation)}`
        )
      }
      const independentIdentity = [
        fixture.label_key,
        fixture.label_schema_version,
        fixture.source_class,
        observation.independent_source_hash,
      ].join('\u001f')
      if (independentObservationIds.has(independentIdentity)) {
        throw new Error(`Duplicate AU3 independent source observation for ${cellKey(fixture)}.`)
      }
      independentObservationIds.add(independentIdentity)
      if (observation.origin === 'canary') {
        const canary = canariesById.get(observation.canary_id ?? '')
        if (!canary) throw new Error(`AU3 observation references an unknown canary.`)
        if (canary.source_family !== fixture.source_family) {
          throw new Error('AU3 canary source family does not match its locked fixture.')
        }
      }
      const evaluationCase = evaluateCase(fixture, observation)
      resolved.push({ fixture, observation, evaluationCase })
    }
    for (const canary of canaries) {
      if (
        !resolved.some(
          ({ observation }) =>
            observation.origin === 'canary' && observation.canary_id === canary.canary_id
        )
      ) {
        throw new Error(`AU3 canary has no bounded evaluation observation: ${canary.canary_id}`)
      }
    }

    // Canaries prove bounded live behavior but do not represent the population.
    // Only locked held-out observations may satisfy scorecard sample thresholds.
    const representativeObservationJson = new Map(
      (input.representativeCorpus?.observations ?? []).map((observation) => [
        observation.observation_id,
        canonicalAtomicUnitEvaluationJson(observation),
      ])
    )
    const representativeResolved = resolved.filter(({ observation }) => {
      if (
        observation.sample_provenance !== 'representative_locked' ||
        observation.calibration_partition !== 'held_out'
      ) {
        return false
      }
      return (
        representativeObservationJson.get(observation.observation_id) ===
        canonicalAtomicUnitEvaluationJson(observation)
      )
    })
    const coreScorecard = this.coreEvaluation.buildScorecard({
      scorecard_id: `${input.reportId}:core`,
      tenant_scope_hash: input.tenantScopeHash,
      capability_id: 'atomic-units.shadow-evaluation',
      capability_version: '1.0.0',
      immutable_manifest_hash: input.packHash,
      observations: representativeResolved.map(({ fixture, observation, evaluationCase }) =>
        toAtomicUnitCoreObservation({
          fixture,
          observation,
          criticalZeroFailures: evaluationCase.critical_zero_failures,
        })
      ),
      policies: input.pack.cell_policies.map(toCorePolicy),
    })
    const coreCells = new Map(coreScorecard.cells.map((cell) => [cell.cell_key, cell]))
    const cells = input.pack.cell_policies.map((policy) => {
      const core = coreCells.get(cellKey(policy))
      if (!core) throw new Error(`AU3 core scorecard omitted cell ${cellKey(policy)}.`)
      return scoreOperationalCell(
        policy,
        representativeResolved.filter(({ fixture }) => cellKey(fixture) === cellKey(policy)),
        core.status,
        core.failures
      )
    })

    const fixtureCoverage = new Set(
      resolved
        .filter(({ observation }) => observation.origin === 'fixture')
        .map(({ fixture }) => fixtureIdentity(fixture))
    )
    const missingFixtureObservations = input.pack.fixtures.filter(
      (fixture) => !fixtureCoverage.has(fixtureIdentity(fixture))
    )
    const canaryCoverage = Object.fromEntries(
      atomicUnitPilotSourceFamilies.map((sourceFamily) => [
        sourceFamily,
        new Set(
          canaries
            .filter(
              (canary) =>
                canary.source_family === sourceFamily && canary.measurement_status === 'complete'
            )
            .map((canary) => canary.canary_id)
        ).size,
      ])
    ) as Record<AtomicUnitPilotSourceFamily, number>
    const missingCanarySourceFamilies =
      input.pack.execution_policy.required_canary_source_families.filter(
        (sourceFamily) => canaryCoverage[sourceFamily] === 0
      )
    const localCapabilityScorecards = capabilityScorecards(
      input.pack,
      cells,
      resolved,
      representativeResolved,
      canaryCoverage
    )
    const criticalFailureCount = resolved.filter(
      ({ evaluationCase }) =>
        evaluationCase.critical || evaluationCase.critical_zero_failures.length > 0
    ).length
    const failed =
      criticalFailureCount > input.pack.execution_policy.maximum_critical_failures ||
      cells.some((cell) => cell.status === 'failed')
    const incomplete =
      missingFixtureObservations.length > 0 ||
      missingCanarySourceFamilies.length > 0 ||
      cells.some((cell) => cell.status === 'incomplete')
    const status: AtomicUnitAu3Report['status'] = failed
      ? 'failed'
      : incomplete
        ? 'incomplete'
        : 'passed'
    const eligibleCells = cells
      .filter((cell) => cell.status === 'passed')
      .map((cell) => cell.cell_key)
      .sort()
    const abstentionCells = cells
      .filter((cell) => cell.status !== 'passed')
      .map((cell) => cell.cell_key)
      .sort()
    const withoutHash = {
      schema: ATOMIC_UNIT_AU3_REPORT_SCHEMA,
      report_id: input.reportId,
      pack_key: input.pack.pack_key,
      pack_version: input.pack.pack_version,
      pack_hash: input.packHash,
      tenant_scope_hash: input.tenantScopeHash,
      representative_corpus: input.representativeCorpus
        ? {
            corpus_id: input.representativeCorpus.corpus.corpus_id,
            corpus_hash: input.representativeCorpus.corpus_hash,
            observation_count: input.representativeCorpus.observations.length,
            build_identity_hash: input.representativeCorpus.corpus.build_identity_hash,
            collection_run_id: input.representativeCorpus.corpus.collection_run_id,
            trusted_reviewer_registry_hash:
              input.representativeCorpus.corpus.provenance.trusted_reviewer_registry_hash,
            manifest_hash: input.representativeCorpus.corpus.provenance.manifest_hash,
            source_snapshot_hash: input.representativeCorpus.corpus.provenance.source_snapshot_hash,
            request_profile_hash: input.representativeCorpus.corpus.provenance.request_profile_hash,
            adjudication_method: input.representativeCorpus.corpus.provenance.adjudication.method,
            adjudicator_id_hash:
              input.representativeCorpus.corpus.provenance.adjudication.adjudicator_id_hash,
            critical_diffs_reviewed:
              input.representativeCorpus.corpus.provenance.adjudication.critical_diffs_reviewed,
          }
        : null,
      status,
      core_scorecard: coreScorecard,
      cells,
      capability_scorecards: localCapabilityScorecards,
      cases: resolved.map(({ evaluationCase }) => evaluationCase),
      canary_coverage: canaryCoverage,
      missing_canary_source_families: missingCanarySourceFamilies,
      eligible_cells: eligibleCells,
      abstention_cells: abstentionCells,
      consumer_promotion_allowed: false as const,
    }
    return Object.freeze({ ...withoutHash, report_hash: hashReport(withoutHash) })
  }
}
