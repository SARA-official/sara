import type { Kysely } from 'kysely'

import type { Database } from '../config/database'
import { getDatabase } from '../config/database'
import {
  AssetService,
  type InternalToolBrokerCleanupBatch,
  type InternalToolBrokerCleanupResult,
} from '../services/AssetService'
import { UploadResourceLifecycleService } from '../services/UploadResourceLifecycleService'
import {
  runWithDatabaseTenantContext,
  type DatabaseTenantContext,
} from '../services/DatabaseTenantContext'

export const TOOL_BROKER_RETENTION_MAX_TENANTS_PER_TICK = 10
export const TOOL_BROKER_RETENTION_MAX_VERSIONS_PER_TENANT = 25
export const TOOL_BROKER_RETENTION_TENANT_PROBE_LIMIT = 25
export const TOOL_BROKER_RETENTION_AGED_TOMBSTONE_MS = 7 * 24 * 60 * 60 * 1_000

interface ToolBrokerResultRetentionAssetPort {
  findInternalToolBrokerResultCleanupBatchForTenant(input: {
    tenantId: string
    now?: Date
    limit?: number
  }): Promise<InternalToolBrokerCleanupBatch | null>
  countAgedInternalToolBrokerLateCleanupTombstonesForTenant(input: {
    tenantId: string
    olderThan: Date
  }): Promise<number>
  cleanupInternalToolBrokerResults(input: {
    tenantId: string
    now?: Date
    limit?: number
  }): Promise<InternalToolBrokerCleanupResult>
}

interface ToolBrokerResultRetentionUploadPort {
  listUploadReservationTenantPage(input: {
    afterTenantId?: string | null
    limit?: number
  }): Promise<{ tenantIds: string[]; nextAfterTenantId: string | null }>
  findStaleToolBrokerBackingForTenant(input: {
    tenantId: string
    now?: Date
  }): Promise<{ tenantId: string; oldestPendingAt: Date } | null>
  expireStalePendingUploads(input: {
    tenantIds?: string[] | null
    limit?: number
    now?: Date
    resourceClass?: 'tool_broker_result_backing'
  }): Promise<{ expired: number; reclaimed: number; failed: number }>
}

type TenantContextRunner = <T>(context: DatabaseTenantContext, fn: () => T) => T

export interface ToolBrokerResultRetentionSweepResult {
  status: 'success' | 'partial_failure' | 'failure'
  candidateTenantCount: number
  processedTenantCount: number
  inspectedVersionCount: number
  removedVersionCount: number
  failedVersionCount: number
  failedTenantCount: number
  tenantLimitReached: boolean
  discoveryLimitReached: boolean
  scanFailed: boolean
  probedTenantCount: number
  agedLateCleanupTombstoneCount: number
  nextTenantCursor: string | null
}

/**
 * Bounded platform discovery followed by strictly tenant-scoped cleanup.
 *
 * Heartbeat is the scheduling owner. This service neither creates a second worker nor exposes a
 * route; it only makes the existing AssetService retention contract run even when no later Broker
 * result is written.
 */
export class ToolBrokerResultRetentionSweepService {
  private readonly assets: ToolBrokerResultRetentionAssetPort
  private readonly uploads: ToolBrokerResultRetentionUploadPort
  private readonly runWithTenantContext: TenantContextRunner
  private readonly now: () => Date

  constructor(
    db: Kysely<Database> = getDatabase(),
    dependencies: {
      assets?: ToolBrokerResultRetentionAssetPort
      uploads?: ToolBrokerResultRetentionUploadPort
      runWithTenantContext?: TenantContextRunner
      now?: () => Date
    } = {}
  ) {
    this.assets = dependencies.assets ?? new AssetService(db)
    this.uploads = dependencies.uploads ?? new UploadResourceLifecycleService(db)
    this.runWithTenantContext = dependencies.runWithTenantContext ?? runWithDatabaseTenantContext
    this.now = dependencies.now ?? (() => new Date())
  }

