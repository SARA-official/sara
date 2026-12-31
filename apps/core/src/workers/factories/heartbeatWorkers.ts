import { Job, Queue, QueueEvents } from 'bullmq'
import { getBullMQRedisConnection } from '../../config/redis'
import { getDatabase } from '../../config/database'
import { getCapturedRuntimeEnvironment } from '../../config/runtimeEnvironment'
import {
  formatDbStatementSnapshot,
  isDbStatementCounterLoggingEnabled,
  withDbStatementCounter,
} from '../../config/db-statement-counter'
import { createHeartbeatConfig } from '../../heartbeat/config'
import type { HeartbeatDispatchJobData, HeartbeatTickJobData } from '../../heartbeat/types'
import { getHeartbeatDispatchQueue } from '../../queues'
import { getRuntimeHeartbeatQueueName } from '../../queues/runtimeQueueNames'
import { DrainableWorker as Worker } from '../workerDrainControl'
import { runAfterBackgroundProcessingCutoff } from '../processingCutoff'
import {
  getBackgroundProcessingCutoff,
  preparedAdvanceRefill,
  requestPreparedAdvanceRefill,
  runPlatformWorkerContext,
} from '../workerJobContext'


const LEGACY_HEARTBEAT_TICK_QUEUES = ['queue.heartbeat.tick'] as const

export let heartbeatDispatchArrivalEvents: QueueEvents | null = null

/**
 * Heartbeat Worker - Processes heartbeat tick jobs
 *
 * Dispatcher-only pattern - does NOT contain provider connector code.
 * The tick job is a BullMQ repeatable job that dispatches lane work.
 *
 * IMPORTANT: This worker must only import from heartbeat/ modules.
 * No direct imports of Google/Microsoft/IMAP services allowed.
 */
export async function createHeartbeatWorker(
  queueName = getRuntimeHeartbeatQueueName('tick', getCapturedRuntimeEnvironment())
): Promise<Worker<HeartbeatTickJobData>> {
  const runtimeWorkerId = createHeartbeatConfig(process.env as any).workerId
  const worker = new Worker<HeartbeatTickJobData>(
    queueName,
    async (job: Job<HeartbeatTickJobData>) => {
      return runAfterBackgroundProcessingCutoff(job, getBackgroundProcessingCutoff(), () =>
        withDbStatementCounter(() => runPlatformWorkerContext(async () => {
          const tickStartedAt = new Date()
          const tickNumber = Math.floor(tickStartedAt.getTime() / 1000)

          job.updateProgress(0)
          job.log(`[Heartbeat Tick ${tickNumber}] Processing tick from worker ${runtimeWorkerId}`)

          // Import tick processor dynamically to avoid circular dependencies
          const { processTickJob } = await import('../../heartbeat/tickJob')

          const result = await processTickJob(job, {
            workerId: runtimeWorkerId,
            tickNumber,
            startedAt: tickStartedAt,
          })

          // The real tick's health row exists before a completion may reuse its attribution.
          void preparedAdvanceRefill
            .captureTick({
              worker_id: result.worker_id,
              tick_number: result.tick_number,
              tick_started_at: result.started_at,
            })
            .catch((error) =>
              console.error('Failed to request prepared advance capacity refill after tick:', error)
            )

          job.updateProgress(100)
          return result
        }), (snapshot) => {
          if (!isDbStatementCounterLoggingEnabled()) return
          const line = `[worker] queue=${queueName} job=${job.id} name=${job.name} ${formatDbStatementSnapshot(snapshot)}`
          console.log(line)
          void job.log(line).catch(() => undefined)
        }, job.name)
      )
    },
    {
      connection: getBullMQRedisConnection(),
      concurrency: 1, // Only one tick at a time (scheduler)
    }
  )

  worker.on('completed', (job) => {
    console.log(`✅ Heartbeat tick job ${job.id} completed`)
  })

  worker.on('failed', (job, err) => {
    console.error(`❌ Heartbeat tick job ${job?.id} failed:`, err.message)
  })

  console.log('✅ Heartbeat worker created')
  return worker
}

/** The existing dispatch stream carries suppressed arrivals across Core/Chat process boundaries. */
export async function startPreparedAdvanceArrivalEvents(): Promise<void> {
  // Arrival producers currently wake only Demo. The Chat worker never owns a dispatch consumer.
  if (getCapturedRuntimeEnvironment() !== 'demo') return
  const queue = getHeartbeatDispatchQueue()
  const client = await queue.client
  // Start at the captured tail, not "$": hints published while the listener connects must survive.
  const latest = await client.xrevrange(queue.toKey('events'), '+', '-', 'COUNT', 1)
  const events = new QueueEvents(queue.name, {
    connection: getBullMQRedisConnection(),
    prefix: queue.opts.prefix,
    lastEventId: latest[0]?.[0] ?? '0-0',
  })
  heartbeatDispatchArrivalEvents = events
  events.on('deduplicated', (event) => {
    void runPlatformWorkerContext(() => preparedAdvanceRefill.arrivalDeduplicated(event)).catch(
      (error) => console.error('Failed to retain prepared advance arrival wake:', error)
    )
  })
  events.on('error', (error) => console.error('Prepared advance arrival event stream failed:', error))
  try {
    await events.waitUntilReady()
  } catch (error) {
    await stopPreparedAdvanceArrivalEvents()
    throw error
  }
}

