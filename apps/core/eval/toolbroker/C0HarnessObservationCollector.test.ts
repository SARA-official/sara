import { setTimeout as sleep } from 'node:timers/promises'

import { describe, expect, it, vi } from 'vitest'

import { assertPassingC0OperationalEvidence } from './C0OperationalEvidence'
import { C0HarnessObservationCollector } from './C0HarnessObservationCollector'

describe('C0HarnessObservationCollector', () => {
  it('turns real probe outputs, queue samples, and rollout restoration into promotion evidence', async () => {
    const probe = {
      run: vi.fn(async () => ({
        status: 'passed' as const,
        wall_clock_ms: 2_000,
        session_reused: true,
        unique_session_count: 1,
        cancellation_accepted: true,
        cancellation_late_final_count: 0,
        completed_turn_final_counts: [1, 1, 1],
        persisted_result_bytes: 4_096,
        security_invariants_passed: true,
      })),
    }
    const queueSlo = {
      observeWhile: vi.fn(async (operation: () => Promise<unknown>) => ({
        result: await operation(),
        samples: [],
        evidence: {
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
      })),
    }
    const rolloutDrill = {
      run: vi.fn(async () => ({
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
      })),
    }

    const result = await new C0HarnessObservationCollector(
      probe,
      queueSlo as any,
      rolloutDrill as any
    ).collect({
      loadSampleCount: 3,
      rolloutDrillInput: {
        tenantId: 'tenant-1',
        capability: { capabilityId: 'opportunity.research', capabilityVersion: '1.0.0' },
      },
    })

    expect(probe.run).toHaveBeenCalledTimes(3)
    expect(result.observations).toHaveLength(3)
    expect(result.observations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fixture_key: 'harness-cancel-late-result',
          terminal_state: 'cancelled',
          unique_final_count: 0,
        }),
        expect.objectContaining({
          fixture_key: 'harness-terminal-session-recovery',
          terminal_state: 'completed',
          unique_final_count: 1,
        }),
      ])
    )
    expect(assertPassingC0OperationalEvidence(result.operational_evidence).passed).toBe(true)
  })

  it('waits for every parallel probe to settle before reporting an aggregate failure', async () => {
    let call = 0
    const completed: number[] = []
    const probe = {
      run: vi.fn(async () => {
        const current = call++
        if (current === 0) throw new Error('first probe failed')
        await sleep(current === 1 ? 30 : 10)
        completed.push(current)
        return {
          status: 'passed' as const,
          wall_clock_ms: 10,
          session_reused: true,
          unique_session_count: 1,
          cancellation_accepted: true,
          cancellation_late_final_count: 0,
          completed_turn_final_counts: [1],
          persisted_result_bytes: 1,
          security_invariants_passed: true,
        }
      }),
    }
    const queueSlo = {
      observeWhile: vi.fn(async (operation: () => Promise<unknown>) => ({
        result: await operation(),
        samples: [],
        evidence: { passed: true },
      })),
    }

    await expect(
      new C0HarnessObservationCollector(probe, queueSlo as any, { run: vi.fn() } as any).collect({
        loadSampleCount: 3,
        rolloutDrillInput: {
          tenantId: 'tenant-1',
          capability: { capabilityId: 'opportunity.research', capabilityVersion: '1.0.0' },
        },
      })
    ).rejects.toThrow('One or more public harness probes failed.')

    expect(probe.run).toHaveBeenCalledTimes(3)
    expect(completed.sort()).toEqual([1, 2])
  })
})
