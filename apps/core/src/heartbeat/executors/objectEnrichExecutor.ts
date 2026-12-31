import type { Job } from 'bullmq'
import { getDatabase } from '../../config/database'
import { createHeartbeatConfig } from '../config'
import { createPipelineRunStore } from '../pipelineRunStore'
import {
  OBJECT_ENRICH_SOURCE_CUTOFF_DENIED,
  PreparedObjectMetadataService,
} from '../../services/prepared-metadata'
import { getObjectEnrichSourceCutoff } from '../lanes/objectEnrichLane'
import type { PreparedWorkEnvelopeV1 } from '../../services/prepared-work/PreparedWorkLedgerService'

export interface ObjectEnrichJobData {
  tenant_id: string
  item_id: string
  worker_id: string
  object_ref_id?: string
  object_type?: string
  object_id?: string
  prepared_job_id?: string | null
  prepared_work_envelope?: PreparedWorkEnvelopeV1 | null
  prepared_work_lease_generation?: number | null
}

export interface ObjectEnrichExecutorResult {
  success: boolean
  item_id: string
  status: 'completed' | 'skipped' | 'failed'
  duration_ms: number
  skip_reason?: string | null
  error?: string
}

export async function executeObjectEnrich(
  job: Job<ObjectEnrichJobData>
): Promise<ObjectEnrichExecutorResult> {
  const startedAt = Date.now()
  const db = getDatabase()
  const store = createPipelineRunStore(db)
  const service = new PreparedObjectMetadataService(db)

  const executionContext = await service.getExecutionContext(job.data.item_id)
  if (!executionContext) {
    return {
      success: false,
      item_id: job.data.item_id,
      status: 'failed',
      duration_ms: Date.now() - startedAt,
      error: 'Object enrichment job was not found.',
    }
  }

  // Third place of the Demo fence (after discovery and claim): a job that reaches the executor
  // with a pre-cutoff source -- queued before the fence existed, or dispatched by another path --
  // is not run and not failed. Its claim is given back and it stays waiting, untouched.
  const sourceCutoffAt = getObjectEnrichSourceCutoff()
  if (
    sourceCutoffAt &&
    !(await service.sourceArrivedAfterCutoff(job.data.item_id, sourceCutoffAt))
  ) {
    await service.releaseFencedClaim({
      jobId: job.data.item_id,
      workerId: job.data.worker_id,
      preparedJobId: job.data.prepared_job_id ?? executionContext.prepared_job_id,
      leaseGeneration: job.data.prepared_work_lease_generation ?? null,
    })
    return {
      success: true,
      item_id: job.data.item_id,
      status: 'skipped',
      duration_ms: Date.now() - startedAt,
      skip_reason: OBJECT_ENRICH_SOURCE_CUTOFF_DENIED,
    }
  }

  const runClaim = await store.claimObjectEnrich({
    tenant_id: executionContext.tenant_id,
    object_ref_id: executionContext.object_ref_id,
    input_hash: executionContext.input_hash,
    worker_id: job.data.worker_id,
    metadata: {
      queue_job_id: job.id ?? null,
      object_type: executionContext.object_type,
      object_id: executionContext.object_id,
      enrichment_job_id: job.data.item_id,
      prepared_job_id: job.data.prepared_job_id ?? executionContext.prepared_job_id,
    },
  })

  if (!runClaim.claimed || !runClaim.run_id) {
    await service.skipJob(job.data.item_id, 'pipeline_run_already_succeeded')
    return {
      success: true,
      item_id: job.data.item_id,
      status: 'skipped',
      duration_ms: Date.now() - startedAt,
      skip_reason: 'pipeline_run_already_succeeded',
    }
  }

  const preparedJobId = job.data.prepared_job_id ?? executionContext.prepared_job_id
  const leaseGeneration = job.data.prepared_work_lease_generation ?? null
  const leaseKeeper = createPreparedWorkLeaseKeeper({
    service,
    jobId: job.data.item_id,
    workerId: job.data.worker_id,
    preparedJobId,
    leaseGeneration,
  })

  const result = await (async () => {
    try {
      return await service.executeJob(job.data.item_id, {
        workerId: job.data.worker_id,
        preparedJobId,
        leaseGeneration,
      })
    } finally {
      await leaseKeeper.stop()
    }
  })()

  if (result.status === 'completed' || result.status === 'skipped') {
    await store.markSuccess(runClaim.run_id, Date.now() - startedAt)
    return {
      success: true,
      item_id: job.data.item_id,
      status: result.status,
      duration_ms: Date.now() - startedAt,
      skip_reason: result.skip_reason ?? null,
    }
  }

  await store.markError(
    runClaim.run_id,
    {
      code: 'OBJECT_ENRICH_EXECUTION_FAILED',
      message: result.error ?? 'Unknown object enrichment failure',
      json: { object_enrichment_job_id: job.data.item_id },
    },
    { next_retry_at: new Date(Date.now() + 60_000) }
  )

  return {
    success: false,
    item_id: job.data.item_id,
    status: 'failed',
    duration_ms: Date.now() - startedAt,
    error: result.error ?? 'Unknown object enrichment failure',
  }
}

function createPreparedWorkLeaseKeeper(input: {
  service: PreparedObjectMetadataService
  jobId: string
  workerId: string
  preparedJobId: string | null
  leaseGeneration: number | null
}) {
  if (!input.preparedJobId || input.leaseGeneration === null) {
    return { stop: async () => undefined }
  }

  const config = createHeartbeatConfig(process.env as any)
  const intervalMs = Math.min(Math.max(config.leaseSeconds * 500, 10_000), 30_000)
  let stopped = false
  let renewal: Promise<void> | null = null

  const extend = () => {
    if (stopped || renewal) return
    renewal = input.service
      .extendJobLease({
        jobId: input.jobId,
        workerId: input.workerId,
        preparedJobId: input.preparedJobId!,
        leaseGeneration: input.leaseGeneration!,
        leaseSeconds: config.leaseSeconds,
      })
      .then((leaseUntil) => {
        if (!leaseUntil) {
          console.warn(
            `Prepared work lease could not be extended for object enrichment job ${input.jobId}`
          )
        }
      })
      .catch((error) => {
        console.warn(
          `Prepared work lease extension failed for object enrichment job ${input.jobId}: ${
            error instanceof Error ? error.message : String(error)
          }`
        )
      })
      .finally(() => {
        renewal = null
      })
  }

  const timer = setInterval(extend, intervalMs)
  timer.unref()

  return {
    stop: async () => {
      stopped = true
      clearInterval(timer)
      await renewal
    },
  }
}