export async function stopPreparedAdvanceArrivalEvents(): Promise<void> {
  const events = heartbeatDispatchArrivalEvents
  if (!events) return
  await events.close()
  if (heartbeatDispatchArrivalEvents === events) heartbeatDispatchArrivalEvents = null
}

/** Durable lane dispatches have separate slots from the minute scheduler. */
export async function createHeartbeatDispatchWorker(
  kind: 'dispatch' | 'dispatch_mail' = 'dispatch'
): Promise<Worker<HeartbeatDispatchJobData>> {
  if (kind === 'dispatch') await startPreparedAdvanceArrivalEvents()
  const queueName = getRuntimeHeartbeatQueueName(kind, getCapturedRuntimeEnvironment())
  let worker: Worker<HeartbeatDispatchJobData>
  try {
    worker = new Worker<HeartbeatDispatchJobData>(
      queueName,
      async (job) =>
        runAfterBackgroundProcessingCutoff(job, getBackgroundProcessingCutoff(), () =>
          withDbStatementCounter(() => runPlatformWorkerContext(async () => {
            const { processHeartbeatDispatchJob, heartbeatDispatchTaskLanes } =
              await import('../../heartbeat/tickJob')
            try {
              return await processHeartbeatDispatchJob(job)
            } catch (error) {
              if (job.data.task === 'lagebild.build') throw error
              const { createHeartbeatHealthStore } = await import('../../heartbeat/healthStore')
              await createHeartbeatHealthStore(getDatabase()).recordDispatchResult({
                workerId: job.data.worker_id,
                tickNumber: job.data.tick_number,
                task: job.data.task,
                accumulate: job.data.trigger === 'executor_capacity_refill',
                results: heartbeatDispatchTaskLanes(job.data.task).map((lane) => ({
                  lane,
                  dispatch_job_id: job.id,
                  discovered: 0,
                  claimed: 0,
                  enqueued: 0,
                  errors: 1,
                  status: 'failed',
                  error: error instanceof Error ? error.message : String(error),
                })),
              })
              throw error
            }
          }), (snapshot) => {
            if (!isDbStatementCounterLoggingEnabled()) return
            const line = `[worker] queue=${queueName} job=${job.id} name=${job.name} ${formatDbStatementSnapshot(snapshot)}`
            console.log(line)
            void job.log(line).catch(() => undefined)
          }, job.name)
        ),
      { connection: getBullMQRedisConnection(), concurrency: 4 }
    )
  } catch (error) {
    if (kind === 'dispatch') await stopPreparedAdvanceArrivalEvents()
    throw error
  }
  worker.on('completed', (job) => {
    if (job.data.task === 'prepared.advance') requestPreparedAdvanceRefill('dispatch')
  })
  // BullMQ may fail a repeatedly stalled job without invoking its processor.
  worker.on('failed', (job, error) => {
    if (job?.data.task === 'prepared.advance') requestPreparedAdvanceRefill('dispatch')
    console.error(`❌ Heartbeat dispatch ${job?.data.task} failed:`, error.message)
    if (!job || job.data.task === 'lagebild.build') return
    void runPlatformWorkerContext(async () => {
      const { heartbeatDispatchTaskLanes } = await import('../../heartbeat/tickJob')
      const { createHeartbeatHealthStore } = await import('../../heartbeat/healthStore')
      await createHeartbeatHealthStore(getDatabase()).recordDispatchResult({
        workerId: job.data.worker_id,
        tickNumber: job.data.tick_number,
        task: job.data.task,
        accumulate: job.data.trigger === 'executor_capacity_refill',
        results: heartbeatDispatchTaskLanes(job.data.task).map((lane) => ({
          lane,
          dispatch_job_id: job.id,
          discovered: 0,
          claimed: 0,
          enqueued: 0,
          errors: 1,
          status: 'failed',
          error: error.message,
        })),
      })
    }).catch((healthError) =>
      console.error('Failed to persist terminal heartbeat dispatch failure:', healthError)
    )
  })
  return worker
}

export async function removeLegacyHeartbeatTickRepeatables(): Promise<void> {
  for (const queueName of LEGACY_HEARTBEAT_TICK_QUEUES) {
    const queue = new Queue<HeartbeatTickJobData>(queueName, {
      connection: getBullMQRedisConnection(),
    })
    try {
      const repeatableJobs = await queue.getRepeatableJobs()
      await Promise.all(
        repeatableJobs.map(async (job) => {
          await queue.removeRepeatableByKey(job.key)
        })
      )
      if (repeatableJobs.length > 0) {
        console.log(
          `💓 Removed ${repeatableJobs.length} legacy heartbeat repeatable job(s) from ${queueName}`
        )
      }
    } finally {
      await queue.close()
    }
  }
}
