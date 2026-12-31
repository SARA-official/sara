import { assetService } from './AssetService'
import type { AssetProcessingJobType } from '../config/database'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import {
  applyWorkerRuntimeEffectiveEnv,
  platformRuntimeSettingsService,
} from './PlatformRuntimeSettingsService'
import {
  DEMO_ASSET_PROCESSING_TENANT_ID,
  DEV_PREVIEW_DAM_PROCESSING_CUTOFF_UTC,
  isDevPreviewDamRunnerOptIn,
  resolveAssetProcessingTenantScope,
} from '../config/env-loader'
import {
  getCapturedRootManagedRuntimeIdentity,
  getCapturedRuntimeEnvironment,
} from '../config/runtimeEnvironment'
import { assertDemoProcessingCutoff } from '../workers/processingCutoff'

const HEARTBEAT_OWNED_JOB_TYPES: AssetProcessingJobType[] = ['text_extract', 'ocr']
const THUMBNAIL_BACKFILL_IDLE_INTERVAL_MS = 6 * 60 * 60 * 1_000
const DEV_PREVIEW_DAM_BATCH_SIZE = 1
const DEV_PREVIEW_DAM_INTERVAL_MS = 60_000
const RENDERED_BACKGROUND_PROCESSING_CUTOFF =
  process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC?.trim()

function asPositiveInt(value: string | undefined, fallback: number): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.floor(n)
}

export class DamJobRunnerService {
  private timer: NodeJS.Timeout | null = null
  private running = false
  private activeCycle: Promise<void> | undefined
  private thumbnailBackfillNotBefore = 0

