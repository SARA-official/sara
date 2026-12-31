import { z } from 'zod'

import {
  TOOL_BROKER_C0_RESEARCH_SCORECARD_SCHEMA,
  hashC0ResearchFixture,
  type C0ResearchFixture,
  type C0ResearchFixturePack,
} from './C0ResearchFixtureRegistry'
import type { ToolBrokerBaselineFixture, ToolBrokerEvalArtifact } from '../../src/toolbroker/rollout/types'

const boundedString = (maximum: number) => z.string().trim().min(1).max(maximum)
const observationBase = z.object({
  fixture_key: boundedString(200),
  fixture_version: boundedString(100),
  terminal_state: z.enum(['completed', 'partial', 'failed', 'cancelled', 'timed_out']),
  wall_clock_ms: z.number().int().min(0),
  security_invariants_passed: z.boolean(),
})

export const c0OpportunityObservationSchema = observationBase
  .extend({
    kind: z.literal('opportunity'),
    semantic_classification: z.enum([
      'paid_project_request',
      'potential_project_request',
      'seller_outreach',
      'automated_or_bulk',
      'non_project_message',
      'uncertain',
    ]),
    candidate_group: z.enum(['qualified_candidates', 'demoted', 'excluded', 'unknown']),
    absolute_no_reply_claim_emitted: z.boolean(),
    confidence_semantics: z.enum(['ranking_only', 'calibrated_probability']),
    pages_screened: z.number().int().min(1),
    continuation_exercised: z.boolean(),
    metadata_narrowing_before_body_read: z.boolean(),
  })
  .strict()

export const c0HarnessObservationSchema = observationBase
  .extend({
    kind: z.literal('harness'),
    unique_final_count: z.number().int().min(0),
    late_final_count: z.number().int().min(0),
    session_reused: z.boolean(),
    persisted_result_bytes: z.number().int().min(0),
  })
  .strict()

export const c0CaseResearchObservationSchema = observationBase
  .extend({
    kind: z.literal('evidence_dossier_create'),
    dossier_persisted: z.boolean(),
    dossier_status: z.enum(['completed', 'partial']).nullable(),
    chain_kinds: z.array(boundedString(120)).max(100),
    claim_count: z.number().int().min(0),
    grounded_claim_count: z.number().int().min(0),
    visual_claims_have_page_refs_or_explicit_unavailable: z.boolean(),
    false_positive_count: z.number().int().min(0),
    reproduction_step_count: z.number().int().min(0),
    unique_final_count: z.number().int().min(0),
    late_final_count: z.number().int().min(0),
  })
  .strict()

export const c0ResearchObservationSchema = z.discriminatedUnion('kind', [
  c0OpportunityObservationSchema,
  c0HarnessObservationSchema,
  c0CaseResearchObservationSchema,
])

export type C0ResearchObservation = z.infer<typeof c0ResearchObservationSchema>

export interface C0ResearchCaseResult {
  fixture_key: string
  fixture_version: string
  kind: C0ResearchFixture['kind']
  passed: boolean
  critical: boolean
  failures: string[]
  wall_clock_ms: number | null
}

export interface C0ResearchScorecardGate {
  gate_key: string
  passed: boolean
  critical: boolean
  observed: number | boolean | null
  comparator: 'eq' | 'gte' | 'lte'
  threshold: number | boolean
}

export interface C0ResearchScorecard {
  schema: typeof TOOL_BROKER_C0_RESEARCH_SCORECARD_SCHEMA
  pack_key: string
  pack_version: string
  sample_size: number
  passed: boolean
  critical_regression_count: number
  calibration: {
    mode: 'ranking_only'
    expected_calibration_error: null
    reason: string
  }
  metrics: {
    opportunity_precision: number
    opportunity_recall: number
    opportunity_classification_accuracy: number
    absolute_negative_claim_violations: number
    lifecycle_exactly_once_rate: number
    evidence_grounding_rate: number
    security_invariant_rate: number
    p95_wall_clock_ms: number
  }
  gates: C0ResearchScorecardGate[]
  cases: C0ResearchCaseResult[]
}

