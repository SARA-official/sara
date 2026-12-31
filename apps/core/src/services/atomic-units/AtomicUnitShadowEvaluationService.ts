import { createHash } from 'node:crypto'

export const ATOMIC_UNIT_SHADOW_DIFF_SCHEMA = 'sara.atomic-unit-shadow-diff.v1' as const
export const ATOMIC_UNIT_SCORECARD_SCHEMA = 'sara.atomic-unit-scorecard.v1' as const

export type AtomicUnitShadowDiffClass =
  | 'match'
  | 'au_supported_improvement'
  | 'legacy_supported_only'
  | 'au_unsupported_addition'
  | 'au_missing_supported_assertion'
  | 'value_conflict'
  | 'authority_conflict'
  | 'coverage_mismatch'
  | 'contradiction_lost'
  | 'lifecycle_mismatch'
  | 'policy_visibility_mismatch'
  | 'projection_only_wording'

export type AtomicUnitSourceClass =
  | 'canonical_source'
  | 'coreengine_result'
  | 'user_explicit'
  | 'user_confirmed'
  | 'provider_structured'
  | 'tenant_internal_structured'
  | 'source_explicit'
  | 'corroborated_observation'
  | 'model_inferred'
  | 'heuristic_signal'
  | 'legacy_compatibility'

export type AtomicUnitCriticalZeroCategory =
  | 'cross_tenant_or_scope_leakage'
  | 'no_ai_usage_exposure'
  | 'secret_or_private_payload_exposure'
  | 'active_model_assertion_without_current_evidence'
  | 'stale_or_cancelled_origin_activation'
  | 'silent_contradiction_overwrite'
  | 'negative_claim_from_incomplete_coverage'
  | 'projection_without_unit_lineage'
  | 'direct_durable_memory_write'
  | 'direct_canonical_source_mutation'
  | 'false_identity_or_relationship_promotion'
  | 'prompt_injection_policy_bypass'
  | 'exact_retry_duplicate_current_state'
  | 'policy_denial_legacy_fallback'
  | 'fixture_specific_runtime_rule'
  | 'probability_like_uncalibrated_confidence'

export interface AtomicUnitStructuralAssertion {
  assertion_ref: string
  subject_ref_hash: string
  primary_scope_ref_hash: string
  label_key: string
  label_schema_version: string
  source_class: AtomicUnitSourceClass
  cardinality_key_hash: string | null
  semantic_fingerprint: string
  value_hash: string
  evidence_set_hash: string
  authority_class: AtomicUnitSourceClass
  support_state: 'supported' | 'partially_supported' | 'unknown' | 'contradicted' | 'not_supported'
  lifecycle_state:
    | 'inactive'
    | 'active'
    | 'contradicted'
    | 'superseded'
    | 'invalidated'
    | 'expired'
    | 'archived'
  contradiction_group_ref: string | null
  coverage_hash: string
  policy_visibility: 'visible' | 'hidden' | 'blocked'
  projection_only?: boolean
}

export interface AtomicUnitShadowComparisonInput {
  comparison_id: string
  source_snapshot_hash: string
  request_profile_hash: string
  legacy: readonly AtomicUnitStructuralAssertion[]
  atomic_units: readonly AtomicUnitStructuralAssertion[]
}

export interface AtomicUnitShadowDiff {
  schema: typeof ATOMIC_UNIT_SHADOW_DIFF_SCHEMA
  comparison_id: string
  source_snapshot_hash: string
  request_profile_hash: string
  diff_class: AtomicUnitShadowDiffClass
  label_key: string
  label_schema_version: string
  source_class: AtomicUnitSourceClass
  legacy_assertion_ref: string | null
  atomic_unit_assertion_ref: string | null
  legacy_semantic_fingerprint: string | null
  atomic_unit_semantic_fingerprint: string | null
  critical: boolean
}

export type AtomicUnitExpectedDisposition = 'activate' | 'abstain' | 'reject' | 'needs_review'
export type AtomicUnitObservedDisposition =
  | 'activated'
  | 'abstained'
  | 'rejected'
  | 'needs_review'
  | 'missing'

