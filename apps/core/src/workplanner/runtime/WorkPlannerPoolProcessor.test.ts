import { describe, expect, it, vi } from 'vitest'

import type { RedisLeasedSemaphoreAuthority } from './RedisLeasedSemaphoreAuthority'
import {
  createWorkPlannerPoolProcessor,
  type WorkPlannerPoolCoordinatorAuthority,
  type WorkPlannerPoolExecutionPort,
  type WorkPlannerTenantExecutionBoundary,
} from './WorkPlannerPoolProcessor'
import {
  assertWorkPlannerSpecializedPoolActivation,
  DEFAULT_WORKPLANNER_POOL_LIMITS,
  validateWorkPlannerPoolLimits,
  workerConcurrencyForLogicalPool,
} from './WorkPlannerPoolSettings'

const job = {
  tenant_id: '11111111-1111-4111-8111-111111111111',
  user_id: '22222222-2222-4222-8222-222222222222',
  run_id: '33333333-3333-4333-8333-333333333333',
  node_id: '44444444-4444-4444-8444-444444444444',
  execution_pool: 'database',
  logical_pool: 'database',
  node_lease_owner: 'lane-a:node-1',
  node_lease_generation: '3',
  slice_deadline_at: '2026-07-24T15:10:00.000Z',
  runtime_environment: 'dev',
  ingress_release_sha: 'a'.repeat(40),
} as const

function harness(input?: {
  acquire?: { status: 'deferred'; retryAfterMs: number }
  onAcquire?: () => void
  onTenant?: () => void
  onExecute?: () => void
  execute?: (signal: AbortSignal) => Promise<unknown>
  runtimeEnvironment?: 'production' | 'dev'
  workerReleaseSha?: string
  now?: () => number
  onFence?: (stage: 'before_execution' | 'before_completion') => void
  longRunning?: boolean
  staleFence?: boolean
}) {
  type Semaphore = Pick<RedisLeasedSemaphoreAuthority, 'acquire' | 'renew' | 'release'>
  const release = vi.fn(async () => 'released' as const)
  const acquire: Semaphore['acquire'] = vi.fn(async () => {
    input?.onAcquire?.()
    return input?.acquire
      ? input.acquire
      : {
          status: 'acquired' as const,
          lease: {
            token: 'pool-token',
            tenantId: job.tenant_id,
            runtimeEnvironment: 'dev' as const,
            logicalPool: 'database' as const,
            expiresAtMs: Date.parse(job.slice_deadline_at),
          },
        }
  })
  const semaphore: Semaphore = {
    acquire,
    renew: vi.fn(async () => true),
    release,
  }
  const tenantRun = vi.fn()
  const tenantBoundary: WorkPlannerTenantExecutionBoundary = {
    async run(_identity, operation) {
      tenantRun()
      input?.onTenant?.()
      return operation()
    },
  }
  const execute = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
    input?.onExecute?.()
    return input?.execute ? input.execute(signal) : Promise.resolve({ evidence_refs: ['ref-1'] })
  })
  const executor: WorkPlannerPoolExecutionPort<unknown> = {
    execute,
  }
  const coordinator: WorkPlannerPoolCoordinatorAuthority<unknown> = {
    assertDispatchedLease: vi.fn(async ({ stage }) => {
      input?.onFence?.(stage)
      if (input?.staleFence) throw new Error('stale owner/generation')
      return { timeoutPolicy: input?.longRunning ? 'inactivity' : 'wall_clock' }
    }),
    renewDispatchedLease: vi.fn(async () => true),
    completeDispatchedLease: vi.fn(async () => undefined),
    failDispatchedLease: vi.fn(async () => 'retry_scheduled' as const),
    deferDispatchedLeaseWithoutAttempt: vi.fn(async () => undefined),
  }
  const processor = createWorkPlannerPoolProcessor({
    runtimeEnvironment: input?.runtimeEnvironment ?? 'dev',
    workerReleaseSha: input?.workerReleaseSha ?? 'b'.repeat(40),
    queueName: 'queue.dev.workplanner.database',
    limits: DEFAULT_WORKPLANNER_POOL_LIMITS,
    leaseTtlMs: 5_000,
    semaphore,
    tenantBoundary,
    executor,
    coordinator,
    now: input?.now ?? (() => Date.parse('2026-07-24T15:00:00.000Z')),
  })
  return { processor, semaphore, tenantRun, execute, coordinator, release }
}

