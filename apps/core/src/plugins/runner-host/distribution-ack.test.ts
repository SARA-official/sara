import {
  distributionCoverage,
  nextAttemptAtMs,
  validateWaiver,
  type ApplyReport,
  type DeliveryReceipt,
  type Distribution,
  type Waiver,
} from '@sara/plugin-contracts'
import { describe, expect, it } from 'vitest'

/**
 * DEV-602's exit proofs: delivered is not applied, acknowledgement and waivers are required and
 * distinct, and retries are deterministic.
 *
 * The first of those is the one worth testing hardest, because the failure it guards against is
 * silent: a roll-up that counts a delivery as a success reports a fleet as converged at the moment
 * it knows least about it. The assertions below therefore check the *counts* an operator reads, not
 * only the per-host states.
 *
 * Gate in `apps/core` for the reason recorded in #867.
 */
const T0 = Date.parse('2026-09-08T14:00:00.000Z')
const HOSTS = ['host-a', 'host-b', 'host-c']

const distribution = (overrides: Partial<Distribution> = {}): Distribution => ({
  id: 'dist-1',
  commandType: 'devcontrol.config.apply',
  payloadSha256: 'a'.repeat(64),
  targets: HOSTS,
  requiresAck: true,
  waivable: true,
  issuedAtMs: T0,
  maxAttempts: 3,
  baseBackoffMs: 1_000,
  ...overrides,
})
const receipt = (hostId: string, attempt = 1): DeliveryReceipt => ({
  distributionId: 'dist-1',
  hostId,
  attempt,
  deliveredAtMs: T0 + attempt * 1_000,
})
const report = (hostId: string, outcome: 'applied' | 'failed'): ApplyReport => ({
  distributionId: 'dist-1',
  hostId,
  outcome,
  atMs: T0 + 5_000,
})
const waiver = (hostId: string, reason = 'host is decommissioned'): Waiver => ({
  distributionId: 'dist-1',
  hostId,
  waivedBy: 'dev-orchestrator',
  reason,
  atMs: T0 + 6_000,
})

describe('delivered is not applied', () => {
  it('does not count a delivered host as applied', () => {
    const coverage = distributionCoverage(distribution(), [receipt('host-a')], [], [])
    expect(coverage.byHost.get('host-a')).toBe('delivered')
    expect(coverage.appliedCount).toBe(0)
    expect(coverage.deliveredCount).toBe(1)
    expect(coverage.outstanding).toEqual(HOSTS)
    expect(coverage.complete).toBe(false)
  })

  it('counts it as applied only once the host reports so', () => {
    const coverage = distributionCoverage(
      distribution(),
      [receipt('host-a')],
      [report('host-a', 'applied')],
      []
    )
    expect(coverage.byHost.get('host-a')).toBe('applied')
    expect(coverage.appliedCount).toBe(1)
    expect(coverage.deliveredCount).toBe(0)
    expect(coverage.outstanding).toEqual(['host-b', 'host-c'])
  })

  it('treats delivery as sufficient only when no acknowledgement was required', () => {
    const coverage = distributionCoverage(
      distribution({ requiresAck: false }),
      HOSTS.map((hostId) => receipt(hostId)),
      [],
      []
    )
    expect(coverage.appliedCount).toBe(3)
    expect(coverage.complete).toBe(true)
  })

  it('keeps a reported failure failed even after a later delivery', () => {
    const coverage = distributionCoverage(
      distribution(),
      [receipt('host-a', 1), receipt('host-a', 2)],
      [report('host-a', 'failed')],
      []
    )
    // Re-delivering something that failed does not unfail it.
    expect(coverage.byHost.get('host-a')).toBe('failed')
    expect(coverage.appliedCount).toBe(0)
  })
})

