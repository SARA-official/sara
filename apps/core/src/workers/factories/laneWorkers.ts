import { Job, UnrecoverableError } from 'bullmq'
import { env } from '../../config/env'
import { getBullMQRedisConnection } from '../../config/redis'
import { getDatabase } from '../../config/database'
import { getCapturedRuntimeEnvironment } from '../../config/runtimeEnvironment'
import type { ArtifactRenderJobData } from '../../artifacts/worker/types'
import type { LaneExecutorJobData } from '../../queues'
import {
  getRuntimeHeartbeatQueueName,
  type PreparedAdvanceInputKind,
} from '../../queues/runtimeQueueNames'
import { DrainableWorker as Worker } from '../workerDrainControl'
import { assertLaneExecutionSucceeded } from '../laneResult'
import {
  getBackgroundProcessingCutoff,
  getWorkerQueueDefinitions,
  requestPreparedAdvanceRefill,
  runWorkerJobWithTenantContext,
} from '../workerJobContext'


/**
 * Connector Lane Worker - Processes connector fetch executor jobs
 */
export async function createConnectorWorker(): Promise<Worker<LaneExecutorJobData>> {
  const worker = new Worker<LaneExecutorJobData>(
    getWorkerQueueDefinitions(getCapturedRuntimeEnvironment()).connector,
    async (job: Job<LaneExecutorJobData>) => {
      return runWorkerJobWithTenantContext(job, async () => {
        const { executeConnectorFetch } =
          await import('../../heartbeat/executors/connectorFetchExecutor')
        const result = await executeConnectorFetch(job as unknown as Job<any>)
        // A provider outage already scheduled its own (backed-off) retry on the account lease;
        // a queue retry seconds later would be one more failed attempt every cycle.
        if (!result.success && result.provider_retry_scheduled) throw new UnrecoverableError(result.error)
        return assertLaneExecutionSucceeded({
          ...result,
          item_id: job.data.item_id,
        })
      })
    },
    {
      connection: getBullMQRedisConnection(),
      concurrency: 3, // Process 3 connector fetches concurrently
    }
  )

  worker.on('completed', (job) => {
    console.log(`✅ Connector job ${job.id} completed`)
  })

  worker.on('failed', (job, err) => {
    console.error(`❌ Connector job ${job?.id} failed:`, err.message)
  })

  console.log('✅ Connector worker created')
  return worker
}

/**
 * Spam Lane Worker - Processes email spam scan executor jobs
 */
export async function createSpamWorker(): Promise<Worker<LaneExecutorJobData>> {
  const worker = new Worker<LaneExecutorJobData>(
    getRuntimeHeartbeatQueueName('spam', getCapturedRuntimeEnvironment()),
    async (job: Job<LaneExecutorJobData>) => {
      return runWorkerJobWithTenantContext(job, async () => {
        const { executeEmailSpamScan } = await import('../../heartbeat/executors/emailSpamExecutor')
        const result = await executeEmailSpamScan(job as unknown as Job<any>)
        return assertLaneExecutionSucceeded({
          success: result.success,
          item_id: job.data.item_id,
          error: result.error,
        })
      })
    },
    {
      connection: getBullMQRedisConnection(),
      concurrency: env.HEARTBEAT_SPAM_WORKER_CONCURRENCY, // Tuned for Rspamd sidecar capacity
    }
  )

  worker.on('completed', (job) => {
    console.log(`✅ Spam job ${job.id} completed`)
  })

  worker.on('failed', (job, err) => {
    console.error(`❌ Spam job ${job?.id} failed:`, err.message)
  })

  console.log('✅ Spam worker created')
  return worker
}

/**
 * Gate Lane Worker - Processes deterministic email qualification jobs.
 */
export async function createGateWorker(): Promise<Worker<LaneExecutorJobData>> {
  const worker = new Worker<LaneExecutorJobData>(
    getRuntimeHeartbeatQueueName('gate', getCapturedRuntimeEnvironment()),
    async (job: Job<LaneExecutorJobData>) => {
      return runWorkerJobWithTenantContext(job, async () => {
        const { executeEmailGate } = await import('../../heartbeat/executors/emailGateExecutor')
        const result = await executeEmailGate(job as unknown as Job<any>)
        return assertLaneExecutionSucceeded({
          success: result.success,
          item_id: job.data.item_id,
          error: result.error,
        })
      })
    },
    {
      connection: getBullMQRedisConnection(),
      concurrency: 6,
    }
  )

  worker.on('completed', (job) => {
    console.log(`✅ Gate job ${job.id} completed`)
  })

  worker.on('failed', (job, err) => {
    console.error(`❌ Gate job ${job?.id} failed:`, err.message)
  })

  console.log('✅ Gate worker created')
  return worker
}

/**
 * Enrich Lane Worker - Processes email enrichment executor jobs
 */
