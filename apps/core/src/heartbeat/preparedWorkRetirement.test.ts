import { describe, expect, it, vi } from 'vitest'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import type { PreparedWorkLedgerService } from '../services/prepared-work/PreparedWorkLedgerService'
import { retireObsoletePreparedWork } from './preparedWorkRetirement'

type RetirementResult = Awaited<ReturnType<PreparedWorkLedgerService['retireObsolete']>>
const result = (hasMore = false): RetirementResult => ({
  retired: [{ id: 'retired', tenantId: 'a', reason: 'max_age_exceeded' }],
  hasMore, scanHasMore: hasMore, nextScanCursor: null,
  counts: { max_age_exceeded: 1 }, countsScope: 'page' as const,
  diagnostics: { open: null, activeLease: null, unknownSource: null },
})

describe('prepared work retirement dispatch', () => {
  it('advances beyond healthy pages and starts a new round after the end', async () => {
    const cursor = '11111111-1111-4111-8111-111111111111'
    const scanCursors = new Map<string, string>()
    const retireObsolete = vi.fn(async (_input: Parameters<PreparedWorkLedgerService['retireObsolete']>[0]): Promise<RetirementResult> =>
      ({ ...result(), retired: [], counts: {}, hasMore: true, scanHasMore: true, nextScanCursor: cursor }))
      .mockResolvedValueOnce({ ...result(), retired: [], counts: {}, hasMore: true, scanHasMore: true, nextScanCursor: cursor })
      .mockResolvedValueOnce({ ...result(), retired: [], counts: {}, hasMore: false, scanHasMore: false, nextScanCursor: null })
    const input = { ledger: { retireObsolete }, tenantIds: ['a'], limit: 10, maxAgeDays: 7, scanCursors }
    expect(await retireObsoletePreparedWork(input)).toEqual({ retired: 0, hasMore: true })
    expect(scanCursors.get('a')).toBe(cursor)
    await retireObsoletePreparedWork(input)
    expect(retireObsolete.mock.calls[1]![0].scanCursor).toBe(cursor)
    expect(scanCursors.has('a')).toBe(false)
  })

  it('gives every allowed tenant a bounded share and preserves the cutoff', async () => {
    const retireObsolete = vi.fn(async (_input: Parameters<PreparedWorkLedgerService['retireObsolete']>[0]) => result(true))
    const sourceCutoffAt = new Date('2026-10-01T00:00:00Z')
    expect(await retireObsoletePreparedWork({ ledger: { retireObsolete },
      tenantIds: ['a', 'b', 'a'], limit: 10, maxAgeDays: 7, sourceCutoffAt,
    })).toEqual({ retired: 2, hasMore: true })
    expect(retireObsolete.mock.calls.map(([input]) => input)).toEqual([
      { tenantId: 'a', limit: 5, maxAgeDays: 7, sourceCutoffAt, apply: true, scanCursor: undefined },
      { tenantId: 'b', limit: 5, maxAgeDays: 7, sourceCutoffAt, apply: true, scanCursor: undefined },
    ])
  })
  it('gives a tenant that already holds a scan cursor the full tick limit', async () => {
    const retireObsolete = vi.fn(async (_input: Parameters<PreparedWorkLedgerService['retireObsolete']>[0]) => result())
    await retireObsoletePreparedWork({ ledger: { retireObsolete }, tenantIds: ['a', 'b'],
      limit: 10, maxAgeDays: 7, scanCursors: new Map([['a', 'cursor-a']]) })
    expect(retireObsolete.mock.calls.map(([input]) => [input.tenantId, input.limit])).toEqual([['a', 10], ['b', 5]])
  })
  it('does not turn an empty tenant allowlist into platform-wide housekeeping', async () => {
    const retireObsolete = vi.fn(async (_input: Parameters<PreparedWorkLedgerService['retireObsolete']>[0]) => result())
    expect(await retireObsoletePreparedWork({ ledger: { retireObsolete }, tenantIds: [],
      limit: 10, maxAgeDays: 14 })).toEqual({ retired: 0, hasMore: false })
    expect(retireObsolete).not.toHaveBeenCalled()
  })
  it('uses the existing explicit allow-all scope once', async () => {
    const retireObsolete = vi.fn(async (_input: Parameters<PreparedWorkLedgerService['retireObsolete']>[0]) => result())
    await retireObsoletePreparedWork({ ledger: { retireObsolete }, tenantIds: null,
      limit: 10, maxAgeDays: 14 })
    expect(retireObsolete).toHaveBeenCalledTimes(1)
    expect(retireObsolete).toHaveBeenCalledWith({ tenantId: undefined,
      limit: 10, maxAgeDays: 14, sourceCutoffAt: undefined, apply: true, scanCursor: undefined })
  })
  it('keeps source rollout unchanged while maintaining every metadata tenant without admin bypass', async () => {
    const sourceScope = ['owner']
    const listRetirementTenantIds = vi.fn(async () => {
      expect(getDatabaseTenantContext()).toMatchObject({ tenantId: null, userId: null,
        tenantRole: 'platform_worker', isPlatformAdmin: true })
      return ['owner', 'excluded-source-tenant']
    })
    const seen: string[] = []
    const retireObsolete = vi.fn(async (input: Parameters<PreparedWorkLedgerService['retireObsolete']>[0]) => {
      expect(getDatabaseTenantContext()).toEqual({ tenantId: input.tenantId, userId: null,
        tenantRole: 'tenant_worker', isPlatformAdmin: false })
      seen.push(input.tenantId!)
      return { ...result(), retired: [], counts: {} }
    })
    const repairMissingSkipReasons = vi.fn(async (input: { tenantId: string; limit: number }) => {
      expect(getDatabaseTenantContext()?.tenantId).toBe(input.tenantId)
      expect(getDatabaseTenantContext()?.isPlatformAdmin).toBe(false)
      return 0
    })
    await runWithDatabaseTenantContext({ tenantId: null, userId: null,
      tenantRole: 'platform_worker', isPlatformAdmin: true }, () => retireObsoletePreparedWork({
      ledger: { retireObsolete, listRetirementTenantIds, repairMissingSkipReasons },
      tenantIds: sourceScope, limit: 10, maxAgeDays: 7,
    }))
    expect(seen).toEqual(['owner', 'excluded-source-tenant'])
    expect(sourceScope).toEqual(['owner'])
    expect(repairMissingSkipReasons).toHaveBeenCalledTimes(2)
    expect(getDatabaseTenantContext()?.tenantId).not.toBe('excluded-source-tenant')
  })

  it('refuses platform enumeration for an interactive administrator', async () => {
    const listRetirementTenantIds = vi.fn(async () => ['other'])
    const retireObsolete = vi.fn(async () => result())
    await runWithDatabaseTenantContext({ tenantId: 'owner', userId: 'interactive-admin',
      tenantRole: 'admin', isPlatformAdmin: true }, async () => {
      await expect(retireObsoletePreparedWork({ ledger: { retireObsolete, listRetirementTenantIds },
        tenantIds: ['owner'], limit: 10, maxAgeDays: 7 }))
        .rejects.toThrow('PREPARED_HOUSEKEEPING_PLATFORM_CONTEXT_REQUIRED')
    })
    expect(listRetirementTenantIds).not.toHaveBeenCalled()
    expect(retireObsolete).not.toHaveBeenCalled()
  })

  it('keeps retiring open work every tick while a drained reason-import scan waits for its next check', async () => {
    let now = 1_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    const scanCursors = new Map<string, string>()
    const listRetirementTenantIds = vi.fn(async () => ['owner'])
    const retireObsolete = vi.fn(async () => ({ ...result(), retired: [], counts: {} }))
    const repairMissingSkipReasons = vi.fn(async () => 0)
    const maintain = () => runWithDatabaseTenantContext({ tenantId: null, userId: null,
      tenantRole: 'platform_worker', isPlatformAdmin: true }, () => retireObsoletePreparedWork({
      ledger: { retireObsolete, listRetirementTenantIds, repairMissingSkipReasons },
      tenantIds: ['owner'], limit: 5, maxAgeDays: 7, scanCursors,
    }))
    try {
      await maintain()
      now += 60_000
      await maintain()
      expect(retireObsolete).toHaveBeenCalledTimes(2)
      expect(repairMissingSkipReasons).toHaveBeenCalledTimes(1)
      now += 60 * 60 * 1_000
      await maintain()
      expect(retireObsolete).toHaveBeenCalledTimes(3)
      expect(repairMissingSkipReasons).toHaveBeenCalledTimes(2)
    } finally { clock.mockRestore() }
  })

  it('continues full reason-repair pages without imposing the drained-page wait', async () => {
    const scanCursors = new Map<string, string>()
    const repairMissingSkipReasons = vi.fn(async () => 100)
    const input = { ledger: {
      listRetirementTenantIds: vi.fn(async () => ['owner']),
      retireObsolete: vi.fn(async () => ({ ...result(), retired: [], counts: {} })),
      repairMissingSkipReasons,
    }, tenantIds: ['owner'], limit: 5, maxAgeDays: 7, scanCursors }
    await runWithDatabaseTenantContext({ tenantId: null, userId: null,
      tenantRole: 'platform_worker', isPlatformAdmin: true }, async () => {
      expect((await retireObsoletePreparedWork(input)).hasMore).toBe(true)
      expect((await retireObsoletePreparedWork(input)).hasMore).toBe(true)
    })
    expect(repairMissingSkipReasons).toHaveBeenCalledTimes(2)
  })

})