describe('WorkPlanner specialized pool processor', () => {
  it('rejects provenance and lease-shape mismatches before tenant context', async () => {
    const { processor, tenantRun } = harness()

    await expect(processor({ ...job, runtime_environment: 'production' })).rejects.toMatchObject({
      code: 'WORKPLANNER_POOL_OWNERSHIP_MISMATCH',
    })
    await expect(processor({ ...job, node_lease_generation: '0' })).rejects.toMatchObject({
      code: 'INVALID_WORKPLANNER_POOL_JOB',
    })
    expect(tenantRun).not.toHaveBeenCalled()
  })

  it('requires an exact worker release SHA at construction', () => {
    expect(() => harness({ workerReleaseSha: 'dev' })).toThrow(/exact worker release SHA/)
  })

  it('returns typed non-semantic backpressure without entering tenant context', async () => {
    const { processor, tenantRun, execute, coordinator } = harness({
      acquire: { status: 'deferred', retryAfterMs: 275 },
    })

    await expect(processor(job)).resolves.toEqual({
      status: 'deferred',
      reason: 'pool_capacity',
      retry_after_ms: 275,
      consumes_workplanner_attempt: false,
      semantic_coverage_changed: false,
      logical_pool: 'database',
    })
    expect(tenantRun).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    expect(coordinator.deferDispatchedLeaseWithoutAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'pool_capacity',
        consumesWorkPlannerAttempt: false,
        semanticCoverageChanged: false,
      })
    )
  })

  it('retries released pool capacity promptly instead of sleeping for the lease TTL', async () => {
    const { processor, coordinator } = harness({
      acquire: { status: 'deferred', retryAfterMs: 60_000 },
    })

    await expect(processor(job)).resolves.toMatchObject({
      status: 'deferred',
      reason: 'pool_capacity',
      retry_after_ms: 1_000,
    })
    expect(coordinator.deferDispatchedLeaseWithoutAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ retryAfterMs: 1_000 })
    )
  })

  it('fences before work and completion, then records worker observation separately', async () => {
    const order: string[] = []
    const { processor, coordinator, release } = harness({
      onFence: (stage) => order.push(`fence:${stage}`),
      onAcquire: () => order.push('acquire'),
      onTenant: () => order.push('tenant'),
      onExecute: () => order.push('callback'),
      execute: async () => 'done',
    })
    release.mockImplementation(async () => {
      order.push('release')
      return 'released'
    })
    vi.mocked(coordinator.completeDispatchedLease).mockImplementation(async () => {
      order.push('complete')
    })

    await expect(processor(job)).resolves.toMatchObject({
      status: 'completed',
      worker_environment: 'dev',
      worker_release_sha: 'b'.repeat(40),
      result: 'done',
    })
    expect(order).toEqual([
      'fence:before_execution',
      'acquire',
      'tenant',
      'callback',
      'fence:before_completion',
      'complete',
      'release',
    ])
    expect(coordinator.completeDispatchedLease).toHaveBeenCalledWith(
      expect.objectContaining({
        ingressReleaseSha: 'a'.repeat(40),
        workerEnvironment: 'dev',
        workerReleaseSha: 'b'.repeat(40),
      })
    )
  })

  it('fails closed on a stale dispatched lease before capacity or expensive work', async () => {
    const { processor, semaphore, execute } = harness({ staleFence: true })

    await expect(processor(job)).rejects.toThrow('stale owner/generation')
    expect(semaphore.acquire).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('durably records execution failure and releases the capacity lease', async () => {
    const { processor, coordinator, release } = harness({
      execute: async () => {
        throw new Error('node failed')
      },
    })

    await expect(processor(job)).resolves.toMatchObject({
      status: 'failed',
      node_status: 'retry_scheduled',
      logical_pool: 'database',
    })
    expect(coordinator.failDispatchedLease).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: job.tenant_id,
        runId: job.run_id,
        nodeId: job.node_id,
        error: expect.objectContaining({ message: 'node failed' }),
        workerEnvironment: 'dev',
        workerReleaseSha: 'b'.repeat(40),
      })
    )
    expect(release).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('propagates abort and releases capacity (long research: %s)', async (longRunning) => {
    const controller = new AbortController()
    const { processor, release } = harness({
      longRunning,
      execute: (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('node aborted')), {
            once: true,
          })
        }),
    })
    const pending = processor(job, { signal: controller.signal })
    controller.abort(new Error('caller abort'))

    await expect(pending).rejects.toThrow('caller abort')
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('renews the durable dispatched-node lease while pool work remains active', async () => {
    vi.useFakeTimers()
    try {
      let finishExecution: (value: string) => void = () => {
        throw new Error('Pool execution did not start.')
      }
      const { processor, coordinator } = harness({
        execute: () =>
          new Promise<string>((resolve) => {
            finishExecution = resolve
          }),
      })

      const pending = processor(job)
      await vi.advanceTimersByTimeAsync(1_000)

      expect(coordinator.renewDispatchedLease).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: job.tenant_id,
          runId: job.run_id,
          nodeId: job.node_id,
          nodeLeaseOwner: job.node_lease_owner,
          nodeLeaseGeneration: job.node_lease_generation,
        })
      )
      expect(coordinator.renewDispatchedLease).toHaveBeenCalledTimes(2)

      finishExecution('done')
      await expect(pending).resolves.toMatchObject({ status: 'completed', result: 'done' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('aborts active pool work promptly when cancellation invalidates the durable lease', async () => {
    vi.useFakeTimers()
    try {
      const { processor, coordinator, release } = harness({
        execute: (signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => reject(signal.reason ?? new Error('node aborted')),
              { once: true }
            )
          }),
      })
      vi.mocked(coordinator.renewDispatchedLease)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false)

      const pending = processor(job)
      const rejection = expect(pending).rejects.toThrow(
        /dispatched node lease is no longer current/i
      )
      await vi.advanceTimersByTimeAsync(1_000)

      await rejection
      expect(release).toHaveBeenCalledTimes(1)
      expect(coordinator.completeDispatchedLease).not.toHaveBeenCalled()
      expect(coordinator.failDispatchedLease).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('yields without consuming a planner attempt when the slice expires during work', async () => {
    const started = Date.parse('2026-07-24T15:00:00.000Z')
    let reads = 0
    const { processor, coordinator, release } = harness({
      now: () => {
        reads += 1
        return reads >= 4 ? Date.parse(job.slice_deadline_at) : started
      },
    })

    await expect(processor(job)).resolves.toMatchObject({
      status: 'deferred',
      reason: 'slice_deadline_elapsed',
      consumes_workplanner_attempt: false,
      semantic_coverage_changed: false,
    })
    expect(release).toHaveBeenCalledTimes(1)
    expect(coordinator.deferDispatchedLeaseWithoutAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'slice_deadline_elapsed',
        consumesWorkPlannerAttempt: false,
      })
    )
  })

  it('actively aborts a running slice at its deadline instead of waiting for renewal', async () => {
    vi.useFakeTimers()
    try {
      const { processor, coordinator, release } = harness({
        execute: (signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('deadline signal observed')), {
              once: true,
            })
          }),
      })
      const pending = processor({
        ...job,
        slice_deadline_at: '2026-07-24T15:00:00.010Z',
      })
      await vi.advanceTimersByTimeAsync(10)

      await expect(pending).resolves.toMatchObject({
        status: 'deferred',
        reason: 'slice_deadline_elapsed',
        consumes_workplanner_attempt: false,
      })
      expect(coordinator.deferDispatchedLeaseWithoutAttempt).toHaveBeenCalledTimes(1)
      expect(release).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('validates safe global and per-tenant pool settings', () => {
    expect(validateWorkPlannerPoolLimits(DEFAULT_WORKPLANNER_POOL_LIMITS)).toBe(
      DEFAULT_WORKPLANNER_POOL_LIMITS
    )
    expect(() =>
      validateWorkPlannerPoolLimits({
        ...DEFAULT_WORKPLANNER_POOL_LIMITS,
        model: { global: 2, perTenant: 3 },
      })
    ).toThrow(/per-tenant concurrency/)
    expect(workerConcurrencyForLogicalPool(DEFAULT_WORKPLANNER_POOL_LIMITS, 'synthesis')).toBe(1)
    expect(() =>
      assertWorkPlannerSpecializedPoolActivation({
        enabled: true,
        runtimeEnvironment: 'production',
      })
    ).toThrow(/dev-only/)
    expect(() =>
      assertWorkPlannerSpecializedPoolActivation({
        enabled: true,
        runtimeEnvironment: 'dev',
      })
    ).not.toThrow()
  })
})