export async function createEnrichWorker(): Promise<Worker<LaneExecutorJobData>> {
  const worker = new Worker<LaneExecutorJobData>(
    getRuntimeHeartbeatQueueName('enrich', getCapturedRuntimeEnvironment()),
    async (job: Job<LaneExecutorJobData>) => {
      return runWorkerJobWithTenantContext(job, async () => {
        const { executeEmailEnrich } = await import('../../heartbeat/executors/emailEnrichExecutor')
        const result = await executeEmailEnrich(job as unknown as Job<any>)
        return assertLaneExecutionSucceeded({
          success: result.success,
          item_id: job.data.item_id,
          error: result.error,
        })
      })
    },
    {
      connection: getBullMQRedisConnection(),
      concurrency: 5, // Medium concurrency for AI operations
    }
  )

  worker.on('completed', (job) => {
    console.log(`✅ Enrich job ${job.id} completed`)
  })

  worker.on('failed', (job, err) => {
    console.error(`❌ Enrich job ${job?.id} failed:`, err.message)
  })

  console.log('✅ Enrich worker created')
  return worker
}

/**
 * Feed Lane Worker - Processes feed materialization executor jobs
 */
export async function createFeedWorker(): Promise<Worker<LaneExecutorJobData>> {
  const worker = new Worker<LaneExecutorJobData>(
    getRuntimeHeartbeatQueueName('feed', getCapturedRuntimeEnvironment()),
    async (job: Job<LaneExecutorJobData>) => {
      return runWorkerJobWithTenantContext(job, async () => {
        const { executeFeedMaterialize } =
          await import('../../heartbeat/executors/feedMaterializeExecutor')
        const result = await executeFeedMaterialize(job as unknown as Job<any>)
        return assertLaneExecutionSucceeded({
          success: result.success,
          item_id: job.data.item_id,
          error: result.error,
        })
      })
    },
    {
      connection: getBullMQRedisConnection(),
      concurrency: env.HEARTBEAT_FEED_WORKER_CONCURRENCY,
    }
  )

  worker.on('completed', (job) => {
    console.log(`✅ Feed job ${job.id} completed`)
  })

  worker.on('failed', (job, err) => {
    console.error(`❌ Feed job ${job?.id} failed:`, err.message)
  })

  console.log('✅ Feed worker created')
  return worker
}

/**
 * Asset Extract Lane Worker - Processes native document text extraction/OCR jobs.
 */
export async function createAssetExtractWorker(
  queueName: string,
  concurrency = env.HEARTBEAT_ASSET_EXTRACT_WORKER_CONCURRENCY
): Promise<Worker<LaneExecutorJobData>> {
  const worker = new Worker<LaneExecutorJobData>(
    queueName,
    async (job: Job<LaneExecutorJobData>) => {
      return runWorkerJobWithTenantContext(job, async () => {
        const { executeAssetExtract } = await import('../../heartbeat/executors/assetExtractExecutor')
        const result = await executeAssetExtract(job as unknown as Job<any>)
        return assertLaneExecutionSucceeded({
          success: result.success,
          item_id: job.data.item_id,
          error: result.error,
        })
      })
    },
    {
      connection: getBullMQRedisConnection(),
      concurrency,
    }
  )

  worker.on('completed', (job) => {
    console.log(`✅ Asset extract job ${job.id} completed`)
  })

  worker.on('failed', (job, err) => {
    console.error(`❌ Asset extract job ${job?.id} failed:`, err.message)
  })

  console.log('✅ Asset extract worker created')
  return worker
}

/**
 * Activity Aggregate Lane Worker - Processes Activity Intelligence aggregate jobs.
 */
export async function createActivityAggregateWorker(): Promise<Worker<LaneExecutorJobData>> {
  const worker = new Worker<LaneExecutorJobData>(
    getRuntimeHeartbeatQueueName('activity_aggregate', getCapturedRuntimeEnvironment()),
    async (job: Job<LaneExecutorJobData>) => {
      return runWorkerJobWithTenantContext(job, async () => {
        const { executeActivityAggregate } =
          await import('../../heartbeat/executors/activityAggregateExecutor')
        const result = await executeActivityAggregate(job as unknown as Job<any>)
        return assertLaneExecutionSucceeded({
          success: result.success,
          item_id: job.data.item_id,
          error: result.error,
        })
      })
    },
    {
      connection: getBullMQRedisConnection(),
      concurrency: 2,
    }
  )

  worker.on('completed', (job) => {
    console.log(`✅ Activity aggregate job ${job.id} completed`)
  })

  worker.on('failed', (job, err) => {
    console.error(`❌ Activity aggregate job ${job?.id} failed:`, err.message)
  })

  console.log('✅ Activity aggregate worker created')
  return worker
}

/**
 * Object Enrich Lane Worker - Processes unified object metadata jobs.
 */
