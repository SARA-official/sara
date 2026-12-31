import type { WorkPlannerLogicalPool } from './WorkPlannerPoolSettings'

export interface ClosableWorkPlannerPoolWorker {
  close(): Promise<void>
}

export interface WorkPlannerPoolWorkerSnapshot {
  queue_name: string
  logical_pool: WorkPlannerLogicalPool
  concurrency: number
  readiness: 'ready'
}

export class WorkPlannerPoolWorkerRegistry {
  private readonly entries = new Map<
    string,
    {
      worker: ClosableWorkPlannerPoolWorker
      logicalPool: WorkPlannerLogicalPool
      concurrency: number
    }
  >()

  get size(): number {
    return this.entries.size
  }

  has(queueName: string): boolean {
    return this.entries.has(queueName)
  }

  getWorker(queueName: string): ClosableWorkPlannerPoolWorker | undefined {
    return this.entries.get(queueName)?.worker
  }

  register(input: {
    queueName: string
    logicalPool: WorkPlannerLogicalPool
    concurrency: number
    worker: ClosableWorkPlannerPoolWorker
  }): void {
    if (this.entries.has(input.queueName)) {
      throw new Error(`Specialized WorkPlanner worker already owns ${input.queueName}.`)
    }
    this.entries.set(input.queueName, {
      worker: input.worker,
      logicalPool: input.logicalPool,
      concurrency: input.concurrency,
    })
  }

  unregister(queueName: string, worker: ClosableWorkPlannerPoolWorker): void {
    if (this.entries.get(queueName)?.worker === worker) this.entries.delete(queueName)
  }

  snapshots(): WorkPlannerPoolWorkerSnapshot[] {
    return [...this.entries.entries()]
      .map(([queueName, entry]) => ({
        queue_name: queueName,
        logical_pool: entry.logicalPool,
        concurrency: entry.concurrency,
        readiness: 'ready' as const,
      }))
      .sort((left, right) => left.queue_name.localeCompare(right.queue_name))
  }

  async closeAll(): Promise<void> {
    const entries = [...this.entries.entries()]
    const settled = await Promise.allSettled(
      entries.map(async ([queueName, entry]) => {
        await entry.worker.close()
        this.unregister(queueName, entry.worker)
      })
    )
    const failures = settled.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : []
    )
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        'One or more specialized WorkPlanner workers failed to close.'
      )
    }
  }
}
