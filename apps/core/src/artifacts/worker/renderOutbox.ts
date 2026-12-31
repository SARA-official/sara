/**
 * PPW-402 render pipeline — pure state machines for one `artifact_render_operation` row.
 *
 * Two independent machines share a row and must never touch each other's columns (DDL
 * V20260928180320:83-88): the BUSINESS machine (`state` + `fence` CAS + `attempt`/
 * `next_attempt_at`) moves render work through queued|running|succeeded|failed|cancelled, while
 * the NOTICE machine (`outbox_state` + `lease_owner`/`lease_generation`/`lease_until`) delivers
 * the completion notice exactly once. Vocabulary, guard style and error tokens mirror
 * `ai-employees/canonical/subprocess/outbox.ts` 1:1 so no second coordination framework appears.
 *
 * This module performs no persistence; `renderPersistence.ts` pins these decisions to SQL.
 */
import {
  ARTIFACT_RENDER_ATTEMPTS_EXHAUSTED,
  ARTIFACT_RENDER_STATE_CONFLICT,
  type ArtifactRenderError,
  type ArtifactRenderOperationState,
  type ArtifactRenderOutboxState,
} from './types'

export class ArtifactRenderFenceError extends Error {
  constructor(message: string) {
    super(`${ARTIFACT_RENDER_STATE_CONFLICT}: ${message}`)
    this.name = 'ArtifactRenderFenceError'
  }
}

function terminalGuard(state: ArtifactRenderOperationState, transition: string): void {
  if (state === 'succeeded' || state === 'failed' || state === 'cancelled') {
    throw new ArtifactRenderFenceError(`${transition} refused on terminal ${state}`)
  }
}

// --- business machine ---------------------------------------------------------------------

/**
 * The row is due for a (re)claim when it waits in the queue or its running watchdog window
 * (`next_attempt_at`) elapsed — the queue partial index is exactly
 * `(state, next_attempt_at, id) WHERE state IN ('queued','running')` (DDL :184-186).
 */
export function isArtifactRenderOperationDue(input: {
  state: ArtifactRenderOperationState
  nextAttemptAtMs: number
  attempt: number
  maxAttempts: number
  nowMs: number
}): boolean {
  if (input.attempt >= input.maxAttempts) return false
  return (input.state === 'queued' || input.state === 'running') && input.nextAttemptAtMs <= input.nowMs
}

/**
 * A render claim: `queued -> running` (first attempt) or a stale-`running` reclaim after the
 * watchdog window. The fence is the CAS token — unlike the subprocess machine, the render worker
 * claims with the fence, never with the lease trio (DDL :83-88).
 */
export function leaseArtifactRenderOperation(input: {
  state: ArtifactRenderOperationState
  attempt: number
  maxAttempts: number
  nextAttemptAtMs: number
  fence: number
  nowMs: number
  leaseWindowMs: number
}): Readonly<{
  attempt: number
  fence: number
  nextAttemptAtMs: number
  /** `null` keeps the existing `started_at` (stale-running reclaim); the DDL pins it non-null. */
  startedAtMs: number | null
}> {
  if (!Number.isInteger(input.leaseWindowMs) || input.leaseWindowMs <= 0) {
    throw new ArtifactRenderFenceError('lease window must be a positive integer')
  }
  if (input.attempt >= input.maxAttempts) {
    throw new ArtifactRenderFenceError('attempt budget exhausted; refusing another render claim')
  }
  terminalGuard(input.state, 'render claim')
  if ((input.state !== 'queued' && input.state !== 'running') || input.nextAttemptAtMs > input.nowMs) {
    throw new ArtifactRenderFenceError('render operation is not due for claiming')
  }
  return Object.freeze({
    attempt: input.attempt + 1,
    fence: input.fence + 1,
    nextAttemptAtMs: input.nowMs + input.leaseWindowMs,
    startedAtMs: input.state === 'running' ? null : input.nowMs,
  })
}

/**
 * Failed attempt with budget left: back to the head of the queue vocabulary is NOT possible
 * (the DDL pins `queued` to a NULL `started_at`, :140), so the row stays `running` with its
 * watchdog window pushed out by the backoff delay; the queue scan re-admits it at
 * `next_attempt_at`. Mirrors `rescheduleSubprocessDelivery`'s role with the state kept.
 */
export function decideArtifactRenderRetry(input: {
  attempt: number
  maxAttempts: number
  nowMs: number
  /** A failure that is certain to repeat (see `ArtifactRenderError.retryable`). */
  nonRetryable?: boolean
}): Readonly<
  { kind: 'retry'; delayMs: number; nextAttemptAtMs: number } | { kind: 'exhausted' }
> {
  if (input.nonRetryable || input.attempt >= input.maxAttempts) {
    return Object.freeze({ kind: 'exhausted' })
  }
  const delayMs = Math.min(
    RENDER_RETRY_POLICY.initialDelayMs * 2 ** Math.max(0, input.attempt - 1),
    RENDER_RETRY_POLICY.maximumDelayMs
  )
  return Object.freeze({ kind: 'retry', delayMs, nextAttemptAtMs: input.nowMs + delayMs })
}

export const RENDER_RETRY_POLICY = {
  initialDelayMs: 2_000,
  multiplier: 2,
  maximumDelayMs: 300_000,
} as const

// --- notice machine (outbox) ----------------------------------------------------------------

export interface ArtifactRenderDeliveryLeaseFence {
  owner: string
  generation: number
}

