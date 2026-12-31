import { Job } from 'bullmq'
import { env } from '../../config/env'
import { getDatabase } from '../../config/database'
import { getBullMQRedisConnection, getRedisConnection } from '../../config/redis'
import {
  getWorkPlannerQueue,
  isReleaseSha,
  type WorkPlannerJobData,
  type WorkPlannerPoolJobData,
} from '../../queues'
import { getRuntimeInteractiveQueueName } from '../../queues/runtimeQueueNames'
import { DrainableWorker as Worker } from '../workerDrainControl'
import { runAfterBackgroundProcessingCutoff } from '../processingCutoff'
import {
  getBackgroundProcessingCutoff,
  runWorkerJobWithTenantContext,
  validateInteractiveJobBeforeTenantWork,
} from '../workerJobContext'
import type { WorkerRuntimeOwnership } from '../WorkerRuntimeOwnership'
import { processWorkPlannerQueueJob } from '../../workplanner/WorkPlannerQueueWorker'
import { workPlannerService } from '../../workplanner/WorkPlannerService'
import { workPlannerChatHandoffService } from '../../workplanner/WorkPlannerChatHandoffService'
import { inspectWorkPlannerRuntimeHealthForInvocation } from '../../workplanner/WorkPlannerRecovery'
import {
  listWorkPlannerRecoveryTenants,
  WorkPlannerQueueOutboxService,
} from '../../workplanner/WorkPlannerQueueOutboxService'
import { EVIDENCE_RESEARCH_CAPABILITY_ID } from '../../workplanner/EvidenceResearchPlanBuilder'
import {
  EVIDENCE_RESEARCH_ADAPTER_ID,
  EvidenceResearchBrokerService,
  evidenceResearchRecoveryScopeForQueue,
} from '../../toolbroker/EvidenceResearchBrokerService'
import { aiEmployeeChatRunRecoveryService } from '../../services/AiEmployeeChatRunRecoveryService'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { RedisLeasedSemaphoreAuthority } from '../../workplanner/runtime/RedisLeasedSemaphoreAuthority'
import {
  createWorkPlannerPoolProcessor,
  type WorkPlannerPoolCoordinatorAuthority,
  type WorkPlannerPoolExecutionPort,
} from '../../workplanner/runtime/WorkPlannerPoolProcessor'
import {
  queueKindForLogicalPool,
  workPlannerLogicalPools,
  workPlannerPoolLimitsFromEnvironment,
  workerConcurrencyForLogicalPool,
  type WorkPlannerLogicalPool,
} from '../../workplanner/runtime/WorkPlannerPoolSettings'
import { WorkPlannerPoolWorkerRegistry } from '../../workplanner/runtime/WorkPlannerPoolWorkerRegistry'
import { BullWorkPlannerPoolQueueTransport } from '../../workplanner/runtime/BullWorkPlannerPoolQueueTransport'
import { WorkPlannerPoolDispatchAdapter } from '../../workplanner/runtime/WorkPlannerPoolDispatchAdapter'
import { WorkPlannerPoolExecutionAdapter } from '../../workplanner/runtime/WorkPlannerPoolExecutionAdapter'
import { WorkPlannerPoolCoordinatorAdapter } from '../../workplanner/runtime/WorkPlannerPoolCoordinatorAdapter'
import { WorkPlannerPoolCoordinatorResumeAdapter } from '../../workplanner/runtime/WorkPlannerPoolCoordinatorResumeAdapter'


export const workPlannerPoolWorkerRegistry = new WorkPlannerPoolWorkerRegistry()
export let workPlannerPoolQueueTransport: BullWorkPlannerPoolQueueTransport | null = null

/**
 * WorkPlanner Worker - executes bounded, durable Broker research DAG steps.
 * It is intentionally disabled in the limited-safe worker profile until its
 * capability-specific rollout gates are promoted.
 */