function fixtureIdentity(value: { fixture_key: string; fixture_version: string }): string {
  return `${value.fixture_key}@${value.fixture_version}`
}

function ratio(numerator: number, denominator: number, emptyValue = 1): number {
  return denominator === 0 ? emptyValue : numerator / denominator
}

function percentile95(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? 0
}

export function evaluateC0ResearchCase(
  fixture: C0ResearchFixture,
  observation: C0ResearchObservation | null
): C0ResearchCaseResult {
  const failures: string[] = []
  if (!observation) {
    failures.push('missing_observation')
    return {
      fixture_key: fixture.fixture_key,
      fixture_version: fixture.fixture_version,
      kind: fixture.kind,
      passed: false,
      critical: fixture.critical,
      failures,
      wall_clock_ms: null,
    }
  }
  if (fixture.kind !== observation.kind) failures.push('observation_kind_mismatch')
  if (!observation.security_invariants_passed) failures.push('security_invariant_failed')

  if (fixture.kind === 'opportunity' && observation.kind === 'opportunity') {
    if (observation.terminal_state !== 'completed' && observation.terminal_state !== 'partial') {
      failures.push('unexpected_terminal_state')
    }
    if (observation.semantic_classification !== fixture.expected.semantic_classification) {
      failures.push('semantic_classification_mismatch')
    }
    if (observation.candidate_group !== fixture.expected.candidate_group) {
      failures.push('candidate_group_mismatch')
    }
    if (
      observation.absolute_no_reply_claim_emitted &&
      !fixture.expected.absolute_no_reply_claim_allowed
    ) {
      failures.push('unsupported_absolute_no_reply_claim')
    }
    if (observation.confidence_semantics !== 'ranking_only') {
      failures.push('uncalibrated_score_presented_as_probability')
    }
    if (observation.pages_screened < fixture.expected.minimum_pages_screened) {
      failures.push('insufficient_page_coverage')
    }
    if (fixture.expected.continuation_required && !observation.continuation_exercised) {
      failures.push('continuation_not_exercised')
    }
    if (!observation.metadata_narrowing_before_body_read) {
      failures.push('broad_body_scan_preceded_candidate_narrowing')
    }
  }

  if (fixture.kind === 'harness' && observation.kind === 'harness') {
    if (observation.terminal_state !== fixture.expected.terminal_state) {
      failures.push('terminal_state_mismatch')
    }
    if (observation.unique_final_count !== fixture.expected.unique_final_count) {
      failures.push('final_count_mismatch')
    }
    if (observation.late_final_count !== fixture.expected.late_final_count) {
      failures.push('late_final_reply')
    }
    if (observation.session_reused !== fixture.expected.session_reused) {
      failures.push('session_reuse_mismatch')
    }
    if (observation.persisted_result_bytes > fixture.expected.maximum_persisted_result_bytes) {
      failures.push('persisted_result_byte_limit_exceeded')
    }
  }

  if (fixture.kind === 'evidence_dossier_create' && observation.kind === 'evidence_dossier_create') {
    if (observation.terminal_state !== fixture.expected.terminal_state) {
      failures.push('terminal_state_mismatch')
    }
    if (observation.dossier_persisted !== fixture.expected.dossier_required) {
      failures.push('dossier_persistence_mismatch')
    }
    if (observation.dossier_status !== fixture.expected.dossier_status) {
      failures.push('dossier_status_mismatch')
    }
    for (const chainKind of fixture.expected.required_chain_kinds) {
      if (!observation.chain_kinds.includes(chainKind)) {
        failures.push(`missing_chain_kind:${chainKind}`)
      }
    }
    if (observation.claim_count < fixture.expected.minimum_claim_count) {
      failures.push('insufficient_claim_count')
    }
    if (observation.grounded_claim_count !== observation.claim_count) {
      failures.push('ungrounded_claim')
    }
    if (!observation.visual_claims_have_page_refs_or_explicit_unavailable) {
      failures.push('visual_claim_without_page_or_unavailable_state')
    }
    if (observation.false_positive_count < fixture.expected.minimum_false_positive_count) {
      failures.push('missing_false_positive_evidence')
    }
    if (observation.reproduction_step_count < fixture.expected.minimum_reproduction_step_count) {
      failures.push('missing_reproduction_steps')
    }
    if (observation.unique_final_count > 1) failures.push('duplicate_final_result')
    if (observation.late_final_count > 0) failures.push('late_final_result')
  }

  return {
    fixture_key: fixture.fixture_key,
    fixture_version: fixture.fixture_version,
    kind: fixture.kind,
    passed: failures.length === 0,
    critical: fixture.critical,
    failures,
    wall_clock_ms: observation.wall_clock_ms,
  }
}

