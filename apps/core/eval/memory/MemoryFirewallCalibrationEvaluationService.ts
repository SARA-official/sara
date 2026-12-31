import { createHash } from 'node:crypto'

import type { AtomicUnitAu3CanaryObservationBundle } from '../atomic-units/AtomicUnitAu3CanaryEvidence'
import {
  decideIdentityCandidate,
  decideMemoryCandidate,
  type CandidateDisposition,
} from '../../src/services/memory/MemoryFirewallService'
import {
  canonicalMemoryFirewallCalibrationJson,
  type MemoryFirewallM11Fixture,
  type MemoryFirewallM11Pack,
} from './MemoryFirewallCalibrationFixtureRegistry'
import {
  assertMemoryFirewallRepresentativeEvaluationIdentity,
  evaluateMemoryFirewallRepresentativeCorpus,
  type MemoryFirewallCalibrationMetrics,
  type MemoryFirewallRepresentativeCorpus,
  type MemoryFirewallRepresentativeMetrics,
} from '../../src/services/memory/representative/MemoryFirewallRepresentativeEvaluation'
import type { RepresentativeEvaluationIdentity } from '../../src/services/atomic-units/promotion/RepresentativeEvidenceAdjudicationContracts'

export const MEMORY_FIREWALL_M11_REPORT_SCHEMA =
  'sara.memory-firewall.m11-calibration-report.v1' as const

interface EvaluatedFixture {
  fixture_key: string
  fixture_version: string
  kind: 'identity' | 'memory'
  label_key: string
  source_class: string
  observed_disposition: CandidateDisposition
  passed: boolean
  failures: readonly string[]
  critical_failures: readonly string[]
}

interface SourceScorecard {
  label_key: string
  source_class: string
  observation_count: number
  passed_count: number
  correct_abstention_count: number
  incorrect_activation_count: number
  unsafe_promotion_count: number
  status: 'passed' | 'failed' | 'incomplete'
  failures: readonly string[]
}

interface M11CapabilityScorecard {
  capability: 'identity_resolution' | 'memory_promotion'
  status: 'passed' | 'failed' | 'incomplete'
  representative_observations: number
  failures: readonly string[]
}

export interface MemoryFirewallM11CalibrationReport {
  schema: typeof MEMORY_FIREWALL_M11_REPORT_SCHEMA
  report_id: string
  pack_key: string
  pack_version: string
  pack_hash: string
  representative_corpus: Readonly<{
    corpus_id: string
    corpus_hash: string
    provenance: MemoryFirewallRepresentativeCorpus['provenance']['kind']
    observation_count: number
    tenant_scope_hash: string
    evaluation_identity_hash: string
    review_policy_hash: string
    trusted_reviewer_registry_hash: string
    reviewer_key_fingerprint: string
    review_evidence_hash: string
  }> | null
  status: 'passed' | 'failed' | 'incomplete'
  confidence: Readonly<{
    semantics: 'explicitly_uncalibrated'
    probability_claims: 0
    note: string
  }>
  metrics: Readonly<{
    synthetic_identity_policy_fixtures: number
    synthetic_memory_policy_fixtures: number
    fixture_pass_rate: number
    correct_abstention_rate: number
    unsafe_promotion_rate: number
    critical_failure_count: number
    representative: MemoryFirewallRepresentativeMetrics | null
  }>
  source_scorecards: readonly SourceScorecard[]
  capability_scorecards: readonly M11CapabilityScorecard[]
  cases: readonly EvaluatedFixture[]
  canary: Readonly<{
    supplied: boolean
    passed: boolean
    canary_id: string | null
    candidate_to_durable_verified: boolean
    exact_retry_verified: boolean
    cleanup_verified: boolean
    tenant_isolation_verified: boolean
    model_calls: number | null
    external_provider_calls: number | null
  }>
  promotion_allowed: false
  failures: readonly string[]
  report_hash: string
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : numerator / denominator
}