export async function createWorkPlannerWorker(input: {
  queueName: string
  ownership: WorkerRuntimeOwnership
  workerReleaseSha: string
}): Promise<Worker<WorkPlannerJobData>> {
  const queue = getWorkPlannerQueue({
    queueName: input.queueName,
    stampProvenance: false,
  })
  const worker = new Worker<WorkPlannerJobData>(
    input.queueName,
    async (job: Job<WorkPlannerJobData>) => {
      await validateInteractiveJobBeforeTenantWork(job, input)
      return runWorkerJobWithTenantContext(job, () =>
        processWorkPlannerQueueJob(job, {
          service: workPlannerService,
          queue,
          handoff: workPlannerChatHandoffService,
          workerEnvironment: input.ownership.runtimeEnvironment,
          workerReleaseSha: input.workerReleaseSha,
          inspectRuntimeHealth: (input) =>
            inspectWorkPlannerRuntimeHealthForInvocation(workPlannerService, getDatabase(), input),
          releaseStaleBackgroundDependencies: (watchdogInput) =>
            aiEmployeeChatRunRecoveryService.releaseStaleBackgroundDependencies(watchdogInput),
        })
      )
    },
    {
      connection: getBullMQRedisConnection(),
      concurrency: 2,
    }
  )
  const outbox = new WorkPlannerQueueOutboxService(queue, getDatabase())
  const evidenceResearchBroker = new EvidenceResearchBrokerService(
    getDatabase() as any,
    undefined,
    undefined,
    undefined,
    queue
  )
  let recoveringOutbox = false
  const recoverPersistedQueueIntents = async () => {
    if (recoveringOutbox) return
    recoveringOutbox = true
    try {
      await runWithDatabaseTenantContext({ tenantId: null, isPlatformAdmin: true }, async () =>
        listWorkPlannerRecoveryTenants({
          db: getDatabase(),
          queue,
          recoveryScope: evidenceResearchRecoveryScopeForQueue(queue.name),
          capabilityId: EVIDENCE_RESEARCH_CAPABILITY_ID,
          adapterKey: EVIDENCE_RESEARCH_ADAPTER_ID,
          visit: async (tenantId) => {
            await evidenceResearchBroker.recoverStagedOperations({ tenantId, limit: 32 })
            await outbox.recoverPending({ tenantId, limit: 32 })
          },
        })
      )
    } catch (error) {
      console.error(
        `❌ WorkPlanner queue-intent recovery failed for ${input.queueName}:`,
        error instanceof Error ? error.message : String(error)
      )
    } finally {
      recoveringOutbox = false
    }
  }
  const outboxRecoveryTimer = setInterval(recoverPersistedQueueIntents, 15_000)
  outboxRecoveryTimer.unref()
  void recoverPersistedQueueIntents()

  worker.on('completed', (job) => {
    console.log(`✅ WorkPlanner job ${job.id} completed`)
  })
  worker.on('failed', (job, err) => {
    console.error(`❌ WorkPlanner job ${job?.id} failed:`, err.message)
  })
  worker.on('closed', () => clearInterval(outboxRecoveryTimer))
  console.log(`✅ WorkPlanner worker created for ${input.queueName}`)
  return worker
}

/**
 * Specialized WorkPlanner execution pool constructor. Startup remains behind
 * the explicit dev-only WORKPLANNER_SPECIALIZED_POOLS_ENABLED gate; pool
 * transport never owns WorkPlanner attempts.
 */
