import { describe, expect, it } from 'vitest'

import { buildC0ClosureReport } from './C0ClosureReport'

describe('C0ClosureReport', () => {
  it('builds a bounded metadata-only report with a stable closure identity', () => {
    const build = {
      schema: 'sara.toolbroker.c0-build-proof.v1',
      captured_at: '2026-07-12T00:00:00.000Z',
      identity_hash: 'd'.repeat(64),
      local_git: { head: 'a'.repeat(40), clean: true },
      bundle: {
        service_version: '1.0.0',
        build_commit: 'a'.repeat(40),
        build_time: '2026-07-12T00:00:00.000Z',
        build_dirty: false,
        capability_registry_digest: 'b'.repeat(64),
        metadata_source: 'bundle_manifest',
      },
      core: {
        service_version: '1.0.0',
        build_commit: 'a'.repeat(40),
        build_time: '2026-07-12T00:00:00.000Z',
        build_dirty: false,
        capability_registry_digest: 'b'.repeat(64),
        metadata_source: 'bundle_manifest',
      },
      worker: {
        service_version: '1.0.0',
        build_commit: 'a'.repeat(40),
        build_time: '2026-07-12T00:00:00.000Z',
        build_dirty: false,
        capability_registry_digest: 'b'.repeat(64),
        metadata_source: 'bundle_manifest',
        process_name: 'worker',
        last_seen_at: '2026-07-12T00:00:00.000Z',
      },
    }
    const operational = {
      schema: 'sara.toolbroker.c0-operational-evidence.v1',
      captured_at: '2026-07-12T00:00:00.000Z',
      harness: {
        load_sample_count: 1,
        successful_sample_count: 1,
        p95_wall_clock_ms: 1,
        maximum_persisted_result_bytes: 1,
        all_sessions_reused: true,
        exactly_once_finals: true,
        no_late_results: true,
        security_invariants_passed: true,
        passed: true,
      },
      queues: {
        schema: 'sara.toolbroker.queue-slo-evidence.v1',
        sample_count: 1,
        sampled_queue_count: 1,
        gates: [
          {
            queue: 'queue.ai_employee.run',
            passed: true,
            observed_maximum_waiting: 0,
            observed_maximum_oldest_waiting_age_ms: 0,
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
        original_decision_id: 'a',
        disabled_decision_id: 'b',
        restored_decision_id: 'c',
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
    const report = buildC0ClosureReport({
      tenantId: 'tenant-1',
      idempotencyKey: 'closure-1',
      capturedAt: '2026-07-12T00:00:00.000Z',
      result: {
        scorecard: { passed: true },
        operational_evidence: operational,
        build_proof: { before: build, after: build },
        promotion: {
          pack_key: 'c0',
          pack_version: '1.0.0',
          pack_hash: 'e'.repeat(64),
          operational_evidence_hash: 'f'.repeat(64),
          persistence_state: 'created',
          eval_runs: [
            {
              fixture_key: 'fixture',
              capability_id: 'case.research',
              capability_version: '1.0.0',
              eval_run_id: '00000000-0000-4000-8000-000000000001',
              verdict: 'passed',
              critical_regression: false,
            },
          ],
          capability_scorecards: [
            {
              capability_id: 'case.research',
              capability_version: '1.0.0',
              scorecard_id: '00000000-0000-4000-8000-000000000002',
              status: 'passed',
            },
          ],
        },
      },
    })
    expect(report.closure_id).toMatch(/^[a-f0-9]{64}$/)
    expect(report.artifact_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(report.rollout_mutated).toBe(false)
    expect(JSON.stringify(report)).not.toContain('tenant-1')
  })
})