export async function createObjectEnrichWorker(): Promise<Worker<LaneExecutorJobData>> {
  const worker = new Worker<LaneExecutorJobData>(
    getRuntimeHeartbeatQueueName('object_enrich', getCapturedRuntimeEnvironment()),
    async (job: Job<LaneExecutorJobData>) => {
      return runWorkerJobWithTenantContext(job, async () => {
        const { executeObjectEnrich } = await import('../../heartbeat/executors/objectEnrichExecutor')
        const result = await executeObjectEnrich(job as unknown as Job<any>)
        return assertLaneExecutionSucceeded({
          success: result.success,
          item_id: job.data.item_id,
          error: result.error,
        })
      })
    },
    {
      connection: getBullMQRedisConnection(),
      concurrency: env.HEARTBEAT_OBJECT_ENRICH_WORKER_CONCURRENCY,
    }
  )

  worker.on('completed', (job) => {
    console.log(`✅ Object enrich job ${job.id} completed`)
  })

  worker.on('failed', (job, err) => {
    console.error(`❌ Object enrich job ${job?.id} failed:`, err.message)
  })

  console.log('✅ Object enrich worker created')
  return worker
}

export async function createPreparedAdvanceWorker(
  queueName = getRuntimeHeartbeatQueueName('prepared_advance', getCapturedRuntimeEnvironment()),
  concurrency = env.HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY,
  inputKind: PreparedAdvanceInputKind = 'shared'
): Promise<Worker<LaneExecutorJobData>> {
  const worker = new Worker<LaneExecutorJobData>(
    queueName,
    async (job: Job<LaneExecutorJobData>) => {
      const { executePreparedAdvance, processDemoPreparedAdvanceQueueJob } =
        await import('../../heartbeat/executors/preparedAdvanceExecutor')
      if (getCapturedRuntimeEnvironment() === 'demo')
        return processDemoPreparedAdvanceQueueJob(job, {
          cutoff: getBackgroundProcessingCutoff(),
          intervalSeconds: Number(env.HEARTBEAT_INTERVAL_SECONDS || 60),
          leaseSeconds: Number(env.HEARTBEAT_LEASE_SECONDS || 120),
          inputKind,
        })
      return runWorkerJobWithTenantContext(job, async () => {
        const result = await executePreparedAdvance(job)
        return assertLaneExecutionSucceeded({
          success: result.success,
          item_id: job.data.item_id,
          error: result.error,
        })
      })
    },
    {
      connection: getBullMQRedisConnection(),
      concurrency,
    }
  )
  worker.on('completed', () => requestPreparedAdvanceRefill('executor'))
  worker.on('failed', (job, error) => {
    requestPreparedAdvanceRefill('executor')
    console.error(`Prepared advance job ${job?.id} failed:`, error.message)
  })
  return worker
}

export async function createMemoryFirewallWorker(): Promise<Worker<LaneExecutorJobData>> {
  const worker = new Worker<LaneExecutorJobData>(
    getRuntimeHeartbeatQueueName('memory_firewall', getCapturedRuntimeEnvironment()),
    async (job: Job<LaneExecutorJobData>) =>
      runWorkerJobWithTenantContext(job, async () => {
        const { executeMemoryFirewall } =
          await import('../../heartbeat/executors/memoryFirewallExecutor')
        const result = await executeMemoryFirewall(job as unknown as Job<any>)
        return assertLaneExecutionSucceeded({
          success: result.success,
          item_id: job.data.item_id,
          error: result.error,
        })
      }),
    {
      connection: getBullMQRedisConnection(),
      concurrency: env.HEARTBEAT_MEMORY_FIREWALL_WORKER_CONCURRENCY,
    }
  )
  worker.on('failed', (job, error) => {
    console.error(`Memory Firewall job ${job?.id} failed:`, error.message)
  })
  return worker
}

/**
 * Artifact Render Lane Worker (PPW-402) - executes durable render operations from
 * `artifact_render_operation`. The lane claimed with the fence CAS; the executor re-asserts it,
 * renders outside any DB transaction and finalizes fenced. `singleAttempt` on the queue because
 * the row owns retry/backoff, so a failed job is telemetry only, never a re-delivery.
 */
export async function createArtifactRenderWorker(
  queueName = getRuntimeHeartbeatQueueName('artifact_render', getCapturedRuntimeEnvironment())
): Promise<Worker<ArtifactRenderJobData>> {
  const worker = new Worker<ArtifactRenderJobData>(
    queueName,
    async (job: Job<ArtifactRenderJobData>) =>
      runWorkerJobWithTenantContext(job, async () => {
        // Lazy per repo convention (all lane workers above do the same): the render executor
        // pulls AssetService/storage dependencies and must not load until this lane runs.
        const { executeArtifactRenderJob, createArtifactRenderDeps } =
          await import('../../artifacts/worker/artifactRenderExecutor')
        const result = await executeArtifactRenderJob(job, createArtifactRenderDeps(getDatabase()))
        return assertLaneExecutionSucceeded({
          success: result.success,
          item_id: job.data.item_id,
          error: result.error,
        })
      }),
    {
      connection: getBullMQRedisConnection(),
      concurrency: env.HEARTBEAT_ARTIFACT_RENDER_WORKER_CONCURRENCY,
    }
  )
  worker.on('failed', (job, error) => {
    console.error(`Artifact render job ${job?.id} failed:`, error.message)
  })
  return worker
}
