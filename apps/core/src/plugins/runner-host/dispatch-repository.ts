import type {
  ClaimNextInput,
  ClaimedAttempt,
  DispatchAttemptRepositoryPort,
  LeaseRenewalResult,
  MarkRunningResult,
} from './runner-ports'
import { announceStandIn } from './stub-announcement'

/**
 * Holds exactly one invocation in process memory and hands it to `claimNext` once.
 *
 * This stands in for PLAT-101's durable dispatch and attempt rows, and it keeps none of what those
 * rows exist for. There is no durability (a Core restart loses the invocation), no cross-process
 * claim arbitration (two Core processes would each serve their own copy rather than compete for
 * one row), no lease fencing against a second claimant, and no retry, backoff, or dead-letter
 * state. `renewLease` always renews and `markRunning` always reports running, because there is no
 * second writer that could have cancelled or stolen the claim in between — which is exactly the
 * property a real repository must not assume.
 *
 * Every claim it serves says so in the log.
 */
export class InMemoryDispatchAttemptRepository implements DispatchAttemptRepositoryPort {
  private pending: ClaimedAttempt | null

  private servedClaims = 0

  constructor(invocation: ClaimedAttempt) {
    this.pending = invocation
  }

  async claimNext(input: ClaimNextInput): Promise<ClaimedAttempt | null> {
    const claim = this.pending
    if (claim === null) return null
    this.pending = null
    this.servedClaims += 1
    announceStandIn(
      'InMemoryDispatchAttemptRepository served a claim from process memory',
      'PLAT-101 durable dispatch rows (no durability, no cross-process claim, no retry state)',
      {
        owner_id: input.ownerId,
        dispatch_id: claim.dispatch.id,
        attempt_id: claim.attempt.id,
        handler: claim.dispatch.handler,
        lease_expires_at: input.leaseExpiresAt.toISOString(),
        served_claims: this.servedClaims,
      }
    )
    return claim
  }

  async deferForConcurrency(input: {
    readonly claim: ClaimedAttempt
    readonly now: Date
  }): Promise<void> {
    announceStandIn(
      'InMemoryDispatchAttemptRepository deferred a claim by putting it back in memory',
      'PLAT-101 durable scheduling (the deferral survives nothing)',
      { dispatch_id: input.claim.dispatch.id, deferred_at: input.now.toISOString() }
    )
    this.pending = input.claim
  }

  async markRunning(input: {
    readonly claim: ClaimedAttempt
    readonly startedAt: Date
  }): Promise<MarkRunningResult> {
    announceStandIn(
      'InMemoryDispatchAttemptRepository marked an attempt running without persisting it',
      'PLAT-101 durable attempt state and pre-start cancellation arbitration',
      {
        attempt_id: input.claim.attempt.id,
        started_at: input.startedAt.toISOString(),
      }
    )
    return { status: 'running' }
  }

  async renewLease(input: {
    readonly claim: ClaimedAttempt
    readonly now: Date
    readonly leaseExpiresAt: Date
  }): Promise<LeaseRenewalResult> {
    announceStandIn(
      'InMemoryDispatchAttemptRepository renewed a lease that fences nothing',
      'PLAT-101 lease fencing (no second claimant can exist to lose the race)',
      {
        attempt_id: input.claim.attempt.id,
        renewed_at: input.now.toISOString(),
        lease_expires_at: input.leaseExpiresAt.toISOString(),
      }
    )
    return { status: 'renewed', leaseExpiresAt: input.leaseExpiresAt }
  }
}
