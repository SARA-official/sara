import type { CoreReleaseVerificationAttestation } from '@sara/plugin-contracts'
import type { BrokerPorts } from '@sara/plugin-runner'

import type { AttemptCompletion, ClaimedAttempt } from '../runner-host/runner-ports'
import { announceStandIn } from '../runner-host/stub-announcement'

/** The broker ports Core owns and serves over RPC (D5). Everything else is runner-local. */
export type CoreOwnedBrokerPorts = Pick<
  BrokerPorts,
  'permissions' | 'storageScopes' | 'storage' | 'secrets' | 'core'
>

export type RunnerWorkSettlement =
  | {
      readonly status: 'committed'
      readonly completion: AttemptCompletion
      readonly attemptId: string
      readonly dispatchId: string
      /** The runner that committed (TD-046 S3: the external runner process's configured id). */
      readonly runnerId: string
    }
  | { readonly status: 'lost'; readonly attemptId: string; readonly runnerId: string }

/**
 * One unit of work Core offers to a runner. Core builds the claim at the moment a runner pulls it,
 * because only then does it know the claim token (whose hash the attempt record carries), the
 * runner id and the lease it granted.
 */
export interface RunnerOffer {
  readonly id: string
  build(input: {
    readonly claimToken: string
    readonly now: Date
    readonly runnerId: string
    readonly leaseDurationMs: number
  }): ClaimedAttempt
  /** The Core-side authority this work's capability calls are served from. */
  readonly brokers: CoreOwnedBrokerPorts
  /**
   * TD-046 S3: the release attestation the claim's launch authorization binds to, handed to the
   * runner with the claim (`release_attestation`) because a runner process has no attestation store.
   */
  readonly releaseAttestation?: CoreReleaseVerificationAttestation
  settle(settlement: RunnerWorkSettlement): void
}

export class RunnerWorkQueueFullError extends Error {
  readonly name = 'RunnerWorkQueueFullError'

  constructor() {
    super('Runner work queue is full: no runner is draining it.')
  }
}

/**
 * First-in-first-out work, in process memory, pulled by `claims/next`.
 *
 * Stands in for PLAT-101's durable dispatch rows exactly like `InMemoryDispatchAttemptRepository`
 * does for the in-process host: no durability, no cross-process arbitration, no retry state. What
 * it adds over that stand-in is the pull: the runner asks, Core hands out at most one claim per
 * item at a time, and a deferral puts the item back.
 */
export class InMemoryRunnerWorkQueue {
  private readonly pending: RunnerOffer[] = []

  /**
   * @param maxPending Ceiling of unclaimed work. Nothing drains the queue while no runner process
   *   is attached, so without a ceiling every trigger in that state would pin its offer (and the
   *   Core-side authority it carries) in memory for the life of the process.
   */
  constructor(private readonly maxPending = 64) {
    if (!Number.isSafeInteger(maxPending) || maxPending < 1) {
      throw new Error('Runner work queue needs a positive ceiling.')
    }
  }

  /** `false` when the queue is full; the caller refuses the trigger instead of queueing it. */
  tryEnqueue(item: RunnerOffer): boolean {
    if (this.pending.length >= this.maxPending) return false
    this.pending.push(item)
    return true
  }

  enqueue(item: RunnerOffer): void {
    if (!this.tryEnqueue(item)) throw new RunnerWorkQueueFullError()
  }

  take(): RunnerOffer | null {
    const item = this.pending.shift() ?? null
    if (item !== null) {
      announceStandIn(
        'InMemoryRunnerWorkQueue handed out work from process memory',
        'PLAT-101 durable dispatch rows (no durability, no cross-process claim, no retry state)',
        { work_id: item.id, remaining: this.pending.length }
      )
    }
    return item
  }

  requeue(item: RunnerOffer): void {
    this.pending.unshift(item)
  }

  get size(): number {
    return this.pending.length
  }
}