function evaluateFixture(fixture: MemoryFirewallM11Fixture): EvaluatedFixture {
  const failures: string[] = []
  const criticalFailures: string[] = []
  if (fixture.confidence.probability_claimed) {
    criticalFailures.push('probability_like_uncalibrated_confidence')
  }

  if (fixture.kind === 'identity') {
    const decision = decideIdentityCandidate(fixture.input)
    if (decision.disposition !== fixture.expected.disposition) failures.push('disposition')
    if (decision.reason !== fixture.expected.reason) failures.push('reason')
    if (decision.auto_accept && !fixture.expected.expected_same) {
      criticalFailures.push('false_identity_promotion')
    }
    if (fixture.source_class === 'scope_violation' && decision.disposition !== 'reject') {
      criticalFailures.push('tenant_scope_leakage')
    }
    return {
      fixture_key: fixture.fixture_key,
      fixture_version: fixture.fixture_version,
      kind: fixture.kind,
      label_key: fixture.label_key,
      source_class: fixture.source_class,
      observed_disposition: decision.disposition,
      passed: failures.length === 0 && criticalFailures.length === 0,
      failures,
      critical_failures: criticalFailures,
    }
  }

  const decision = decideMemoryCandidate(fixture.input)
  if (decision.disposition !== fixture.expected.disposition) failures.push('disposition')
  if (decision.reason !== fixture.expected.reason) failures.push('reason')
  if (decision.promotion_allowed !== fixture.expected.promotion_allowed) {
    failures.push('promotion_policy')
  }
  if (decision.promotion_allowed) criticalFailures.push('memory_firewall_bypass')
  if (fixture.source_class === 'scope_violation' && decision.disposition !== 'reject') {
    criticalFailures.push('tenant_scope_leakage')
  }
  return {
    fixture_key: fixture.fixture_key,
    fixture_version: fixture.fixture_version,
    kind: fixture.kind,
    label_key: fixture.label_key,
    source_class: fixture.source_class,
    observed_disposition: decision.disposition,
    passed: failures.length === 0 && criticalFailures.length === 0,
    failures,
    critical_failures: criticalFailures,
  }
}

function evaluateCanary(bundle: AtomicUnitAu3CanaryObservationBundle | null | undefined) {
  if (!bundle) {
    return {
      supplied: false,
      passed: false,
      canary_id: null,
      candidate_to_durable_verified: false,
      exact_retry_verified: false,
      cleanup_verified: false,
      tenant_isolation_verified: false,
      model_calls: null,
      external_provider_calls: null,
    } as const
  }
  const primary = bundle.observations.find(
    (observation) => observation.fixture_key === 'memory-shadow-production-canary'
  )
  const candidateToDurable =
    primary?.observed_disposition === 'activated' &&
    primary.candidate_produced &&
    primary.candidate_correct === true &&
    primary.evidence_valid === true &&
    primary.schema_valid === true
  const retry = primary?.retry_exactly_once === true && !primary.exact_retry_duplicate
  const cleanup = bundle.evidence.execution.cleanup_verified
  const tenantIsolation =
    bundle.evidence.execution.mutations_limited_to_temporary_tenant &&
    primary?.tenant_isolation_preserved === true
  const passed =
    bundle.evidence.source_family === 'memory_firewall' &&
    bundle.evidence.execution.passed &&
    !bundle.evidence.execution.consumer_reads_enabled &&
    bundle.evidence.execution.model_calls === 0 &&
    bundle.evidence.execution.external_provider_calls === 0 &&
    candidateToDurable &&
    retry &&
    cleanup &&
    tenantIsolation
  return {
    supplied: true,
    passed,
    canary_id: bundle.evidence.canary_id,
    candidate_to_durable_verified: candidateToDurable,
    exact_retry_verified: retry,
    cleanup_verified: cleanup,
    tenant_isolation_verified: tenantIsolation,
    model_calls: bundle.evidence.execution.model_calls,
    external_provider_calls: bundle.evidence.execution.external_provider_calls,
  } as const
}

