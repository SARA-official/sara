import { describe, expect, it, vi } from 'vitest'

import { WorkPlannerPoolWorkerRegistry } from './WorkPlannerPoolWorkerRegistry'

describe('WorkPlannerPoolWorkerRegistry', () => {
  it('projects owned queues and per-pool physical concurrency', () => {
    const registry = new WorkPlannerPoolWorkerRegistry()
    registry.register({
      queueName: 'queue.dev.workplanner.model',
      logicalPool: 'model',
      concurrency: 4,
      worker: { close: vi.fn(async () => undefined) },
    })
    registry.register({
      queueName: 'queue.dev.workplanner.synthesis',
      logicalPool: 'synthesis',
      concurrency: 1,
      worker: { close: vi.fn(async () => undefined) },
    })

    expect(registry.snapshots()).toEqual([
      {
        queue_name: 'queue.dev.workplanner.model',
        logical_pool: 'model',
        concurrency: 4,
        readiness: 'ready',
      },
      {
        queue_name: 'queue.dev.workplanner.synthesis',
        logical_pool: 'synthesis',
        concurrency: 1,
        readiness: 'ready',
      },
    ])
  })

  it('retains and closes every registered pool worker', async () => {
    const registry = new WorkPlannerPoolWorkerRegistry()
    const first = { close: vi.fn(async () => undefined) }
    const second = { close: vi.fn(async () => undefined) }
    registry.register({
      queueName: 'queue.dev.workplanner.database',
      logicalPool: 'database',
      concurrency: 2,
      worker: first,
    })
    registry.register({
      queueName: 'queue.dev.workplanner.preparation',
      logicalPool: 'preparation',
      concurrency: 2,
      worker: second,
    })

    await registry.closeAll()

    expect(first.close).toHaveBeenCalledTimes(1)
    expect(second.close).toHaveBeenCalledTimes(1)
    expect(registry.size).toBe(0)
    expect(registry.snapshots()).toEqual([])
  })

  it('fails duplicate queue ownership closed', () => {
    const registry = new WorkPlannerPoolWorkerRegistry()
    const worker = { close: vi.fn(async () => undefined) }
    registry.register({
      queueName: 'queue.dev.workplanner.database',
      logicalPool: 'database',
      concurrency: 2,
      worker,
    })

    expect(() =>
      registry.register({
        queueName: 'queue.dev.workplanner.database',
        logicalPool: 'database',
        concurrency: 2,
        worker,
      })
    ).toThrow(/already owns/)
  })

  it('retains only failed worker closes so shutdown can be retried safely', async () => {
    const registry = new WorkPlannerPoolWorkerRegistry()
    const closed = { close: vi.fn(async () => undefined) }
    const failure = new Error('close failed')
    const retained = { close: vi.fn(async () => Promise.reject(failure)) }
    registry.register({
      queueName: 'queue.dev.workplanner.database',
      logicalPool: 'database',
      concurrency: 2,
      worker: closed,
    })
    registry.register({
      queueName: 'queue.dev.workplanner.model',
      logicalPool: 'model',
      concurrency: 4,
      worker: retained,
    })

    await expect(registry.closeAll()).rejects.toThrow(/failed to close/)

    expect(registry.snapshots()).toEqual([
      {
        queue_name: 'queue.dev.workplanner.model',
        logical_pool: 'model',
        concurrency: 4,
        readiness: 'ready',
      },
    ])
  })
})