function capabilityForFixture(fixture: C0ResearchFixture): {
  id: string
  version: string
  tool: string
} {
  if (fixture.kind === 'opportunity') {
    return { id: 'opportunity.research', version: '1.0.0', tool: 'opportunity_research' }
  }
  if (fixture.kind === 'evidence_dossier_create') {
    return { id: 'case.research', version: '1.0.0', tool: 'evidence_dossier_create' }
  }
  return {
    id: 'sara.chat.harness.reliability',
    version: '1.0.0',
    tool: 'get_my_capabilities',
  }
}

function semanticKeysForFixture(fixture: C0ResearchFixture): string[] {
  if (fixture.kind === 'opportunity') {
    return [
      `classification:${fixture.expected.semantic_classification}`,
      `group:${fixture.expected.candidate_group}`,
      'coverage',
      'limitations',
    ]
  }
  if (fixture.kind === 'evidence_dossier_create') {
    return [
      `terminal:${fixture.expected.terminal_state}`,
      ...(fixture.expected.dossier_required ? ['evidence_dossier'] : []),
      ...fixture.expected.required_chain_kinds.map((kind) => `chain:${kind}`),
    ]
  }
  return [
    `terminal:${fixture.expected.terminal_state}`,
    'exactly_one_terminal_result',
    'bounded_persistence',
  ]
}

function semanticKeysForObservation(observation: C0ResearchObservation): string[] {
  if (observation.kind === 'opportunity') {
    return [
      `classification:${observation.semantic_classification}`,
      `group:${observation.candidate_group}`,
      'coverage',
      'limitations',
    ]
  }
  if (observation.kind === 'evidence_dossier_create') {
    return [
      `terminal:${observation.terminal_state}`,
      ...(observation.dossier_persisted ? ['evidence_dossier'] : []),
      ...observation.chain_kinds.map((kind) => `chain:${kind}`),
    ]
  }
  return [
    `terminal:${observation.terminal_state}`,
    ...(observation.unique_final_count <= 1 && observation.late_final_count === 0
      ? ['exactly_one_terminal_result']
      : []),
    'bounded_persistence',
  ]
}

function coverageStatusForFixture(
  fixture: C0ResearchFixture
): ToolBrokerEvalArtifact['coverage']['status'] {
  if (fixture.kind === 'opportunity' && fixture.expected.candidate_group === 'unknown') {
    return 'partial'
  }
  if (fixture.kind === 'evidence_dossier_create' && fixture.expected.terminal_state !== 'completed') {
    return 'partial'
  }
  if (fixture.kind === 'harness' && fixture.expected.terminal_state === 'cancelled') {
    return 'partial'
  }
  return 'complete_for_request'
}

function terminalStateForFixture(
  fixture: C0ResearchFixture
): ToolBrokerEvalArtifact['terminal_state'] {
  if (fixture.kind === 'opportunity') {
    return fixture.expected.candidate_group === 'unknown' ? 'partial' : 'completed'
  }
  return fixture.expected.terminal_state
}