  private async discoverCandidateTenants(input: {
    observedAt: Date
    afterTenantId: string | null
  }): Promise<{
    batches: InternalToolBrokerCleanupBatch[]
    tenantLimitReached: boolean
    limitReached: boolean
    probedTenantCount: number
    agedLateCleanupTombstoneCount: number
    nextTenantCursor: string | null
  }> {
    const candidates: InternalToolBrokerCleanupBatch[] = []
    const page = await this.uploads.listUploadReservationTenantPage({
      afterTenantId: input.afterTenantId,
      limit: TOOL_BROKER_RETENTION_TENANT_PROBE_LIMIT,
    })
    if (page.tenantIds.length > TOOL_BROKER_RETENTION_TENANT_PROBE_LIMIT) {
      throw new Error('Tool Broker retention tenant discovery exceeded its fixed probe budget')
    }
    let previousTenantId = input.afterTenantId
    let lastProbedTenantId: string | null = null
    let probedTenantCount = 0
    let stoppedBeforePageEnd = false
    let agedLateCleanupTombstoneCount = 0
    for (const [index, tenantId] of page.tenantIds.entries()) {
      if (previousTenantId !== null && tenantId <= previousTenantId) {
        throw new Error('Tool Broker retention tenant discovery returned a non-advancing page')
      }
      previousTenantId = tenantId
      const candidate = await this.runWithTenantContext(
        {
          tenantId,
          userId: null,
          tenantRole: 'worker',
          isPlatformAdmin: false,
        },
        async () => {
          const [assetBatch, staleUpload, agedTombstones] = await Promise.all([
            this.assets.findInternalToolBrokerResultCleanupBatchForTenant({
              tenantId,
              now: input.observedAt,
              limit: TOOL_BROKER_RETENTION_MAX_VERSIONS_PER_TENANT,
            }),
            this.uploads.findStaleToolBrokerBackingForTenant({
              tenantId,
              now: input.observedAt,
            }),
            this.assets.countAgedInternalToolBrokerLateCleanupTombstonesForTenant({
              tenantId,
              olderThan: new Date(
                input.observedAt.getTime() - TOOL_BROKER_RETENTION_AGED_TOMBSTONE_MS
              ),
            }),
          ])
          return {
            batch:
              assetBatch || staleUpload
                ? { tenantId, candidateCount: assetBatch?.candidateCount ?? 0 }
                : null,
            agedTombstones,
          }
        }
      )
      probedTenantCount += 1
      lastProbedTenantId = tenantId
      agedLateCleanupTombstoneCount += candidate.agedTombstones
      if (candidate.batch) {
        candidates.push(candidate.batch)
        if (candidates.length >= TOOL_BROKER_RETENTION_MAX_TENANTS_PER_TICK) {
          stoppedBeforePageEnd = index < page.tenantIds.length - 1
          break
        }
      }
    }
    if (
      !stoppedBeforePageEnd &&
      page.nextAfterTenantId !== null &&
      page.nextAfterTenantId !== page.tenantIds.at(-1)
    ) {
      throw new Error('Tool Broker retention tenant discovery returned a malformed page cursor')
    }
    const nextTenantCursor = stoppedBeforePageEnd ? lastProbedTenantId : page.nextAfterTenantId
    return {
      batches: candidates,
      tenantLimitReached:
        candidates.length >= TOOL_BROKER_RETENTION_MAX_TENANTS_PER_TICK &&
        (stoppedBeforePageEnd || page.nextAfterTenantId !== null),
      limitReached: nextTenantCursor !== null,
      probedTenantCount,
      agedLateCleanupTombstoneCount,
      nextTenantCursor,
    }
  }

