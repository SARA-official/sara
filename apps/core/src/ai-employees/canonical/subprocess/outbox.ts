export type SubprocessResultOutboxState =
  | 'pending'
  | 'delivering'
  | 'delivered'
  | 'delivery_blocked'

export function createSubprocessDeliveryOutbox(createdAtMs: number): SubprocessDeliveryOutbox {
  assertFiniteTimestamp(createdAtMs, 'createdAtMs')
  return Object.freeze({
    state: 'pending',
    attempt: 0,
    nextAttemptAtMs: createdAtMs,
    lease: null,
    deliveredAtMs: null,
    blockedReason: null,
  })
}

export interface SubprocessDeliveryLease {
  owner: string
  generation: number
  expiresAtMs: number
}

export interface SubprocessDeliveryOutbox {
  state: SubprocessResultOutboxState
  attempt: number
  nextAttemptAtMs: number
  lease: SubprocessDeliveryLease | null
  deliveredAtMs: number | null
  blockedReason: string | null
}

export interface SubprocessDeliveryLeaseFence {
  owner: string
  generation: number
}

function assertFiniteTimestamp(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`SUBPROCESS_CONTRACT_INVALID: ${name}`)
  }
}

function assertFence(
  outbox: Readonly<SubprocessDeliveryOutbox>,
  fence: Readonly<SubprocessDeliveryLeaseFence>
): void {
  if (
    outbox.state !== 'delivering' ||
    outbox.lease?.owner !== fence.owner ||
    outbox.lease.generation !== fence.generation
  ) {
    throw new Error('SUBPROCESS_STATE_CONFLICT: stale delivery lease fence')
  }
}

export function leaseSubprocessDelivery(input: {
  outbox: Readonly<SubprocessDeliveryOutbox>
  owner: string
  nowMs: number
  leaseDurationMs: number
}): Readonly<SubprocessDeliveryOutbox> {
  assertFiniteTimestamp(input.nowMs, 'nowMs')
  if (!Number.isInteger(input.leaseDurationMs) || input.leaseDurationMs <= 0) {
    throw new Error('SUBPROCESS_CONTRACT_INVALID: leaseDurationMs')
  }
  if (input.owner.trim().length === 0) {
    throw new Error('SUBPROCESS_CONTRACT_INVALID: lease owner')
  }

  const reclaiming =
    input.outbox.state === 'delivering' &&
    input.outbox.lease !== null &&
    input.outbox.lease.expiresAtMs <= input.nowMs
  const readyPending =
    input.outbox.state === 'pending' && input.outbox.nextAttemptAtMs <= input.nowMs
  if (!reclaiming && !readyPending) {
    throw new Error('SUBPROCESS_STATE_CONFLICT: delivery is not leaseable')
  }

  return Object.freeze({
    ...input.outbox,
    state: 'delivering',
    attempt: input.outbox.attempt + 1,
    lease: Object.freeze({
      owner: input.owner,
      generation: (input.outbox.lease?.generation ?? 0) + 1,
      expiresAtMs: input.nowMs + input.leaseDurationMs,
    }),
  })
}

export interface SubprocessDeliveryRetryPolicy {
  initialDelayMs: number
  multiplier: number
  maximumDelayMs: number
  maximumAttempts: number
}

export type SubprocessDeliveryRetryDecision =
  | { kind: 'retry'; delayMs: number; nextAttemptAtMs: number }
  | { kind: 'delivery_blocked'; reason: 'attempts_exhausted' }

export function decideSubprocessDeliveryRetry(input: {
  attempt: number
  nowMs: number
  policy: Readonly<SubprocessDeliveryRetryPolicy>
}): Readonly<SubprocessDeliveryRetryDecision> {
  assertFiniteTimestamp(input.nowMs, 'nowMs')
  const { policy } = input
  if (
    !Number.isInteger(input.attempt) ||
    input.attempt < 1 ||
    !Number.isInteger(policy.initialDelayMs) ||
    policy.initialDelayMs < 0 ||
    !Number.isFinite(policy.multiplier) ||
    policy.multiplier < 1 ||
    !Number.isInteger(policy.maximumDelayMs) ||
    policy.maximumDelayMs < policy.initialDelayMs ||
    !Number.isInteger(policy.maximumAttempts) ||
    policy.maximumAttempts < 1
  ) {
    throw new Error('SUBPROCESS_CONTRACT_INVALID: deterministic retry inputs')
  }
  if (input.attempt >= policy.maximumAttempts) {
    return Object.freeze({ kind: 'delivery_blocked', reason: 'attempts_exhausted' })
  }
  const delayMs = Math.min(
    policy.maximumDelayMs,
    Math.floor(policy.initialDelayMs * policy.multiplier ** (input.attempt - 1))
  )
  return Object.freeze({ kind: 'retry', delayMs, nextAttemptAtMs: input.nowMs + delayMs })
}

export function rescheduleSubprocessDelivery(input: {
  outbox: Readonly<SubprocessDeliveryOutbox>
  fence: Readonly<SubprocessDeliveryLeaseFence>
  decision: Readonly<SubprocessDeliveryRetryDecision>
}): Readonly<SubprocessDeliveryOutbox> {
  assertFence(input.outbox, input.fence)
  if (input.decision.kind === 'delivery_blocked') {
    return Object.freeze({
      ...input.outbox,
      state: 'delivery_blocked',
      lease: null,
      blockedReason: input.decision.reason,
    })
  }
  return Object.freeze({
    ...input.outbox,
    state: 'pending',
    nextAttemptAtMs: input.decision.nextAttemptAtMs,
    lease: null,
  })
}

export function completeSubprocessDelivery(input: {
  outbox: Readonly<SubprocessDeliveryOutbox>
  fence: Readonly<SubprocessDeliveryLeaseFence>
  deliveredAtMs: number
}): Readonly<SubprocessDeliveryOutbox> {
  assertFence(input.outbox, input.fence)
  assertFiniteTimestamp(input.deliveredAtMs, 'deliveredAtMs')
  return Object.freeze({
    ...input.outbox,
    state: 'delivered',
    lease: null,
    deliveredAtMs: input.deliveredAtMs,
  })
}

export function blockSubprocessDelivery(input: {
  outbox: Readonly<SubprocessDeliveryOutbox>
  fence: Readonly<SubprocessDeliveryLeaseFence>
  reason: string
}): Readonly<SubprocessDeliveryOutbox> {
  assertFence(input.outbox, input.fence)
  if (input.reason.trim().length === 0) {
    throw new Error('SUBPROCESS_CONTRACT_INVALID: blocked reason')
  }
  return Object.freeze({
    ...input.outbox,
    state: 'delivery_blocked',
    lease: null,
    blockedReason: input.reason,
  })
}

export type SubprocessDeliveryKillCheckpoint =
  | 'after_result_commit_before_delivery'
  | 'after_business_delivery_before_outbox_ack'

/** Test-only integration seam; this foundation does not perform persistence or delivery. */
export interface SubprocessDeliveryKillBoundaryHarness {
  checkpoint(input: {
    checkpoint: SubprocessDeliveryKillCheckpoint
    resultId: string
    businessDeliveryIdentity: string
    leaseGeneration: number | null
  }): void | Promise<void>
}
