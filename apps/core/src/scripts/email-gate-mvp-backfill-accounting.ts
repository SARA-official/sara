import type { EmailGateProductionProcessSummary } from '../services/EmailGateProductionService'

export interface EmailGateBackfillCounters {
  scanned: number
  processed: number
  spam_blocked: number
  lane_a_keep: number
  lane_a_non_keep: number
  lane_b_complete: number
  lane_b_other: number
  lane_d_complete: number
  lane_d_other: number
  failures: number
}

export interface EmailGateBackfillProgress {
  scanned: number
  processed: number
  spam_blocked: number
  failures: number
  inbound_candidates: number
}

export function createEmailGateBackfillCounters(): EmailGateBackfillCounters {
  return {
    scanned: 0,
    processed: 0,
    spam_blocked: 0,
    lane_a_keep: 0,
    lane_a_non_keep: 0,
    lane_b_complete: 0,
    lane_b_other: 0,
    lane_d_complete: 0,
    lane_d_other: 0,
    failures: 0,
  }
}

export function accountEmailGateBackfillResult(
  counters: EmailGateBackfillCounters,
  result: EmailGateProductionProcessSummary
): void {
  if (result.skipped_reason === 'spam_not_done') {
    counters.spam_blocked += 1
    return
  }

  counters.processed += 1
  if (['keep_low', 'keep_normal', 'keep_high'].includes(String(result.lane_a_decision || ''))) {
    counters.lane_a_keep += 1
  } else {
    counters.lane_a_non_keep += 1
  }
  if (result.lane_b_status === 'complete') {
    counters.lane_b_complete += 1
  } else {
    counters.lane_b_other += 1
  }
  if (result.lane_d_status === 'complete') {
    counters.lane_d_complete += 1
  } else {
    counters.lane_d_other += 1
  }
}

export function createEmailGateBackfillProgress(
  counters: EmailGateBackfillCounters,
  inboundCandidates: number
): EmailGateBackfillProgress {
  return {
    scanned: counters.scanned,
    processed: counters.processed,
    spam_blocked: counters.spam_blocked,
    failures: counters.failures,
    inbound_candidates: inboundCandidates,
  }
}