  async runOnce(
    input: { afterTenantId?: string | null } = {}
  ): Promise<ToolBrokerResultRetentionSweepResult> {
    const observedAt = this.now()
    let discovered: Awaited<
      ReturnType<ToolBrokerResultRetentionSweepService['discoverCandidateTenants']>
    >
    try {
      discovered = await this.runWithTenantContext(
        {
          tenantId: null,
          userId: null,
          tenantRole: 'platform_worker',
          isPlatformAdmin: true,
        },
        () =>
          this.discoverCandidateTenants({
            observedAt,
            afterTenantId: input.afterTenantId ?? null,
          })
      )
    } catch {
      return {
        status: 'failure',
        candidateTenantCount: 0,
        processedTenantCount: 0,
        inspectedVersionCount: 0,
        removedVersionCount: 0,
        failedVersionCount: 0,
        failedTenantCount: 0,
        tenantLimitReached: false,
        discoveryLimitReached: false,
        scanFailed: true,
        probedTenantCount: 0,
        agedLateCleanupTombstoneCount: 0,
        nextTenantCursor: input.afterTenantId ?? null,
      }
    }

    const batches = discovered.batches
    let processedTenantCount = 0
    let inspectedVersionCount = 0
    let removedVersionCount = 0
    let failedVersionCount = 0
    let failedTenantCount = 0

    for (const batch of batches) {
      let tenantFailed = false
      const hasAssetCandidates = batch.candidateCount > 0
      const pendingLimit = hasAssetCandidates
        ? Math.ceil(TOOL_BROKER_RETENTION_MAX_VERSIONS_PER_TENANT / 2)
        : TOOL_BROKER_RETENTION_MAX_VERSIONS_PER_TENANT
      let remainingTenantBudget = TOOL_BROKER_RETENTION_MAX_VERSIONS_PER_TENANT
      try {
        const pending = await this.runWithTenantContext(
          {
            tenantId: batch.tenantId,
            userId: null,
            tenantRole: 'worker',
            isPlatformAdmin: false,
          },
          () =>
            this.uploads.expireStalePendingUploads({
              tenantIds: [batch.tenantId],
              limit: pendingLimit,
              now: observedAt,
              resourceClass: 'tool_broker_result_backing',
            })
        )
        inspectedVersionCount += pending.expired
        removedVersionCount += pending.reclaimed
        failedVersionCount += pending.failed
        remainingTenantBudget = Math.max(0, remainingTenantBudget - pending.expired)
      } catch {
        tenantFailed = true
        // The pending call may have consumed its full bounded prefix before throwing. Preserve the
        // cross-inventory per-tenant ceiling instead of spending the same budget twice.
        remainingTenantBudget -= pendingLimit
      }
      if (hasAssetCandidates && remainingTenantBudget > 0) {
        try {
          const result = await this.runWithTenantContext(
            {
              tenantId: batch.tenantId,
              userId: null,
              tenantRole: 'worker',
              isPlatformAdmin: false,
            },
            () =>
              this.assets.cleanupInternalToolBrokerResults({
                tenantId: batch.tenantId,
                now: observedAt,
                limit: Math.min(batch.candidateCount, remainingTenantBudget),
              })
          )
          inspectedVersionCount += result.inspected
          removedVersionCount += result.removed
          failedVersionCount += result.failed
        } catch {
          tenantFailed = true
        }
      }
      if (tenantFailed) failedTenantCount += 1
      else processedTenantCount += 1
    }

    const errors = failedVersionCount + failedTenantCount
    return {
      status: errors > 0 ? 'partial_failure' : 'success',
      candidateTenantCount: batches.length,
      processedTenantCount,
      inspectedVersionCount,
      removedVersionCount,
      failedVersionCount,
      failedTenantCount,
      tenantLimitReached: discovered.tenantLimitReached,
      discoveryLimitReached: discovered.limitReached,
      scanFailed: false,
      probedTenantCount: discovered.probedTenantCount,
      agedLateCleanupTombstoneCount: discovered.agedLateCleanupTombstoneCount,
      nextTenantCursor: discovered.nextTenantCursor,
    }
  }
}
