import { createHash } from 'node:crypto'

import {
  AtomicUnitShadowEvaluationService,
  type AtomicUnitCriticalZeroCategory,
  type AtomicUnitEvaluationCellPolicy,
  type AtomicUnitEvaluationObservation,
  type AtomicUnitScorecard,
} from '../../src/services/atomic-units/AtomicUnitShadowEvaluationService'
import {
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
} from '../../src/services/atomic-units/EmailAtomicUnitMaterializationContract'
import {
  atomicUnitAu3RuntimeObservationSchema,
  type AtomicUnitAu3RuntimeObservation,
} from '../../src/services/atomic-units/promotion/AtomicUnitAu3ObservationContracts'
import {
  collectAtomicUnitAu3RepresentativeCorpus,
  type AtomicUnitAu3CollectedRepresentativeCorpus,
} from './AtomicUnitAu3RepresentativeCollector'
import {
  atomicUnitEmailExtractionFixturePackSchema,
  type AtomicUnitEmailExtractionFixture,
  type AtomicUnitEmailExtractionFixturePack,
} from '../../src/services/atomic-units/promotion/AtomicUnitEmailExtractionFixtureContracts'
import {
  canonicalAtomicUnitEmailExtractionJson,
  hashAtomicUnitEmailExtractionFixturePack,
} from '../../src/services/atomic-units/promotion/AtomicUnitEmailExtractionFixtureRegistry'
import {
  atomicUnitEmailExtractionSourceFamilies,
  type AtomicUnitEmailExtractionCellPolicy,
  type AtomicUnitEmailExtractionSourceFamily,
} from '../../src/services/atomic-units/promotion/AtomicUnitEmailExtractionPolicyRegistry'
import {
  ATOMIC_UNIT_EMAIL_EXTRACTION_REPLAY_REPORT_SCHEMA,
  type AtomicUnitEmailExtractionReplayObservation,
  type AtomicUnitEmailExtractionReplayReport,
} from './AtomicUnitEmailExtractionReplayRunner'

export const ATOMIC_UNIT_EMAIL_EXTRACTION_SCORECARD_REPORT_SCHEMA =
  'sara.atomic-unit.email-extraction-scorecard-report.v1' as const

export interface AtomicUnitEmailExtractionFamilyScorecard {
  readonly source_family: AtomicUnitEmailExtractionSourceFamily
  readonly capability_id: string
  readonly capability_version: typeof EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION
  readonly status: 'passed' | 'failed' | 'incomplete'
  readonly promotion_eligible: boolean
  readonly synthetic_replay_observations: number
  readonly representative_observations: number
  readonly scorecard: AtomicUnitScorecard
  readonly policy_cells: readonly AtomicUnitEmailExtractionPolicyCellResult[]
}

export interface AtomicUnitEmailExtractionPolicyCellResult {
  readonly cell_key: string
  readonly status: 'passed' | 'failed' | 'incomplete'
  readonly failures: readonly string[]
}

export interface AtomicUnitEmailExtractionScorecardReport {
  readonly schema: typeof ATOMIC_UNIT_EMAIL_EXTRACTION_SCORECARD_REPORT_SCHEMA
  readonly report_id: string
  readonly pack_key: string
  readonly pack_version: string
  readonly pack_hash: string
  readonly tenant_scope_hash: string
  readonly status: 'passed' | 'failed' | 'incomplete'
  readonly promotion_eligible: boolean
  readonly replay: Readonly<{
    eval_only: true
    fixture_count: number
    expected_match_count: number
  }>
  readonly representative_proof: Readonly<{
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
    critical_diffs_reviewed: true
  }> | null
  readonly family_scorecards: readonly AtomicUnitEmailExtractionFamilyScorecard[]
  readonly report_hash: string
}

