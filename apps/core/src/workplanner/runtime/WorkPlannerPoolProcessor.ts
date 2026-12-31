import type { RuntimeEnvironment } from '../../config/runtimeEnvironment'
import { getRuntimeInteractiveQueueName, isReleaseSha } from '../../queues/runtimeQueueNames'
import {
  parseWorkPlannerPoolJobData,
  type WorkPlannerPoolJobData,
} from './WorkPlannerPoolContracts'
import type {
  RedisLeasedSemaphoreAuthority,
  WorkPlannerPoolLease,
} from './RedisLeasedSemaphoreAuthority'
import { queueKindForLogicalPool, type WorkPlannerPoolLimits } from './WorkPlannerPoolSettings'

export interface WorkPlannerPoolExecutionInput {
  job: WorkPlannerPoolJobData
  signal: AbortSignal
  workerEnvironment: RuntimeEnvironment
  workerReleaseSha: string
  poolLeaseToken: string
}

export interface WorkPlannerPoolExecutionPort<TResult = unknown> {
  execute(input: WorkPlannerPoolExecutionInput): Promise<TResult>
}

export interface WorkPlannerPoolCoordinatorAuthority<TResult = unknown> {
  assertDispatchedLease(input: {
    tenantId: string
    runId: string
    nodeId: string
    nodeLeaseOwner: string
    nodeLeaseGeneration: string
    stage: 'before_execution' | 'before_completion'
  }): Promise<{ timeoutPolicy?: 'inactivity' | 'wall_clock' } | void>
  renewDispatchedLease(input: {
    tenantId: string
    runId: string
    nodeId: string
    nodeLeaseOwner: string
    nodeLeaseGeneration: string
    leaseTtlMs: number
  }): Promise<boolean>
  completeDispatchedLease(input: {
    tenantId: string
    runId: string
    nodeId: string
    nodeLeaseOwner: string
    nodeLeaseGeneration: string
    result: TResult
    ingressReleaseSha: string
    workerEnvironment: RuntimeEnvironment
    workerReleaseSha: string
  }): Promise<void>
  failDispatchedLease(input: {
    tenantId: string
    runId: string
    nodeId: string
    nodeLeaseOwner: string
    nodeLeaseGeneration: string
    error: unknown
    durationMs: number
    ingressReleaseSha: string
    workerEnvironment: RuntimeEnvironment
    workerReleaseSha: string
  }): Promise<'failed' | 'retry_scheduled'>
  deferDispatchedLeaseWithoutAttempt(input: {
    tenantId: string
    runId: string
    nodeId: string
    nodeLeaseOwner: string
    nodeLeaseGeneration: string
    reason: 'pool_capacity' | 'slice_deadline_elapsed'
    retryAfterMs: number
    consumesWorkPlannerAttempt: false
    semanticCoverageChanged: false
  }): Promise<void>
}

export interface WorkPlannerTenantExecutionBoundary {
  run<TResult>(
    input: { tenantId: string; userId: string | null },
    operation: () => Promise<TResult>
  ): Promise<TResult>
}

export type WorkPlannerPoolProcessResult<TResult> =
  | {
      status: 'completed'
      logical_pool: WorkPlannerPoolJobData['logical_pool']
      worker_environment: RuntimeEnvironment
      worker_release_sha: string
      result: TResult
    }
  | {
      status: 'deferred'
      reason: 'pool_capacity' | 'slice_deadline_elapsed'
      retry_after_ms: number
      consumes_workplanner_attempt: false
      semantic_coverage_changed: false
      logical_pool: WorkPlannerPoolJobData['logical_pool']
    }
  | {
      status: 'failed'
      node_status: 'failed' | 'retry_scheduled'
      logical_pool: WorkPlannerPoolJobData['logical_pool']
      worker_environment: RuntimeEnvironment
      worker_release_sha: string
    }

export class WorkPlannerPoolOwnershipError extends Error {
  readonly code = 'WORKPLANNER_POOL_OWNERSHIP_MISMATCH'

  constructor(message: string) {
    super(message)
    this.name = 'WorkPlannerPoolOwnershipError'
  }
}

const MAX_POOL_CAPACITY_RETRY_MS = 1_000