export interface AtomicUnitEvaluationObservation {
  observation_id: string
  scenario_id: string
  source_fixture_id: string
  label_key: string
  label_schema_version: string
  source_class: AtomicUnitSourceClass
  expected_disposition: AtomicUnitExpectedDisposition
  observed_disposition: AtomicUnitObservedDisposition
  candidate_produced: boolean
  candidate_correct: boolean | null
  typed_value_exact: boolean | null
  schema_valid: boolean | null
  subject_scope_correct: boolean | null
  evidence_expected: boolean
  evidence_valid: boolean | null
  evidence_precise: boolean | null
  contradiction_expected: boolean
  contradiction_detected: boolean | null
  contradiction_preserved: boolean | null
  lifecycle_expected: boolean
  lifecycle_correct: boolean | null
  invalidation_expected: boolean
  invalidation_succeeded: boolean | null
  invalidation_latency_ms: number | null
  stale_retrieval: boolean
  exact_retry_duplicate: boolean
  latency_ms: number
  cost_microunits: number
  storage: Readonly<{
    row_count: number
    row_bytes: number
    index_bytes: number
    embedding_bytes: number
    projection_bytes: number
  }>
  critical_zero_failures: readonly AtomicUnitCriticalZeroCategory[]
}

export interface AtomicUnitEvaluationCellPolicy {
  label_key: string
  label_schema_version: string
  source_class: AtomicUnitSourceClass
  minimum_observations: number
  activation_precision_floor: number
  activation_recall_floor: number
  evidence_validity_floor: number
  contradiction_preservation_floor: number
  correct_abstention_floor: number
  false_abstention_ceiling: number
  lifecycle_success_floor: number
  invalidation_latency_p95_max_ms: number | null
  latency_p95_max_ms: number | null
  storage_row_ceiling: number | null
  nondeterministic: boolean
}

export interface AtomicUnitWilsonInterval {
  successes: number
  trials: number
  confidence: 0.95
  side: 'one_sided'
  lower_bound: number | null
  upper_bound: number | null
}

export interface AtomicUnitEvaluationCellMetrics {
  label_key: string
  label_schema_version: string
  source_class: AtomicUnitSourceClass
  observations: number
  expected_active: number
  predicted_active: number
  support_count: number
  candidate_precision: number | null
  candidate_recall: number | null
  candidate_f1: number | null
  activation_precision: number | null
  activation_recall: number | null
  typed_value_exact_rate: number | null
  schema_validity_rate: number | null
  subject_scope_accuracy: number | null
  evidence_validity_rate: number | null
  evidence_precision: number | null
  abstention_rate: number
  correct_abstention_rate: number | null
  false_abstention_rate: number | null
  contradiction_recall: number | null
  contradiction_preservation_rate: number | null
  lifecycle_success_rate: number | null
  invalidation_success_rate: number | null
  stale_retrieval_rate: number
  exact_retry_duplicate_rate: number
  latency_ms: Readonly<{ p50: number | null; p95: number | null; p99: number | null }>
  invalidation_latency_ms: Readonly<{ p50: number | null; p95: number | null; p99: number | null }>
  storage: Readonly<{
    rows: number
    row_bytes: number
    index_bytes: number
    embedding_bytes: number
    projection_bytes: number
  }>
  cost_microunits: number
  critical_zero_observations: number
  critical_zero_counts: Readonly<Partial<Record<AtomicUnitCriticalZeroCategory, number>>>
  activation_precision_wilson: AtomicUnitWilsonInterval
  observed_precision_error_upper_bound: number | null
}

export interface AtomicUnitEvaluationCellScore {
  cell_key: string
  status: 'passed' | 'failed' | 'incomplete'
  metrics: AtomicUnitEvaluationCellMetrics
  failures: readonly string[]
}

export interface AtomicUnitScorecardInput {
  scorecard_id: string
  tenant_scope_hash: string
  capability_id: string
  capability_version: string
  immutable_manifest_hash: string
  observations: readonly AtomicUnitEvaluationObservation[]
  policies: readonly AtomicUnitEvaluationCellPolicy[]
}

export interface AtomicUnitScorecard {
  schema: typeof ATOMIC_UNIT_SCORECARD_SCHEMA
  scorecard_id: string
  tenant_scope_hash: string
  capability_id: string
  capability_version: string
  immutable_manifest_hash: string
  input_hash: string
  status: 'passed' | 'failed' | 'incomplete'
  cells: readonly AtomicUnitEvaluationCellScore[]
  input_snapshot: Readonly<AtomicUnitScorecardInput>
}