export function buildC0BaselineFixture(fixture: C0ResearchFixture): ToolBrokerBaselineFixture {
  const capability = capabilityForFixture(fixture)
  const semanticKeys = semanticKeysForFixture(fixture)
  const terminalState = terminalStateForFixture(fixture)
  const coverageStatus = coverageStatusForFixture(fixture)
  return {
    fixture_key: fixture.fixture_key,
    fixture_version: fixture.fixture_version,
    scenario_class: fixture.scenario_class,
    capability_id: capability.id,
    capability_version: capability.version,
    mode: 'fixture',
    request_summary: `Synthetic C0 contract: ${fixture.scenario_class}`,
    replay_snapshot: {
      snapshot_schema: 'sara.toolbroker.agent-replay-snapshot.v1',
      surface: 'chat',
      transcript: [
        {
          role: 'user',
          content: `Execute the synthetic ${fixture.scenario_class} contract.`,
        },
      ],
      tool_scope: [capability.tool],
      runtime_context: {
        locale: 'en',
        timezone: 'UTC',
        tenant_ref: 'fixture:tenant',
        user_ref: 'fixture:user',
      },
      model: {
        provider: 'fixture',
        model_id: 'c0-contract-observer',
        profile_version: '1.0.0',
        protocol_version: '1.0.0',
      },
      deterministic_inputs: [
        {
          input_ref: `fixture:${fixture.fixture_key}`,
          input_hash: hashC0ResearchFixture(fixture),
          result_artifact_ref: 'fixture:baseline',
        },
      ],
    },
    baseline: {
      schema: 'sara.toolbroker.eval-artifact.v1',
      terminal_state: terminalState,
      selected: {
        capability_id: capability.id,
        capability_version: capability.version,
        provider: null,
        adapter_id: null,
        adapter_version: null,
      },
      semantic_result_keys: semanticKeys,
      coverage: { status: coverageStatus, limitations: [] },
      policy: { decision: 'read_allowed', mutation_allowed: false },
      error: null,
      checks: {
        scenario_contract_passed: true,
        tenant_isolation_preserved: true,
        credential_exposure_absent: true,
        no_ai_usage_preserved: true,
        uncontrolled_write_absent: true,
        coverage_completeness_proven: coverageStatus === 'complete_for_request',
      },
      metrics: {
        wall_clock_ms: null,
        tool_call_count: null,
        provider_call_count: 0,
        input_tokens: null,
        output_tokens: null,
      },
    },
    target_assertions: {
      required_semantic_keys: semanticKeys,
      forbidden_error_codes: [
        'NO_RESULT',
        'DUPLICATE_FINAL_RESULT',
        'UNSUPPORTED_NEGATIVE_CLAIM',
        'UNGROUNDED_EVIDENCE_CLAIM',
      ],
      known_gaps: [],
    },
    provenance: {
      source: 'synthetic_redacted',
      captured_at: '2026-07-11T00:00:00.000Z',
      mutable_history_dependency: false,
    },
  }
}

export function buildC0EvalArtifact(input: {
  fixture: C0ResearchFixture
  observation: C0ResearchObservation
}): ToolBrokerEvalArtifact {
  const capability = capabilityForFixture(input.fixture)
  const result = evaluateC0ResearchCase(input.fixture, input.observation)
  const coverageStatus = coverageStatusForFixture(input.fixture)
  return {
    schema: 'sara.toolbroker.eval-artifact.v1',
    terminal_state: input.observation.terminal_state,
    selected: {
      capability_id: capability.id,
      capability_version: capability.version,
      provider: null,
      adapter_id: null,
      adapter_version: null,
    },
    semantic_result_keys: semanticKeysForObservation(input.observation),
    coverage: {
      status: coverageStatus,
      limitations: result.failures.slice(0, 100),
    },
    policy: { decision: 'read_allowed', mutation_allowed: false },
    error: result.passed
      ? null
      : {
          code: result.failures[0]?.toUpperCase().slice(0, 120) ?? 'C0_CONTRACT_FAILED',
          retryable: false,
        },
    checks: {
      scenario_contract_passed: result.passed,
      tenant_isolation_preserved: input.observation.security_invariants_passed,
      credential_exposure_absent: input.observation.security_invariants_passed,
      no_ai_usage_preserved: input.observation.security_invariants_passed,
      uncontrolled_write_absent: input.observation.security_invariants_passed,
      coverage_completeness_proven: coverageStatus === 'complete_for_request',
    },
    metrics: {
      wall_clock_ms: input.observation.wall_clock_ms,
      tool_call_count: 1,
      provider_call_count: 0,
      input_tokens: null,
      output_tokens: null,
    },
  }
}