export function createWorkPlannerPoolProcessor<TResult>(input: {
  runtimeEnvironment: RuntimeEnvironment
  workerReleaseSha: string
  queueName: string
  limits: WorkPlannerPoolLimits
  leaseTtlMs?: number
  semaphore: Pick<RedisLeasedSemaphoreAuthority, 'acquire' | 'renew' | 'release'>
  tenantBoundary: WorkPlannerTenantExecutionBoundary
  executor: WorkPlannerPoolExecutionPort<TResult>
  coordinator: WorkPlannerPoolCoordinatorAuthority<TResult>
  now?: () => number
}) {
  if (!isReleaseSha(input.workerReleaseSha)) {
    throw new WorkPlannerPoolOwnershipError(
      'WorkPlanner pool processor requires an exact worker release SHA.'
    )
  }
  const leaseTtlMs = Math.max(5_000, Math.min(input.leaseTtlMs ?? 60_000, 300_000))
  const now = input.now ?? Date.now

  return async (
    rawJob: unknown,
    options: { signal?: AbortSignal } = {}
  ): Promise<WorkPlannerPoolProcessResult<TResult>> => {
    const job = parseWorkPlannerPoolJobData(rawJob)
    if (job.runtime_environment !== input.runtimeEnvironment) {
      throw new WorkPlannerPoolOwnershipError(
        `Cross-environment pool job rejected: payload=${job.runtime_environment} worker=${input.runtimeEnvironment}.`
      )
    }
    const expectedQueue = getRuntimeInteractiveQueueName(
      input.runtimeEnvironment,
      queueKindForLogicalPool(job.logical_pool)
    )
    if (input.queueName !== expectedQueue) {
      throw new WorkPlannerPoolOwnershipError(
        `WorkPlanner pool queue mismatch: expected=${expectedQueue} actual=${input.queueName}.`
      )
    }

    const deadlineMs = Date.parse(job.slice_deadline_at)
    if (deadlineMs <= now()) {
      await deferWithoutAttempt(input.coordinator, job, 'slice_deadline_elapsed', 0)
      return {
        status: 'deferred',
        reason: 'slice_deadline_elapsed',
        retry_after_ms: 0,
        consumes_workplanner_attempt: false,
        semantic_coverage_changed: false,
        logical_pool: job.logical_pool,
      }
    }

    const lease = await input.coordinator.assertDispatchedLease({
      tenantId: job.tenant_id,
      runId: job.run_id,
      nodeId: job.node_id,
      nodeLeaseOwner: job.node_lease_owner,
      nodeLeaseGeneration: job.node_lease_generation,
      stage: 'before_execution',
    })
    const longRunning = lease?.timeoutPolicy === 'inactivity'

    const acquisition = await input.semaphore.acquire({
      runtimeEnvironment: input.runtimeEnvironment,
      logicalPool: job.logical_pool,
      tenantId: job.tenant_id,
      limits: input.limits[job.logical_pool],
      ttlMs: Math.min(leaseTtlMs, Math.max(1, deadlineMs - now())),
    })
    if (acquisition.status === 'deferred') {
      const retryAfterMs = Math.min(acquisition.retryAfterMs, MAX_POOL_CAPACITY_RETRY_MS)
      await deferWithoutAttempt(input.coordinator, job, 'pool_capacity', retryAfterMs)
      return {
        status: 'deferred',
        reason: 'pool_capacity',
        retry_after_ms: retryAfterMs,
        consumes_workplanner_attempt: false,
        semantic_coverage_changed: false,
        logical_pool: job.logical_pool,
      }
    }

    const controller = new AbortController()
    let abortKind: 'caller' | 'deadline' | 'lease' | null = null
    const forwardAbort = () => {
      abortKind = 'caller'
      controller.abort(options.signal?.reason)
    }
    if (options.signal?.aborted) forwardAbort()
    else options.signal?.addEventListener('abort', forwardAbort, { once: true })
    const deadlineTimer = longRunning ? undefined : setTimeout(
      () => {
        abortKind = 'deadline'
        controller.abort(new Error('WorkPlanner pool slice deadline elapsed.'))
      },
      Math.max(1, deadlineMs - now())
    )
    deadlineTimer?.unref?.()

    let renewalInterval: ReturnType<typeof setInterval> | null = null
    let renewalPromise: Promise<void> | null = null
    const renewOwnedLeases = async () => {
      try {
        const renewalTtlMs = longRunning ? leaseTtlMs : Math.min(leaseTtlMs, Math.max(1, deadlineMs - now()))
        const [poolLeaseRenewed, nodeLeaseRenewed] = await Promise.all([
          input.semaphore.renew(acquisition.lease, renewalTtlMs),
          input.coordinator.renewDispatchedLease({
            tenantId: job.tenant_id,
            runId: job.run_id,
            nodeId: job.node_id,
            nodeLeaseOwner: job.node_lease_owner,
            nodeLeaseGeneration: job.node_lease_generation,
            leaseTtlMs: renewalTtlMs,
          }),
        ])
        if (!poolLeaseRenewed || !nodeLeaseRenewed) {
          abortKind = 'lease'
          controller.abort(
            new Error(
              !nodeLeaseRenewed
                ? 'WorkPlanner dispatched node lease is no longer current.'
                : 'WorkPlanner pool capacity lease renewal failed.'
            )
          )
        }
      } catch (error) {
        abortKind = 'lease'
        controller.abort(error)
      }
    }
    const stopLeaseMaintenance = async () => {
      if (renewalInterval) {
        clearInterval(renewalInterval)
        renewalInterval = null
      }
      await renewalPromise
    }

    try {
      await renewOwnedLeases()
      if (controller.signal.aborted) throw controller.signal.reason
      renewalInterval = setInterval(
        () => {
          if (renewalPromise || controller.signal.aborted) return
          renewalPromise = renewOwnedLeases().finally(() => {
            renewalPromise = null
          })
        },
        Math.min(1_000, Math.max(250, Math.floor(leaseTtlMs / 3)))
      )
      renewalInterval.unref?.()
      const executionStartedAt = now()
      try {
        const result = await input.tenantBoundary.run(
          { tenantId: job.tenant_id, userId: job.user_id ?? null },
          () =>
            input.executor.execute({
              job,
              signal: controller.signal,
              workerEnvironment: input.runtimeEnvironment,
              workerReleaseSha: input.workerReleaseSha,
              poolLeaseToken: acquisition.lease.token,
            })
        )
        if (!longRunning && (abortKind === 'deadline' || now() >= deadlineMs)) {
          await stopLeaseMaintenance()
          await deferWithoutAttempt(input.coordinator, job, 'slice_deadline_elapsed', 0)
          return deferredForDeadline(job.logical_pool)
        }
        await stopLeaseMaintenance()
        if (controller.signal.aborted) throw controller.signal.reason
        await input.coordinator.assertDispatchedLease({
          tenantId: job.tenant_id,
          runId: job.run_id,
          nodeId: job.node_id,
          nodeLeaseOwner: job.node_lease_owner,
          nodeLeaseGeneration: job.node_lease_generation,
          stage: 'before_completion',
        })
        await input.coordinator.completeDispatchedLease({
          tenantId: job.tenant_id,
          runId: job.run_id,
          nodeId: job.node_id,
          nodeLeaseOwner: job.node_lease_owner,
          nodeLeaseGeneration: job.node_lease_generation,
          result,
          ingressReleaseSha: job.ingress_release_sha,
          workerEnvironment: input.runtimeEnvironment,
          workerReleaseSha: input.workerReleaseSha,
        })
        return {
          status: 'completed',
          logical_pool: job.logical_pool,
          worker_environment: input.runtimeEnvironment,
          worker_release_sha: input.workerReleaseSha,
          result,
        }
      } catch (error) {
        if (abortKind === 'deadline') {
          await deferWithoutAttempt(input.coordinator, job, 'slice_deadline_elapsed', 0)
          return deferredForDeadline(job.logical_pool)
        }
        if (abortKind === 'caller' || abortKind === 'lease' || controller.signal.aborted) {
          throw error
        }
        await stopLeaseMaintenance()
        const nodeStatus = await input.coordinator.failDispatchedLease({
          tenantId: job.tenant_id,
          runId: job.run_id,
          nodeId: job.node_id,
          nodeLeaseOwner: job.node_lease_owner,
          nodeLeaseGeneration: job.node_lease_generation,
          error,
          durationMs: Math.max(0, now() - executionStartedAt),
          ingressReleaseSha: job.ingress_release_sha,
          workerEnvironment: input.runtimeEnvironment,
          workerReleaseSha: input.workerReleaseSha,
        })
        return {
          status: 'failed',
          node_status: nodeStatus,
          logical_pool: job.logical_pool,
          worker_environment: input.runtimeEnvironment,
          worker_release_sha: input.workerReleaseSha,
        }
      }
    } finally {
      clearTimeout(deadlineTimer)
      await stopLeaseMaintenance()
      options.signal?.removeEventListener('abort', forwardAbort)
      await releaseLease(input.semaphore, acquisition.lease)
    }
  }
}

