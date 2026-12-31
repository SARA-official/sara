import { describe, expect, it, vi } from 'vitest'

import { ToolBrokerResultRetentionSweepService } from './ToolBrokerResultRetentionSweepService'

function uploadDiscovery(tenantIds: string[]) {
  return {
    listUploadReservationTenantPage: vi.fn(async () => ({
      tenantIds,
      nextAfterTenantId: null,
    })),
    findStaleToolBrokerBackingForTenant: vi.fn(async ({ tenantId }: { tenantId: string }) => ({
      tenantId,
      oldestPendingAt: new Date('2026-09-27T23:00:00.000Z'),
    })),
  }
}

describe('ToolBrokerResultRetentionSweepService', () => {
  it('discovers under platform context and cleans bounded batches under tenant context', async () => {
    const contexts: unknown[] = []
    const assets = {
      countAgedInternalToolBrokerLateCleanupTombstonesForTenant: vi.fn(
        async ({ tenantId }: { tenantId: string }) => (tenantId === 'tenant-a' ? 2 : 3)
      ),
      findInternalToolBrokerResultCleanupBatchForTenant: vi.fn(
        async ({ tenantId }: { tenantId: string }) => ({
          tenantId,
          candidateCount: tenantId === 'tenant-a' ? 40 : 2,
        })
      ),
      cleanupInternalToolBrokerResults: vi.fn(async ({ tenantId }: { tenantId: string }) =>
        tenantId === 'tenant-a'
          ? { inspected: 25, removed: 24, failed: 1 }
          : { inspected: 2, removed: 2, failed: 0 }
      ),
    }
    const uploads = {
      ...uploadDiscovery(['tenant-a', 'tenant-b']),
      expireStalePendingUploads: vi.fn(async () => ({ expired: 0, reclaimed: 0, failed: 0 })),
    }
    const service = new ToolBrokerResultRetentionSweepService({} as any, {
      assets,
      uploads,
      now: () => new Date('2026-09-28T00:00:00.000Z'),
      runWithTenantContext: (context, fn) => {
        contexts.push(context)
        return fn()
      },
    })

    await expect(service.runOnce()).resolves.toEqual({
      status: 'partial_failure',
      candidateTenantCount: 2,
      processedTenantCount: 2,
      inspectedVersionCount: 27,
      removedVersionCount: 26,
      failedVersionCount: 1,
      failedTenantCount: 0,
      tenantLimitReached: false,
      discoveryLimitReached: false,
      scanFailed: false,
      probedTenantCount: 2,
      agedLateCleanupTombstoneCount: 5,
      nextTenantCursor: null,
    })
    expect(contexts).toEqual([
      { tenantId: null, userId: null, tenantRole: 'platform_worker', isPlatformAdmin: true },
      { tenantId: 'tenant-a', userId: null, tenantRole: 'worker', isPlatformAdmin: false },
      { tenantId: 'tenant-b', userId: null, tenantRole: 'worker', isPlatformAdmin: false },
      { tenantId: 'tenant-a', userId: null, tenantRole: 'worker', isPlatformAdmin: false },
      { tenantId: 'tenant-a', userId: null, tenantRole: 'worker', isPlatformAdmin: false },
      { tenantId: 'tenant-b', userId: null, tenantRole: 'worker', isPlatformAdmin: false },
      { tenantId: 'tenant-b', userId: null, tenantRole: 'worker', isPlatformAdmin: false },
    ])
    expect(uploads.expireStalePendingUploads).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        tenantIds: ['tenant-a'],
        limit: 13,
        resourceClass: 'tool_broker_result_backing',
      })
    )
    expect(assets.cleanupInternalToolBrokerResults).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ tenantId: 'tenant-a', limit: 25 })
    )
    expect(
      assets.countAgedInternalToolBrokerLateCleanupTombstonesForTenant
    ).toHaveBeenNthCalledWith(1, {
      tenantId: 'tenant-a',
      olderThan: new Date('2026-09-21T00:00:00.000Z'),
    })
    expect(assets.cleanupInternalToolBrokerResults).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ tenantId: 'tenant-b', limit: 2 })
    )
  })

  it('fails the step when platform discovery fails and isolates tenant failures', async () => {
    const scanFailure = new ToolBrokerResultRetentionSweepService({} as any, {
      assets: {
        countAgedInternalToolBrokerLateCleanupTombstonesForTenant: vi.fn(async () => 0),
        findInternalToolBrokerResultCleanupBatchForTenant: vi.fn(),
        cleanupInternalToolBrokerResults: vi.fn(),
      },
      uploads: {
        ...uploadDiscovery([]),
        listUploadReservationTenantPage: vi.fn(async () => {
          throw new Error('scan failed')
        }),
        expireStalePendingUploads: vi.fn(),
      },
      runWithTenantContext: (_context, fn) => fn(),
    })
    await expect(scanFailure.runOnce()).resolves.toMatchObject({
      status: 'failure',
      scanFailed: true,
    })

    const tenantFailure = new ToolBrokerResultRetentionSweepService({} as any, {
      assets: {
        countAgedInternalToolBrokerLateCleanupTombstonesForTenant: vi.fn(async () => 0),
        findInternalToolBrokerResultCleanupBatchForTenant: vi.fn(
          async ({ tenantId }: { tenantId: string }) => ({ tenantId, candidateCount: 1 })
        ),
        cleanupInternalToolBrokerResults: vi
          .fn()
          .mockRejectedValueOnce(new Error('tenant failed'))
          .mockResolvedValueOnce({ inspected: 1, removed: 1, failed: 0 }),
      },
      uploads: {
        ...uploadDiscovery(['tenant-a', 'tenant-b']),
        expireStalePendingUploads: vi.fn(async () => ({ expired: 0, reclaimed: 0, failed: 0 })),
      },
      runWithTenantContext: (_context, fn) => fn(),
    })
    await expect(tenantFailure.runOnce()).resolves.toMatchObject({
      status: 'partial_failure',
      processedTenantCount: 1,
      failedTenantCount: 1,
      removedVersionCount: 1,
    })
  })

  it('retries a stale Broker pending upload without waiting for another write', async () => {
    const uploads = {
      ...uploadDiscovery(['tenant-a']),
      expireStalePendingUploads: vi
        .fn()
        .mockResolvedValueOnce({ expired: 1, reclaimed: 0, failed: 1 })
        .mockResolvedValueOnce({ expired: 1, reclaimed: 1, failed: 0 }),
    }
    const assets = {
      countAgedInternalToolBrokerLateCleanupTombstonesForTenant: vi.fn(async () => 0),
      findInternalToolBrokerResultCleanupBatchForTenant: vi.fn(async () => null),
      cleanupInternalToolBrokerResults: vi.fn(),
    }
    const service = new ToolBrokerResultRetentionSweepService({} as any, {
      assets,
      uploads,
      runWithTenantContext: (_context, fn) => fn(),
    })

    await expect(service.runOnce()).resolves.toMatchObject({
      status: 'partial_failure',
      candidateTenantCount: 1,
      inspectedVersionCount: 1,
      removedVersionCount: 0,
      failedVersionCount: 1,
    })
    await expect(service.runOnce()).resolves.toMatchObject({
      status: 'success',
      candidateTenantCount: 1,
      inspectedVersionCount: 1,
      removedVersionCount: 1,
      failedVersionCount: 0,
    })
    expect(uploads.expireStalePendingUploads).toHaveBeenCalledTimes(2)
    expect(assets.cleanupInternalToolBrokerResults).not.toHaveBeenCalled()
  })

  it('shares the 25-version tenant budget and stops without skipping dense candidates', async () => {
    const tenantIds = Array.from(
      { length: 12 },
      (_, index) => `tenant-${String(index).padStart(2, '0')}`
    )
    const assets = {
      countAgedInternalToolBrokerLateCleanupTombstonesForTenant: vi.fn(async () => 0),
      findInternalToolBrokerResultCleanupBatchForTenant: vi.fn(
        async ({ tenantId }: { tenantId: string }) => ({ tenantId, candidateCount: 40 })
      ),
      cleanupInternalToolBrokerResults: vi.fn(
        async ({ limit }: { tenantId: string; limit?: number }) => ({
          inspected: limit ?? 0,
          removed: limit ?? 0,
          failed: 0,
        })
      ),
    }
    const uploads = {
      ...uploadDiscovery(tenantIds),
      findStaleToolBrokerBackingForTenant: vi.fn(async () => null),
      expireStalePendingUploads: vi.fn(async ({ tenantIds }: { tenantIds: string[] }) =>
        tenantIds[0] === 'tenant-00'
          ? { expired: 13, reclaimed: 13, failed: 0 }
          : { expired: 0, reclaimed: 0, failed: 0 }
      ),
    }
    const service = new ToolBrokerResultRetentionSweepService({} as any, {
      assets,
      uploads,
      runWithTenantContext: (_context, fn) => fn(),
    })

    await expect(service.runOnce()).resolves.toMatchObject({
      status: 'success',
      candidateTenantCount: 10,
      processedTenantCount: 10,
      tenantLimitReached: true,
      discoveryLimitReached: true,
      probedTenantCount: 10,
      nextTenantCursor: 'tenant-09',
    })
    expect(uploads.expireStalePendingUploads).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ tenantIds: ['tenant-00'], limit: 13 })
    )
    expect(assets.cleanupInternalToolBrokerResults).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant-00', limit: 12 })
    )
    expect(assets.findInternalToolBrokerResultCleanupBatchForTenant).toHaveBeenCalledTimes(10)
  })

  it('bounds one tick to 25 shared tenant probes when no inventory has candidates', async () => {
    const tenantIds = Array.from(
      { length: 50 },
      (_, index) => `tenant-${String(index).padStart(4, '0')}`
    )
    const listUploadReservationTenantPage = vi.fn(
      async ({ afterTenantId, limit = 25 }: { afterTenantId?: string | null; limit?: number }) => {
        const rows = tenantIds
          .filter((tenantId) => !afterTenantId || tenantId > afterTenantId)
          .slice(0, limit + 1)
        const page = rows.slice(0, limit)
        return {
          tenantIds: page,
          nextAfterTenantId: rows.length > limit ? (page.at(-1) ?? null) : null,
        }
      }
    )
    const uploads = {
      listUploadReservationTenantPage,
      findStaleToolBrokerBackingForTenant: vi.fn(async () => null),
      expireStalePendingUploads: vi.fn(async () => ({ expired: 0, reclaimed: 0, failed: 0 })),
    }
    const assets = {
      countAgedInternalToolBrokerLateCleanupTombstonesForTenant: vi.fn(async () => 0),
      findInternalToolBrokerResultCleanupBatchForTenant: vi.fn(async () => null),
      cleanupInternalToolBrokerResults: vi.fn(),
    }
    const service = new ToolBrokerResultRetentionSweepService({} as any, {
      assets,
      uploads,
      runWithTenantContext: (_context, fn) => fn(),
    })

    await expect(service.runOnce({ afterTenantId: null })).resolves.toMatchObject({
      status: 'success',
      candidateTenantCount: 0,
      processedTenantCount: 0,
      tenantLimitReached: false,
      discoveryLimitReached: true,
      probedTenantCount: 25,
      nextTenantCursor: 'tenant-0024',
    })
    expect(listUploadReservationTenantPage).toHaveBeenCalledTimes(1)
    expect(assets.findInternalToolBrokerResultCleanupBatchForTenant).toHaveBeenCalledTimes(25)
    expect(uploads.findStaleToolBrokerBackingForTenant).toHaveBeenCalledTimes(25)
    expect(uploads.expireStalePendingUploads).not.toHaveBeenCalled()
  })

  it('visits 600 mixed-source tenants fairly across restart-like ticks at at most 25 probes each', async () => {
    const tenantIds = Array.from(
      { length: 600 },
      (_, index) => `tenant-${String(index).padStart(4, '0')}`
    )
    const expiredAssetTenants = new Set(tenantIds.filter((_, index) => index % 12 === 0))
    const orphanAssetTenants = new Set(tenantIds.filter((_, index) => index % 12 === 3))
    const lateMarkerAssetTenants = new Set(tenantIds.filter((_, index) => index % 12 === 6))
    const staleUploadTenants = new Set(tenantIds.filter((_, index) => index % 12 === 9))
    const assetProbeTenantIds: string[] = []
    const uploadProbeTenantIds: string[] = []
    const cleanedAssetTenantIds: string[] = []
    const expiredUploadTenantIds: string[] = []
    const uploads = {
      listUploadReservationTenantPage: vi.fn(
        async ({
          afterTenantId,
          limit = 25,
        }: {
          afterTenantId?: string | null
          limit?: number
        }) => {
          const rows = tenantIds
            .filter((tenantId) => !afterTenantId || tenantId > afterTenantId)
            .slice(0, limit + 1)
          const page = rows.slice(0, limit)
          return {
            tenantIds: page,
            nextAfterTenantId: rows.length > limit ? (page.at(-1) ?? null) : null,
          }
        }
      ),
      findStaleToolBrokerBackingForTenant: vi.fn(async ({ tenantId }: { tenantId: string }) => {
        uploadProbeTenantIds.push(tenantId)
        return staleUploadTenants.has(tenantId)
          ? { tenantId, oldestPendingAt: new Date('2026-09-27T23:00:00.000Z') }
          : null
      }),
      expireStalePendingUploads: vi.fn(async ({ tenantIds }: { tenantIds: string[] }) => {
        const tenantId = tenantIds[0]
        if (tenantId && staleUploadTenants.has(tenantId)) {
          expiredUploadTenantIds.push(tenantId)
          return { expired: 1, reclaimed: 1, failed: 0 }
        }
        return { expired: 0, reclaimed: 0, failed: 0 }
      }),
    }
    const assets = {
      countAgedInternalToolBrokerLateCleanupTombstonesForTenant: vi.fn(
        async ({ tenantId }: { tenantId: string }) => (lateMarkerAssetTenants.has(tenantId) ? 1 : 0)
      ),
      findInternalToolBrokerResultCleanupBatchForTenant: vi.fn(
        async ({ tenantId }: { tenantId: string }) => {
          assetProbeTenantIds.push(tenantId)
          return expiredAssetTenants.has(tenantId) ||
            orphanAssetTenants.has(tenantId) ||
            lateMarkerAssetTenants.has(tenantId)
            ? { tenantId, candidateCount: 1 }
            : null
        }
      ),
      cleanupInternalToolBrokerResults: vi.fn(async ({ tenantId }: { tenantId: string }) => {
        cleanedAssetTenantIds.push(tenantId)
        return { inspected: 1, removed: 1, failed: 0 }
      }),
    }

    let cursor: string | null = null
    const perTickProbeCounts: number[] = []
    const perTickCandidateCounts: number[] = []
    for (let tick = 0; tick < 24; tick += 1) {
      // A new service instance models a worker restart: only the durable cursor crosses ticks.
      const service = new ToolBrokerResultRetentionSweepService({} as any, {
        assets,
        uploads,
        runWithTenantContext: (_context, fn) => fn(),
      })
      const result = await service.runOnce({ afterTenantId: cursor })
      perTickProbeCounts.push(result.probedTenantCount)
      perTickCandidateCounts.push(result.candidateTenantCount)
      cursor = result.nextTenantCursor
    }

    expect(perTickProbeCounts).toEqual(Array.from({ length: 24 }, () => 25))
    expect(Math.max(...perTickProbeCounts)).toBe(25)
    expect(perTickCandidateCounts.reduce((sum, count) => sum + count, 0)).toBe(200)
    expect(cursor).toBeNull()
    expect(assetProbeTenantIds).toEqual(tenantIds)
    expect(uploadProbeTenantIds).toEqual(tenantIds)
    expect(cleanedAssetTenantIds).toEqual(
      tenantIds.filter(
        (tenantId) =>
          expiredAssetTenants.has(tenantId) ||
          orphanAssetTenants.has(tenantId) ||
          lateMarkerAssetTenants.has(tenantId)
      )
    )
    expect(expiredUploadTenantIds).toEqual(
      tenantIds.filter((tenantId) => staleUploadTenants.has(tenantId))
    )
    expect(assets.findInternalToolBrokerResultCleanupBatchForTenant).toHaveBeenCalledTimes(600)
    expect(assets.countAgedInternalToolBrokerLateCleanupTombstonesForTenant).toHaveBeenCalledTimes(
      600
    )
    expect(uploads.findStaleToolBrokerBackingForTenant).toHaveBeenCalledTimes(600)
    expect(assets.cleanupInternalToolBrokerResults).toHaveBeenCalledTimes(150)
    expect(expiredUploadTenantIds).toHaveLength(50)
  })

  it('fails closed and preserves the durable cursor on a non-advancing adapter page', async () => {
    const uploads = {
      listUploadReservationTenantPage: vi.fn(async () => ({
        tenantIds: ['tenant-0004'],
        nextAfterTenantId: null,
      })),
      findStaleToolBrokerBackingForTenant: vi.fn(),
      expireStalePendingUploads: vi.fn(),
    }
    const service = new ToolBrokerResultRetentionSweepService({} as any, {
      assets: {
        countAgedInternalToolBrokerLateCleanupTombstonesForTenant: vi.fn(),
        findInternalToolBrokerResultCleanupBatchForTenant: vi.fn(),
        cleanupInternalToolBrokerResults: vi.fn(),
      },
      uploads,
      runWithTenantContext: (_context, fn) => fn(),
    })

    await expect(service.runOnce({ afterTenantId: 'tenant-0004' })).resolves.toMatchObject({
      status: 'failure',
      scanFailed: true,
      candidateTenantCount: 0,
      processedTenantCount: 0,
      probedTenantCount: 0,
      nextTenantCursor: 'tenant-0004',
    })
    expect(uploads.listUploadReservationTenantPage).toHaveBeenCalledTimes(1)
    expect(uploads.findStaleToolBrokerBackingForTenant).not.toHaveBeenCalled()
    expect(uploads.expireStalePendingUploads).not.toHaveBeenCalled()
  })
})
