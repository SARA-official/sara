import { Queue } from 'bullmq'

import { getBullMQRedisConnection } from '../../config/redis'
import type { WorkPlannerPoolQueueTransport } from './WorkPlannerPoolDispatcher'

/**
 * One retained producer per runtime-owned pool queue. The transport is
 * explicitly closable so worker shutdown does not leak Redis connections.
 */
export class BullWorkPlannerPoolQueueTransport implements WorkPlannerPoolQueueTransport {
  private readonly queues = new Map<string, Queue>()

  async add(
    queueName: Parameters<WorkPlannerPoolQueueTransport['add']>[0],
    jobName: Parameters<WorkPlannerPoolQueueTransport['add']>[1],
    data: Parameters<WorkPlannerPoolQueueTransport['add']>[2],
    options: Parameters<WorkPlannerPoolQueueTransport['add']>[3]
  ): Promise<unknown> {
    let queue = this.queues.get(queueName)
    if (!queue) {
      queue = new Queue(queueName, { connection: getBullMQRedisConnection() })
      this.queues.set(queueName, queue)
    }
    return queue.add(jobName, data, options)
  }

  async close(): Promise<void> {
    const queues = [...this.queues.entries()]
    const settled = await Promise.allSettled(
      queues.map(async ([queueName, queue]) => {
        await queue.close()
        if (this.queues.get(queueName) === queue) this.queues.delete(queueName)
      })
    )
    const failures = settled.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : []
    )
    if (failures.length > 0) {
      throw new AggregateError(failures, 'One or more WorkPlanner pool producers failed to close.')
    }
  }
}