async function deferWithoutAttempt<TResult>(
  coordinator: WorkPlannerPoolCoordinatorAuthority<TResult>,
  job: WorkPlannerPoolJobData,
  reason: 'pool_capacity' | 'slice_deadline_elapsed',
  retryAfterMs: number
): Promise<void> {
  await coordinator.deferDispatchedLeaseWithoutAttempt({
    tenantId: job.tenant_id,
    runId: job.run_id,
    nodeId: job.node_id,
    nodeLeaseOwner: job.node_lease_owner,
    nodeLeaseGeneration: job.node_lease_generation,
    reason,
    retryAfterMs,
    consumesWorkPlannerAttempt: false,
    semanticCoverageChanged: false,
  })
}

function deferredForDeadline(
  logicalPool: WorkPlannerPoolJobData['logical_pool']
): WorkPlannerPoolProcessResult<never> {
  return {
    status: 'deferred',
    reason: 'slice_deadline_elapsed',
    retry_after_ms: 0,
    consumes_workplanner_attempt: false,
    semantic_coverage_changed: false,
    logical_pool: logicalPool,
  }
}

async function releaseLease(
  semaphore: Pick<RedisLeasedSemaphoreAuthority, 'release'>,
  lease: WorkPlannerPoolLease
): Promise<void> {
  const released = await semaphore.release(lease)
  if (released === 'wrong_token') {
    throw new Error('WorkPlanner pool lease release rejected the owned token.')
  }
}