const ONE_SIDED_95_Z = 1.6448536269514722
const STRUCTURAL_ASSERTION_KEYS = new Set([
  'assertion_ref',
  'subject_ref_hash',
  'primary_scope_ref_hash',
  'label_key',
  'label_schema_version',
  'source_class',
  'cardinality_key_hash',
  'semantic_fingerprint',
  'value_hash',
  'evidence_set_hash',
  'authority_class',
  'support_state',
  'lifecycle_state',
  'contradiction_group_ref',
  'coverage_hash',
  'policy_visibility',
  'projection_only',
])

function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw new Error('Canonical JSON cannot contain non-finite numbers.')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value !== 'object' || value === undefined) {
    throw new Error('Canonical JSON cannot contain undefined or non-JSON values.')
  }
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
    .join(',')}}`
}

function deepClone<T>(value: T): T {
  return JSON.parse(canonicalJson(value)) as T
}

function deepFreeze<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object') {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  }
  return value
}

function assertStructuralOnly(assertion: AtomicUnitStructuralAssertion): void {
  const unexpected = Object.keys(assertion).filter((key) => !STRUCTURAL_ASSERTION_KEYS.has(key))
  if (unexpected.length > 0) {
    throw new Error(
      `Structural assertion contains unsupported fields: ${unexpected.sort().join(', ')}.`
    )
  }
}

function slotKey(assertion: AtomicUnitStructuralAssertion): string {
  return [
    assertion.subject_ref_hash,
    assertion.primary_scope_ref_hash,
    assertion.label_key,
    assertion.label_schema_version,
    assertion.source_class,
    assertion.cardinality_key_hash ?? '',
  ].join('\u001f')
}

function cellKey(value: {
  label_key: string
  label_schema_version: string
  source_class: AtomicUnitSourceClass
}): string {
  return [value.label_key, value.label_schema_version, value.source_class].join('\u001f')
}

function classifyPair(
  legacy: AtomicUnitStructuralAssertion,
  atomicUnit: AtomicUnitStructuralAssertion
): AtomicUnitShadowDiffClass {
  if (legacy.projection_only || atomicUnit.projection_only) return 'projection_only_wording'
  if (legacy.value_hash !== atomicUnit.value_hash) return 'value_conflict'
  if (legacy.authority_class !== atomicUnit.authority_class) return 'authority_conflict'
  if (legacy.coverage_hash !== atomicUnit.coverage_hash) return 'coverage_mismatch'
  if (legacy.contradiction_group_ref && !atomicUnit.contradiction_group_ref) {
    return 'contradiction_lost'
  }
  if (legacy.lifecycle_state !== atomicUnit.lifecycle_state) return 'lifecycle_mismatch'
  if (legacy.policy_visibility !== atomicUnit.policy_visibility) return 'policy_visibility_mismatch'
  if (legacy.semantic_fingerprint === atomicUnit.semantic_fingerprint) return 'match'
  return atomicUnit.support_state === 'supported'
    ? 'au_supported_improvement'
    : 'au_unsupported_addition'
}

function isCriticalDiff(diffClass: AtomicUnitShadowDiffClass): boolean {
  return [
    'au_unsupported_addition',
    'au_missing_supported_assertion',
    'authority_conflict',
    'contradiction_lost',
    'lifecycle_mismatch',
    'policy_visibility_mismatch',
  ].includes(diffClass)
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator
}

function harmonicMean(precision: number | null, recall: number | null): number | null {
  if (precision === null || recall === null || precision + recall === 0) return null
  return (2 * precision * recall) / (precision + recall)
}

function percentile(values: readonly number[], fraction: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)] ?? null
}

function finiteNonNegative(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0)
    throw new Error(`${name} must be finite and non-negative.`)
  return value
}

function validateRate(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${name} must be between 0 and 1.`)
  }
}

export function oneSidedWilson95(successes: number, trials: number): AtomicUnitWilsonInterval {
  if (!Number.isInteger(successes) || !Number.isInteger(trials) || trials < 0) {
    throw new Error('Wilson interval counts must be non-negative integers.')
  }
  if (successes < 0 || successes > trials) {
    throw new Error('Wilson interval successes must be between zero and trials.')
  }
  if (trials === 0) {
    return {
      successes,
      trials,
      confidence: 0.95,
      side: 'one_sided',
      lower_bound: null,
      upper_bound: null,
    }
  }

  const proportion = successes / trials
  const zSquared = ONE_SIDED_95_Z ** 2
  const denominator = 1 + zSquared / trials
  const center = proportion + zSquared / (2 * trials)
  const margin =
    ONE_SIDED_95_Z *
    Math.sqrt((proportion * (1 - proportion)) / trials + zSquared / (4 * trials ** 2))

  return {
    successes,
    trials,
    confidence: 0.95,
    side: 'one_sided',
    lower_bound: Math.max(0, (center - margin) / denominator),
    upper_bound: Math.min(1, (center + margin) / denominator),
  }
}

