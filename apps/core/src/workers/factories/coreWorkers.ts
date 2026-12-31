import { Job, UnrecoverableError } from 'bullmq'
import { getBullMQRedisConnection } from '../../config/redis'
import { getCapturedRuntimeEnvironment } from '../../config/runtimeEnvironment'
import { DrainableWorker as Worker } from '../workerDrainControl'
import { isOutboundDrainActivated } from '../../services/outbound/delivery/OutboundSendDrain'
import { outboundSendService } from '../../services/OutboundSendService'
import { getKnowledgeJobService } from '../../services/KnowledgeJobService'
import { getKnowledgeEmbeddingBatchService } from '../../services/KnowledgeEmbeddingBatchService'
import { agenticEngineService } from '../../services/AgenticEngineService'
import { workflowRuntimeService } from '../../services/workflow/WorkflowRuntimeService'
import { evidenceResearchRunService } from '../../services/EvidenceResearchRunService'
import type {
  IngestJobData,
  PlannerJobData,
  WriterJobData,
  LearnerJobData,
  AgenticRunJobData,
  WorkflowRunJobData,
  EvidenceResearchJobData,
} from '../../queues'
import {
  disabledWorkerResult,
  getWorkerQueueDefinitions,
  runWorkerJobWithTenantContext,
} from '../workerJobContext'


/**
 * Ingest Worker - Normalizes webhook payloads
 * High throughput processing of incoming webhooks
 */
export async function createIngestWorker(): Promise<Worker<IngestJobData>> {
  const worker = new Worker<IngestJobData>(
    'queue.ingest',
    async (job: Job<IngestJobData>) => {
      return runWorkerJobWithTenantContext(job, async () => {
        const { source, tenant_id } = job.data

        job.log(`Processing webhook from ${source} for tenant ${tenant_id}`)

        job.updateProgress(100)
        job.log('Ingest worker disabled; webhook normalization is not implemented in this path')

        return disabledWorkerResult(
          'ingest-worker',
          'webhook normalization is not implemented in this legacy queue path'
        )
      })
    },
    {
      connection: getBullMQRedisConnection(),
      concurrency: 10, // Process 10 jobs concurrently (high throughput)
    }
  )

  worker.on('completed', (job) => {
    console.log(`✅ Ingest job ${job.id} completed`)
  })

  worker.on('failed', (job, err) => {
    console.error(`❌ Ingest job ${job?.id} failed:`, err.message)
  })

  console.log('✅ Ingest worker created')
  return worker
}

/**
 * Planner Worker - Runs the "Planner" Agent
 * Performs reasoning and task generation
 */
export async function createPlannerWorker(): Promise<Worker<PlannerJobData>> {
  const worker = new Worker<PlannerJobData>(
    'queue.planner',
    async (job: Job<PlannerJobData>) => {
      return runWorkerJobWithTenantContext(job, async () => {
        const { interaction_id } = job.data

        job.updateProgress(0)
        job.log(`Running Planner Agent for interaction ${interaction_id}`)

        job.updateProgress(100)
        job.log('Planner worker disabled; planner agent simulation was removed')

        return disabledWorkerResult(
          'planner-worker',
          'planner agent execution is not implemented in this legacy queue path'
        )
      })
    },
    {
      connection: getBullMQRedisConnection(),
      concurrency: 2, // Lower concurrency for expensive LLM calls
    }
  )

  worker.on('completed', (job) => {
    console.log(`✅ Planner job ${job.id} completed`)
  })

  worker.on('failed', (job, err) => {
    console.error(`❌ Planner job ${job?.id} failed:`, err.message)
  })

  console.log('✅ Planner worker created')
  return worker
}

/**
 * Writer Worker - Runs the "Writer" Agent
 * Performs drafting of responses, summaries, and next actions
 */
