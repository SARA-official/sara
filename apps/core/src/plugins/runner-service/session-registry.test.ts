import { describe, expect, it } from 'vitest'

import { RunnerSessionRegistry, type RunnerClaimEntry } from './session-registry'
import type { RunnerOffer } from './work-queue'

/** TD-046 S3: the lease sweep and the committed-entry lookup a retried commit is answered from. */
const SUBJECT = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  installationId: '00000000-0000-4000-8000-000000000002',
  pluginId: '00000000-0000-4000-8000-000000000003',
  pluginSlug: 'fixture',
  actor: { actor_id: null, actor_type: 'system' as const, scopes: [] },
  permissionEpoch: 1,
  dispatchId: '00000000-0000-4000-8000-000000000004',
  attemptId: '00000000-0000-4000-8000-000000000005',
}

const setup = () => {
  const lost: RunnerClaimEntry[] = []
  const registry = new RunnerSessionRegistry({ maxLeaseMs: 10_000, onLost: (e) => lost.push(e) })
  const now = new Date('2026-09-28T12:00:00.000Z')
  const claimToken = registry.mintClaimToken()
  const fence = registry.nextFence()
  const entry = registry.register({
    subject: SUBJECT,
    runnerId: '00000000-0000-4000-8000-00000000d012',
    fence,
    claimToken,
    leaseExpiresAt: new Date(now.getTime() + 3_000),
    work: {} as RunnerOffer,
  })
  const credential = { attempt_id: SUBJECT.attemptId, claim_token: claimToken, fence }
  return { registry, entry, lost, now, credential }
}

describe('runner session registry, S3 additions', () => {
  it('sweeps a live claim whose lease passed into lost, once', () => {
    const { registry, entry, lost, now } = setup()
    expect(registry.sweepExpired(new Date(now.getTime() + 2_999))).toEqual([])
    expect(entry.state).toBe('claimed')
    expect(registry.sweepExpired(new Date(now.getTime() + 3_000))).toEqual([entry])
    expect(entry.state).toBe('lost')
    expect(lost).toEqual([entry])
    // Already lost: never settled twice.
    expect(registry.sweepExpired(new Date(now.getTime() + 60_000))).toEqual([])
    expect(lost).toHaveLength(1)
  })

  it('does not sweep a running claim whose lease was renewed, nor a terminal one', () => {
    const { registry, entry, now } = setup()
    entry.state = 'running'
    entry.leaseExpiresAt = new Date(now.getTime() + 9_000)
    expect(registry.sweepExpired(new Date(now.getTime() + 5_000))).toEqual([])
    registry.settle(entry, 'terminal')
    expect(registry.sweepExpired(new Date(now.getTime() + 60_000))).toEqual([])
    expect(entry.state).toBe('terminal')
  })

  it('finds a committed entry only for its exact credential', () => {
    const { registry, entry, credential } = setup()
    expect(registry.committedEntryFor(credential)).toBeNull()
    registry.settle(entry, 'terminal')
    // Terminal through a deferral (nothing committed): no replay.
    expect(registry.committedEntryFor(credential)).toBeNull()
    entry.committed = { requestSha256: 'a'.repeat(64), response: { status: 'committed' } }
    expect(registry.committedEntryFor(credential)).toBe(entry)
    expect(registry.committedEntryFor({ ...credential, fence: credential.fence + 1 })).toBeNull()
    expect(
      registry.committedEntryFor({ ...credential, claim_token: registry.mintClaimToken() })
    ).toBeNull()
    expect(
      registry.committedEntryFor({
        ...credential,
        attempt_id: '00000000-0000-4000-8000-0000000000ff',
      })
    ).toBeNull()
  })
})
