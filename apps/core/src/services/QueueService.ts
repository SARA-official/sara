/**
 * Queue Service
 *
 * High-level service for adding jobs to BullMQ queues
 * Provides a clean API for enqueuing async work
 */

import {
  getIngestQueue,
  getPlannerQueue,
  getWriterQueue,
  getLearnerQueue,
  type IngestJobData,
  type PlannerJobData,
  type WriterJobData,
  type LearnerJobData,
} from '../queues'

interface QueueStatsReader {
  getWaitingCount(): Promise<number>
  getActiveCount(): Promise<number>
  getCompletedCount(): Promise<number>
  getFailedCount(): Promise<number>
}

export class QueueService {
  /**
   * Add a webhook to the ingest queue
   * High throughput queue for normalizing incoming webhooks
   */
  async addIngestJob(data: IngestJobData, options?: { priority?: number }): Promise<void> {
    const queue = getIngestQueue()

    await queue.add('process-webhook', data, {
      priority: options?.priority || 5, // 0-9, where 0 is highest priority
    })
  }

  /**
   * Add a job to the planner queue
   * Runs the "Planner" Agent for reasoning and task generation
   */
  async addPlannerJob(data: PlannerJobData): Promise<void> {
    const queue = getPlannerQueue()

    await queue.add('run-planner', data, {
      attempts: 2, // Fewer retries for expensive LLM calls
      backoff: {
        type: 'exponential',
        delay: 5000,
      },
    })
  }

  /**
   * Add a job to the writer queue
   * Runs the "Writer" Agent for drafting responses
   */
  async addWriterJob(data: WriterJobData): Promise<void> {
    const queue = getWriterQueue()

    await queue.add('run-writer', data, {
      attempts: 2,
      backoff: {
        type: 'exponential',
        delay: 5000,
      },
    })
  }

  /**
   * Add a job to the learner queue
   * Background jobs for diff calculation and embedding generation
   */
  async addLearnerJob(data: LearnerJobData): Promise<void> {
    const queue = getLearnerQueue()

    await queue.add('background-learning', data, {
      attempts: 5, // More retries for background jobs
      backoff: {
        type: 'exponential',
        delay: 10000,
      },
    })
  }

  /**
   * Get queue statistics
   */
  async getQueueStats(): Promise<{
    ingest: { waiting: number; active: number; completed: number; failed: number }
    planner: { waiting: number; active: number; completed: number; failed: number }
    writer: { waiting: number; active: number; completed: number; failed: number }
    learner: { waiting: number; active: number; completed: number; failed: number }
  }> {
    const [ingest, planner, writer, learner] = [
      getIngestQueue(),
      getPlannerQueue(),
      getWriterQueue(),
      getLearnerQueue(),
    ]

    const getStats = async (queue: QueueStatsReader) => {
      const [waiting, active, completed, failed] = await Promise.all([
        queue.getWaitingCount(),
        queue.getActiveCount(),
        queue.getCompletedCount(),
        queue.getFailedCount(),
      ])

      return { waiting, active, completed, failed }
    }

    return {
      ingest: await getStats(ingest),
      planner: await getStats(planner),
      writer: await getStats(writer),
      learner: await getStats(learner),
    }
  }
}

// Export singleton instance
export const queueService = new QueueService()
