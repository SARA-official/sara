import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { JobsOptions } from 'bullmq'
import { describe, expect, it, vi } from 'vitest'
import type { WorkPlannerJobData } from '../queues'
import type { ProcessWorkPlannerRunResult } from './WorkPlannerService'
import {
  buildWorkPlannerLeaseOwnerId,
  buildWorkPlannerQueueJobId,
  enqueueWorkPlannerQueueJob,
  scheduleWorkPlannerHandoffRetry,
  scheduleWorkPlannerContinuation,
  type WorkPlannerQueueLike,
} from './WorkPlannerQueueTransport'
import type { WorkPlannerRunStatus } from './types'

function processResult(
  status: WorkPlannerRunStatus,
  shouldContinue: boolean
): ProcessWorkPlannerRunResult {
  return {
    run: { id: 'run-1', status } as ProcessWorkPlannerRunResult['run'],
    shouldContinue,
    retryAfterMs: shouldContinue ? 500 : null,
    yielded: false,
  }
}

function fakeQueue() {
  const jobs = new Map<string, { data: WorkPlannerJobData; options: JobsOptions }>()
  const add = vi.fn(async (_name: string, data: WorkPlannerJobData, options?: JobsOptions) => {
    const jobId = String(options?.jobId)
    const existing = jobs.get(jobId)
    if (existing) return existing
    const inserted = { data, options: options ?? {} }
    jobs.set(jobId, inserted)
    return inserted
  })
  return { add, jobs, queue: { add } as WorkPlannerQueueLike }
}

const currentJobData: WorkPlannerJobData = {
  tenant_id: 'tenant-1',
  user_id: 'user-1',
  run_id: 'run-1',
  trigger: 'continue',
  continuation_sequence: 4,
}