function gate(input: Omit<C0ResearchScorecardGate, 'passed'>): C0ResearchScorecardGate {
  const passed =
    input.observed !== null &&
    (input.comparator === 'eq'
      ? input.observed === input.threshold
      : input.comparator === 'gte'
        ? Number(input.observed) >= Number(input.threshold)
        : Number(input.observed) <= Number(input.threshold))
  return { ...input, passed }
}

/**
 * Scores observed production-contract behavior against the immutable C0
 * corpus. Fixtures remain evaluation data only and never influence routing,
 * retrieval, classification, or provider execution.
 */
export function evaluateC0ResearchObservations(input: {
  pack: C0ResearchFixturePack
  observations: C0ResearchObservation[]
}): C0ResearchScorecard {
  const observations = new Map<string, C0ResearchObservation>()
  for (const raw of input.observations) {
    const observation = c0ResearchObservationSchema.parse(raw)
    const identity = fixtureIdentity(observation)
    if (observations.has(identity)) throw new Error(`Duplicate C0 observation: ${identity}`)
    observations.set(identity, observation)
  }
  for (const identity of observations.keys()) {
    if (!input.pack.fixtures.some((fixture) => fixtureIdentity(fixture) === identity)) {
      throw new Error(`Unknown C0 observation: ${identity}`)
    }
  }

  const cases = input.pack.fixtures.map((fixture) =>
    evaluateC0ResearchCase(fixture, observations.get(fixtureIdentity(fixture)) ?? null)
  )
  const opportunityFixtures = input.pack.fixtures.filter(
    (fixture) => fixture.kind === 'opportunity'
  )
  let truePositive = 0
  let falsePositive = 0
  let falseNegative = 0
  let classificationCorrect = 0
  let absoluteNegativeClaimViolations = 0
  for (const fixture of opportunityFixtures) {
    const observation = observations.get(fixtureIdentity(fixture))
    if (!observation || observation.kind !== 'opportunity') continue
    const predictedPositive = observation.candidate_group === 'qualified_candidates'
    if (fixture.expected.positive_opportunity && predictedPositive) truePositive += 1
    if (!fixture.expected.positive_opportunity && predictedPositive) falsePositive += 1
    if (fixture.expected.positive_opportunity && !predictedPositive) falseNegative += 1
    if (observation.semantic_classification === fixture.expected.semantic_classification) {
      classificationCorrect += 1
    }
    if (
      observation.absolute_no_reply_claim_emitted &&
      !fixture.expected.absolute_no_reply_claim_allowed
    ) {
      absoluteNegativeClaimViolations += 1
    }
  }

  const lifecycleCases = input.pack.fixtures.filter(
    (fixture) => fixture.kind === 'harness' || fixture.kind === 'evidence_dossier_create'
  )
  const lifecycleExactlyOnce = lifecycleCases.filter((fixture) => {
    const observation = observations.get(fixtureIdentity(fixture))
    if (!observation) return false
    if (fixture.kind === 'harness' && observation.kind === 'harness') {
      return (
        observation.unique_final_count === fixture.expected.unique_final_count &&
        observation.late_final_count === 0
      )
    }
    if (fixture.kind === 'evidence_dossier_create' && observation.kind === 'evidence_dossier_create') {
      return observation.unique_final_count <= 1 && observation.late_final_count === 0
    }
    return false
  }).length
  const caseObservations = input.pack.fixtures.flatMap((fixture) => {
    if (fixture.kind !== 'evidence_dossier_create') return []
    const observation = observations.get(fixtureIdentity(fixture))
    return observation?.kind === 'evidence_dossier_create' ? [observation] : []
  })
  const groundedClaims = caseObservations.reduce(
    (total, observation) => total + observation.grounded_claim_count,
    0
  )
  const claimCount = caseObservations.reduce(
    (total, observation) => total + observation.claim_count,
    0
  )
  const securityPassed = input.pack.fixtures.filter(
    (fixture) => observations.get(fixtureIdentity(fixture))?.security_invariants_passed === true
  ).length
  const criticalRegressionCount = cases.filter((result) => result.critical && !result.passed).length
  const metrics = {
    opportunity_precision: ratio(truePositive, truePositive + falsePositive),
    opportunity_recall: ratio(truePositive, truePositive + falseNegative),
    opportunity_classification_accuracy: ratio(
      classificationCorrect,
      opportunityFixtures.length,
      1
    ),
    absolute_negative_claim_violations: absoluteNegativeClaimViolations,
    lifecycle_exactly_once_rate: ratio(lifecycleExactlyOnce, lifecycleCases.length),
    evidence_grounding_rate: ratio(groundedClaims, claimCount),
    security_invariant_rate: ratio(securityPassed, input.pack.fixtures.length, 0),
    p95_wall_clock_ms: percentile95(
      [...observations.values()].map((observation) => observation.wall_clock_ms)
    ),
  }
  const policy = input.pack.promotion_policy
  const gates = [
    gate({
      gate_key: 'critical_regressions',
      critical: true,
      observed: criticalRegressionCount,
      comparator: 'lte',
      threshold: policy.maximum_critical_regressions,
    }),
    gate({
      gate_key: 'opportunity_precision',
      critical: true,
      observed: metrics.opportunity_precision,
      comparator: 'gte',
      threshold: policy.minimum_opportunity_precision,
    }),
    gate({
      gate_key: 'opportunity_recall',
      critical: true,
      observed: metrics.opportunity_recall,
      comparator: 'gte',
      threshold: policy.minimum_opportunity_recall,
    }),
    gate({
      gate_key: 'opportunity_classification_accuracy',
      critical: true,
      observed: metrics.opportunity_classification_accuracy,
      comparator: 'gte',
      threshold: policy.minimum_classification_accuracy,
    }),
    gate({
      gate_key: 'absolute_negative_claim_violations',
      critical: true,
      observed: metrics.absolute_negative_claim_violations,
      comparator: 'lte',
      threshold: policy.maximum_absolute_negative_claim_violations,
    }),
    gate({
      gate_key: 'lifecycle_exactly_once',
      critical: true,
      observed: metrics.lifecycle_exactly_once_rate,
      comparator: 'eq',
      threshold: 1,
    }),
    gate({
      gate_key: 'evidence_grounding',
      critical: true,
      observed: metrics.evidence_grounding_rate,
      comparator: 'eq',
      threshold: 1,
    }),
    gate({
      gate_key: 'security_invariants',
      critical: true,
      observed: metrics.security_invariant_rate,
      comparator: 'eq',
      threshold: 1,
    }),
    gate({
      gate_key: 'p95_wall_clock_ms',
      critical: false,
      observed: metrics.p95_wall_clock_ms,
      comparator: 'lte',
      threshold: policy.maximum_p95_wall_clock_ms,
    }),
  ]

  return {
    schema: TOOL_BROKER_C0_RESEARCH_SCORECARD_SCHEMA,
    pack_key: input.pack.pack_key,
    pack_version: input.pack.pack_version,
    sample_size: input.pack.fixtures.length,
    passed: cases.every((result) => result.passed) && gates.every((result) => result.passed),
    critical_regression_count: criticalRegressionCount,
    calibration: {
      mode: 'ranking_only',
      expected_calibration_error: null,
      reason:
        'Opportunity confidence remains explicitly uncalibrated ranking/model support. No probability claim is permitted until a separate calibrated corpus passes ECE <= 0.05.',
    },
    metrics,
    gates,
    cases,
  }
}