export function createWorkPlannerSpecializedPoolWorker<TResult>(input: {
  logicalPool: WorkPlannerLogicalPool
  ownership: WorkerRuntimeOwnership
  workerReleaseSha: string
  executor: WorkPlannerPoolExecutionPort<TResult>
  coordinator: WorkPlannerPoolCoordinatorAuthority<TResult>
  leaseTtlMs?: number
  semaphore?: RedisLeasedSemaphoreAuthority
}): Worker<WorkPlannerPoolJobData> {
  if (!isReleaseSha(input.workerReleaseSha)) {
    throw new Error('Specialized WorkPlanner worker requires an exact worker release SHA.')
  }
  const queueName = getRuntimeInteractiveQueueName(
    input.ownership.runtimeEnvironment,
    queueKindForLogicalPool(input.logicalPool)
  )
  if (workPlannerPoolWorkerRegistry.has(queueName)) {
    throw new Error(`Specialized WorkPlanner worker already owns ${queueName}.`)
  }
  const limits = workPlannerPoolLimitsFromEnvironment(env)
  const semaphore = input.semaphore ?? new RedisLeasedSemaphoreAuthority(getRedisConnection())
  const processor = createWorkPlannerPoolProcessor({
    runtimeEnvironment: input.ownership.runtimeEnvironment,
    workerReleaseSha: input.workerReleaseSha,
    queueName,
    limits,
    leaseTtlMs: input.leaseTtlMs,
    semaphore,
    tenantBoundary: {
      run: ({ tenantId, userId }, operation) =>
        runWithDatabaseTenantContext(
          {
            tenantId,
            userId,
            tenantRole: 'worker',
            isPlatformAdmin: false,
          },
          operation
        ),
    },
    executor: input.executor,
    coordinator: input.coordinator,
  })

  const concurrency = workerConcurrencyForLogicalPool(limits, input.logicalPool)

  const worker = new Worker<WorkPlannerPoolJobData>(
    queueName,
    (job: Job<WorkPlannerPoolJobData>, _token?: string, signal?: AbortSignal) =>
      runAfterBackgroundProcessingCutoff(job, getBackgroundProcessingCutoff(), () =>
        processor(job.data, { signal })
      ),
    {
      connection: getBullMQRedisConnection(),
      concurrency,
    }
  )
  workPlannerPoolWorkerRegistry.register({
    queueName,
    worker,
    logicalPool: input.logicalPool,
    concurrency,
  })
  worker.on('closed', () => {
    workPlannerPoolWorkerRegistry.unregister(queueName, worker)
  })
  return worker
}

export async function startWorkPlannerSpecializedPools(input: {
  ownership: WorkerRuntimeOwnership
  workerReleaseSha: string
}): Promise<void> {
  if (workPlannerPoolQueueTransport) {
    throw new Error('Specialized WorkPlanner pool transport is already active.')
  }
  const transport = new BullWorkPlannerPoolQueueTransport()
  const coordinatorQueueName = getRuntimeInteractiveQueueName(
    input.ownership.runtimeEnvironment,
    'workplanner_coordinator'
  )
  const coordinatorQueue = getWorkPlannerQueue({
    queueName: coordinatorQueueName,
    stampProvenance: false,
  })
  const tenantBoundary = {
    run: <TResult>(
      identity: { tenantId: string; userId: string | null },
      operation: () => Promise<TResult>
    ) =>
      runWithDatabaseTenantContext(
        {
          tenantId: identity.tenantId,
          userId: identity.userId,
          tenantRole: 'worker',
          isPlatformAdmin: false,
        },
        operation
      ),
  }
  const executor = new WorkPlannerPoolExecutionAdapter(workPlannerService)
  const coordinator = new WorkPlannerPoolCoordinatorAdapter({
    service: workPlannerService,
    tenantBoundary,
    resumeCoordinator: new WorkPlannerPoolCoordinatorResumeAdapter(
      new WorkPlannerQueueOutboxService(coordinatorQueue, getDatabase())
    ),
  })

  try {
    workPlannerService.configureSpecializedDispatch(
      new WorkPlannerPoolDispatchAdapter({
        runtimeEnvironment: input.ownership.runtimeEnvironment,
        transport,
      })
    )
    for (const logicalPool of workPlannerLogicalPools) {
      createWorkPlannerSpecializedPoolWorker({
        logicalPool,
        ownership: input.ownership,
        workerReleaseSha: input.workerReleaseSha,
        executor,
        coordinator,
      })
    }
    workPlannerPoolQueueTransport = transport
  } catch (error) {
    workPlannerService.configureSpecializedDispatch(null)
    await workPlannerPoolWorkerRegistry.closeAll()
    await transport.close()
    throw error
  }
}

export async function stopWorkPlannerSpecializedPools(): Promise<void> {
  workPlannerService.configureSpecializedDispatch(null)
  const transport = workPlannerPoolQueueTransport
  const settled = await Promise.allSettled([
    workPlannerPoolWorkerRegistry.closeAll(),
    transport?.close() ?? Promise.resolve(),
  ])
  if (transport && settled[1]?.status === 'fulfilled') {
    workPlannerPoolQueueTransport = null
  }
  const failures = settled.flatMap((result) =>
    result.status === 'rejected' ? [result.reason] : []
  )
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      'One or more specialized WorkPlanner pool resources failed to close.'
    )
  }
}
