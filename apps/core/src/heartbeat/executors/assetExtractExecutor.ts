import type { Job } from 'bullmq'
import { getDatabase } from '../../config/database'
import { AssetService } from '../../services/AssetService'
import { PreparedAssetWorkBridgeService } from '../../services/prepared-work/PreparedAssetWorkBridgeService'
import { MAIL_NOT_ADMITTED } from '../../services/assetTextFailure'
import type { PreparedWorkEnvelopeV1 } from '../../services/prepared-work/PreparedWorkLedgerService'
import { getCapturedRuntimeEnvironmentIfPresent } from '../../config/runtimeEnvironment'
import { resolveBackgroundProcessingCutoff } from '../../workers/processingCutoff'
import { createHeartbeatConfig } from '../config'

export interface AssetExtractJobData {
  tenant_id: string
  item_id: string
  worker_id: string
  asset_id?: string
  asset_version_id?: string
  asset_job_type?: 'text_extract' | 'ocr'
  prepared_job_id?: string | null
  prepared_work_envelope?: PreparedWorkEnvelopeV1 | null
  prepared_work_lease_generation?: number | null
}

export interface AssetExtractExecutorResult {
  success: boolean
  item_id: string
  status: 'completed' | 'skipped' | 'failed'
  duration_ms: number
  asset_id?: string
  asset_version_id?: string
  error?: string
}

export async function executeAssetExtract(
  job: Job<AssetExtractJobData>
): Promise<AssetExtractExecutorResult> {
  const startedAt = Date.now()
  const createdAfter = resolveBackgroundProcessingCutoff({
    cutoff: process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC,
    required: getCapturedRuntimeEnvironmentIfPresent() === 'demo',
  })
  const db = getDatabase()
  const assets = new AssetService(db)
  const bridge = new PreparedAssetWorkBridgeService(db, { assets })

  const ensured = await bridge.ensureForSourceJob({
    tenantId: job.data.tenant_id,
    assetProcessingJobId: job.data.item_id,
    createdAfter,
  })
  if (!ensured) {
    if (createdAfter) {
      return {
        success: true,
        item_id: job.data.item_id,
        status: 'skipped',
        duration_ms: Date.now() - startedAt,
        asset_id: job.data.asset_id,
        asset_version_id: job.data.asset_version_id,
      }
    }
    return failedResult(job, startedAt, 'Asset processing job was not found.')
  }

  if (ensured.cancelledByUser) {
    return {
      success: true,
      item_id: job.data.item_id,
      status: 'skipped',
      duration_ms: Date.now() - startedAt,
      asset_id: job.data.asset_id,
      asset_version_id: job.data.asset_version_id,
    }
  }

  if (ensured.policyBlocked) {
    await assets.releaseProcessingJobForPolicy({
      tenantId: job.data.tenant_id,
      jobId: job.data.item_id,
      workerId: job.data.worker_id,
      reason: 'blocked_by_policy:no_ai_usage',
    })
    return {
      success: true,
      item_id: job.data.item_id,
      status: 'skipped',
      duration_ms: Date.now() - startedAt,
      asset_id: job.data.asset_id,
      asset_version_id: job.data.asset_version_id,
    }
  }

  const preparedJobId = job.data.prepared_job_id ?? ensured.envelope.id
  const leaseGeneration =
    job.data.prepared_work_lease_generation ??
    job.data.prepared_work_envelope?.leaseGeneration ??
    null
  if (leaseGeneration === null) {
    return failedResult(
      job,
      startedAt,
      'Prepared asset work lease generation is missing; refusing unfenced extraction.'
    )
  }

  const leaseKeeper = createPreparedAssetLeaseKeeper({
    bridge,
    tenantId: job.data.tenant_id,
    assetProcessingJobId: job.data.item_id,
    preparedJobId,
    workerId: job.data.worker_id,
    leaseGeneration,
  })

  try {
    const result = await assets.processClaimedJob({
      jobId: job.data.item_id,
      tenantId: job.data.tenant_id,
      workerId: job.data.worker_id,
      createdAfter,
      assertCanPersist: (executor) =>
        bridge.assertActiveLease({
          tenantId: job.data.tenant_id,
          preparedJobId,
          workerId: job.data.worker_id,
          leaseGeneration,
          executor,
        }),
    })
    const durationMs = Date.now() - startedAt

    if (result.status === 'cancelled') {
      return {
        success: true,
        item_id: job.data.item_id,
        status: 'skipped',
        duration_ms: durationMs,
        asset_id: result.asset_id ?? job.data.asset_id,
        asset_version_id: result.asset_version_id ?? job.data.asset_version_id,
      }
    }

    if (result.status === 'completed') {
      const completed = await bridge.complete({
        tenantId: job.data.tenant_id,
        preparedJobId,
        workerId: job.data.worker_id,
        leaseGeneration,
        metrics: {
          queue_job_id: job.id ?? null,
          source_status: 'completed',
          duration_ms: durationMs,
        },
      })
      if (!completed) {
        return failedResult(
          job,
          startedAt,
          'Prepared asset work lease was lost before completion could be fenced.'
        )
      }

      return {
        success: true,
        item_id: job.data.item_id,
        status: 'completed',
        duration_ms: durationMs,
        asset_id: result.asset_id ?? job.data.asset_id,
        asset_version_id: result.asset_version_id ?? job.data.asset_version_id,
      }
    }

    const sourceState = await bridge.getSourceState({
      tenantId: job.data.tenant_id,
      assetProcessingJobId: job.data.item_id,
    })
    const preparedStatus = await bridge.fail({
      tenantId: job.data.tenant_id,
      preparedJobId,
      workerId: job.data.worker_id,
      leaseGeneration,
      error: {
        code: 'ASSET_EXTRACTION_FAILED',
        source_status: sourceState?.status ?? 'unknown',
        source_error: sourceState?.last_error ?? null,
      },
      retryAt: sourceState?.status === 'failed' ? sourceState.not_before : null,
    })
    if (preparedStatus && waitsForAdmittedMail(sourceState?.last_error)) {
      return {
        success: true,
        item_id: job.data.item_id,
        status: 'skipped',
        duration_ms: durationMs,
        asset_id: result.asset_id ?? job.data.asset_id,
        asset_version_id: result.asset_version_id ?? job.data.asset_version_id,
      }
    }
    return failedResult(
      job,
      startedAt,
      preparedStatus
        ? `Asset extraction failed; prepared work transitioned to ${preparedStatus}.`
        : 'Prepared asset work lease was lost before failure could be fenced.',
      result.asset_id,
      result.asset_version_id
    )
  } catch (error) {
    const sourceState = await bridge.getSourceState({
      tenantId: job.data.tenant_id,
      assetProcessingJobId: job.data.item_id,
    })
    await bridge.fail({
      tenantId: job.data.tenant_id,
      preparedJobId,
      workerId: job.data.worker_id,
      leaseGeneration,
      error: {
        code: 'ASSET_EXTRACTION_EXECUTOR_ERROR',
        message: error instanceof Error ? error.message : String(error),
        source_status: sourceState?.status ?? 'unknown',
        source_error: sourceState?.last_error ?? null,
      },
      retryAt: sourceState?.status === 'failed' ? sourceState.not_before : null,
    })
    return failedResult(job, startedAt, error instanceof Error ? error.message : String(error))
  } finally {
    await leaseKeeper.stop()
  }
}