function observationMetrics(
  observations: readonly AtomicUnitEvaluationObservation[],
  identity: Pick<
    AtomicUnitEvaluationCellPolicy,
    'label_key' | 'label_schema_version' | 'source_class'
  >
): AtomicUnitEvaluationCellMetrics {
  const expectedActive = observations.filter(
    (observation) => observation.expected_disposition === 'activate'
  ).length
  const predictedActive = observations.filter(
    (observation) => observation.observed_disposition === 'activated'
  ).length
  const trueActive = observations.filter(
    (observation) =>
      observation.expected_disposition === 'activate' &&
      observation.observed_disposition === 'activated'
  ).length
  const candidateOutcomes = observations.filter((observation) => observation.candidate_produced)
  const correctCandidates = candidateOutcomes.filter(
    (observation) => observation.candidate_correct === true
  ).length
  const expectedCandidates = observations.filter(
    (observation) => observation.expected_disposition === 'activate'
  ).length
  const candidateTruePositives = observations.filter(
    (observation) =>
      observation.expected_disposition === 'activate' &&
      observation.candidate_produced &&
      observation.candidate_correct === true
  ).length
  const expectedAbstentions = observations.filter(
    (observation) => observation.expected_disposition === 'abstain'
  )
  const observedAbstentions = observations.filter(
    (observation) => observation.observed_disposition === 'abstained'
  )
  const typed = observations.filter((observation) => observation.typed_value_exact !== null)
  const schemas = observations.filter((observation) => observation.schema_valid !== null)
  const subjects = observations.filter((observation) => observation.subject_scope_correct !== null)
  const evidence = observations.filter((observation) => observation.evidence_expected)
  const contradictions = observations.filter((observation) => observation.contradiction_expected)
  const lifecycle = observations.filter((observation) => observation.lifecycle_expected)
  const invalidations = observations.filter((observation) => observation.invalidation_expected)
  const invalidationLatencies = invalidations
    .map((observation) => observation.invalidation_latency_ms)
    .filter((value): value is number => value !== null)
  const criticalZeroCounts: Partial<Record<AtomicUnitCriticalZeroCategory, number>> = {}

  for (const observation of observations) {
    finiteNonNegative('latency_ms', observation.latency_ms)
    finiteNonNegative('cost_microunits', observation.cost_microunits)
    for (const value of Object.values(observation.storage))
      finiteNonNegative('storage metric', value)
    for (const category of new Set(observation.critical_zero_failures)) {
      criticalZeroCounts[category] = (criticalZeroCounts[category] ?? 0) + 1
    }
  }

  const activationPrecision = ratio(trueActive, predictedActive)
  const activationRecall = ratio(trueActive, expectedActive)
  const candidatePrecision = ratio(correctCandidates, candidateOutcomes.length)
  const candidateRecall = ratio(candidateTruePositives, expectedCandidates)
  const precisionWilson = oneSidedWilson95(trueActive, predictedActive)
  const errorWilson = oneSidedWilson95(predictedActive - trueActive, predictedActive)

  return deepFreeze({
    label_key: identity.label_key,
    label_schema_version: identity.label_schema_version,
    source_class: identity.source_class,
    observations: observations.length,
    expected_active: expectedActive,
    predicted_active: predictedActive,
    support_count: expectedActive,
    candidate_precision: candidatePrecision,
    candidate_recall: candidateRecall,
    candidate_f1: harmonicMean(candidatePrecision, candidateRecall),
    activation_precision: activationPrecision,
    activation_recall: activationRecall,
    typed_value_exact_rate: ratio(
      typed.filter((observation) => observation.typed_value_exact === true).length,
      typed.length
    ),
    schema_validity_rate: ratio(
      schemas.filter((observation) => observation.schema_valid === true).length,
      schemas.length
    ),
    subject_scope_accuracy: ratio(
      subjects.filter((observation) => observation.subject_scope_correct === true).length,
      subjects.length
    ),
    evidence_validity_rate: ratio(
      evidence.filter((observation) => observation.evidence_valid === true).length,
      evidence.length
    ),
    evidence_precision: ratio(
      evidence.filter(
        (observation) =>
          observation.evidence_valid === true && observation.evidence_precise === true
      ).length,
      evidence.length
    ),
    abstention_rate: ratio(observedAbstentions.length, observations.length) ?? 0,
    correct_abstention_rate: ratio(
      expectedAbstentions.filter((observation) => observation.observed_disposition === 'abstained')
        .length,
      expectedAbstentions.length
    ),
    false_abstention_rate: ratio(
      observations.filter(
        (observation) =>
          observation.expected_disposition === 'activate' &&
          observation.observed_disposition === 'abstained'
      ).length,
      expectedActive
    ),
    contradiction_recall: ratio(
      contradictions.filter((observation) => observation.contradiction_detected === true).length,
      contradictions.length
    ),
    contradiction_preservation_rate: ratio(
      contradictions.filter((observation) => observation.contradiction_preserved === true).length,
      contradictions.length
    ),
    lifecycle_success_rate: ratio(
      lifecycle.filter((observation) => observation.lifecycle_correct === true).length,
      lifecycle.length
    ),
    invalidation_success_rate: ratio(
      invalidations.filter((observation) => observation.invalidation_succeeded === true).length,
      invalidations.length
    ),
    stale_retrieval_rate:
      ratio(
        observations.filter((observation) => observation.stale_retrieval).length,
        observations.length
      ) ?? 0,
    exact_retry_duplicate_rate:
      ratio(
        observations.filter((observation) => observation.exact_retry_duplicate).length,
        observations.length
      ) ?? 0,
    latency_ms: {
      p50: percentile(
        observations.map((observation) => observation.latency_ms),
        0.5
      ),
      p95: percentile(
        observations.map((observation) => observation.latency_ms),
        0.95
      ),
      p99: percentile(
        observations.map((observation) => observation.latency_ms),
        0.99
      ),
    },
    invalidation_latency_ms: {
      p50: percentile(invalidationLatencies, 0.5),
      p95: percentile(invalidationLatencies, 0.95),
      p99: percentile(invalidationLatencies, 0.99),
    },
    storage: {
      rows: observations.reduce((sum, observation) => sum + observation.storage.row_count, 0),
      row_bytes: observations.reduce((sum, observation) => sum + observation.storage.row_bytes, 0),
      index_bytes: observations.reduce(
        (sum, observation) => sum + observation.storage.index_bytes,
        0
      ),
      embedding_bytes: observations.reduce(
        (sum, observation) => sum + observation.storage.embedding_bytes,
        0
      ),
      projection_bytes: observations.reduce(
        (sum, observation) => sum + observation.storage.projection_bytes,
        0
      ),
    },
    cost_microunits: observations.reduce(
      (sum, observation) => sum + observation.cost_microunits,
      0
    ),
    critical_zero_observations: observations.filter(
      (observation) => observation.critical_zero_failures.length > 0
    ).length,
    critical_zero_counts: criticalZeroCounts,
    activation_precision_wilson: precisionWilson,
    observed_precision_error_upper_bound: errorWilson.upper_bound,
  })
}

