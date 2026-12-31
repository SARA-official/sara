/**
 * DAM asset text extraction lane.
 *
 * Dispatches native text extraction and OCR jobs from asset_processing_jobs.
 * The executor owns actual file reads and OCR; this lane only discovers,
 * claims, and queues exact job ids.
 */

import { createHeartbeatConfig } from '../config'
import { heartbeatJobOptions, heartbeatLeaseJobId } from '../jobOptions'
import { AssetService } from '../../services/AssetService'
import { isChatUploadJob, readingQueueOrder } from '../../services/assetReadingPriority'
import { PreparedAssetWorkBridgeService } from '../../services/prepared-work/PreparedAssetWorkBridgeService'
import { ChatUploadService } from '../../services/ChatUploadService'
import { resolveAssetProcessingTenantScope } from '../../config/env-loader'
import {
  getCapturedRuntimeEnvironmentIfPresent,
  type RuntimeEnvironment,
} from '../../config/runtimeEnvironment'
import { resolveBackgroundProcessingCutoff } from '../../workers/processingCutoff'
import type {
  AssetExtractItem,
  LaneClaimResult,
  LaneDiscoveryResult,
  LaneDispatchResult,
  LaneExecutorJobData,
  LaneItem,
  LaneModule,
  LaneModuleOptions,
} from './types'

export class AssetExtractLane implements LaneModule {
  readonly lane = 'asset.extract' as const

  async discover(options: LaneModuleOptions): Promise<LaneDiscoveryResult> {
    const config = createHeartbeatConfig(process.env as any)
    if (!config.assetExtractEnabled) {
      return { items: [], has_more: false }
    }

    const tenantScope = getAssetExtractTenantScope()
    const createdAfter = getAssetExtractSourceCutoff({
      runtimeEnvironment: getCapturedRuntimeEnvironmentIfPresent(),
      cutoff: process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC,
    })

    const discoveryLimit = Math.min(Math.max(options.batch_size * 4, options.batch_size + 1), 100)
    const assets = new AssetService(options.db)
    await new ChatUploadService(options.db).expireAbandonedDrafts({ tenantIds: tenantScope })
    const bridge = new PreparedAssetWorkBridgeService(options.db, { assets })
    await bridge.reconcilePolicyBlockedJobs({
      tenantIds: tenantScope,
      limit: discoveryLimit,
      createdAfter,
    })
    const rows = await assets.discoverPendingTextExtractionJobs(discoveryLimit, {
      tenantIds: tenantScope,
      createdAfter,
    })
    const selectedRows: typeof rows = []
    let selectedOcrCount = 0

    for (const row of rows) {
      // The share of OCR protects the other files. A chat upload does not wait for the next round because of it.
      if (row.job_type === 'ocr' && !isChatUploadJob(row.priority)) {
        if (selectedOcrCount >= config.assetExtractOcrBatchSize) continue
        selectedOcrCount++
      }
      selectedRows.push(row)
      if (selectedRows.length >= options.batch_size + 1) break
    }

    const items: AssetExtractItem[] = []
    for (const row of selectedRows) {
      const ensured = await bridge.ensureForSourceJob({
        tenantId: row.tenant_id,
        assetProcessingJobId: row.id,
        createdAfter,
      })
      if (!ensured || ensured.policyBlocked) continue

      items.push({
        tenant_id: row.tenant_id,
        id: row.id,
        lane: this.lane,
        asset_id: row.asset_id,
        asset_version_id: row.asset_version_id,
        job_id: row.id,
        job_type: row.job_type,
        priority: row.priority,
        prepared_job_id: ensured.envelope.id,
        prepared_work_envelope: ensured.envelope,
      })
    }

    return {
      items: items.slice(0, options.batch_size),
      has_more: items.length > options.batch_size,
    }
  }

  async claim(item: AssetExtractItem, options: LaneModuleOptions): Promise<LaneClaimResult> {
    const bridge = new PreparedAssetWorkBridgeService(options.db)
    const claim = await bridge.claim({
      tenantId: item.tenant_id,
      assetProcessingJobId: item.job_id,
      workerId: options.worker_id,
      leaseSeconds: options.lease_duration_seconds,
      createdAfter: getAssetExtractSourceCutoff({
        runtimeEnvironment: getCapturedRuntimeEnvironmentIfPresent(),
        cutoff: process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC,
      }),
    })

    if (claim.claimed) {
      item.prepared_job_id = claim.preparedJobId
      item.prepared_work_envelope = claim.envelope
      item.prepared_work_lease_generation = claim.envelope?.leaseGeneration ?? null
    }

    return {
      claimed: claim.claimed,
      item,
      lease_until: claim.leaseUntil ?? undefined,
    }
  }

  async dispatch(items: LaneItem[], options: LaneModuleOptions): Promise<LaneDispatchResult> {
    const errors: Array<{ item_id: string; error: string }> = []
    let dispatched = 0

    for (const item of items as AssetExtractItem[]) {
      try {
        const jobData: LaneExecutorJobData = {
          tenant_id: item.tenant_id,
          lane: this.lane,
          item_id: item.job_id,
          item_type: 'asset_processing_job',
          worker_id: options.worker_id,
          claimed_at: new Date().toISOString(),
          lease_until: new Date(Date.now() + options.lease_duration_seconds * 1000).toISOString(),
          asset_id: item.asset_id,
          asset_version_id: item.asset_version_id,
          asset_job_type: item.job_type,
          prepared_job_id: item.prepared_job_id,
          prepared_work_envelope: item.prepared_work_envelope ?? null,
          prepared_work_lease_generation: item.prepared_work_lease_generation ?? null,
        }

        await options.queue.add(
          `${this.lane}:${item.job_id}`,
          jobData,
          heartbeatJobOptions({
            ...readingQueueOrder(item.priority),
            jobId: heartbeatLeaseJobId({
              lane: this.lane,
              itemId: item.job_id,
              leaseGeneration: item.prepared_work_lease_generation,
            }),
          })
        )
        dispatched++
      } catch (error) {
        errors.push({
          item_id: item.id,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    return {
      lane: this.lane,
      discovered: items.length,
      claimed: items.length,
      dispatched,
      errors,
    }
  }
}

export function getAssetExtractTenantScope(): string[] | null {
  const runtimeEnvironment = getCapturedRuntimeEnvironmentIfPresent()
  if (!runtimeEnvironment) return null
  return resolveAssetProcessingTenantScope({
    runtimeEnvironment,
    tenantIds: process.env.SARA_ASSET_PROCESSING_TENANT_IDS,
    tenantScopeRequired: process.env.SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED,
  })
}

export function getAssetExtractSourceCutoff(input: {
  runtimeEnvironment?: RuntimeEnvironment
  cutoff?: string
}): Date | undefined {
  return resolveBackgroundProcessingCutoff({
    cutoff: input.cutoff,
    required: input.runtimeEnvironment === 'demo',
  })
}

let assetExtractLaneInstance: AssetExtractLane | null = null

export function getAssetExtractLane(): AssetExtractLane {
  if (!assetExtractLaneInstance) {
    assetExtractLaneInstance = new AssetExtractLane()
  }
  return assetExtractLaneInstance
}