function assertNoticeFence(
  outbox: Readonly<{ state: ArtifactRenderOutboxState; lease: ArtifactRenderDeliveryLease | null }>,
  fence: Readonly<ArtifactRenderDeliveryLeaseFence>
): void {
  if (
    outbox.state !== 'delivering' ||
    outbox.lease?.owner !== fence.owner ||
    outbox.lease.generation !== fence.generation
  ) {
    throw new ArtifactRenderFenceError('stale completion-notice lease fence')
  }
}

export interface ArtifactRenderDeliveryLease {
  owner: string
  generation: number
  expiresAtMs: number
}

export interface ArtifactRenderNoticeOutbox {
  state: ArtifactRenderOutboxState
  nextAttemptAtMs: number
  lease: ArtifactRenderDeliveryLease | null
  deliveredAtMs: number | null
  blockedReason: string | null
}

/** `pending|delivering(expired) -> delivering`; attempt counter lives on the business side. */
export function leaseArtifactRenderDelivery(input: {
  outbox: Readonly<ArtifactRenderNoticeOutbox>
  owner: string
  nowMs: number
  leaseDurationMs: number
}): Readonly<ArtifactRenderNoticeOutbox> {
  if (!Number.isInteger(input.leaseDurationMs) || input.leaseDurationMs <= 0) {
    throw new ArtifactRenderFenceError('notice lease duration must be a positive integer')
  }
  if (input.owner.trim().length === 0) {
    throw new ArtifactRenderFenceError('notice lease owner must be non-empty')
  }
  const reclaiming =
    input.outbox.state === 'delivering' &&
    input.outbox.lease !== null &&
    input.outbox.lease.expiresAtMs <= input.nowMs
  const readyPending = input.outbox.state === 'pending' && input.outbox.nextAttemptAtMs <= input.nowMs
  if (!reclaiming && !readyPending) {
    throw new ArtifactRenderFenceError('completion notice is not leaseable')
  }
  return Object.freeze({
    ...input.outbox,
    state: 'delivering',
    lease: Object.freeze({
      owner: input.owner,
      generation: (input.outbox.lease?.generation ?? 0) + 1,
      expiresAtMs: input.nowMs + input.leaseDurationMs,
    }),
  })
}

/** `delivering -> delivered`; replay against `delivered` is the Business-No-Op, not an error. */
export function completeArtifactRenderDelivery(input: {
  outbox: Readonly<ArtifactRenderNoticeOutbox>
  fence: Readonly<ArtifactRenderDeliveryLeaseFence>
  deliveredAtMs: number
}): Readonly<ArtifactRenderNoticeOutbox> {
  if (input.outbox.state === 'delivered') return Object.freeze(input.outbox)
  assertNoticeFence(input.outbox, input.fence)
  return Object.freeze({
    ...input.outbox,
    state: 'delivered',
    lease: null,
    deliveredAtMs: input.deliveredAtMs,
  })
}

/** Transient delivery failure with budget left: back to `pending` with the next-attempt window. */
export function rescheduleArtifactRenderDelivery(input: {
  outbox: Readonly<ArtifactRenderNoticeOutbox>
  fence: Readonly<ArtifactRenderDeliveryLeaseFence>
  nextAttemptAtMs: number
}): Readonly<ArtifactRenderNoticeOutbox> {
  assertNoticeFence(input.outbox, input.fence)
  return Object.freeze({
    ...input.outbox,
    state: 'pending',
    nextAttemptAtMs: input.nextAttemptAtMs,
    lease: null,
  })
}

/** Delivery refused (attempts exhausted): parked with a bounded, non-empty reason. */
export function blockArtifactRenderDelivery(input: {
  outbox: Readonly<ArtifactRenderNoticeOutbox>
  fence: Readonly<ArtifactRenderDeliveryLeaseFence>
  reason: string
}): Readonly<ArtifactRenderNoticeOutbox> {
  if (input.reason.trim().length === 0 || input.reason.length > 2_000) {
    throw new ArtifactRenderFenceError('notice blocked reason must be 1-2000 characters')
  }
  assertNoticeFence(input.outbox, input.fence)
  return Object.freeze({
    ...input.outbox,
    state: 'delivery_blocked',
    lease: null,
    blockedReason: input.reason,
  })
}

/** Notice reclaim budget: `delivery_blocked` after this many generations in flight. */
export const RENDER_NOTICE_MAX_DELIVERY_GENERATIONS = 5

export function decideArtifactRenderNoticeRetry(input: {
  leaseGeneration: number
  nowMs: number
}): Readonly<
  { kind: 'retry'; delayMs: number; nextAttemptAtMs: number } | { kind: 'delivery_blocked'; reason: string }
> {
  if (input.leaseGeneration >= RENDER_NOTICE_MAX_DELIVERY_GENERATIONS) {
    return Object.freeze({
      kind: 'delivery_blocked' as const,
      reason: `${ARTIFACT_RENDER_ATTEMPTS_EXHAUSTED}: notice delivery stopped after ${input.leaseGeneration} generations`,
    })
  }
  const delayMs = Math.min(
    RENDER_RETRY_POLICY.initialDelayMs * 2 ** Math.max(0, input.leaseGeneration - 1),
    RENDER_RETRY_POLICY.maximumDelayMs
  )
  return Object.freeze({ kind: 'retry' as const, delayMs, nextAttemptAtMs: input.nowMs + delayMs })
}

export function renderErrorOf(error: unknown, attempt: number): ArtifactRenderError {
  const message = error instanceof Error ? error.message : String(error)
  const known =
    error instanceof ArtifactRenderFenceError || message.includes(ARTIFACT_RENDER_STATE_CONFLICT)
    ? ARTIFACT_RENDER_STATE_CONFLICT
    : message.split(':')[0] ?? 'RENDER_FAILED'
  return { code: known, message: message.slice(0, 2_000), attempt }
}