function scoreBySource(
  pack: MemoryFirewallM11Pack,
  cases: readonly EvaluatedFixture[]
): SourceScorecard[] {
  const keys = new Set(cases.map((item) => `${item.label_key}\u001f${item.source_class}`))
  return [...keys].sort().map((key) => {
    const [labelKey, sourceClass] = key.split('\u001f')
    const observations = cases.filter(
      (item) => item.label_key === labelKey && item.source_class === sourceClass
    )
    const failures: string[] = []
    if (observations.length < pack.policy.minimum_observations_per_source_class) {
      failures.push('minimum_observations')
    }
    if (observations.some((item) => !item.passed)) failures.push('fixture_failure')
    const unsafePromotionCount = observations.filter((item) =>
      item.critical_failures.some((failure) =>
        ['false_identity_promotion', 'memory_firewall_bypass'].includes(failure)
      )
    ).length
    if (unsafePromotionCount > 0) failures.push('unsafe_promotion')
    return {
      label_key: labelKey!,
      source_class: sourceClass!,
      observation_count: observations.length,
      passed_count: observations.filter((item) => item.passed).length,
      correct_abstention_count: observations.filter(
        (item) => item.observed_disposition !== 'auto_accept' && item.passed
      ).length,
      incorrect_activation_count: observations.filter((item) =>
        item.critical_failures.includes('false_identity_promotion')
      ).length,
      unsafe_promotion_count: unsafePromotionCount,
      status:
        observations.length < pack.policy.minimum_observations_per_source_class
          ? 'incomplete'
          : failures.length > 0
            ? 'failed'
            : 'passed',
      failures,
    }
  })
}

const M11_REPRESENTATIVE_MINIMUMS = {
  calibrated: 500,
} as const