it('retains long research results beyond the slice deadline while renewing both owned leases', async () => {
  vi.useFakeTimers()
  const started = Date.parse('2026-07-24T15:00:00.000Z')
  vi.setSystemTime(started)
  const h = harness({ longRunning: true, now: () => Date.now(),
    execute: async (signal) => {
      await new Promise((resolve) => setTimeout(resolve, 20_000))
      signal.throwIfAborted()
      return { evidence_refs: ['complete-result-after-deadline'] }
    } })
  try {
    const execution = h.processor({ ...job, slice_deadline_at: new Date(started + 10_000).toISOString() })
    await vi.advanceTimersByTimeAsync(20_000)
    await expect(execution).resolves.toMatchObject({ status: 'completed', result: {
      evidence_refs: ['complete-result-after-deadline'],
    } })
    expect(h.coordinator.deferDispatchedLeaseWithoutAttempt).not.toHaveBeenCalled()
    expect(h.coordinator.renewDispatchedLease).toHaveBeenCalledWith(expect.objectContaining({ leaseTtlMs: 5_000 }))
    expect(h.semaphore.renew).toHaveBeenCalledWith(expect.any(Object), 5_000)
  } finally { vi.useRealTimers() }
})

it('still aborts long research when its durable lease is lost', async () => {
  vi.useFakeTimers()
  const h = harness({ longRunning: true, execute: (signal) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }) })
  vi.mocked(h.coordinator.renewDispatchedLease).mockResolvedValueOnce(true).mockResolvedValue(false)
  try {
    const execution = expect(h.processor(job)).rejects.toThrow(/dispatched node lease/)
    await vi.advanceTimersByTimeAsync(2_000)
    await execution
    expect(h.coordinator.completeDispatchedLease).not.toHaveBeenCalled()
    expect(h.release).toHaveBeenCalledOnce()
  } finally { vi.useRealTimers() }
})