  private async runCycle(
    batchSize: number,
    tenantIds: string[] | null,
    createdAfter?: Date,
    includeJobTypes?: AssetProcessingJobType[]
  ): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      const { queued, result } = await this.runAsPlatformWorker(async () => {
        let queued: number | null = null
        if (
          getCapturedRuntimeEnvironment() === 'demo' &&
          tenantIds?.length === 1 &&
          tenantIds[0] === DEMO_ASSET_PROCESSING_TENANT_ID &&
          createdAfter &&
          Date.now() >= this.thumbnailBackfillNotBefore
        ) {
          this.thumbnailBackfillNotBefore = 0
          try {
            queued = await assetService.enqueueMissingImageThumbnailJobs({
              tenantId: DEMO_ASSET_PROCESSING_TENANT_ID,
              sourceCutoff: createdAfter,
              maxActive: batchSize,
            })
            if (queued === 0) {
              this.thumbnailBackfillNotBefore = Date.now() + THUMBNAIL_BACKFILL_IDLE_INTERVAL_MS
            }
          } catch (error) {
            console.error(
              '[DAM Worker] thumbnail backfill error:',
              error instanceof Error ? error.message : error
            )
          }
        }
        const result = await assetService.processPendingJobs(
          `dam-worker-${process.pid}`,
          batchSize,
          {
            excludeJobTypes: HEARTBEAT_OWNED_JOB_TYPES,
            ...(includeJobTypes ? { includeJobTypes } : {}),
            tenantIds,
            tenantScopeRequired: tenantIds !== null,
            createdAfter,
          }
        )
        return { queued: queued ?? 0, result }
      })
      if (queued > 0 || result.processed > 0 || result.failed > 0) {
        console.log(
          `[DAM Worker] cycle queued_thumbnails=${queued} processed=${result.processed} failed=${result.failed} batch=${batchSize}`
        )
      }
    } catch (error: any) {
      console.error('[DAM Worker] cycle error:', error?.message || error)
    } finally {
      this.running = false
    }
  }

  private runAsPlatformWorker<T>(fn: () => Promise<T>): Promise<T> {
    return runWithDatabaseTenantContext(
      {
        tenantId: null,
        userId: null,
        tenantRole: 'platform_worker',
        isPlatformAdmin: true,
      },
      fn
    )
  }

  async start(): Promise<void> {
    if (this.timer) return

    const renderedTenantIds = process.env.SARA_ASSET_PROCESSING_TENANT_IDS
    const renderedTenantScopeRequired = process.env.SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED
    const renderedCutoff = process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC?.trim()
    let devPreviewDamOptIn = false
    try {
      const rootIdentity = getCapturedRootManagedRuntimeIdentity()
      devPreviewDamOptIn = isDevPreviewDamRunnerOptIn({
        runtimeEnvironment: rootIdentity.runtimeEnvironment,
        processName: rootIdentity.processName,
        apiOnly: process.env.SARA_CORE_API_ONLY,
        enabled: process.env.SARA_DAM_DEV_PREVIEW_OPT_IN_ENABLED,
        tenantIds: renderedTenantIds,
        tenantScopeRequired: renderedTenantScopeRequired,
        cutoff: renderedCutoff,
      })
    } catch {
      // A missing root identity may never grant the process-local exception.
    }

    let runtimeSettings
    try {
      const runtimeSettingsState = await this.runAsPlatformWorker(() =>
        platformRuntimeSettingsService.getWorkerRuntimeSettings()
      )
      const runtimeEnvironment = getCapturedRuntimeEnvironment()
      const effectiveCutoff = (
        runtimeSettingsState.effective_env as Readonly<Record<string, string | undefined>>
      )['SARA_BACKGROUND_PROCESSING_CUTOFF_UTC']
      assertDemoProcessingCutoff({
        runtimeEnvironment,
        renderedCutoff: RENDERED_BACKGROUND_PROCESSING_CUTOFF,
        effectiveCutoff,
      })
      if (
        devPreviewDamOptIn &&
        effectiveCutoff !== undefined &&
        effectiveCutoff !== renderedCutoff
      ) {
        throw new Error(
          'Dev-preview DAM worker_runtime cutoff differs from the root-managed cutoff.'
        )
      }
      applyWorkerRuntimeEffectiveEnv(runtimeSettingsState)
      runtimeSettings = runtimeSettingsState.effective_settings
    } catch (error) {
      console.error(
        '[DAM Worker] Disabled because platform runtime settings could not be resolved:',
        error instanceof Error ? error.message : String(error)
      )
      return
    }

    const enabled = runtimeSettings.DAM_JOB_RUNNER_ENABLED
    if (!enabled && !devPreviewDamOptIn) {
      console.log('[DAM Worker] Disabled by DAM_JOB_RUNNER_ENABLED')
      return
    }

    const intervalMs = devPreviewDamOptIn
      ? DEV_PREVIEW_DAM_INTERVAL_MS
      : asPositiveInt(String(runtimeSettings.DAM_JOB_RUNNER_INTERVAL_MS), 30_000)
    const batchSize = devPreviewDamOptIn
      ? DEV_PREVIEW_DAM_BATCH_SIZE
      : asPositiveInt(String(runtimeSettings.DAM_JOB_RUNNER_BATCH_SIZE), 3)
    const tenantIds = devPreviewDamOptIn
      ? [DEMO_ASSET_PROCESSING_TENANT_ID]
      : resolveAssetProcessingTenantScope({
          runtimeEnvironment: getCapturedRuntimeEnvironment(),
          tenantIds: process.env.SARA_ASSET_PROCESSING_TENANT_IDS,
          tenantScopeRequired: process.env.SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED,
        })
    const cutoffRaw = devPreviewDamOptIn
      ? DEV_PREVIEW_DAM_PROCESSING_CUTOFF_UTC
      : process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC?.trim()
    const createdAfter = cutoffRaw ? new Date(cutoffRaw) : undefined
    const includeJobTypes: AssetProcessingJobType[] | undefined = devPreviewDamOptIn
      ? ['attachment_ingest']
      : undefined

    const run = () => {
      if (this.timer && !this.running) {
        this.activeCycle = this.runCycle(batchSize, tenantIds, createdAfter, includeJobTypes)
      }
    }
    this.timer = setInterval(run, intervalMs)

    // The same running guard covers startup and interval cycles, so they cannot overlap.
    run()

    console.log(
      `[DAM Worker] Started interval=${intervalMs}ms batch=${batchSize} ` +
        `tenant_scope=${tenantIds?.join(',') ?? 'unscoped'} cutoff=${cutoffRaw ?? 'unset'} ` +
        `dev_preview_opt_in=${devPreviewDamOptIn}`
    )
  }

  /** Stop scheduling and let the current cycle finish without cancelling any asset job. */
  async drain(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.activeCycle
  }

  async stop(): Promise<void> {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = null
    console.log('[DAM Worker] Stopped')
  }
}

export const damJobRunnerService = new DamJobRunnerService()