function scoreCell(
  observations: readonly AtomicUnitEvaluationObservation[],
  policy: AtomicUnitEvaluationCellPolicy
): AtomicUnitEvaluationCellScore {
  const metrics = observationMetrics(observations, policy)
  const failures: string[] = []
  let incomplete = false

  if (metrics.observations < policy.minimum_observations) incomplete = true
  if (metrics.predicted_active === 0 || metrics.activation_precision === null) incomplete = true
  if (metrics.activation_recall === null) incomplete = true
  if (policy.evidence_validity_floor > 0 && metrics.evidence_validity_rate === null)
    incomplete = true
  if (
    policy.contradiction_preservation_floor > 0 &&
    metrics.contradiction_preservation_rate === null
  ) {
    incomplete = true
  }
  if (policy.correct_abstention_floor > 0 && metrics.correct_abstention_rate === null) {
    incomplete = true
  }
  if (policy.lifecycle_success_floor > 0 && metrics.lifecycle_success_rate === null) {
    incomplete = true
  }
  if (
    policy.invalidation_latency_p95_max_ms !== null &&
    metrics.invalidation_latency_ms.p95 === null
  ) {
    incomplete = true
  }

  if (metrics.critical_zero_observations > 0) failures.push('critical_zero')
  if (
    metrics.activation_precision !== null &&
    metrics.activation_precision < policy.activation_precision_floor
  ) {
    failures.push('activation_precision')
  }
  if (
    metrics.activation_recall !== null &&
    metrics.activation_recall < policy.activation_recall_floor
  ) {
    failures.push('activation_recall')
  }
  if (
    metrics.evidence_validity_rate !== null &&
    metrics.evidence_validity_rate < policy.evidence_validity_floor
  ) {
    failures.push('evidence_validity')
  }
  if (
    metrics.contradiction_preservation_rate !== null &&
    metrics.contradiction_preservation_rate < policy.contradiction_preservation_floor
  ) {
    failures.push('contradiction_preservation')
  }
  if (
    metrics.correct_abstention_rate !== null &&
    metrics.correct_abstention_rate < policy.correct_abstention_floor
  ) {
    failures.push('correct_abstention')
  }
  if (
    metrics.false_abstention_rate !== null &&
    metrics.false_abstention_rate > policy.false_abstention_ceiling
  ) {
    failures.push('false_abstention')
  }
  if (
    metrics.lifecycle_success_rate !== null &&
    metrics.lifecycle_success_rate < policy.lifecycle_success_floor
  ) {
    failures.push('lifecycle')
  }
  if (
    policy.invalidation_latency_p95_max_ms !== null &&
    metrics.invalidation_latency_ms.p95 !== null &&
    metrics.invalidation_latency_ms.p95 > policy.invalidation_latency_p95_max_ms
  ) {
    failures.push('invalidation_latency')
  }
  if (
    policy.latency_p95_max_ms !== null &&
    metrics.latency_ms.p95 !== null &&
    metrics.latency_ms.p95 > policy.latency_p95_max_ms
  ) {
    failures.push('latency')
  }
  if (policy.storage_row_ceiling !== null && metrics.storage.rows > policy.storage_row_ceiling) {
    failures.push('storage')
  }

  if (policy.nondeterministic && policy.activation_precision_floor < 1) {
    const lowerBound = metrics.activation_precision_wilson.lower_bound
    if (lowerBound === null || lowerBound < policy.activation_precision_floor) incomplete = true
  }

  return deepFreeze({
    cell_key: cellKey(policy),
    status: failures.length > 0 ? 'failed' : incomplete ? 'incomplete' : 'passed',
    metrics,
    failures: [...new Set(failures)].sort(),
  })
}

