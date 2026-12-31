import { blockerFingerprint, sortWorkGateBlockers } from './completion'
import type { IdleGateInput, IdleGateResult, IdleBlockerCode, WorkGateRef } from './contracts'

export function evaluateIdle(input: IdleGateInput): IdleGateResult {
  const blockers: { code: IdleBlockerCode; ref: WorkGateRef }[] = []
  const validWaits = new Set(input.waits.filter(({ valid }) => valid).map(({ workRef }) => workRef))

  for (const work of input.assignedWork) {
    if ((work.state === 'actionable' || work.state === 'waiting') && !validWaits.has(work.ref)) {
      blockers.push({ code: 'ACTIONABLE_ASSIGNED_WORK', ref: work.ref })
    }
  }
  for (const item of input.inboxItems) {
    if (item.actionable) blockers.push({ code: 'ACTIONABLE_INBOX_ITEM', ref: item.ref })
  }
  for (const result of input.requiredResults) {
    if (!result.delivered || !result.incorporated) {
      blockers.push({ code: 'REQUIRED_RESULT_PENDING', ref: result.ref })
    }
  }
  for (const review of input.delegatedReviews) {
    if (review.actionable) blockers.push({ code: 'DELEGATED_REVIEW_PENDING', ref: review.ref })
  }
  for (const completionBlocker of input.completionBlockers) {
    blockers.push({ code: 'COMPLETION_REPAIR_REQUIRED', ref: completionBlocker.ref })
  }
  for (const claim of input.claimedWork) {
    if (claim.disposition === 'unsettled') {
      blockers.push({ code: 'CLAIMED_WORK_UNSETTLED', ref: claim.ref })
    }
  }
  for (const failure of input.failures) {
    if (failure.retryable) {
      blockers.push({ code: 'RETRYABLE_FAILURE_UNRESOLVED', ref: failure.ref })
    }
  }

  const sorted = sortWorkGateBlockers(blockers)
  if (input.circuitBreakerForcedVisibleYield) {
    return {
      outcome: 'idle_allowed',
      disposition: 'visible_circuit_breaker_yield',
      blockers: sorted,
      stateMutation: 'none',
    }
  }
  if (sorted.length > 0) {
    return {
      outcome: 'idle_blocked',
      blockerFingerprint: blockerFingerprint(sorted),
      blockers: sorted,
      stateMutation: 'none',
    }
  }
  return {
    outcome: 'idle_allowed',
    disposition: 'clean_idle',
    blockers: [],
    stateMutation: 'none',
  }
}
