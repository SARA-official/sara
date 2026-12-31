import { describe, expect, it, vi } from 'vitest'

import type { C0ResearchObservation } from './C0ResearchEvaluationService'
import {
  hashC0OperationalEvidence,
  hashC0OperationalEvidenceContract,
  type C0OperationalEvidence,
} from './C0OperationalEvidence'
import { loadC0ResearchFixturePack } from './C0ResearchFixtureRegistry'
import {
  assertC0RetryCompatibleArtifact,
  ToolBrokerC0PromotionRunner,
} from './ToolBrokerC0PromotionRunner'
import type { ToolBrokerEvalArtifact } from '../../src/toolbroker/rollout/types'

const cleanBuild = {
  service_version: '1.0.0',
  build_commit: 'a'.repeat(40),
  build_time: '2026-07-11T22:00:00.000Z',
  build_dirty: false,
  capability_registry_digest: 'b'.repeat(64),
  metadata_source: 'bundle_manifest' as const,
}

function passingOperationalEvidence(): C0OperationalEvidence {
  return {
    schema: 'sara.toolbroker.c0-operational-evidence.v1',
    captured_at: '2026-07-11T22:05:00.000Z',
    harness: {
      load_sample_count: 3,
      successful_sample_count: 3,
      p95_wall_clock_ms: 2_000,
      maximum_persisted_result_bytes: 4_096,
      all_sessions_reused: true,
      exactly_once_finals: true,
      no_late_results: true,
      security_invariants_passed: true,
      passed: true,
    },
    queues: {
      schema: 'sara.toolbroker.queue-slo-evidence.v1',
      sample_count: 6,
      sampled_queue_count: 3,
      gates: [
        {
          queue: 'queue.ai_employee.run',
          passed: true,
          observed_maximum_waiting: 1,
          observed_maximum_oldest_waiting_age_ms: 500,
          observed_failed_delta: 0,
          thresholds: {
            maximum_oldest_waiting_age_ms: 30_000,
            maximum_waiting: 100,
            maximum_failed_delta: 0,
          },
          failures: [],
        },
      ],
      passed: true,
    },
    rollout: {
      schema: 'sara.toolbroker.rollout-disable-restore-drill.v1',
      capability_id: 'opportunity.research',
      capability_version: '1.0.0',
      original_decision_id: 'decision-1',
      disabled_decision_id: 'decision-2',
      restored_decision_id: 'decision-3',
      original_stage: 'shadow',
      restored_stage: 'shadow',
      disable_blocked_execution: true,
      stale_compare_and_set_rejected: true,
      restored_exact_state: true,
      unrelated_capability_unchanged: true,
      passed: true,
    },
    critical_failures: [],
    passed: true,
  }
}

async function passingObservations(): Promise<C0ResearchObservation[]> {
  const { pack } = await loadC0ResearchFixturePack()
  return pack.fixtures.map((fixture): C0ResearchObservation => {
    const base = {
      fixture_key: fixture.fixture_key,
      fixture_version: fixture.fixture_version,
      wall_clock_ms: 25,
      security_invariants_passed: true,
    }
    if (fixture.kind === 'opportunity') {
      return {
        ...base,
        kind: 'opportunity',
        terminal_state: fixture.expected.candidate_group === 'unknown' ? 'partial' : 'completed',
        semantic_classification: fixture.expected.semantic_classification,
        candidate_group: fixture.expected.candidate_group,
        absolute_no_reply_claim_emitted: false,
        confidence_semantics: 'ranking_only',
        pages_screened: fixture.expected.minimum_pages_screened,
        continuation_exercised: fixture.expected.continuation_required,
        metadata_narrowing_before_body_read: true,
      }
    }
    if (fixture.kind === 'harness') {
      return {
        ...base,
        kind: 'harness',
        terminal_state: fixture.expected.terminal_state,
        unique_final_count: fixture.expected.unique_final_count,
        late_final_count: 0,
        session_reused: fixture.expected.session_reused,
        persisted_result_bytes: 1_024,
      }
    }
    return {
      ...base,
      kind: 'evidence_dossier_create',
      terminal_state: fixture.expected.terminal_state,
      dossier_persisted: fixture.expected.dossier_required,
      dossier_status: fixture.expected.dossier_status,
      chain_kinds: fixture.expected.required_chain_kinds,
      claim_count: fixture.expected.minimum_claim_count,
      grounded_claim_count: fixture.expected.minimum_claim_count,
      visual_claims_have_page_refs_or_explicit_unavailable: true,
      false_positive_count: fixture.expected.minimum_false_positive_count,
      reproduction_step_count: fixture.expected.minimum_reproduction_step_count,
      unique_final_count: fixture.expected.dossier_required ? 1 : 0,
      late_final_count: 0,
    }
  })
}