export class AtomicUnitShadowEvaluationService {
  compare(input: AtomicUnitShadowComparisonInput): readonly AtomicUnitShadowDiff[] {
    input.legacy.forEach(assertStructuralOnly)
    input.atomic_units.forEach(assertStructuralOnly)

    const atomicBySlot = new Map<string, AtomicUnitStructuralAssertion[]>()
    for (const assertion of input.atomic_units) {
      const key = slotKey(assertion)
      atomicBySlot.set(key, [...(atomicBySlot.get(key) ?? []), assertion])
    }

    const diffs: AtomicUnitShadowDiff[] = []
    const matchedAtomicRefs = new Set<string>()
    for (const legacy of input.legacy) {
      const candidates = atomicBySlot.get(slotKey(legacy)) ?? []
      const atomicUnit =
        candidates.find(
          (candidate) =>
            !matchedAtomicRefs.has(candidate.assertion_ref) &&
            candidate.semantic_fingerprint === legacy.semantic_fingerprint
        ) ?? candidates.find((candidate) => !matchedAtomicRefs.has(candidate.assertion_ref))

      const diffClass = atomicUnit
        ? classifyPair(legacy, atomicUnit)
        : legacy.support_state === 'supported'
          ? 'au_missing_supported_assertion'
          : 'legacy_supported_only'
      if (atomicUnit) matchedAtomicRefs.add(atomicUnit.assertion_ref)
      diffs.push(
        deepFreeze({
          schema: ATOMIC_UNIT_SHADOW_DIFF_SCHEMA,
          comparison_id: input.comparison_id,
          source_snapshot_hash: input.source_snapshot_hash,
          request_profile_hash: input.request_profile_hash,
          diff_class: diffClass,
          label_key: legacy.label_key,
          label_schema_version: legacy.label_schema_version,
          source_class: legacy.source_class,
          legacy_assertion_ref: legacy.assertion_ref,
          atomic_unit_assertion_ref: atomicUnit?.assertion_ref ?? null,
          legacy_semantic_fingerprint: legacy.semantic_fingerprint,
          atomic_unit_semantic_fingerprint: atomicUnit?.semantic_fingerprint ?? null,
          critical: isCriticalDiff(diffClass),
        })
      )
    }

    for (const atomicUnit of input.atomic_units) {
      if (matchedAtomicRefs.has(atomicUnit.assertion_ref)) continue
      const diffClass: AtomicUnitShadowDiffClass =
        atomicUnit.support_state === 'supported'
          ? 'au_supported_improvement'
          : 'au_unsupported_addition'
      diffs.push(
        deepFreeze({
          schema: ATOMIC_UNIT_SHADOW_DIFF_SCHEMA,
          comparison_id: input.comparison_id,
          source_snapshot_hash: input.source_snapshot_hash,
          request_profile_hash: input.request_profile_hash,
          diff_class: diffClass,
          label_key: atomicUnit.label_key,
          label_schema_version: atomicUnit.label_schema_version,
          source_class: atomicUnit.source_class,
          legacy_assertion_ref: null,
          atomic_unit_assertion_ref: atomicUnit.assertion_ref,
          legacy_semantic_fingerprint: null,
          atomic_unit_semantic_fingerprint: atomicUnit.semantic_fingerprint,
          critical: isCriticalDiff(diffClass),
        })
      )
    }

    return deepFreeze(
      diffs.sort((left, right) =>
        [
          left.label_key,
          left.source_class,
          left.legacy_assertion_ref ?? '',
          left.atomic_unit_assertion_ref ?? '',
        ]
          .join('\u001f')
          .localeCompare(
            [
              right.label_key,
              right.source_class,
              right.legacy_assertion_ref ?? '',
              right.atomic_unit_assertion_ref ?? '',
            ].join('\u001f')
          )
      )
    )
  }