export async function createWriterWorker(): Promise<Worker<WriterJobData>> {
  const worker = new Worker<WriterJobData>(
    'queue.writer',
    async (job: Job<WriterJobData>) => {
      return runWorkerJobWithTenantContext(job, async () => {
        const { type } = job.data

        job.updateProgress(0)
        job.log(`Running Writer Agent for ${type}`)

        job.updateProgress(100)
        job.log(`Writer worker disabled for ${type}; writer simulation was removed`)

        return disabledWorkerResult(
          'writer-worker',
          'writer agent execution is not implemented in this legacy queue path'
        )
      })
    },
    {
      connection: getBullMQRedisConnection(),
      concurrency: 2, // Lower concurrency for expensive LLM calls
    }
  )

  worker.on('completed', (job) => {
    console.log(`✅ Writer job ${job.id} completed`)
  })

  worker.on('failed', (job, err) => {
    console.error(`❌ Writer job ${job?.id} failed:`, err.message)
  })

  console.log('✅ Writer worker created')
  return worker
}

/**
 * Learner Worker - Background processing
 * Performs diff calculation and embedding generation
 */
export async function createLearnerWorker(): Promise<Worker<LearnerJobData>> {
  const worker = new Worker<LearnerJobData>(
    'queue.learner',
    async (job: Job<LearnerJobData>) => {
      return runWorkerJobWithTenantContext(job, async () => {
        const { type, entity_id, entity_type } = job.data

        job.updateProgress(0)
        job.log(`Running learner job: ${type} for ${entity_type} ${entity_id}`)

        switch (type) {
          case 'outbound_send_due':
            if (!isOutboundDrainActivated()) return { skipped: true, reason: 'outbound_drain_disabled' }
            if (!job.data.tenant_id?.trim() || !job.data.user_id?.trim()) {
              throw new UnrecoverableError('outbound_send_due requires tenant_id and user_id')
            }
            // The ordinary locked claim rechecks queued status and the persisted deadline.
            // Cancelled rows remain ineligible; this wake-up grants no send approval.
            return outboundSendService.processQueued({
              tenant_id: job.data.tenant_id,
              user_id: job.data.user_id,
              limit: 1,
            })
          case 'diff_calculation':
            job.updateProgress(100)
            job.log('Diff calculation disabled in legacy learner queue path')
            return disabledWorkerResult(
              'learner-worker',
              'diff calculation is not implemented in this legacy queue path'
            )

          case 'embedding_generation':
            job.updateProgress(100)
            job.log('Embedding generation disabled in legacy learner queue path')
            return disabledWorkerResult(
              'learner-worker',
              'embedding generation is not implemented in this legacy queue path'
            )

          case 'snapshot_creation':
            job.updateProgress(100)
            job.log('Snapshot creation disabled in legacy learner queue path')
            return disabledWorkerResult(
              'learner-worker',
              'snapshot creation is not implemented in this legacy queue path'
            )

          case 'knowledge_refresh':
            job.updateProgress(10)
            job.log('Refreshing canonical AI knowledge...')
            if (!job.data.knowledge_job_id) {
              throw new Error('knowledge_job_id is required for knowledge_refresh')
            }
            return await getKnowledgeJobService().processJobById(job.data.knowledge_job_id, job)

          case 'knowledge_backfill':
            job.updateProgress(5)
            job.log('Running canonical AI knowledge backfill...')
            if (!job.data.knowledge_job_id) {
              throw new Error('knowledge_job_id is required for knowledge_backfill')
            }
            return await getKnowledgeJobService().processJobById(job.data.knowledge_job_id, job)

          case 'knowledge_embedding_batch_poll':
            job.updateProgress(5)
            job.log('Polling OpenAI embedding batches...')
            if (!job.data.embedding_batch_id) {
              throw new Error('embedding_batch_id is required for knowledge_embedding_batch_poll')
            }
            return await getKnowledgeEmbeddingBatchService().processBatchById(
              job.data.embedding_batch_id,
              job
            )
        }

        job.updateProgress(100)
        job.log(`Learner job type ${type} is disabled in legacy learner queue path`)
        return disabledWorkerResult(
          'learner-worker',
          `learner job type "${type}" is not implemented in this legacy queue path`
        )
      })
    },
    {
      connection: getBullMQRedisConnection(),
      concurrency: 5, // Medium concurrency for background jobs
    }
  )

  worker.on('completed', (job) => {
    console.log(`✅ Learner job ${job.id} completed`)
  })

  worker.on('failed', (job, err) => {
    console.error(`❌ Learner job ${job?.id} failed:`, err.message)
  })

  console.log('✅ Learner worker created')
  return worker
}