describe('WorkPlanner queue transport', () => {
  it('builds deterministic tenant/run continuation identities', () => {
    const input = { tenantId: 'tenant-1', runId: 'run-1', continuationSequence: 5 }
    expect(buildWorkPlannerQueueJobId(input)).toBe(buildWorkPlannerQueueJobId(input))
    expect(buildWorkPlannerQueueJobId(input)).not.toBe(
      buildWorkPlannerQueueJobId({ ...input, tenantId: 'tenant-2' })
    )
    expect(buildWorkPlannerQueueJobId(input)).not.toBe(
      buildWorkPlannerQueueJobId({ ...input, continuationSequence: 6 })
    )
  })

  it('schedules one idempotent next continuation while the prior job still exists', async () => {
    const { add, jobs, queue } = fakeQueue()
    const prior = await enqueueWorkPlannerQueueJob({ queue, data: currentJobData })

    const first = await scheduleWorkPlannerContinuation({
      queue,
      currentJobData,
      processResult: processResult('running', true),
    })
    const duplicate = await scheduleWorkPlannerContinuation({
      queue,
      currentJobData,
      processResult: processResult('running', true),
    })

    expect(first).toEqual(duplicate)
    expect(first.enqueued && first.jobId).not.toBe(prior.jobId)
    expect(jobs.size).toBe(2)
    const continuationCall = add.mock.calls[1]
    expect(continuationCall?.[2]).toMatchObject({ attempts: 1, delay: 500 })
    expect(continuationCall?.[2]).not.toHaveProperty('removeOnComplete')
    expect(continuationCall?.[2]).not.toHaveProperty('removeOnFail')
  })

  it('does not enqueue terminal runs or results without a continuation', async () => {
    const { add, queue } = fakeQueue()
    for (const status of [
      'partial',
      'completed',
      'failed',
      'cancel_requested',
      'cancelled',
      'timed_out',
      'waiting_for_user',
    ] as const) {
      await expect(
        scheduleWorkPlannerContinuation({
          queue,
          currentJobData,
          processResult: processResult(status, true),
        })
      ).resolves.toEqual({ enqueued: false, reason: 'run_not_continuable' })
    }
    await expect(
      scheduleWorkPlannerContinuation({
        queue,
        currentJobData,
        processResult: processResult('running', false),
      })
    ).resolves.toEqual({ enqueued: false, reason: 'no_continuation' })
    expect(add).not.toHaveBeenCalled()
  })

  it('gives every invocation a distinct lease owner so run leases are exclusive', () => {
    const input = { tenantId: 'tenant-1', runId: 'run-1' }
    const first = buildWorkPlannerLeaseOwnerId(input)
    const second = buildWorkPlannerLeaseOwnerId(input)

    // A stable owner made acquireRunLease's `lease_owner = workerId` branch
    // always true, so overlapping invocations each claimed their own node batch.
    expect(first).not.toBe(second)
    expect(first).toMatch(/^workplanner-owner-[0-9a-f]{40}-.+/)

    // The run digest stays shared so an owner is still attributable to its run.
    // 'workplanner-owner-' is 18 chars, followed by the 40-char run digest.
    const runPrefixLength = 'workplanner-owner-'.length + 40
    expect(first.slice(0, runPrefixLength)).toBe(second.slice(0, runPrefixLength))
    expect(buildWorkPlannerLeaseOwnerId({ ...input, invocationId: 'fixed' })).toBe(
      buildWorkPlannerLeaseOwnerId({ ...input, invocationId: 'fixed' })
    )
    expect(buildWorkPlannerLeaseOwnerId({ ...input, invocationId: 'fixed' })).not.toBe(
      buildWorkPlannerLeaseOwnerId({ tenantId: 'tenant-2', runId: 'run-1', invocationId: 'fixed' })
    )
  })

  it('reschedules a contended lease instead of stranding the run', async () => {
    const { add, queue } = fakeQueue()

    // Losing the lease race is not "no work left" — another invocation holds it.
    // Dropping the continuation here would strand the run if that holder died
    // before scheduling its own.
    const contended: ProcessWorkPlannerRunResult = {
      ...processResult('running', false),
      retryAfterMs: 1_000,
      leaseContended: true,
    }

    const scheduled = await scheduleWorkPlannerContinuation({
      queue,
      currentJobData,
      processResult: contended,
    })

    expect(scheduled.enqueued).toBe(true)
    expect(add.mock.calls[0]?.[2]).toMatchObject({ delay: 1_000 })
    expect(add.mock.calls[0]?.[1]).toMatchObject({ continuation_sequence: 5, trigger: 'continue' })

    // A terminal run still stops, even when the lease was contended.
    const terminal = await scheduleWorkPlannerContinuation({
      queue,
      currentJobData,
      processResult: { ...contended, run: { id: 'run-1', status: 'completed' } as never },
    })
    expect(terminal).toEqual({ enqueued: false, reason: 'run_not_continuable' })
  })

  it('schedules bounded deterministic chat-handoff recovery without retrying DAG nodes', async () => {
    const { jobs, queue } = fakeQueue()
    const first = await scheduleWorkPlannerHandoffRetry({
      queue,
      currentJobData: { ...currentJobData, handoff_attempt: 0 },
    })
    const duplicate = await scheduleWorkPlannerHandoffRetry({
      queue,
      currentJobData: { ...currentJobData, handoff_attempt: 0 },
    })
    expect(first).toEqual(duplicate)
    expect(first).toMatchObject({ enqueued: true, continuationSequence: 5 })
    expect(jobs.size).toBe(1)
    expect([...jobs.values()][0]?.data).toMatchObject({
      trigger: 'recover',
      handoff_attempt: 1,
      continuation_sequence: 5,
    })

    await expect(
      scheduleWorkPlannerHandoffRetry({
        queue,
        currentJobData: { ...currentJobData, handoff_attempt: 5 },
      })
    ).resolves.toEqual({ enqueued: false, reason: 'handoff_retry_exhausted' })
  })

  it('resolves the runtime-owned WorkPlanner queue and keeps transport attempts single-shot', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/queues/index.ts'), 'utf8')
    expect(source).toMatch(
      /resolveInteractiveProducerQueueName\(\{[\s\S]*?kind:\s*'workplanner_coordinator'/
    )
    expect(source).toMatch(
      /createRuntimeProvenanceQueue<WorkPlannerJobData>\(queueName,\s*\{\s*singleAttempt:\s*true,/
    )
  })
})
