import { describe, expect, it, vi } from 'vitest'
import { runAIBudgetReservationExpiryHeartbeatStep } from '../../heartbeat/tickJob'

describe('Heartbeat AI budget reservation expiry step', () => {
  it('stays disabled under an allowlist that excludes the lane', async () => {
    const log = vi.fn()
    const runMaintenance = vi.fn()

    await expect(
      runAIBudgetReservationExpiryHeartbeatStep({
        job: { log },
        tickNumber: 42,
        enabled: false,
        runMaintenance,
      })
    ).resolves.toMatchObject({
      lane: 'ai_budget.reservation_expiry',
      status: 'skipped',
      errors: 0,
    })
    expect(runMaintenance).not.toHaveBeenCalled()
  })

  it('reports bounded aggregate partial failures without tenant identifiers', async () => {
    const log = vi.fn()
    const tenantId = '11111111-1111-4111-8111-111111111111'

    const result = await runAIBudgetReservationExpiryHeartbeatStep({
      job: { log },
      tickNumber: 43,
      enabled: true,
      runMaintenance: vi.fn(async () => ({
        status: 'partial_failure' as const,
        candidateTenantCount: 3,
        processedTenantCount: 2,
        failedTenantCount: 1,
        expiredReservationCount: 7,
        reservationLimitReachedTenantCount: 1,
        tenantLimitReached: true,
        scanFailed: false,
      })),
    })

    expect(result).toEqual({
      lane: 'ai_budget.reservation_expiry',
      discovered: 3,
      claimed: 2,
      enqueued: 7,
      errors: 1,
      status: 'ran',
    })
    expect(JSON.stringify(log.mock.calls)).not.toContain(tenantId)
  })

  it('collapses unexpected errors to a content-free stable code', async () => {
    const tenantId = '11111111-1111-4111-8111-111111111111'
    const result = await runAIBudgetReservationExpiryHeartbeatStep({
      job: { log: vi.fn() },
      tickNumber: 44,
      enabled: true,
      runMaintenance: vi.fn(async () => {
        throw new Error(`failed for ${tenantId}`)
      }),
    })

    expect(result).toMatchObject({
      status: 'failed',
      errors: 1,
      error: 'budget_reservation_expiry_failed',
    })
    expect(JSON.stringify(result)).not.toContain(tenantId)
  })
})