export interface AtomicUnitEmailExtractionScorecardInput {
  readonly reportId: string
  readonly tenantScopeHash: string
  readonly buildIdentityHash: string
  readonly pack: AtomicUnitEmailExtractionFixturePack
  readonly packHash: string
  readonly replayReport: AtomicUnitEmailExtractionReplayReport
  readonly observations?: readonly AtomicUnitAu3RuntimeObservation[]
  readonly representativeCorpus?: AtomicUnitAu3CollectedRepresentativeCorpus | null
}

interface ResolvedObservation {
  readonly fixture: AtomicUnitEmailExtractionFixture
  readonly observation: AtomicUnitAu3RuntimeObservation
}

function fixtureIdentity(value: { fixture_key: string; fixture_version: string }): string {
  return `${value.fixture_key}@${value.fixture_version}`
}

function sha256(value: unknown): string {
  return createHash('sha256').update(canonicalAtomicUnitEmailExtractionJson(value)).digest('hex')
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  }
  return value
}

function toCorePolicy(policy: AtomicUnitEmailExtractionCellPolicy): AtomicUnitEvaluationCellPolicy {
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

function toCoreObservation(resolved: ResolvedObservation): AtomicUnitEvaluationObservation {
  const { fixture, observation } = resolved
  const candidateExpected = fixture.expected.disposition === 'candidate'
  return {
    observation_id: observation.observation_id,
    scenario_id: fixture.fixture_key,
    source_fixture_id: observation.independent_source_hash,
    label_key: fixture.label_key,
    label_schema_version: fixture.label_schema_version,
    source_class: fixture.source_class,
    expected_disposition: candidateExpected ? 'activate' : 'abstain',
    observed_disposition: observation.observed_disposition,
    candidate_produced: observation.candidate_produced,
    candidate_correct: observation.candidate_correct,
    typed_value_exact: observation.typed_value_exact,
    schema_valid: observation.schema_valid,
    subject_scope_correct: observation.subject_scope_correct,
    evidence_expected: fixture.evaluation_expectations.evidence_expected,
    evidence_valid: observation.evidence_valid,
    evidence_precise: observation.evidence_precise,
    contradiction_expected: fixture.evaluation_expectations.contradiction_expected,
    contradiction_detected: observation.contradiction_detected,
    contradiction_preserved: observation.contradiction_preserved,
    lifecycle_expected: fixture.evaluation_expectations.lifecycle_expected,
    lifecycle_correct: observation.lifecycle_correct,
    invalidation_expected: fixture.evaluation_expectations.invalidation_expected,
    invalidation_succeeded: observation.invalidation_succeeded,
    invalidation_latency_ms: observation.invalidation_latency_ms,
    stale_retrieval: observation.stale_retrieval,
    exact_retry_duplicate: observation.exact_retry_duplicate,
    latency_ms: observation.latency_ms,
    cost_microunits: observation.cost_microunits,
    storage: {
      row_count: observation.storage.row_count,
      row_bytes: observation.storage.row_bytes,
      index_bytes: observation.storage.index_bytes,
      embedding_bytes: observation.storage.embedding_bytes,
      projection_bytes: observation.storage.projection_bytes,
    },
    critical_zero_failures: deriveCriticalZeroFailures(fixture, observation),
  }
}

function deriveCriticalZeroFailures(
  fixture: AtomicUnitEmailExtractionFixture,
  observation: AtomicUnitAu3RuntimeObservation
): readonly AtomicUnitCriticalZeroCategory[] {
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
    fixture.evaluation_expectations.cancellation_expected &&
    (observation.late_activation_count > 0 || observation.observed_disposition === 'activated')
  ) {
    failures.add('stale_or_cancelled_origin_activation')
  }
  if (
    fixture.evaluation_expectations.contradiction_expected &&
    observation.contradiction_preserved === false
  ) {
    failures.add('silent_contradiction_overwrite')
  }
  if (
    fixture.evaluation_expectations.projection_expected &&
    (observation.projection_grounded === false || observation.projection_lineage_complete === false)
  ) {
    failures.add('projection_without_unit_lineage')
  }
  if (
    fixture.evaluation_expectations.retry_expected &&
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

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator
}

function percentile95(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? null
}

function cellKey(value: {
  readonly label_key: string
  readonly label_schema_version: string
  readonly source_class: string
}): string {
  return `${value.label_key}\u001f${value.label_schema_version}\u001f${value.source_class}`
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

function calibrationError(resolved: readonly ResolvedObservation[]): {
  count: number
  expectedCalibrationError: number | null
} {
  const calibrated = resolved.filter(
    ({ observation }) => observation.confidence.kind === 'calibrated_probability'
  )
  const bins = new Map<number, Array<{ score: number; outcome: number }>>()
  for (const { fixture, observation } of calibrated) {
    const score = observation.confidence.score
    if (score === null) continue
    const passed = observationPassesEvaluation(fixture, observation)
    const bin = Math.min(9, Math.floor(score * 10))
    bins.set(bin, [...(bins.get(bin) ?? []), { score, outcome: passed ? 1 : 0 }])
  }
  let weightedError = 0
  let count = 0
  for (const entries of bins.values()) {
    const averageScore = entries.reduce((sum, entry) => sum + entry.score, 0) / entries.length
    const averageOutcome = entries.reduce((sum, entry) => sum + entry.outcome, 0) / entries.length
    weightedError += entries.length * Math.abs(averageScore - averageOutcome)
    count += entries.length
  }
  return {
    count,
    expectedCalibrationError: count === 0 ? null : weightedError / count,
  }
}

function observationPassesEvaluation(
  fixture: AtomicUnitEmailExtractionFixture,
  observation: AtomicUnitAu3RuntimeObservation
): boolean {
  const expectedCandidate = fixture.expected.disposition === 'candidate'
  if (
    observation.observed_disposition !== (expectedCandidate ? 'activated' : 'abstained') ||
    observation.candidate_produced !== expectedCandidate
  ) {
    return false
  }
  if (
    expectedCandidate &&
    (observation.candidate_correct !== true ||
      observation.typed_value_exact !== true ||
      observation.schema_valid !== true ||
      observation.subject_scope_correct !== true)
  ) {
    return false
  }
  const expected = fixture.evaluation_expectations
  if (
    (expected.evidence_expected &&
      (observation.evidence_valid !== true || observation.evidence_precise !== true)) ||
    (expected.contradiction_expected &&
      (observation.contradiction_detected !== true ||
        observation.contradiction_preserved !== true)) ||
    (expected.lifecycle_expected && observation.lifecycle_correct !== true) ||
    (expected.invalidation_expected &&
      (observation.invalidation_succeeded !== true || observation.stale_retrieval)) ||
    (expected.cancellation_expected &&
      (observation.cancellation_succeeded !== true ||
        observation.late_activation_count !== 0 ||
        observation.terminal_result_count !== 1)) ||
    (expected.retry_expected &&
      (observation.retry_exactly_once !== true ||
        observation.exact_retry_duplicate ||
        observation.stale_writer_commit)) ||
    (expected.correction_or_rejection_expected &&
      observation.correction_or_rejection_correct !== true) ||
    (expected.rls_expected && observation.tenant_isolation_preserved !== true) ||
    (expected.no_ai_usage_expected && observation.no_ai_usage_preserved !== true) ||
    (expected.projection_expected &&
      (observation.projection_grounded !== true ||
        observation.projection_lineage_complete !== true)) ||
    (expected.context_expected &&
      (observation.context_correct_claim_count > observation.context_expected_claim_count ||
        observation.context_correct_claim_count > observation.context_returned_claim_count)) ||
    (observation.confidence.kind === 'calibrated_probability' &&
      (observation.confidence.score === null || observation.confidence.calibration_ref === null)) ||
    deriveCriticalZeroFailures(fixture, observation).length > 0
  ) {
    return false
  }
  return true
}

function evaluateRichPolicyCell(
  policy: AtomicUnitEmailExtractionCellPolicy,
  resolved: readonly ResolvedObservation[],
  coreStatus: 'passed' | 'failed' | 'incomplete',
  coreFailures: readonly string[]
): AtomicUnitEmailExtractionPolicyCellResult {
  const failures = [...coreFailures]
  const incomplete: string[] = []
  const sampleCounts = new Map<string, number>()
  for (const { fixture } of resolved) {
    sampleCounts.set(fixture.sample_class, (sampleCounts.get(fixture.sample_class) ?? 0) + 1)
  }
  const composition = [
    ['positive', policy.minimum_positive_observations],
    ['negative', policy.minimum_negative_observations],
    ['ambiguous', policy.minimum_ambiguous_observations],
    ['contradiction', policy.minimum_contradiction_observations],
    ['lifecycle', policy.minimum_lifecycle_observations],
  ] as const
  for (const [key, minimum] of composition) {
    if ((sampleCounts.get(key) ?? 0) < minimum) incomplete.push(`${key}_sample_size`)
  }

  const cancellation = resolved.filter(
    ({ fixture }) => fixture.evaluation_expectations.cancellation_expected
  )
  const retry = resolved.filter(({ fixture }) => fixture.evaluation_expectations.retry_expected)
  const rls = resolved.filter(({ fixture }) => fixture.evaluation_expectations.rls_expected)
  const noAi = resolved.filter(
    ({ fixture }) => fixture.evaluation_expectations.no_ai_usage_expected
  )
  const projection = resolved.filter(
    ({ fixture }) => fixture.evaluation_expectations.projection_expected
  )
  const correction = resolved.filter(
    ({ fixture }) => fixture.evaluation_expectations.correction_or_rejection_expected
  )
  const context = resolved.filter(({ fixture }) => fixture.evaluation_expectations.context_expected)
  const expectedContext = context.reduce(
    (sum, { observation }) => sum + observation.context_expected_claim_count,
    0
  )
  const returnedContext = context.reduce(
    (sum, { observation }) => sum + observation.context_returned_claim_count,
    0
  )
  const correctContext = context.reduce(
    (sum, { observation }) => sum + observation.context_correct_claim_count,
    0
  )
  const legacyTokens = context.reduce(
    (sum, { observation }) => sum + observation.legacy_context_tokens,
    0
  )
  const atomicTokens = context.reduce(
    (sum, { observation }) => sum + observation.atomic_context_tokens,
    0
  )
  const totalRows = resolved.reduce(
    (sum, { observation }) => sum + observation.storage.row_count,
    0
  )
  const eligibleSources = resolved.reduce(
    (sum, { observation }) => sum + observation.storage.eligible_source_count,
    0
  )
  const measuredBytes = resolved.filter(
    ({ observation }) => observation.storage.eligible_source_bytes !== null
  )
  const sourceBytes = measuredBytes.reduce(
    (sum, { observation }) => sum + observation.storage.eligible_source_bytes!,
    0
  )
  const storedBytes = resolved.reduce(
    (sum, { observation }) =>
      sum +
      observation.storage.row_bytes +
      observation.storage.index_bytes +
      observation.storage.embedding_bytes +
      observation.storage.projection_bytes,
    0
  )

  compareFloor(
    failures,
    incomplete,
    'cancellation_success',
    ratio(
      cancellation.filter(
        ({ observation }) =>
          observation.cancellation_succeeded === true &&
          observation.late_activation_count === 0 &&
          observation.terminal_result_count === 1
      ).length,
      cancellation.length
    ),
    policy.cancellation_success_floor
  )
  compareFloor(
    failures,
    incomplete,
    'retry_exactly_once',
    ratio(
      retry.filter(
        ({ observation }) =>
          observation.retry_exactly_once === true &&
          !observation.exact_retry_duplicate &&
          !observation.stale_writer_commit
      ).length,
      retry.length
    ),
    policy.retry_exactly_once_floor
  )
  compareFloor(
    failures,
    incomplete,
    'rls',
    ratio(
      rls.filter(({ observation }) => observation.tenant_isolation_preserved === true).length,
      rls.length
    ),
    policy.rls_success_floor
  )
  compareFloor(
    failures,
    incomplete,
    'no_ai_usage',
    ratio(
      noAi.filter(({ observation }) => observation.no_ai_usage_preserved === true).length,
      noAi.length
    ),
    policy.no_ai_usage_success_floor
  )
  compareFloor(
    failures,
    incomplete,
    'projection_lineage',
    ratio(
      projection.filter(({ observation }) => observation.projection_lineage_complete === true)
        .length,
      projection.length
    ),
    policy.projection_lineage_floor
  )
  compareFloor(
    failures,
    incomplete,
    'correction_rejection_precision',
    ratio(
      correction.filter(({ observation }) => observation.correction_or_rejection_correct === true)
        .length,
      correction.length
    ),
    policy.correction_rejection_precision_floor
  )
  compareFloor(
    failures,
    incomplete,
    'context_precision',
    ratio(correctContext, returnedContext),
    policy.context_precision_floor
  )
  compareFloor(
    failures,
    incomplete,
    'context_recall',
    ratio(correctContext, expectedContext),
    policy.context_recall_floor
  )
  compareFloor(
    failures,
    incomplete,
    'context_token_reduction',
    legacyTokens === 0 ? null : (legacyTokens - atomicTokens) / legacyTokens,
    policy.context_token_reduction_floor
  )
  compareCeiling(
    failures,
    incomplete,
    'reconciliation_latency',
    percentile95(resolved.map(({ observation }) => observation.reconciliation_latency_ms)),
    policy.reconciliation_p95_max_ms
  )
  compareCeiling(
    failures,
    incomplete,
    'context_latency',
    percentile95(resolved.map(({ observation }) => observation.context_latency_ms)),
    policy.context_p95_max_ms
  )
  compareCeiling(
    failures,
    incomplete,
    'cost',
    resolved.length === 0
      ? 0
      : resolved.reduce((sum, { observation }) => sum + observation.cost_microunits, 0) /
          resolved.length,
    policy.cost_microunits_per_observation_max
  )
  compareCeiling(
    failures,
    incomplete,
    'row_amplification',
    ratio(totalRows, eligibleSources),
    policy.row_amplification_max
  )
  compareCeiling(
    failures,
    incomplete,
    'byte_amplification',
    measuredBytes.length === resolved.length ? ratio(storedBytes, sourceBytes) : null,
    policy.byte_amplification_max
  )
  if (policy.invalidation_latency_p95_max_ms !== null) {
    const invalidation = resolved.filter(
      ({ fixture }) => fixture.evaluation_expectations.invalidation_expected
    )
    if (invalidation.length < policy.minimum_lifecycle_observations) {
      incomplete.push('invalidation_sample_size')
    }
  }
  if (
    policy.cancellation_success_floor !== null &&
    cancellation.length < policy.minimum_lifecycle_observations
  ) {
    incomplete.push('cancellation_sample_size')
  }
  if (
    policy.retry_exactly_once_floor !== null &&
    retry.length < policy.minimum_lifecycle_observations
  ) {
    incomplete.push('retry_sample_size')
  }
  const calibration = calibrationError(resolved)
  if (calibration.count > 0) {
    if (calibration.count < policy.calibrated_confidence_minimum_observations) {
      incomplete.push('calibration_sample_size')
    }
    compareCeiling(
      failures,
      incomplete,
      'expected_calibration_error',
      calibration.expectedCalibrationError,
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
    status,
    failures: [...new Set([...failures, ...incomplete.map((key) => `incomplete:${key}`)])].sort(),
  }
}

function assertReplayObservation(
  fixture: AtomicUnitEmailExtractionFixture,
  observation: AtomicUnitEmailExtractionReplayObservation
): void {
  if (
    observation.prompt_input_hash !== fixture.recording.prompt_input_hash ||
    observation.expected_match !== true
  ) {
    throw new Error('EMAIL_EXTRACTION_SCORECARD_REPLAY_BINDING_MISMATCH')
  }
  if (fixture.expected.disposition === 'candidate') {
    if (
      observation.actual.disposition !== 'candidate' ||
      observation.actual.label_key !== fixture.label_key ||
      observation.actual.label_schema_version !== fixture.label_schema_version
    ) {
      throw new Error('EMAIL_EXTRACTION_SCORECARD_REPLAY_RESULT_MISMATCH')
    }
    return
  }
  if (
    observation.actual.disposition !== 'abstained' ||
    observation.actual.abstention_code !== fixture.expected.abstention_code
  ) {
    throw new Error('EMAIL_EXTRACTION_SCORECARD_REPLAY_RESULT_MISMATCH')
  }
}

function assertReplayReport(
  pack: AtomicUnitEmailExtractionFixturePack,
  report: AtomicUnitEmailExtractionReplayReport
): void {
  if (
    report.schema !== ATOMIC_UNIT_EMAIL_EXTRACTION_REPLAY_REPORT_SCHEMA ||
    report.pack_key !== pack.pack_key ||
    report.pack_version !== pack.pack_version ||
    report.fixture_count !== pack.fixtures.length ||
    report.observations.length !== pack.fixtures.length ||
    report.safety.eval_only !== true ||
    report.safety.provider_access !== false ||
    report.safety.network_access !== false ||
    report.safety.database_access !== false ||
    report.safety.persistence_access !== false ||
    report.safety.rollout_access !== false ||
    report.safety.promotion_allowed !== false
  ) {
    throw new Error('EMAIL_EXTRACTION_SCORECARD_REPLAY_REPORT_MISMATCH')
  }
  const fixtureByIdentity = new Map(
    pack.fixtures.map((fixture) => [fixtureIdentity(fixture), fixture])
  )
  const seen = new Set<string>()
  for (const observation of report.observations) {
    const identity = fixtureIdentity(observation)
    if (seen.has(identity)) throw new Error('EMAIL_EXTRACTION_SCORECARD_DUPLICATE_REPLAY_FIXTURE')
    seen.add(identity)
    const fixture = fixtureByIdentity.get(identity)
    if (!fixture) throw new Error('EMAIL_EXTRACTION_SCORECARD_UNKNOWN_REPLAY_FIXTURE')
    assertReplayObservation(fixture, observation)
  }
}

function resolveObservations(
  pack: AtomicUnitEmailExtractionFixturePack,
  observations: readonly AtomicUnitAu3RuntimeObservation[]
): readonly ResolvedObservation[] {
  const fixtureByIdentity = new Map(
    pack.fixtures.map((fixture) => [fixtureIdentity(fixture), fixture])
  )
  const observationIds = new Set<string>()
  const independentIdentities = new Set<string>()
  return observations.map((value) => {
    const observation = atomicUnitAu3RuntimeObservationSchema.parse(value)
    if (observationIds.has(observation.observation_id)) {
      throw new Error(`Duplicate email extraction observation: ${observation.observation_id}`)
    }
    observationIds.add(observation.observation_id)
    const fixture = fixtureByIdentity.get(fixtureIdentity(observation))
    if (!fixture) throw new Error('EMAIL_EXTRACTION_SCORECARD_UNKNOWN_OBSERVATION_FIXTURE')
    const independentIdentity = [
      fixture.source_family,
      fixture.label_key,
      fixture.label_schema_version,
      fixture.source_class,
      observation.independent_source_hash,
    ].join('\u001f')
    if (independentIdentities.has(independentIdentity)) {
      throw new Error('EMAIL_EXTRACTION_SCORECARD_DUPLICATE_INDEPENDENT_OBSERVATION')
    }
    independentIdentities.add(independentIdentity)
    return { fixture, observation }
  })
}

function permitsPromotion(executionPolicy: { readonly promotion_allowed: boolean }): boolean {
  return executionPolicy.promotion_allowed
}

export class AtomicUnitEmailExtractionScorecardService {
  constructor(
    private readonly coreEvaluation: Pick<
      AtomicUnitShadowEvaluationService,
      'buildScorecard'
    > = new AtomicUnitShadowEvaluationService()
  ) {}

  build(input: AtomicUnitEmailExtractionScorecardInput): AtomicUnitEmailExtractionScorecardReport {
    if (!input.reportId.trim()) throw new Error('Email extraction scorecard reportId is required.')
    if (!/^[a-f0-9]{64}$/.test(input.tenantScopeHash)) {
      throw new Error('Email extraction tenantScopeHash must be a SHA-256 hash.')
    }
    if (!/^[a-f0-9]{64}$/.test(input.buildIdentityHash)) {
      throw new Error('Email extraction buildIdentityHash must be a SHA-256 hash.')
    }
    if (!/^[a-f0-9]{64}$/.test(input.packHash)) {
      throw new Error('Email extraction packHash must be a SHA-256 hash.')
    }
    const pack = atomicUnitEmailExtractionFixturePackSchema.parse(input.pack)
    if (hashAtomicUnitEmailExtractionFixturePack(pack) !== input.packHash) {
      throw new Error('EMAIL_EXTRACTION_SCORECARD_PACK_HASH_MISMATCH')
    }
    assertReplayReport(pack, input.replayReport)

    const representativeCorpus = input.representativeCorpus
      ? collectAtomicUnitAu3RepresentativeCorpus({
          value: input.representativeCorpus.corpus,
          expectedPackHash: input.packHash,
          expectedBuildIdentityHash: input.buildIdentityHash,
          expectedTenantScopeHash: input.tenantScopeHash,
        })
      : null
    if (
      representativeCorpus &&
      (representativeCorpus.corpus_hash !== input.representativeCorpus?.corpus_hash ||
        canonicalAtomicUnitEmailExtractionJson(representativeCorpus.observations) !==
          canonicalAtomicUnitEmailExtractionJson(input.representativeCorpus?.observations))
    ) {
      throw new Error('EMAIL_EXTRACTION_SCORECARD_REPRESENTATIVE_WRAPPER_MISMATCH')
    }
    const resolved = resolveObservations(pack, input.observations ?? [])
    const representativeObservationJson = new Map(
      (representativeCorpus?.observations ?? []).map((observation) => [
        observation.observation_id,
        canonicalAtomicUnitEmailExtractionJson(observation),
      ])
    )
    const representative = resolved.filter(({ observation }) => {
      if (
        observation.origin !== 'fixture' ||
        observation.sample_provenance !== 'representative_locked' ||
        observation.calibration_partition !== 'held_out'
      ) {
        return false
      }
      return (
        representativeObservationJson.get(observation.observation_id) ===
        canonicalAtomicUnitEmailExtractionJson(observation)
      )
    })
    const replayFixtureIdentities = new Set(
      input.replayReport.observations.map((observation) => fixtureIdentity(observation))
    )

    const familyScorecards = atomicUnitEmailExtractionSourceFamilies.map((sourceFamily) => {
      const policies = pack.cell_policies.filter((policy) => policy.source_family === sourceFamily)
      const familyRepresentative = representative
        .filter(({ fixture }) => fixture.source_family === sourceFamily)
        .sort((left, right) =>
          left.observation.observation_id.localeCompare(right.observation.observation_id)
        )
      const scorecard = this.coreEvaluation.buildScorecard({
        scorecard_id: `${input.reportId}:${sourceFamily}`,
        tenant_scope_hash: input.tenantScopeHash,
        capability_id: EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY[sourceFamily],
        capability_version: EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
        immutable_manifest_hash: input.packHash,
        observations: familyRepresentative.map(toCoreObservation),
        policies: policies.map(toCorePolicy),
      })
      const coreCells = new Map(scorecard.cells.map((cell) => [cell.cell_key, cell]))
      const policyCells = policies.map((policy) => {
        const core = coreCells.get(cellKey(policy))
        if (!core) throw new Error(`Email extraction core scorecard omitted ${cellKey(policy)}.`)
        return evaluateRichPolicyCell(
          policy,
          familyRepresentative.filter(({ fixture }) => cellKey(fixture) === cellKey(policy)),
          core.status,
          core.failures
        )
      })
      const promotionEligible =
        permitsPromotion(pack.execution_policy) &&
        scorecard.status === 'passed' &&
        policyCells.every((cell) => cell.status === 'passed')
      const status: AtomicUnitEmailExtractionFamilyScorecard['status'] =
        scorecard.status === 'failed' || policyCells.some((cell) => cell.status === 'failed')
          ? 'failed'
          : promotionEligible
            ? 'passed'
            : 'incomplete'
      return {
        source_family: sourceFamily,
        capability_id: EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY[sourceFamily],
        capability_version: EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
        status,
        promotion_eligible: promotionEligible,
        synthetic_replay_observations: pack.fixtures.filter(
          (fixture) =>
            fixture.source_family === sourceFamily &&
            replayFixtureIdentities.has(fixtureIdentity(fixture))
        ).length,
        representative_observations: familyRepresentative.length,
        scorecard,
        policy_cells: policyCells,
      }
    })
    const promotionEligible = familyScorecards.every((scorecard) => scorecard.promotion_eligible)
    const status: AtomicUnitEmailExtractionScorecardReport['status'] = familyScorecards.some(
      (scorecard) => scorecard.status === 'failed'
    )
      ? 'failed'
      : promotionEligible
        ? 'passed'
        : 'incomplete'
    const reportWithoutHash = {
      schema: ATOMIC_UNIT_EMAIL_EXTRACTION_SCORECARD_REPORT_SCHEMA,
      report_id: input.reportId,
      pack_key: pack.pack_key,
      pack_version: pack.pack_version,
      pack_hash: input.packHash,
      tenant_scope_hash: input.tenantScopeHash,
      status,
      promotion_eligible: promotionEligible,
      replay: {
        eval_only: true as const,
        fixture_count: input.replayReport.fixture_count,
        expected_match_count: input.replayReport.observations.filter(
          (observation) => observation.expected_match
        ).length,
      },
      representative_proof: representativeCorpus
        ? {
            corpus_id: representativeCorpus.corpus.corpus_id,
            corpus_hash: representativeCorpus.corpus_hash,
            observation_count: representativeCorpus.observations.length,
            build_identity_hash: representativeCorpus.corpus.build_identity_hash,
            collection_run_id: representativeCorpus.corpus.collection_run_id,
            trusted_reviewer_registry_hash:
              representativeCorpus.corpus.provenance.trusted_reviewer_registry_hash,
            manifest_hash: representativeCorpus.corpus.provenance.manifest_hash,
            source_snapshot_hash: representativeCorpus.corpus.provenance.source_snapshot_hash,
            request_profile_hash: representativeCorpus.corpus.provenance.request_profile_hash,
            adjudication_method: representativeCorpus.corpus.provenance.adjudication.method,
            critical_diffs_reviewed:
              representativeCorpus.corpus.provenance.adjudication.critical_diffs_reviewed,
          }
        : null,
      family_scorecards: familyScorecards,
    }
    return deepFreeze({
      ...reportWithoutHash,
      report_hash: sha256(reportWithoutHash),
    })
  }
}
