import { describe, expect, it } from 'vitest'

import { loadC0ResearchFixturePack } from './C0ResearchFixtureRegistry'
import {
  emitC0ObserverOutput,
  parseC0ObserverOutput,
  TOOL_BROKER_C0_OBSERVER_OUTPUT_MARKER,
} from './C0ObserverProtocol'

describe('C0ObserverProtocol', () => {
  it('parses only the last explicit observer result marker', async () => {
    const { pack } = await loadC0ResearchFixturePack()
    const fixture = pack.fixtures.find((entry) => entry.kind === 'opportunity')
    if (!fixture || fixture.kind !== 'opportunity') throw new Error('Opportunity fixture missing.')
    const output = {
      schema: 'sara.toolbroker.c0-observer-output.v1' as const,
      kind: 'opportunity' as const,
      observations: [
        {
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
          pages_screened: fixture.expected.minimum_pages_screened,
          continuation_exercised: fixture.expected.continuation_required,
          metadata_narrowing_before_body_read: true,
        },
      ],
      scorecard: { passed: true },
    }

    const parsed = parseC0ObserverOutput(
      `unrelated log {not json}\n${TOOL_BROKER_C0_OBSERVER_OUTPUT_MARKER}${JSON.stringify(output)}\n`
    )
    expect(parsed).toEqual(output)
  })

  it('rejects output without the explicit protocol marker', () => {
    expect(() => parseC0ObserverOutput('{"kind":"opportunity"}')).toThrow('no result marker')
  })

  it('emits one compact protocol line', async () => {
    const writes: string[] = []
    const original = process.stdout.write
    process.stdout.write = ((chunk: string) => {
      writes.push(chunk)
      return true
    }) as typeof process.stdout.write
    try {
      const { pack } = await loadC0ResearchFixturePack()
      const fixture = pack.fixtures.find((entry) => entry.kind === 'harness')
      if (!fixture || fixture.kind !== 'harness') throw new Error('Harness fixture missing.')
      expect(() =>
        emitC0ObserverOutput({
          schema: 'sara.toolbroker.c0-observer-output.v1',
          kind: 'harness',
          observations: [
            {
              fixture_key: fixture.fixture_key,
              fixture_version: fixture.fixture_version,
              kind: 'harness',
              terminal_state: fixture.expected.terminal_state,
              wall_clock_ms: 1,
              security_invariants_passed: true,
              unique_final_count: fixture.expected.unique_final_count,
              late_final_count: fixture.expected.late_final_count,
              session_reused: fixture.expected.session_reused,
              persisted_result_bytes: 1,
            },
          ],
          operational_evidence: {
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
          },
        })
      ).not.toThrow()
      expect(writes).toHaveLength(1)
      expect(writes[0]).toMatch(/^SARA_C0_OBSERVER_RESULT=\{.*\}\n$/)
    } finally {
      process.stdout.write = original
    }
  })
})