/**
 * Agentic Worker - deterministic CoreEngine v2 loop execution
 */
export async function createAgenticWorker(): Promise<Worker<AgenticRunJobData>> {
  const worker = new Worker<AgenticRunJobData>(
    'queue.agentic',
    async (job: Job<AgenticRunJobData>) => {
      return runWorkerJobWithTenantContext(job, async () => {
        const { run_id, tenant_id } = job.data
        job.updateProgress(10)
        job.log(`Processing agentic run ${run_id}`)

        const result = await agenticEngineService.processRunStep({
          runId: run_id,
          tenantId: tenant_id,
        })

        job.updateProgress(100)
        return result
      })
    },
    {
      connection: getBullMQRedisConnection(),
      concurrency: 2,
    }
  )

  worker.on('completed', (job) => {
    console.log(`✅ Agentic job ${job.id} completed`)
  })

  worker.on('failed', (job, err) => {
    console.error(`❌ Agentic job ${job?.id} failed:`, err.message)
  })

  console.log('✅ Agentic worker created')
  return worker
}

/**
 * Workflow Runtime Worker - executes compiled workflow runs from queue.
 */
export async function createWorkflowRuntimeWorker(): Promise<Worker<WorkflowRunJobData>> {
  const worker = new Worker<WorkflowRunJobData>(
    getWorkerQueueDefinitions(getCapturedRuntimeEnvironment()).workflow,
    async (job: Job<WorkflowRunJobData>) => {
      return runWorkerJobWithTenantContext(job, async () => {
        const { run_id, tenant_id, user_id } = job.data
        job.updateProgress(10)
        job.log(`Processing workflow run ${run_id}`)

        const result = await workflowRuntimeService.processQueuedRun({
          tenantId: tenant_id,
          runId: run_id,
          userId: user_id,
        })

        job.updateProgress(100)
        return result
      })
    },
    {
      connection: getBullMQRedisConnection(),
      concurrency: 2,
    }
  )

  worker.on('completed', (job) => {
    console.log(`✅ Workflow run job ${job.id} completed`)
  })

  worker.on('failed', (job, err) => {
    console.error(`❌ Workflow run job ${job?.id} failed:`, err.message)
  })

  console.log('✅ Workflow runtime worker created')
  return worker
}

/**
 * Evidence Research Worker - executes persistent chat-attached evidence runs.
 */
export async function createEvidenceResearchWorker(): Promise<Worker<EvidenceResearchJobData>> {
  const worker = new Worker<EvidenceResearchJobData>(
    getWorkerQueueDefinitions(getCapturedRuntimeEnvironment()).evidence_research,
    async (job: Job<EvidenceResearchJobData>) => {
      return runWorkerJobWithTenantContext(job, async () => {
        job.updateProgress(5)
        job.log(`Processing evidence research run ${job.data.run_id}`)

        const result = await evidenceResearchRunService.processQueuedRun({
          tenantId: job.data.tenant_id,
          userId: job.data.user_id ?? null,
          runId: job.data.run_id,
        })

        job.updateProgress(100)
        return result
      })
    },
    {
      connection: getBullMQRedisConnection(),
      concurrency: 1,
    }
  )

  worker.on('completed', (job) => {
    console.log(`✅ Evidence research job ${job.id} completed`)
  })

  worker.on('failed', (job, err) => {
    console.error(`❌ Evidence research job ${job?.id} failed:`, err.message)
  })

  console.log('✅ Evidence research worker created')
  return worker
}
