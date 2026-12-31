// A chat step corrects or withdraws an entry under one request id. The operation ids of the transitions it writes
// follow from that request alone, so a reader can tell later whether a transition came from exactly this step.
import { createHash } from 'node:crypto'
import { stableOperationId } from './AtomicUnitStoreDomain'

export type GovernedChatAction = 'correct' | 'retract'

export function governedChatRequestId(action: GovernedChatAction,
  step: { readonly sessionId: string; readonly runId: string; readonly stepId: string | null | undefined }, unitId: string): string {
  return `chat-${action}:${createHash('sha256').update(JSON.stringify([step.sessionId, step.runId, step.stepId, unitId])).digest('hex')}`
}

/** Tells whether a stored transition belongs to this request. The ids are the ones atomicUnitGovernance writes. */
export function transitionsOfGovernedRequest(tenantId: string, requestId: string) {
  const operationId = stableOperationId('atomic-unit-governed-action-v1', { tenantId, requestId })
  const lifecycle = new Set([
    stableOperationId('atomic-unit-governed-lifecycle-operation-v1', operationId),
    stableOperationId('atomic-unit-governed-correction-created-operation-v1', operationId),
  ])
  return ({ operationId: written, headKeyHash }: { readonly operationId: string; readonly headKeyHash: string | null }) =>
    lifecycle.has(written) || headKeyHash !== null && (
      written === stableOperationId('atomic-unit-governed-head-transition-v1', { operationId, headKeyHash }) ||
      // Withdrawing one side of a contradiction makes the other side current again.
      written === stableOperationId('settle-contested-head-v1', { operationId, head: headKeyHash }))
}
