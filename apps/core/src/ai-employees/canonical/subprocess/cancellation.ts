import type { SubprocessDelegationEnvelope } from './contracts'

export interface SubprocessCancellationPrecondition {
  tenantId: string
  ownerEmployeeId: string
  subprocessId: string
  expectedVersion: number
  reasonCode: string
  idempotencyKey: string
  correlationId: string
}

export function validateSubprocessCancellationPrecondition(input: {
  dispatch: Readonly<SubprocessDelegationEnvelope>
  precondition: Readonly<SubprocessCancellationPrecondition>
}): void {
  const { dispatch, precondition } = input
  const hasExactNonemptyValue = (value: string): boolean =>
    value.length > 0 && value === value.trim()
  if (
    precondition.tenantId !== dispatch.tenant_id ||
    precondition.ownerEmployeeId !== dispatch.owner_employee_id ||
    precondition.subprocessId !== dispatch.lineage.subprocess_id
  ) {
    throw new Error('SUBPROCESS_PRINCIPAL_MISMATCH: cancellation does not belong to dispatch')
  }
  if (
    !Number.isInteger(precondition.expectedVersion) ||
    precondition.expectedVersion < 0 ||
    !hasExactNonemptyValue(precondition.reasonCode) ||
    !hasExactNonemptyValue(precondition.idempotencyKey) ||
    !hasExactNonemptyValue(precondition.correlationId)
  ) {
    throw new Error('SUBPROCESS_CONTRACT_INVALID: cancellation precondition')
  }
}

export type SubprocessCancelRaceSnapshot =
  | { terminalCommit: 'none'; cancellationVersion: number }
  | { terminalCommit: 'result'; cancellationVersion: number; resultId: string }
  | {
      terminalCommit: 'cancellation'
      cancellationVersion: number
      cancellationIdempotencyKey: string
    }

export type SubprocessCancelDecision =
  | {
      kind: 'commit_cancellation'
      nextCancellationVersion: number
      abortAfterCommit: true
    }
  | { kind: 'duplicate_cancellation'; cancellationVersion: number; abortAfterCommit: false }
  | { kind: 'already_completed'; cancellationVersion: number; resultId: string }
  | { kind: 'state_conflict'; reason: 'stale_version' | 'different_cancellation_won' }

export function decideSubprocessCancelVsComplete(input: {
  precondition: Readonly<SubprocessCancellationPrecondition>
  snapshot: Readonly<SubprocessCancelRaceSnapshot>
}): Readonly<SubprocessCancelDecision> {
  const { precondition, snapshot } = input
  if (
    precondition.expectedVersion !== snapshot.cancellationVersion &&
    !(
      snapshot.terminalCommit === 'cancellation' &&
      snapshot.cancellationIdempotencyKey === precondition.idempotencyKey
    )
  ) {
    return Object.freeze({ kind: 'state_conflict', reason: 'stale_version' })
  }
  if (snapshot.terminalCommit === 'result') {
    return Object.freeze({
      kind: 'already_completed',
      cancellationVersion: snapshot.cancellationVersion,
      resultId: snapshot.resultId,
    })
  }
  if (snapshot.terminalCommit === 'cancellation') {
    return snapshot.cancellationIdempotencyKey === precondition.idempotencyKey
      ? Object.freeze({
          kind: 'duplicate_cancellation',
          cancellationVersion: snapshot.cancellationVersion,
          abortAfterCommit: false,
        })
      : Object.freeze({ kind: 'state_conflict', reason: 'different_cancellation_won' })
  }
  return Object.freeze({
    kind: 'commit_cancellation',
    nextCancellationVersion: snapshot.cancellationVersion + 1,
    abortAfterCommit: true,
  })
}

export interface LatePostCancellationPersistenceReceipt {
  durableLateResultRef: string
  outboxDisposition: 'pending' | 'delivery_blocked'
}

/**
 * Parent-run cancellation is a lifecycle boundary, not an organizational ownership transfer.
 * A committed parent cancellation cancels only its still-nonterminal same-employee subprocesses.
 * Accountable employee delegation remains active and reports through its existing requester chain;
 * requester-run cancellation never cascades into delegated employee work.
 */
export const SUBPROCESS_PARENT_CANCELLATION_SEMANTICS = Object.freeze({
  nonterminalSubprocess: 'cancel_after_parent_commit',
  terminalSubprocess: 'preserve_terminal_winner',
  employeeDelegation: 'never_cascade',
  runtimeAbort: 'best_effort_after_cancellation_commit',
} as const)

/**
 * Deliberate unresolved architecture seam: the port guarantees durable retention without choosing
 * whether the late result shares, supplements, or is separated from the unique cancellation row.
 * No default implementation exists: callers must fail closed when this port is unavailable. The
 * recommended future owner is a separate append-only late-result ledger linked to the immutable
 * cancelled result; that recommendation is a dependency, not a storage decision in P12.
 */
export interface LatePostCancellationResultPersistencePort<TLateResult = never> {
  persistLatePostCancellationResult(input: {
    cancellationResultRef: string
    /** A later result-delivery slice must bind its validated result type explicitly. */
    lateResult: Readonly<TLateResult>
  }): Promise<Readonly<LatePostCancellationPersistenceReceipt>>
}

/**
 * The cancellation winner is immutable. A late result can only enter an explicitly injected
 * retention port; without that owner, the boundary fails closed instead of overwriting terminal
 * state or silently dropping evidence. This supplies no storage implementation.
 */
export async function retainLatePostCancellationResult<TLateResult>(input: {
  port: LatePostCancellationResultPersistencePort<TLateResult> | undefined
  cancellationResultRef: string
  lateResult: Readonly<TLateResult>
}): Promise<Readonly<LatePostCancellationPersistenceReceipt>> {
  if (!input.port) {
    throw new Error(
      'SUBPROCESS_LATE_RESULT_PERSISTENCE_UNAVAILABLE: late result cannot overwrite the cancelled terminal winner'
    )
  }
  return input.port.persistLatePostCancellationResult({
    cancellationResultRef: input.cancellationResultRef,
    lateResult: input.lateResult,
  })
}
