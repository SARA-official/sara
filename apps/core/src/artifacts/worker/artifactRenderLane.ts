/**
 * PPW-402 artifact render lane — heartbeat discover/claim/dispatch for
 * `artifact_render_operation`, a 1:1 pattern copy of `heartbeat/lanes/assetExtractLane.ts`.
 *
 * The lane only discovers, fence-claims and queues exact operation ids; all rendering lives in
 * `artifactRenderExecutor.ts`. Two fail-closed gates stack: the standard heartbeat lane gate
 * (HEARTBEAT_ENABLED_LANES admission via `isHeartbeatLaneEnabled`) and the dedicated
 * `SARA_ARTIFACT_RENDER_LANE_ENABLED` flag (default off — the registry stays unwired until Main
 * lands `artifacts/render/index.ts`, and a premature lane would only turn real artifact work into
 * RENDERER_MISSING failures).
 *
 * The dispatched BullMQ jobId carries the post-claim FENCE through `heartbeatLeaseJobId`: the
 * render claim token is the fence CAS, not a lease generation (DDL V20260928180320:83-88 reserves
 * the lease trio for the completion notice), and the fence advances on every claim exactly like
 * `prepared_work_lease_generation` does in the asset lane (assetExtractLane.ts:134-139) — a job
 * for an older claim can physically never be enqueued twice.
 */
import { heartbeatJobOptions, heartbeatLeaseJobId } from '../../heartbeat/jobOptions'
import type {
  LaneClaimResult,
  LaneDispatchResult,
  LaneDiscoveryResult,
  LaneItem,
  LaneModule,
  LaneModuleOptions,
} from '../../heartbeat/lanes/types'
import { env } from '../../config/env'
import {
  claimArtifactRenderOperation,
  discoverArtifactRenderOperations,
  expireStaleArtifactRenderClaims,
  fenceNumber,
  processDueArtifactRenderNotices,
  type DiscoveredArtifactRenderOperation,
} from './renderPersistence'
import type { ArtifactRenderJobData } from './types'

/** Heartbeat batch size for the render lane (tick registration reads it from here). */
export const ARTIFACT_RENDER_DEFAULT_BATCH_SIZE = 5

export interface ArtifactRenderItem extends LaneItem {
  /** operation row id */
  id: string
  tenant_id: string
  owner_user_id: string
  fence: number
  artifact_id: string
  revision_id: string
}

function toRenderItem(row: DiscoveredArtifactRenderOperation): ArtifactRenderItem {
  return {
    tenant_id: row.tenant_id,
    id: row.id,
    owner_user_id: row.owner_user_id,
    fence: fenceNumber(row.fence),
    artifact_id: row.artifact_id,
    revision_id: row.revision_id,
  }
}

export class ArtifactRenderLane implements LaneModule {
  readonly lane = 'artifact.render' as const

  async discover(options: LaneModuleOptions): Promise<LaneDiscoveryResult> {
    if (!env.SARA_ARTIFACT_RENDER_LANE_ENABLED) {
      return { items: [], has_more: false }
    }
    const now = new Date()

    // Housekeeping first, the assetExtractLane way (assetExtractLane.ts:38-43): due completion
    // notices drain (DB-only predicates, no external I/O), and running rows whose watchdog
    // window elapsed with a spent attempt budget get failed so they leave the queue index.
    await processDueArtifactRenderNotices(options.db, {
      now,
      leaseOwner: options.worker_id,
      limit: options.batch_size,
      leaseDurationMs: options.lease_duration_seconds * 1_000,
      processingCutoff: env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC,
    })
    await expireStaleArtifactRenderClaims(options.db, {
      now,
      limit: options.batch_size,
      processingCutoff: env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC,
    })

    // "Audio → Präsentation" jobs ride this lane and its queue (see
    // `services/audio-presentation/audioPresentationRuntime.ts`): stalled jobs are failed, due
    // jobs are claimed and queued. Its failure must never stop render discovery.
    try {
      const { sweepAudioPresentationJobs } =
        await import('../../services/audio-presentation/audioPresentationRuntime')
      await sweepAudioPresentationJobs()
    } catch (error) {
      console.warn('[artifact.render] audio presentation sweep failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    }

    const discoveryLimit = Math.min(Math.max(options.batch_size * 4, options.batch_size + 1), 100)
    const rows = await discoverArtifactRenderOperations(options.db, {
      now,
      limit: discoveryLimit,
      processingCutoff: env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC,
    })
    return {
      items: rows.slice(0, options.batch_size).map(toRenderItem),
      has_more: rows.length > options.batch_size,
    }
  }

  /**
   * Fence CAS claim: `queued -> running` (or stale-`running` reclaim) advances attempt, fence and
   * the watchdog window. Every losing racer sees `claimed: false` with the conflict reason — the
   * lane-side analogue of the prepared-work claim refusal (assetExtractLane.ts:86-106).
   */
  async claim(item: LaneItem, options: LaneModuleOptions): Promise<LaneClaimResult> {
    const render = item as ArtifactRenderItem
    try {
      const claimed = await claimArtifactRenderOperation(options.db, {
        tenantId: render.tenant_id,
        operationId: render.id,
        now: new Date(),
        leaseWindowMs: env.SARA_ARTIFACT_RENDER_CLAIM_WINDOW_SECONDS * 1_000,
        processingCutoff: env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC,
      })
      render.fence = fenceNumber(claimed.fence)
      return {
        claimed: true,
        item: render,
        lease_until: claimed.next_attempt_at,
      }
    } catch (error) {
      return {
        claimed: false,
        item: render,
        reason: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async dispatch(items: LaneItem[], options: LaneModuleOptions): Promise<LaneDispatchResult> {
    const errors: Array<{ item_id: string; error: string }> = []
    let dispatched = 0

    for (const item of items as ArtifactRenderItem[]) {
      try {
        const jobData: ArtifactRenderJobData = {
          tenant_id: item.tenant_id,
          lane: this.lane,
          item_id: item.id,
          item_type: 'artifact_render_operation',
          worker_id: options.worker_id,
          user_id: item.owner_user_id,
          claimed_at: new Date().toISOString(),
          lease_until: new Date(
            Date.now() + env.SARA_ARTIFACT_RENDER_CLAIM_WINDOW_SECONDS * 1_000
          ).toISOString(),
          operation_fence: item.fence,
          artifact_id: item.artifact_id,
          revision_id: item.revision_id,
        }
        await options.queue.add(
          `${this.lane}:${item.id}`,
          jobData,
          heartbeatJobOptions({
            jobId: heartbeatLeaseJobId({
              lane: this.lane,
              itemId: item.id,
              // The post-claim fence is the render claim token (see header); always >= 2.
              leaseGeneration: item.fence,
            }),
          })
        )
        dispatched += 1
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

let artifactRenderLaneInstance: ArtifactRenderLane | null = null

export function getArtifactRenderLane(): ArtifactRenderLane {
  if (!artifactRenderLaneInstance) {
    artifactRenderLaneInstance = new ArtifactRenderLane()
  }
  return artifactRenderLaneInstance
}
