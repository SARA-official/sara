import { describe, expect, it, vi } from 'vitest'

import { loadC0ResearchFixturePack } from './C0ResearchFixtureRegistry'
import { C0ClosureRunner } from './C0ClosureRunner'

async function passingInputs() {
  const { pack } = await loadC0ResearchFixturePack()
  const observations = pack.fixtures.map((fixture) => {
    if (fixture.kind === 'opportunity') {
      return {
        fixture_key: fixture.fixture_key,
        fixture_version: fixture.fixture_version,
        kind: 'opportunity' as const,
        terminal_state: 'completed' as const,
        wall_clock_ms: 10,
        security_invariants_passed: true,
        semantic_classification: fixture.expected.semantic_classification,
        candidate_group: fixture.expected.candidate_group,
        absolute_no_reply_claim_emitted: false,
        confidence_semantics: 'ranking_only' as const,
        pages_screened: fixture.expected.continuation_required ? 2 : 1,
        continuation_exercised: fixture.expected.continuation_required,
        metadata_narrowing_before_body_read: true,
      }
    }
    if (fixture.kind === 'evidence_dossier_create') {
      return {
        fixture_key: fixture.fixture_key,
        fixture_version: fixture.fixture_version,
        kind: 'evidence_dossier_create' as const,
        terminal_state: fixture.expected.terminal_state,
        wall_clock_ms: 10,
        security_invariants_passed: true,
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
    }
    return {
      fixture_key: fixture.fixture_key,
      fixture_version: fixture.fixture_version,
      kind: 'harness' as const,
      terminal_state: fixture.expected.terminal_state,
      wall_clock_ms: 10,
      security_invariants_passed: true,
      unique_final_count: fixture.expected.unique_final_count,
      late_final_count: 0,
      session_reused: true,
      persisted_result_bytes: 1_024,
    }
  })
  const operationalEvidence = {
    schema: 'sara.toolbroker.c0-operational-evidence.v1' as const,
    captured_at: '2026-07-12T00:00:00.000Z',
    harness: {
      load_sample_count: 3,
      successful_sample_count: 3,
      p95_wall_clock_ms: 10,
      maximum_persisted_result_bytes: 1_024,
      all_sessions_reused: true,
      exactly_once_finals: true,
      no_late_results: true,
      security_invariants_passed: true,
      passed: true,
    },
    queues: {
      schema: 'sara.toolbroker.queue-slo-evidence.v1' as const,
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
      schema: 'sara.toolbroker.rollout-disable-restore-drill.v1' as const,
      capability_id: 'opportunity.research',
      capability_version: '1.0.0',
      original_decision_id: 'decision-1',
      disabled_decision_id: 'decision-2',
      restored_decision_id: 'decision-3',
      original_stage: 'shadow' as const,
      restored_stage: 'shadow' as const,
      disable_blocked_execution: true,
      stale_compare_and_set_rejected: true,
      restored_exact_state: true,
      unrelated_capability_unchanged: true,
      passed: true,
    },
    critical_failures: [],
    passed: true,
  }
  return {
    opportunity: observations.filter((entry) => entry.kind === 'opportunity'),
    caseResearch: observations.filter((entry) => entry.kind === 'evidence_dossier_create'),
    harness: observations.filter((entry) => entry.kind === 'harness'),
    operationalEvidence,
  }
}

describe('C0ClosureRunner', () => {
  const buildProof = {
    schema: 'sara.toolbroker.c0-build-proof.v1' as const,
    captured_at: '2026-07-12T00:00:00.000Z',
    identity_hash: 'c'.repeat(64),
    local_git: { head: 'a'.repeat(40), clean: true as const },
    bundle: {
      service_version: '1.0.0',
      build_commit: 'a'.repeat(40),
      build_time: '2026-07-12T00:00:00.000Z',
      build_dirty: false as const,
      capability_registry_digest: 'b'.repeat(64),
      metadata_source: 'bundle_manifest' as const,
    },
    core: {
      service_version: '1.0.0',
      build_commit: 'a'.repeat(40),
      build_time: '2026-07-12T00:00:00.000Z',
      build_dirty: false as const,
      capability_registry_digest: 'b'.repeat(64),
      metadata_source: 'bundle_manifest' as const,
    },
    worker: {
      service_version: '1.0.0',
      build_commit: 'a'.repeat(40),
      build_time: '2026-07-12T00:00:00.000Z',
      build_dirty: false as const,
      capability_registry_digest: 'b'.repeat(64),
      metadata_source: 'bundle_manifest' as const,
      process_name: 'worker',
      last_seen_at: '2026-07-12T00:00:00.000Z',
    },
  }

  it('preflights the complete pack before one canonical persistence call', async () => {
    const input = await passingInputs()
    const assertBuild = vi.fn()
    const promotion = {
      run: vi.fn(async (request: any) => ({
        pack_key: 'tool-broker-c0-research',
        pack_version: '1.0.0',
        pack_hash: request.expectedPackHash,
        operational_evidence_hash: 'b'.repeat(64),
        persistence_state: 'created',
        scorecard: { passed: true },
        eval_runs: [],
        capability_scorecards: [
          {
            capability_id: 'opportunity.research',
            capability_version: '1.0.0',
            scorecard_id: 'scorecard-1',
            status: 'passed',
          },
          {
            capability_id: 'case.research',
            capability_version: '1.0.0',
            scorecard_id: 'scorecard-2',
            status: 'passed',
          },
        ],
        request,
      })),
    }
    const order: string[] = []
    const source = {
      collectOpportunity: vi.fn(async () => {
        order.push('opportunity')
        return input.opportunity as any
      }),
      collectCaseResearch: vi.fn(async () => {
        order.push('case')
        return input.caseResearch as any
      }),
      collectHarness: vi.fn(async () => {
        order.push('harness')
        return {
          observations: input.harness as any,
          operational_evidence: input.operationalEvidence,
        }
      }),
    }
    const result = await new C0ClosureRunner(
      source,
      promotion as any,
      loadC0ResearchFixturePack,
      assertBuild,
      async () => buildProof
    ).run({ tenantId: 'tenant-1', idempotencyKey: 'closure-1' })

    expect(assertBuild).toHaveBeenCalledTimes(1)
    expect(order).toEqual(['opportunity', 'case', 'harness'])
    expect(promotion.run).toHaveBeenCalledTimes(1)
    expect(promotion.run).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'shadow',
        createScorecards: true,
        observations: expect.arrayContaining([
          expect.objectContaining({ kind: 'opportunity' }),
          expect.objectContaining({ kind: 'evidence_dossier_create' }),
          expect.objectContaining({ kind: 'harness' }),
        ]),
        operationalEvidence: input.operationalEvidence,
        expectedPackHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      })
    )
    expect(result.scorecard.passed).toBe(true)
  })

  it('does not collect or persist when immutable build provenance is unavailable', async () => {
    const source = {
      collectOpportunity: vi.fn(),
      collectCaseResearch: vi.fn(),
      collectHarness: vi.fn(),
    }
    const promotion = { run: vi.fn() }
    const runner = new C0ClosureRunner(
      source,
      promotion as any,
      loadC0ResearchFixturePack,
      () => {
        throw new Error('dirty build')
      },
      async () => buildProof
    )

    await expect(runner.run({ tenantId: 'tenant-1', idempotencyKey: 'closure-1' })).rejects.toThrow(
      'dirty build'
    )
    expect(source.collectOpportunity).not.toHaveBeenCalled()
    expect(promotion.run).not.toHaveBeenCalled()
  })

  it('does not persist when any collector fails', async () => {
    const input = await passingInputs()
    const promotion = { run: vi.fn() }
    const runner = new C0ClosureRunner(
      {
        collectOpportunity: async () => input.opportunity as any,
        collectCaseResearch: async () => {
          throw new Error('case observer failed')
        },
        collectHarness: vi.fn(),
      },
      promotion as any,
      loadC0ResearchFixturePack,
      () => undefined,
      async () => buildProof
    )

    await expect(runner.run({ tenantId: 'tenant-1', idempotencyKey: 'closure-1' })).rejects.toThrow(
      'case observer failed'
    )
    expect(promotion.run).not.toHaveBeenCalled()
  })
})