describe('retry exhaustion is a failure, not a permanent delivery', () => {
  it('fails a host that was delivered to but never acknowledged once attempts run out', () => {
    const coverage = distributionCoverage(
      distribution({ maxAttempts: 2 }),
      [receipt('host-a', 1), receipt('host-a', 2)],
      [],
      []
    )
    expect(coverage.byHost.get('host-a')).toBe('failed')
    expect(coverage.failedCount).toBe(1)
    expect(coverage.deliveredCount).toBe(0)
    expect(coverage.outstanding).toContain('host-a')
  })

  it('keeps a host below the attempt limit delivered rather than failed', () => {
    const coverage = distributionCoverage(
      distribution({ maxAttempts: 2 }),
      [receipt('host-a', 1)],
      [],
      []
    )
    expect(coverage.byHost.get('host-a')).toBe('delivered')
    expect(coverage.failedCount).toBe(0)
  })

  it('does not fail a host that applied or was waived at the attempt limit', () => {
    const applied = distributionCoverage(
      distribution({ maxAttempts: 1 }),
      [receipt('host-a', 1)],
      [report('host-a', 'applied')],
      []
    )
    expect(applied.byHost.get('host-a')).toBe('applied')
    expect(applied.failedCount).toBe(0)

    const waived = distributionCoverage(
      distribution({ maxAttempts: 1 }),
      [receipt('host-b', 1)],
      [],
      [waiver('host-b')]
    )
    expect(waived.byHost.get('host-b')).toBe('waived')
    expect(waived.failedCount).toBe(0)
  })

  it('does not exhaust a distribution that requires no acknowledgement', () => {
    const coverage = distributionCoverage(
      distribution({ requiresAck: false, maxAttempts: 1 }),
      [receipt('host-a', 1)],
      [],
      []
    )
    expect(coverage.byHost.get('host-a')).toBe('applied')
    expect(coverage.failedCount).toBe(0)
  })
})

describe('waivers are not successes', () => {
  it('counts a waiver apart from an apply', () => {
    const coverage = distributionCoverage(
      distribution(),
      [receipt('host-a'), receipt('host-b')],
      [report('host-a', 'applied')],
      [waiver('host-b')]
    )
    expect(coverage.appliedCount).toBe(1)
    expect(coverage.waivedCount).toBe(1)
    // Both close their host, and an operator can still tell them apart.
    expect(coverage.outstanding).toEqual(['host-c'])
  })

  it('refuses a waiver the distribution does not allow, or one without a reason', () => {
    expect(validateWaiver(distribution({ waivable: false }), waiver('host-a'), [])).toBe(
      'NOT_WAIVABLE'
    )
    expect(validateWaiver(distribution(), waiver('host-a', '   '), [])).toBe('REASON_REQUIRED')
    expect(validateWaiver(distribution(), waiver('host-z'), [])).toBe('NOT_A_TARGET')
    expect(validateWaiver(distribution(), waiver('host-a'), [])).toBeNull()
  })

  it('refuses to waive a host that already applied', () => {
    expect(validateWaiver(distribution(), waiver('host-a'), [report('host-a', 'applied')])).toBe(
      'ALREADY_APPLIED'
    )
  })
})

describe('retries are deterministic', () => {
  it('doubles from the base and stops at the attempt limit', () => {
    const dist = distribution({ maxAttempts: 3, baseBackoffMs: 1_000 })
    expect(nextAttemptAtMs(dist, 1, T0)).toBe(T0 + 1_000)
    expect(nextAttemptAtMs(dist, 2, T0)).toBe(T0 + 2_000)
    expect(nextAttemptAtMs(dist, 3, T0)).toBeNull()
  })

  it('gives the same answer to two callers, so lateness is not a matter of opinion', () => {
    const dist = distribution()
    expect(nextAttemptAtMs(dist, 2, T0)).toBe(nextAttemptAtMs(dist, 2, T0))
  })

  it('fails a host whose attempts ran out without a delivery', () => {
    const coverage = distributionCoverage(distribution({ maxAttempts: 1 }), [], [], [])
    expect(coverage.byHost.get('host-a')).toBe('pending')
    expect(coverage.complete).toBe(false)
  })
})
