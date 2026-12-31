import type { CircuitBreakerInput, CircuitBreakerResult } from './contracts'

export function evaluateGateCircuitBreaker(input: CircuitBreakerInput): CircuitBreakerResult {
  const maxRepairAttempts = Math.max(0, Math.trunc(input.maxRepairAttempts))
  let repeatedAttempts = 0
  for (let index = input.priorRepairFingerprints.length - 1; index >= 0; index -= 1) {
    if (input.priorRepairFingerprints[index] !== input.currentBlockerFingerprint) break
    repeatedAttempts += 1
  }
  if (repeatedAttempts >= maxRepairAttempts) {
    return {
      outcome: 'visible_yield_required',
      repeatedAttempts,
      nextReentryReason: {
        kind: 'coordination_gate_blocked',
        blockerFingerprint: input.currentBlockerFingerprint,
        attemptedRepairs: repeatedAttempts,
      },
    }
  }
  return { outcome: 'repair_allowed', repeatedAttempts }
}