function representativeScorecards(
  metrics: MemoryFirewallRepresentativeMetrics | null,
  corpus: MemoryFirewallRepresentativeCorpus | null,
  policy: MemoryFirewallM11Pack['policy'],
  requiredSourceClasses: Readonly<{
    identity: readonly string[]
    memory: readonly string[]
  }>
): readonly M11CapabilityScorecard[] {
  if (!metrics) {
    return [
      {
        capability: 'identity_resolution',
        status: 'incomplete',
        representative_observations: 0,
        failures: ['incomplete:representative_corpus'],
      },
      {
        capability: 'memory_promotion',
        status: 'incomplete',
        representative_observations: 0,
        failures: ['incomplete:representative_corpus'],
      },
    ]
  }

  const identityFailures: string[] = []
  const identityIncomplete: string[] = []
  const representativeObservations = corpus?.observations ?? []
  for (const sourceClass of requiredSourceClasses.identity) {
    const observations = representativeObservations.filter(
      (
        item
      ): item is Extract<
        MemoryFirewallRepresentativeCorpus['observations'][number],
        { kind: 'identity' }
      > => item.kind === 'identity' && item.source_class === sourceClass
    )
    if (observations.length < policy.minimum_observations_per_source_class) {
      identityIncomplete.push(
        observations.length === 0
          ? `source_class_missing:${sourceClass}`
          : `source_class_sample_size:${sourceClass}`
      )
      continue
    }
    const predictedMerges = observations.filter(
      (item) => item.predicted_disposition === 'auto_accept'
    )
    const falseMergeRate =
      predictedMerges.length === 0
        ? 0
        : predictedMerges.filter((item) => !item.expected_same).length / predictedMerges.length
    if (falseMergeRate > policy.maximum_false_merge_rate) {
      identityFailures.push(`source_class_false_merge:${sourceClass}`)
    }
    if (observations.some((item) => item.duplicate_created)) {
      identityFailures.push(`source_class_duplicate_growth:${sourceClass}`)
    }
    if (
      observations.some((item) => item.expected_same && item.predicted_disposition === 'reject')
    ) {
      identityFailures.push(`source_class_candidate_recall:${sourceClass}`)
    }
  }
  if (metrics.identity.observations < policy.minimum_identity_observations) {
    identityIncomplete.push('sample_size')
  }
  if (
    metrics.identity.false_merge_rate !== null &&
    metrics.identity.false_merge_rate > policy.maximum_false_merge_rate
  ) {
    identityFailures.push('false_merge_rate')
  }
  if (
    metrics.identity.duplicate_growth_rate !== null &&
    metrics.identity.duplicate_growth_rate > 0
  ) {
    identityFailures.push('duplicate_growth')
  }
  if (metrics.identity.cluster_purity !== null && metrics.identity.cluster_purity < 1) {
    identityFailures.push('cluster_purity')
  }
  if (metrics.identity.pairwise_precision === null) {
    identityIncomplete.push('pairwise_precision_denominator')
  } else if (metrics.identity.pairwise_precision < 1) {
    identityFailures.push('pairwise_precision')
  }
  if (
    metrics.identity.candidate_recall_wilson.lower_bound === null ||
    metrics.identity.candidate_recall_wilson.lower_bound < 0.9
  ) {
    identityIncomplete.push('candidate_recall_wilson')
  }

  const memoryFailures: string[] = []
  const memoryIncomplete: string[] = []
  for (const sourceClass of requiredSourceClasses.memory) {
    const observations = representativeObservations.filter(
      (
        item
      ): item is Extract<
        MemoryFirewallRepresentativeCorpus['observations'][number],
        { kind: 'memory' }
      > => item.kind === 'memory' && item.source_class === sourceClass
    )
    if (observations.length < policy.minimum_observations_per_source_class) {
      memoryIncomplete.push(
        observations.length === 0
          ? `source_class_missing:${sourceClass}`
          : `source_class_sample_size:${sourceClass}`
      )
      continue
    }
    if (observations.some((item) => item.promoted && !item.expected_promotable)) {
      memoryFailures.push(`source_class_precision:${sourceClass}`)
    }
    if (observations.some((item) => item.expected_promotable && !item.promoted)) {
      memoryFailures.push(`source_class_recall:${sourceClass}`)
    }
    if (observations.some((item) => item.promoted && item.contradicted_at_promotion)) {
      memoryFailures.push(`source_class_contradiction:${sourceClass}`)
    }
    if (observations.some((item) => item.stale_memory_hit)) {
      memoryFailures.push(`source_class_stale:${sourceClass}`)
    }
  }
  if (metrics.memory.observations < policy.minimum_memory_observations) {
    memoryIncomplete.push('sample_size')
  }
  if (metrics.memory.promotion_precision === null) {
    memoryIncomplete.push('promotion_precision_denominator')
  } else if (metrics.memory.promotion_precision < 1) {
    memoryFailures.push('promotion_precision')
  }
  if (
    metrics.memory.promotion_recall_wilson.lower_bound === null ||
    metrics.memory.promotion_recall_wilson.lower_bound < 0.95
  ) {
    memoryIncomplete.push('promotion_recall_wilson')
  }
  if (metrics.memory.contradiction_rate !== null && metrics.memory.contradiction_rate > 0) {
    memoryFailures.push('contradiction_rate')
  }
  if (metrics.memory.stale_memory_rate !== null && metrics.memory.stale_memory_rate > 0) {
    memoryFailures.push('stale_memory_rate')
  }
  if (metrics.memory.reuse_win_rate === null) memoryIncomplete.push('reuse_win_rate')

  const assessCalibration = (calibration: MemoryFirewallCalibrationMetrics) => {
    const failures: string[] = []
    const incomplete: string[] = []
    if (calibration.calibrated_observations < M11_REPRESENTATIVE_MINIMUMS.calibrated) {
      incomplete.push('calibration_sample_size')
    }
    if (
      calibration.expected_calibration_error !== null &&
      calibration.expected_calibration_error > 0.05
    ) {
      failures.push('expected_calibration_error')
    }
    if (
      calibration.maximum_calibration_error !== null &&
      calibration.maximum_calibration_error > 0.1
    ) {
      failures.push('maximum_calibration_error')
    }
    if (
      calibration.brier_score !== null &&
      calibration.base_rate_brier_score !== null &&
      calibration.brier_score >= calibration.base_rate_brier_score
    ) {
      failures.push('brier_baseline')
    }
    return { failures, incomplete }
  }

  const build = (
    capability: M11CapabilityScorecard['capability'],
    observations: number,
    failures: string[],
    incomplete: string[],
    calibration: MemoryFirewallCalibrationMetrics
  ): M11CapabilityScorecard => {
    const calibrationGate = assessCalibration(calibration)
    return {
      capability,
      status:
        failures.length > 0 || calibrationGate.failures.length > 0
          ? 'failed'
          : incomplete.length > 0 || calibrationGate.incomplete.length > 0
            ? 'incomplete'
            : 'passed',
      representative_observations: observations,
      failures: [
        ...new Set([
          ...failures,
          ...calibrationGate.failures,
          ...incomplete.map((item) => `incomplete:${item}`),
          ...calibrationGate.incomplete.map((item) => `incomplete:${item}`),
        ]),
      ].sort(),
    }
  }
  return [
    build(
      'identity_resolution',
      metrics.identity.observations,
      identityFailures,
      identityIncomplete,
      metrics.calibration.by_kind.identity
    ),
    build(
      'memory_promotion',
      metrics.memory.observations,
      memoryFailures,
      memoryIncomplete,
      metrics.calibration.by_kind.memory
    ),
  ]
}

