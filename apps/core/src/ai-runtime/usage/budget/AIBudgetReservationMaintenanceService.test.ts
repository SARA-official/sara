import { describe, expect, it, vi } from 'vitest'
import type { DatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { AIBudgetReservationMaintenanceService } from './AIBudgetReservationMaintenanceService'
import type { AIBudgetReservationBoundary } from './types'

const OBSERVED = new Date('2026-07-19T12:00:00.000Z')
const TENANTS = [
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
]

describe('AIBudgetReservationMaintenanceService', () => {
  it('bounds work and switches from platform discovery to explicit tenant mutations', async () => {
    const contexts: DatabaseTenantContext[] = []
    const expireStale = vi
      .fn()
      .mockResolvedValueOnce(2)
      .mockRejectedValueOnce(new Error('tenant expiry failed'))
    const service = new AIBudgetReservationMaintenanceService({} as any, {
      repository: { listTenantIds: vi.fn(async () => TENANTS) },
      boundary: { expireStale } as unknown as AIBudgetReservationBoundary,
      now: () => OBSERVED,
      staleAfterMs: 60 * 60 * 1_000,
      maxTenants: 2,
      maxReservationsPerTenant: 2,
      runWithTenantContext: <T>(context: DatabaseTenantContext, fn: () => T): T => {
        contexts.push(context)
        return fn()
      },
    })

    await expect(service.runOnce()).resolves.toEqual({
      status: 'partial_failure',
      candidateTenantCount: 2,
      processedTenantCount: 1,
      failedTenantCount: 1,
      expiredReservationCount: 2,
      reservationLimitReachedTenantCount: 1,
      tenantLimitReached: true,
      scanFailed: false,
      reservedBefore: new Date('2026-07-19T11:00:00.000Z'),
      observedAt: OBSERVED,
    })
    expect(contexts).toEqual([
      {
        tenantId: null,
        userId: null,
        tenantRole: 'platform_worker',
        isPlatformAdmin: true,
      },
      {
        tenantId: TENANTS[0],
        userId: null,
        tenantRole: 'worker',
        isPlatformAdmin: false,
      },
      {
        tenantId: TENANTS[1],
        userId: null,
        tenantRole: 'worker',
        isPlatformAdmin: false,
      },
    ])
    expect(expireStale).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        tenantId: TENANTS[0],
        limit: 2,
        idempotencyKey: 'ai-budget-expiry.29740980',
      })
    )
  })

  it('returns content-free failure counters when platform discovery fails', async () => {
    const service = new AIBudgetReservationMaintenanceService({} as any, {
      repository: {
        listTenantIds: vi.fn(async () => {
          throw new Error(`database failure for ${TENANTS[0]}`)
        }),
      },
      boundary: {} as AIBudgetReservationBoundary,
      now: () => OBSERVED,
      runWithTenantContext: <T>(_context: DatabaseTenantContext, fn: () => T): T => fn(),
    })

    const result = await service.runOnce()
    expect(result).toMatchObject({
      status: 'failure',
      candidateTenantCount: 0,
      failedTenantCount: 0,
      scanFailed: true,
    })
    expect(JSON.stringify(result)).not.toContain(TENANTS[0])
  })
})
