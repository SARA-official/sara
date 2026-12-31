import { setTimeout as sleep } from 'node:timers/promises'

import { describe, expect, it, vi } from 'vitest'

import {
  getToolBrokerObserverQueueNames,
  getToolBrokerQueueSloThresholds,
  ToolBrokerQueueSloService,
  evaluateToolBrokerQueueSlo,
  type ToolBrokerObservedQueue,
} from './ToolBrokerQueueSloService'

function queue(name: string, input?: { waiting?: number; failed?: number; timestamp?: number }) {
  return {
    name,
    getJobCounts: async () => ({
      waiting: input?.waiting ?? 0,
      active: 1,
      delayed: 0,
      failed: input?.failed ?? 0,
    }),
    getJobs: async () => (input?.timestamp ? [{ timestamp: input.timestamp }] : []),
  } satisfies ToolBrokerObservedQueue
}

describe('ToolBrokerQueueSloService', () => {
  it('selects isolated, compatibility, and pre-cutover queue observers deterministically', () => {
    expect(
      getToolBrokerObserverQueueNames({
        runtimeEnvironment: 'dev',
        productionWorkerCutoverEnabled: false,
        legacyGlobalCompatibilityEnabled: false,
      })
    ).toEqual([
      'queue.dev.ai_employee.run',
      'queue.evidence_research',
      'queue.dev.workplanner.coordinator',
    ])
    expect(
      getToolBrokerObserverQueueNames({
        runtimeEnvironment: 'dev',
        productionWorkerCutoverEnabled: false,
        legacyGlobalCompatibilityEnabled: true,
      })
    ).toEqual([
      'queue.dev.ai_employee.run',
      'queue.ai_employee.run',
      'queue.evidence_research',
      'queue.dev.workplanner.coordinator',
      'queue.workplanner.run',
    ])
    expect(
      getToolBrokerObserverQueueNames({
        runtimeEnvironment: 'production',
        productionWorkerCutoverEnabled: false,
        legacyGlobalCompatibilityEnabled: false,
      })
    ).toEqual(['queue.ai_employee.run', 'queue.evidence_research', 'queue.workplanner.run'])
    expect(
      getToolBrokerObserverQueueNames({
        runtimeEnvironment: 'production',
        productionWorkerCutoverEnabled: true,
        legacyGlobalCompatibilityEnabled: false,
      })
    ).toEqual([
      'queue.production.ai_employee.run',
      'queue.evidence_research',
      'queue.production.workplanner.coordinator',
    ])
  })

  it('deduplicates compatibility queue thresholds', () => {
    expect(
      getToolBrokerQueueSloThresholds({
        aiEmployeeQueues: ['queue.ai_employee.run', 'queue.ai_employee.run'],
        workplannerQueues: ['queue.workplanner.run', 'queue.workplanner.run'],
      }).map((threshold) => threshold.queue)
    ).toEqual(['queue.ai_employee.run', 'queue.evidence_research', 'queue.workplanner.run'])
  })

  it('samples critical queue metadata during an operation without reading payloads', async () => {
    let now = Date.parse('2026-07-12T00:00:10.000Z')
    const service = new ToolBrokerQueueSloService(
      [queue('queue.ai_employee.run', { waiting: 1, timestamp: now - 1_000 })],
      () => now
    )

    const observation = await service.observeWhile(
      async () => {
        await sleep(120)
        now += 100
        return 'completed'
      },
      {
        sampleIntervalMs: 100,
        thresholds: [
          {
            queue: 'queue.ai_employee.run',
            maximum_oldest_waiting_age_ms: 5_000,
            maximum_waiting: 5,
            maximum_failed_delta: 0,
          },
        ],
      }
    )

    expect(observation.result).toBe('completed')
    expect(observation.samples.length).toBeGreaterThanOrEqual(2)
    expect(observation.evidence).toMatchObject({ passed: true, sampled_queue_count: 1 })
    expect(observation.samples[0]).not.toHaveProperty('data')
  })

  it('fails starvation, backlog, and new-failure gates explicitly', () => {
    const evidence = evaluateToolBrokerQueueSlo({
      thresholds: [
        {
          queue: 'queue.ai_employee.run',
          maximum_oldest_waiting_age_ms: 1_000,
          maximum_waiting: 2,
          maximum_failed_delta: 0,
        },
      ],
      samples: [
        {
          sampled_at: '2026-07-12T00:00:00.000Z',
          queue: 'queue.ai_employee.run',
          waiting: 1,
          active: 1,
          delayed: 0,
          failed: 2,
          oldest_waiting_age_ms: 500,
        },
        {
          sampled_at: '2026-07-12T00:00:02.000Z',
          queue: 'queue.ai_employee.run',
          waiting: 3,
          active: 0,
          delayed: 0,
          failed: 3,
          oldest_waiting_age_ms: 2_000,
        },
      ],
    })

    expect(evidence.passed).toBe(false)
    expect(evidence.gates[0]?.failures).toEqual([
      'waiting_depth_exceeded',
      'oldest_waiting_age_exceeded',
      'failed_delta_exceeded',
    ])
  })

  it('closes every distinct observed queue and reports aggregate close failures', async () => {
    const close = vi.fn(async () => undefined)
    const shared = { ...queue('queue.ai_employee.run'), close }
    const service = new ToolBrokerQueueSloService([shared, shared])

    await service.close()

    expect(close).toHaveBeenCalledTimes(1)

    const failingService = new ToolBrokerQueueSloService([
      {
        ...queue('queue.evidence_research'),
        close: async () => {
          throw new Error('redis close failed')
        },
      },
    ])
    await expect(failingService.close()).rejects.toThrow(
      'Failed to close Tool Broker queue observers.'
    )
  })
})