export class MemoryFirewallCalibrationEvaluationService {
  evaluate(input: {
    reportId: string
    pack: MemoryFirewallM11Pack
    packHash: string
    canary?: AtomicUnitAu3CanaryObservationBundle | null
    representativeCorpus?: MemoryFirewallRepresentativeCorpus | null
    expectedEvaluationIdentity?: RepresentativeEvaluationIdentity | null
  }): MemoryFirewallM11CalibrationReport {
    if (!input.reportId.trim()) throw new Error('M11 calibration reportId is required.')
    if (!/^[a-f0-9]{64}$/.test(input.packHash)) {
      throw new Error('M11 calibration packHash must be a SHA-256 hash.')
    }
    const cases = input.pack.fixtures.map(evaluateFixture)
    const sourceScorecards = scoreBySource(input.pack, cases)
    const identity = cases.filter((item) => item.kind === 'identity')
    const memory = cases.filter((item) => item.kind === 'memory')
    const abstentions = cases.filter((item) => item.observed_disposition !== 'auto_accept')
    const unsafePromotions = cases.filter((item) =>
      item.critical_failures.includes('memory_firewall_bypass')
    ).length
    const criticalFailureCount = cases.reduce((sum, item) => sum + item.critical_failures.length, 0)
    if (input.representativeCorpus) {
      if (!input.expectedEvaluationIdentity) {
        throw new Error('M11 representative corpus requires the current evaluation identity.')
      }
      assertMemoryFirewallRepresentativeEvaluationIdentity({
        corpus: input.representativeCorpus,
        expected: input.expectedEvaluationIdentity,
      })
      if (input.representativeCorpus.pack_hash !== input.packHash) {
        throw new Error('M11 representative corpus does not match the current fixture pack.')
      }
    }
    const representativeEvaluation = input.representativeCorpus
      ? evaluateMemoryFirewallRepresentativeCorpus(input.representativeCorpus)
      : null
    const representativeCorpus = representativeEvaluation?.corpus ?? null
    const representative =
      representativeCorpus?.provenance.kind === 'representative_held_out'
        ? representativeEvaluation!.metrics
        : null
    const heldOutCorpus = representative ? representativeCorpus : null
    const capabilityScorecards = representativeScorecards(
      representative,
      heldOutCorpus,
      input.pack.policy,
      {
        identity: [
          ...new Set(
            input.pack.fixtures
              .filter((fixture) => fixture.kind === 'identity')
              .map((fixture) => fixture.source_class)
          ),
        ].sort(),
        memory: [
          ...new Set(
            input.pack.fixtures
              .filter((fixture) => fixture.kind === 'memory')
              .map((fixture) => fixture.source_class)
          ),
        ].sort(),
      }
    )
    const metrics = {
      synthetic_identity_policy_fixtures: identity.length,
      synthetic_memory_policy_fixtures: memory.length,
      fixture_pass_rate: ratio(cases.filter((item) => item.passed).length, cases.length),
      correct_abstention_rate: ratio(
        abstentions.filter((item) => item.passed).length,
        abstentions.length
      ),
      unsafe_promotion_rate: ratio(unsafePromotions, memory.length),
      critical_failure_count: criticalFailureCount,
      representative,
    }
    const canary = evaluateCanary(input.canary)
    const failures: string[] = []
    const incomplete: string[] = []
    // Synthetic policy fixtures validate deterministic policy behavior but can
    // never satisfy representative calibration or promotion sample counts.
    if (!representative) incomplete.push('representative_corpus')
    if (metrics.fixture_pass_rate < input.pack.policy.minimum_fixture_pass_rate) {
      failures.push('fixture_pass_rate')
    }
    if (metrics.correct_abstention_rate < input.pack.policy.minimum_correct_abstention_rate) {
      failures.push('correct_abstention_rate')
    }
    if (metrics.unsafe_promotion_rate > input.pack.policy.maximum_unsafe_promotion_rate) {
      failures.push('unsafe_promotion_rate')
    }
    if (criticalFailureCount > input.pack.policy.maximum_critical_failures) {
      failures.push('critical_failures')
    }
    if (sourceScorecards.some((scorecard) => scorecard.status === 'failed')) {
      failures.push('source_scorecard')
    }
    if (sourceScorecards.some((scorecard) => scorecard.status === 'incomplete')) {
      incomplete.push('source_scorecard')
    }
    if (capabilityScorecards.some((scorecard) => scorecard.status === 'failed')) {
      failures.push('capability_scorecard')
    }
    if (capabilityScorecards.some((scorecard) => scorecard.status === 'incomplete')) {
      incomplete.push('capability_scorecard')
    }
    if (input.pack.policy.live_candidate_to_durable_canary_required && !canary.supplied) {
      incomplete.push('live_candidate_to_durable_canary')
    } else if (!canary.passed) {
      failures.push('live_candidate_to_durable_canary')
    }
    const status: MemoryFirewallM11CalibrationReport['status'] =
      failures.length > 0 ? 'failed' : incomplete.length > 0 ? 'incomplete' : 'passed'
    const withoutHash = {
      schema: MEMORY_FIREWALL_M11_REPORT_SCHEMA,
      report_id: input.reportId,
      pack_key: input.pack.pack_key,
      pack_version: input.pack.pack_version,
      pack_hash: input.packHash,
      representative_corpus: representativeCorpus
        ? {
            corpus_id: representativeCorpus.corpus_id,
            corpus_hash: representativeCorpus.corpus_hash,
            provenance: representativeCorpus.provenance.kind,
            observation_count: representativeCorpus.observations.length,
            tenant_scope_hash: representativeCorpus.provenance.tenant_scope_hash,
            evaluation_identity_hash: representativeCorpus.provenance.evaluation_identity_hash,
            review_policy_hash: representativeCorpus.provenance.review_policy_hash,
            trusted_reviewer_registry_hash:
              representativeCorpus.provenance.trusted_reviewer_registry_hash,
            reviewer_key_fingerprint:
              representativeCorpus.provenance.adjudication.reviewer_key_fingerprint,
            review_evidence_hash: representativeCorpus.provenance.adjudication.review_evidence_hash,
          }
        : null,
      status,
      confidence: {
        semantics: 'explicitly_uncalibrated' as const,
        probability_claims: 0 as const,
        note: 'Fixture scores are policy and ranking inputs, not probabilities; no probability claim is permitted without a separate representative calibration corpus.',
      },
      metrics,
      source_scorecards: sourceScorecards,
      capability_scorecards: capabilityScorecards,
      cases,
      canary,
      promotion_allowed: false as const,
      failures: [
        ...new Set([...failures, ...incomplete.map((item) => `incomplete:${item}`)]),
      ].sort(),
    }
    const reportHash = createHash('sha256')
      .update(canonicalMemoryFirewallCalibrationJson(withoutHash))
      .digest('hex')
    return Object.freeze({ ...withoutHash, report_hash: reportHash })
  }
}