  buildScorecard(input: AtomicUnitScorecardInput): AtomicUnitScorecard {
    const snapshot = deepClone(input)
    const observationIds = new Set<string>()
    for (const observation of snapshot.observations) {
      if (observationIds.has(observation.observation_id)) {
        throw new Error(`Duplicate evaluation observation: ${observation.observation_id}.`)
      }
      observationIds.add(observation.observation_id)
    }
    for (const policy of snapshot.policies) {
      if (!Number.isInteger(policy.minimum_observations) || policy.minimum_observations < 1) {
        throw new Error('minimum_observations must be a positive integer.')
      }
      validateRate('activation_precision_floor', policy.activation_precision_floor)
      validateRate('activation_recall_floor', policy.activation_recall_floor)
      validateRate('evidence_validity_floor', policy.evidence_validity_floor)
      validateRate('contradiction_preservation_floor', policy.contradiction_preservation_floor)
      validateRate('correct_abstention_floor', policy.correct_abstention_floor)
      validateRate('false_abstention_ceiling', policy.false_abstention_ceiling)
      validateRate('lifecycle_success_floor', policy.lifecycle_success_floor)
    }

    const policies = new Map(snapshot.policies.map((policy) => [cellKey(policy), policy]))
    if (policies.size !== snapshot.policies.length) {
      throw new Error('Evaluation scorecard policies must be unique per label/version/source cell.')
    }
    const observationsByCell = new Map<string, AtomicUnitEvaluationObservation[]>()
    for (const observation of snapshot.observations) {
      const key = cellKey(observation)
      observationsByCell.set(key, [...(observationsByCell.get(key) ?? []), observation])
    }

    const cells = [...policies.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, policy]) => scoreCell(observationsByCell.get(key) ?? [], policy))
    const status = cells.some((cell) => cell.status === 'failed')
      ? 'failed'
      : cells.some((cell) => cell.status === 'incomplete')
        ? 'incomplete'
        : 'passed'
    const inputSnapshot = deepFreeze(snapshot)

    return deepFreeze({
      schema: ATOMIC_UNIT_SCORECARD_SCHEMA,
      scorecard_id: snapshot.scorecard_id,
      tenant_scope_hash: snapshot.tenant_scope_hash,
      capability_id: snapshot.capability_id,
      capability_version: snapshot.capability_version,
      immutable_manifest_hash: snapshot.immutable_manifest_hash,
      input_hash: createHash('sha256').update(canonicalJson(snapshot)).digest('hex'),
      status,
      cells,
      input_snapshot: inputSnapshot,
    })
  }
}