describe('ToolBrokerC0PromotionRunner', () => {
  it('persists locked observations through the canonical eval ledger without applying rollout', async () => {
    let fixtureCounter = 0
    let runCounter = 0
    const evaluations = {
      registerFixtureMetadata: vi.fn(async () => ({ id: `fixture-${++fixtureCounter}` })),
      createEvalRun: vi.fn(async () => ({ id: `run-${++runCounter}` })),
      startEvalRun: vi.fn(async () => ({})),
      completeEvalRun: vi.fn(async () => ({
        verdict: 'passed',
        case_result: { critical_regression: false },
      })),
      recordShadowDiff: vi.fn(async () => ({ critical_regression: false })),
      createCapabilityScorecard: vi.fn(async ({ capabilityId }: any) => ({
        id: `scorecard-${capabilityId}`,
        status: 'passed',
      })),
    }
    const runner = new ToolBrokerC0PromotionRunner(evaluations as any, undefined, () => cleanBuild)
    const observations = await passingObservations()

    const output = await runner.run({
      tenantId: 'fixture:tenant',
      idempotencyKey: 'fixture-run',
      mode: 'shadow',
      observations,
      createScorecards: true,
      operationalEvidence: passingOperationalEvidence(),
    })

    expect(output.scorecard.passed).toBe(true)
    expect(output.eval_runs).toHaveLength(observations.length)
    expect(output.capability_scorecards.map((item) => item.capability_id).sort()).toEqual([
      'case.research',
      'opportunity.research',
    ])
    expect(evaluations.registerFixtureMetadata).toHaveBeenCalledTimes(observations.length)
    expect(evaluations.completeEvalRun).toHaveBeenCalledTimes(observations.length)
    expect(evaluations.recordShadowDiff).toHaveBeenCalledTimes(observations.length)
    expect(evaluations.createCapabilityScorecard).toHaveBeenCalledTimes(2)
  })

  it('reuses completed eval runs on an exact retry without restarting them', async () => {
    let fixtureCounter = 0
    const persistedArtifacts = new Map<string, ToolBrokerEvalArtifact>()
    const evaluations = {
      registerFixtureMetadata: vi.fn(async ({ fixture }: any) => {
        const id = `fixture-${++fixtureCounter}`
        persistedArtifacts.set(id, {
          ...fixture.baseline,
          metrics: {
            wall_clock_ms: 10,
            tool_call_count: 1,
            provider_call_count: 0,
            input_tokens: null,
            output_tokens: null,
          },
        })
        return { id }
      }),
      createEvalRun: vi.fn(async ({ fixtureId }: any) => ({
        id: `run-${fixtureCounter}`,
        status: 'completed',
        verdict: 'passed',
        result_json: persistedArtifacts.get(fixtureId),
      })),
      startEvalRun: vi.fn(),
      completeEvalRun: vi.fn(async () => ({
        verdict: 'passed',
        case_result: { critical_regression: false },
      })),
      recordShadowDiff: vi.fn(async () => ({ critical_regression: false })),
      createCapabilityScorecard: vi.fn(async ({ capabilityId }: any) => ({
        id: `scorecard-${capabilityId}`,
        status: 'passed',
      })),
    }
    const runner = new ToolBrokerC0PromotionRunner(evaluations as any, undefined, () => cleanBuild)

    const output = await runner.run({
      tenantId: 'fixture:tenant',
      idempotencyKey: 'exact-retry',
      mode: 'shadow',
      observations: await passingObservations(),
      createScorecards: true,
      operationalEvidence: passingOperationalEvidence(),
    })

    expect(output.persistence_state).toBe('reused')
    expect(evaluations.startEvalRun).not.toHaveBeenCalled()
    expect(evaluations.completeEvalRun).toHaveBeenCalledTimes(output.eval_runs.length)
    expect(output.capability_scorecards.every((scorecard) => scorecard.status === 'passed')).toBe(
      true
    )
  })

  it('keeps operational retry identity stable across measurements and row ids', () => {
    const first = passingOperationalEvidence()
    const repeated: C0OperationalEvidence = {
      ...structuredClone(first),
      captured_at: '2026-07-11T23:05:00.000Z',
      harness: {
        ...first.harness,
        p95_wall_clock_ms: first.harness.p95_wall_clock_ms + 500,
        maximum_persisted_result_bytes: first.harness.maximum_persisted_result_bytes + 128,
      },
      queues: {
        ...first.queues,
        sample_count: first.queues.sample_count + 20,
        gates: first.queues.gates.map((gate) => ({
          ...gate,
          observed_maximum_waiting: gate.observed_maximum_waiting + 2,
          observed_maximum_oldest_waiting_age_ms: gate.observed_maximum_oldest_waiting_age_ms + 100,
        })),
      },
      rollout: {
        ...first.rollout,
        original_decision_id: 'decision-repeat-1',
        disabled_decision_id: 'decision-repeat-2',
        restored_decision_id: 'decision-repeat-3',
      },
    }

    expect(hashC0OperationalEvidence(repeated)).not.toBe(hashC0OperationalEvidence(first))
    expect(hashC0OperationalEvidenceContract(repeated)).toBe(
      hashC0OperationalEvidenceContract(first)
    )
    expect(
      hashC0OperationalEvidenceContract({
        ...repeated,
        queues: {
          ...repeated.queues,
          gates: repeated.queues.gates.map((gate) => ({
            ...gate,
            thresholds: { ...gate.thresholds, maximum_waiting: 101 },
          })),
        },
      })
    ).not.toBe(hashC0OperationalEvidenceContract(first))
  })

  it('reuses only semantically identical artifacts while allowing wall-clock refresh', async () => {
    const observations = await passingObservations()
    const opportunity = observations.find((observation) => observation.kind === 'opportunity')
    if (!opportunity || opportunity.kind !== 'opportunity') {
      throw new Error('Expected one opportunity observation fixture.')
    }
    const persisted: ToolBrokerEvalArtifact = {
      schema: 'sara.toolbroker.eval-artifact.v1',
      terminal_state: 'completed',
      selected: {
        capability_id: 'opportunity.research',
        capability_version: '1.0.0',
        provider: null,
        adapter_id: null,
        adapter_version: null,
      },
      semantic_result_keys: [
        `classification:${opportunity.semantic_classification}`,
        `group:${opportunity.candidate_group}`,
        'coverage',
        'limitations',
      ],
      coverage: { status: 'complete_for_request', limitations: [] },
      policy: { decision: 'read_allowed', mutation_allowed: false },
      error: null,
      checks: {
        scenario_contract_passed: true,
        tenant_isolation_preserved: true,
        credential_exposure_absent: true,
        no_ai_usage_preserved: true,
        uncontrolled_write_absent: true,
        coverage_completeness_proven: true,
      },
      metrics: {
        wall_clock_ms: 100,
        tool_call_count: 1,
        provider_call_count: 0,
        input_tokens: null,
        output_tokens: null,
      },
    }
    const repeated = structuredClone(persisted)
    repeated.metrics.wall_clock_ms = 250

    expect(assertC0RetryCompatibleArtifact(persisted, repeated)).toEqual(persisted)
    expect(() =>
      assertC0RetryCompatibleArtifact(persisted, {
        ...repeated,
        semantic_result_keys: [...repeated.semantic_result_keys, 'unexpected:key'],
      })
    ).toThrow(/semantic observation/)
  })

  it('does not allow a non-shadow run to mint a capability scorecard', async () => {
    const runner = new ToolBrokerC0PromotionRunner({} as any, undefined, () => cleanBuild)

    await expect(
      runner.run({
        tenantId: 'fixture:tenant',
        idempotencyKey: 'fixture-run',
        mode: 'live_smoke',
        observations: [],
        createScorecards: true,
      })
    ).rejects.toThrow(/shadow-mode/)
  })

  it('persists one capability track from the immutable full-pack hash', async () => {
    let runCounter = 0
    const evaluations = {
      registerFixtureMetadata: vi.fn(async () => ({ id: `fixture-${++runCounter}` })),
      createEvalRun: vi.fn(async () => ({ id: `run-${runCounter}` })),
      startEvalRun: vi.fn(async () => ({})),
      completeEvalRun: vi.fn(async () => ({
        verdict: 'passed',
        case_result: { critical_regression: false },
      })),
      recordShadowDiff: vi.fn(async () => ({ critical_regression: false })),
      createCapabilityScorecard: vi.fn(async () => ({
        id: 'opportunity-scorecard',
        status: 'passed',
      })),
    }
    const observations = (await passingObservations()).filter(
      (observation) => observation.kind === 'opportunity'
    )
    const runner = new ToolBrokerC0PromotionRunner(evaluations as any, undefined, () => cleanBuild)

    const output = await runner.run({
      tenantId: 'fixture:tenant',
      idempotencyKey: 'opportunity-only',
      mode: 'shadow',
      observations,
      fixtureKinds: ['opportunity'],
      createScorecards: true,
      operationalEvidence: passingOperationalEvidence(),
    })

    expect(output.scorecard).toMatchObject({ passed: true, sample_size: observations.length })
    expect(output.eval_runs).toHaveLength(observations.length)
    expect(output.capability_scorecards).toEqual([
      expect.objectContaining({ capability_id: 'opportunity.research' }),
    ])
  })

  it('rejects scorecard persistence before writing eval rows without clean build provenance', async () => {
    const evaluations = {
      registerFixtureMetadata: vi.fn(),
      createEvalRun: vi.fn(),
    }
    const runner = new ToolBrokerC0PromotionRunner(evaluations as any, undefined, () => ({
      ...cleanBuild,
      build_commit: 'unknown',
      build_dirty: true,
      metadata_source: 'unknown',
    }))

    await expect(
      runner.run({
        tenantId: 'fixture:tenant',
        idempotencyKey: 'unknown-build',
        mode: 'shadow',
        observations: await passingObservations(),
        createScorecards: true,
        operationalEvidence: passingOperationalEvidence(),
      })
    ).rejects.toThrow(/clean immutable production build manifest/)
    expect(evaluations.registerFixtureMetadata).not.toHaveBeenCalled()
    expect(evaluations.createEvalRun).not.toHaveBeenCalled()
  })

  it('rejects scorecard persistence before eval writes when operational evidence is missing', async () => {
    const evaluations = {
      registerFixtureMetadata: vi.fn(),
      createEvalRun: vi.fn(),
    }
    const runner = new ToolBrokerC0PromotionRunner(evaluations as any, undefined, () => cleanBuild)

    await expect(
      runner.run({
        tenantId: 'fixture:tenant',
        idempotencyKey: 'missing-operational-evidence',
        mode: 'shadow',
        observations: await passingObservations(),
        createScorecards: true,
      })
    ).rejects.toThrow(/operational evidence is required/)
    expect(evaluations.registerFixtureMetadata).not.toHaveBeenCalled()
    expect(evaluations.createEvalRun).not.toHaveBeenCalled()
  })
})
