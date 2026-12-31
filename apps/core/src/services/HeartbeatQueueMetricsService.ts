import type { Queue } from 'bullmq'
import {
  getHeartbeatTickQueue,
  getHeartbeatConnectorQueue,
  getHeartbeatSpamQueue,
  getHeartbeatGateQueue,
  getHeartbeatEnrichQueue,
  getHeartbeatFeedQueue,
  getHeartbeatAssetExtractQueue,
  getHeartbeatActivityAggregateQueue,
  getHeartbeatObjectEnrichQueue,
} from '../queues'

export interface QueueDepthMetrics {
  queue: string
  waiting: number
  active: number
  delayed: number
  failed: number
  oldest_waiting_age_ms: number | null
}

export class HeartbeatQueueMetricsService {
  constructor(
    private readonly queues: Queue[] = [
      getHeartbeatTickQueue(),
      getHeartbeatConnectorQueue(),
      getHeartbeatSpamQueue(),
      getHeartbeatGateQueue(),
      getHeartbeatEnrichQueue(),
      getHeartbeatFeedQueue(),
      getHeartbeatAssetExtractQueue(),
      getHeartbeatActivityAggregateQueue(),
      getHeartbeatObjectEnrichQueue(),
    ]
  ) {}

  async getQueueDepthMetrics(): Promise<QueueDepthMetrics[]> {
    return Promise.all(
      this.queues.map(async (queue) => {
        const counts = await queue.getJobCounts('waiting', 'prioritized', 'active', 'delayed', 'failed')
        // Jobs with a priority wait in a set of their own. Each kind names its first one.
        const waiting = [...(await queue.getJobs(['waiting'], 0, 0, true)), ...(await queue.getJobs(['prioritized'], 0, 0, true))]
        const oldestAge = waiting.length
          ? Math.max(0, Date.now() - Math.min(...waiting.map((job) => job.timestamp)))
          : null

        return {
          queue: queue.name,
          waiting: (counts.waiting ?? 0) + (counts.prioritized ?? 0),
          active: counts.active ?? 0,
          delayed: counts.delayed ?? 0,
          failed: counts.failed ?? 0,
          oldest_waiting_age_ms: oldestAge,
        }
      })
    )
  }
}

export function createHeartbeatQueueMetricsService(): HeartbeatQueueMetricsService {
  return new HeartbeatQueueMetricsService()
}
