import { createHash } from 'node:crypto'

import type { JobsOptions } from 'bullmq'

import type { RuntimeEnvironment } from '../../config/runtimeEnvironment'
import { getRuntimeInteractiveQueueName, isReleaseSha } from '../../queues/runtimeQueueNames'
import {
  parseWorkPlannerPoolJobData,
  type WorkPlannerPoolJobData,
} from './WorkPlannerPoolContracts'
import {
  executionPoolForLogicalPool,
  queueKindForLogicalPool,
  type WorkPlannerLogicalPool,
} from './WorkPlannerPoolSettings'
import { failedJobRetention } from '../../queues/failedRetention'

export const WORKPLANNER_POOL_JOB_NAME = 'workplanner.node.execute'

export interface WorkPlannerPoolQueueTransport {
  add(
    queueName: string,
    jobName: typeof WORKPLANNER_POOL_JOB_NAME,
    data: WorkPlannerPoolJobData,
    options: JobsOptions
  ): Promise<unknown>
}

export type WorkPlannerPoolDispatchInput = Omit<
  WorkPlannerPoolJobData,
  'execution_pool' | 'runtime_environment' | 'ingress_release_sha'
> & {
  logical_pool: WorkPlannerLogicalPool
}

export interface WorkPlannerPoolDispatchResult {
  queueName: string
  jobId: string
  job: WorkPlannerPoolJobData
}

function stablePoolJobId(job: WorkPlannerPoolJobData): string {
  const digest = createHash('sha256')
    .update(job.tenant_id)
    .update('\0')
    .update(job.run_id)
    .update('\0')
    .update(job.node_id)
    .update('\0')
    .update(job.node_lease_generation)
    .digest('hex')
    .slice(0, 40)
  return `workplanner-pool-${digest}`
}

/**
 * Injectable transport boundary for specialized WorkPlanner pools.
 *
 * Constructing this dispatcher does not register a BullMQ worker or alternate
 * execution owner. The canonical coordinator remains responsible for node
 * leases, attempt accounting, completion fencing, and rescheduling.
 */
export class WorkPlannerBoundedPoolDispatcher {
  constructor(
    private readonly dependencies: {
      runtimeEnvironment: RuntimeEnvironment
      ingressReleaseSha: string
      transport: WorkPlannerPoolQueueTransport
      now?: () => number
    }
  ) {
    if (!isReleaseSha(dependencies.ingressReleaseSha)) {
      throw new Error('WorkPlanner pool dispatcher requires an exact ingress release SHA.')
    }
  }

  async dispatch(input: WorkPlannerPoolDispatchInput): Promise<WorkPlannerPoolDispatchResult> {
    const executionPool = executionPoolForLogicalPool(input.logical_pool)
    const job = parseWorkPlannerPoolJobData({
      ...input,
      execution_pool: executionPool,
      runtime_environment: this.dependencies.runtimeEnvironment,
      ingress_release_sha: this.dependencies.ingressReleaseSha,
    })
    const now = this.dependencies.now?.() ?? Date.now()
    if (Date.parse(job.slice_deadline_at) <= now) {
      throw new Error('WorkPlanner pool jobs require a future slice deadline.')
    }
    const queueName = getRuntimeInteractiveQueueName(
      this.dependencies.runtimeEnvironment,
      queueKindForLogicalPool(job.logical_pool)
    )
    const jobId = stablePoolJobId(job)
    await this.dependencies.transport.add(queueName, WORKPLANNER_POOL_JOB_NAME, job, {
      attempts: 1,
      jobId,
      removeOnComplete: { age: 24 * 60 * 60, count: 10_000 },
      removeOnFail: failedJobRetention('workplanner_pool'),
    })
    return { queueName, jobId, job }
  }
}