/** The text is stored. Only the image model waits for the verdict of the mail. */
function waitsForAdmittedMail(error: unknown): boolean {
  const reason = error && typeof error === 'object' && 'reason' in error ? error.reason : null
  return typeof reason === 'string' && reason.startsWith(`${MAIL_NOT_ADMITTED}:`)
}

function failedResult(
  job: Job<AssetExtractJobData>,
  startedAt: number,
  error: string,
  assetId = job.data.asset_id,
  assetVersionId = job.data.asset_version_id
): AssetExtractExecutorResult {
  return {
    success: false,
    item_id: job.data.item_id,
    status: 'failed',
    duration_ms: Date.now() - startedAt,
    asset_id: assetId,
    asset_version_id: assetVersionId,
    error,
  }
}

function createPreparedAssetLeaseKeeper(input: {
  bridge: PreparedAssetWorkBridgeService
  tenantId: string
  assetProcessingJobId: string
  preparedJobId: string
  workerId: string
  leaseGeneration: number
}) {
  const config = createHeartbeatConfig(process.env as any)
  const intervalMs = Math.min(Math.max(config.leaseSeconds * 500, 10_000), 30_000)
  let stopped = false
  let renewal: Promise<void> | null = null

  const extend = () => {
    if (stopped || renewal) return
    renewal = input.bridge
      .extendLease({
        tenantId: input.tenantId,
        assetProcessingJobId: input.assetProcessingJobId,
        preparedJobId: input.preparedJobId,
        workerId: input.workerId,
        leaseGeneration: input.leaseGeneration,
        leaseSeconds: config.leaseSeconds,
      })
      .then((leaseUntil) => {
        if (!leaseUntil) {
          console.warn(
            `Prepared work lease could not be extended for asset extraction job ${input.assetProcessingJobId}`
          )
        }
      })
      .catch((error) => {
        console.warn(
          `Prepared work lease extension failed for asset extraction job ${input.assetProcessingJobId}: ${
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
