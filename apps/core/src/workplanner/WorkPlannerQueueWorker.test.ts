import type { JobsOptions } from 'bullmq'
import { describe, expect, it, vi } from 'vitest'
import type { WorkPlannerJobData } from '../queues'
import type { ProcessWorkPlannerRunResult } from './WorkPlannerService'
import { type WorkPlannerQueueLike } from './WorkPlannerQueueTransport'
import { processWorkPlannerQueueJob } from './WorkPlannerQueueWorker'
import { WORKPLANNER_RECOVERY_SCAN_LIMIT } from './WorkPlannerRecovery'

describe('WorkPlanner queue worker', () => {
  it('invokes bounded tenant recovery before processing the addressed run', async () => {
    const data: WorkPlannerJobData = {
      tenant_id: 'tenant-1',
      user_id: 'user-1',
      run_id: 'run-1',
      trigger: 'recover',
    }
    const recoverExpiredLeases = vi.fn(async () => ({ recovered_node_count: 2 }))
    const processQueuedRun = vi.fn(
      async (): Promise<ProcessWorkPlannerRunResult> => ({
        run: { id: 'run-1', status: 'completed' } as ProcessWorkPlannerRunResult['run'],
        shouldContinue: false,
        retryAfterMs: null,
        yielded: false,
      })
    )
    const add = vi.fn(
      async (_name: string, _jobData: WorkPlannerJobData, _options?: JobsOptions) => ({})
    )
    const job = {
      data,
      log: vi.fn(async () => 1),
      updateProgress: vi.fn(async () => undefined),
    }
    const handoff = {
      recoverReadyHandoffs: vi.fn(async () => ({ scanned: 0, delivered: 0, failed: 0 })),
      deliverForRun: vi.fn(async () => ({ kind: 'not_linked' })),
    }

    const result = await processWorkPlannerQueueJob(job as any, {
      service: { recoverExpiredLeases, processQueuedRun } as any,
      queue: { add } as WorkPlannerQueueLike,
      handoff,
      workerEnvironment: 'dev',
      workerReleaseSha: 'b'.repeat(40),
    })

    // The lease owner is per-invocation, so it is no longer reproducible from
    // (tenantId, runId) alone. Assert the shape and that recovery and processing
    // were handed the same identity, which is what the fencing depends on.
    // The stub is declared with no parameters, so its recorded calls type as an
    // empty tuple; read the argument through its actual shape.
    const recoveryCalls = recoverExpiredLeases.mock.calls as unknown as Array<
      [{ workerId: string }]
    >
    const recoveredWorkerId = recoveryCalls[0]?.[0]?.workerId
    expect(recoveredWorkerId).toMatch(/^workplanner-owner-[0-9a-f]{40}-.+/)
    expect(recoverExpiredLeases).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      workerId: recoveredWorkerId,
      limit: WORKPLANNER_RECOVERY_SCAN_LIMIT,
    })
    expect(processQueuedRun).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      runId: 'run-1',
      workerId: recoveredWorkerId,
      workerEnvironment: 'dev',
      workerReleaseSha: 'b'.repeat(40),
    })
    expect(recoverExpiredLeases.mock.invocationCallOrder[0]).toBeLessThan(
      processQueuedRun.mock.invocationCallOrder[0] ?? 0
    )
    expect(add).not.toHaveBeenCalled()
    expect(handoff.recoverReadyHandoffs).toHaveBeenCalledWith({ tenantId: 'tenant-1', limit: 8 })
    expect(handoff.deliverForRun).toHaveBeenCalledWith({ tenantId: 'tenant-1', runId: 'run-1' })
    expect(result).toMatchObject({
      status: 'completed',
      continuation_enqueued: false,
      recovered_node_count: 2,
    })
  })

  it('queues a bounded transport retry when terminal chat handoff fails', async () => {
    const data: WorkPlannerJobData = {
      tenant_id: 'tenant-1',
      run_id: 'run-1',
      trigger: 'start',
      continuation_sequence: 0,
      handoff_attempt: 0,
    }
    const add = vi.fn(async () => ({}))
    const handoff = {
      recoverReadyHandoffs: vi.fn(async () => ({ scanned: 0, delivered: 0, failed: 0 })),
      deliverForRun: vi.fn(async () => {
        throw new Error('transient dispatch failure')
      }),
    }
    const result = await processWorkPlannerQueueJob(
      {
        data,
        log: vi.fn(async () => 1),
        updateProgress: vi.fn(async () => undefined),
      } as any,
      {
        service: {
          recoverExpiredLeases: vi.fn(async () => ({ recovered_node_count: 0 })),
          processQueuedRun: vi.fn(async () => ({
            run: { id: 'run-1', status: 'completed' },
            shouldContinue: false,
            retryAfterMs: null,
          })),
        } as any,
        queue: { add },
        handoff,
        workerEnvironment: 'dev',
        workerReleaseSha: 'b'.repeat(40),
      }
    )

    expect(result).toMatchObject({
      status: 'completed',
      handoff: 'retry_scheduled',
      handoff_retry_job_id: expect.any(String),
    })
    expect(add).toHaveBeenCalledWith(
      'workplanner.run',
      expect.objectContaining({
        trigger: 'recover',
        continuation_sequence: 1,
        handoff_attempt: 1,
      }),
      expect.objectContaining({ attempts: 1, delay: 1000 })
    )
  })
})
