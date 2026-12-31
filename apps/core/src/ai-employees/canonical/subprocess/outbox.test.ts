import { describe, expect, it } from 'vitest'
import {
  blockSubprocessDelivery,
  completeSubprocessDelivery,
  createSubprocessDeliveryOutbox,
  decideSubprocessDeliveryRetry,
  leaseSubprocessDelivery,
  rescheduleSubprocessDelivery,
  type SubprocessDeliveryOutbox,
} from './outbox'

const pending = (): SubprocessDeliveryOutbox => createSubprocessDeliveryOutbox(1_000)

describe('P11 subprocess result outbox state machine', () => {
  it('leases pending work with owner, generation, expiry, and attempt fences', () => {
    const leased = leaseSubprocessDelivery({
      outbox: pending(),
      owner: 'worker-a',
      nowMs: 1_000,
      leaseDurationMs: 500,
    })

    expect(leased).toMatchObject({
      state: 'delivering',
      attempt: 1,
      lease: { owner: 'worker-a', generation: 1, expiresAtMs: 1_500 },
    })
    expect(() =>
      completeSubprocessDelivery({
        outbox: leased,
        fence: { owner: 'worker-a', generation: 0 },
        deliveredAtMs: 1_100,
      })
    ).toThrow('stale delivery lease fence')
  })

  it('reclaims only expired delivery leases with a monotonically higher generation', () => {
    const first = leaseSubprocessDelivery({
      outbox: pending(),
      owner: 'worker-a',
      nowMs: 1_000,
      leaseDurationMs: 500,
    })
    expect(() =>
      leaseSubprocessDelivery({
        outbox: first,
        owner: 'worker-b',
        nowMs: 1_499,
        leaseDurationMs: 500,
      })
    ).toThrow('delivery is not leaseable')

    const reclaimed = leaseSubprocessDelivery({
      outbox: first,
      owner: 'worker-b',
      nowMs: 1_500,
      leaseDurationMs: 500,
    })
    expect(reclaimed).toMatchObject({
      attempt: 2,
      lease: { owner: 'worker-b', generation: 2, expiresAtMs: 2_000 },
    })
  })

  it('derives deterministic retry timing from explicit attempt, clock, and policy inputs', () => {
    const policy = {
      initialDelayMs: 100,
      multiplier: 2,
      maximumDelayMs: 1_000,
      maximumAttempts: 4,
    }
    expect(decideSubprocessDeliveryRetry({ attempt: 3, nowMs: 5_000, policy })).toEqual({
      kind: 'retry',
      delayMs: 400,
      nextAttemptAtMs: 5_400,
    })
    expect(decideSubprocessDeliveryRetry({ attempt: 4, nowMs: 5_000, policy })).toEqual({
      kind: 'delivery_blocked',
      reason: 'attempts_exhausted',
    })
  })

  it('moves a fenced attempt to pending, delivered, or delivery_blocked', () => {
    const leased = leaseSubprocessDelivery({
      outbox: pending(),
      owner: 'worker-a',
      nowMs: 1_000,
      leaseDurationMs: 500,
    })
    const fence = { owner: 'worker-a', generation: 1 }
    const retry = rescheduleSubprocessDelivery({
      outbox: leased,
      fence,
      decision: { kind: 'retry', delayMs: 250, nextAttemptAtMs: 1_350 },
    })
    expect(retry).toMatchObject({ state: 'pending', nextAttemptAtMs: 1_350, lease: null })

    expect(
      completeSubprocessDelivery({ outbox: leased, fence, deliveredAtMs: 1_100 })
    ).toMatchObject({ state: 'delivered', deliveredAtMs: 1_100, lease: null })
    expect(
      blockSubprocessDelivery({ outbox: leased, fence, reason: 'parent_session_terminal' })
    ).toMatchObject({
      state: 'delivery_blocked',
      blockedReason: 'parent_session_terminal',
      lease: null,
    })
  })
})
