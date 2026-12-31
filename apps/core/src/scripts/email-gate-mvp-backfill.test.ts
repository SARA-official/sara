import { describe, expect, it } from 'vitest'

import {
  accountEmailGateBackfillResult,
  createEmailGateBackfillCounters,
  createEmailGateBackfillProgress,
} from './email-gate-mvp-backfill-accounting'
import type { EmailGateProductionProcessSummary } from '../services/EmailGateProductionService'

function createResult(
  overrides: Partial<EmailGateProductionProcessSummary> = {}
): EmailGateProductionProcessSummary {
  return {
    tenant_id: 'tenant-1',
    user_id: 'user-1',
    message_id: 'message-1',
    spam_state: 'done',
    lane_a_decision: 'keep_normal',
    lane_b_status: 'complete',
    lane_d_status: 'complete',
    skipped_reason: null,
    duration_ms: 5,
    ...overrides,
  }
}

describe('email gate MVP backfill accounting', () => {
  it('accounts spam_not_done as blocked without reporting downstream processing', () => {
    const counters = createEmailGateBackfillCounters()

    accountEmailGateBackfillResult(
      counters,
      createResult({
        spam_state: 'error',
        lane_a_decision: null,
        lane_b_status: null,
        lane_d_status: null,
        skipped_reason: 'spam_not_done',
      })
    )

    expect(counters).toMatchObject({
      processed: 0,
      spam_blocked: 1,
      lane_a_keep: 0,
      lane_a_non_keep: 0,
      lane_b_complete: 0,
      lane_b_other: 0,
      lane_d_complete: 0,
      lane_d_other: 0,
      failures: 0,
    })
  })

  it('preserves completed keep-lane accounting', () => {
    const counters = createEmailGateBackfillCounters()

    accountEmailGateBackfillResult(counters, createResult())

    expect(counters).toMatchObject({
      processed: 1,
      lane_a_keep: 1,
      lane_a_non_keep: 0,
      lane_b_complete: 1,
      lane_b_other: 0,
      lane_d_complete: 1,
      lane_d_other: 0,
      failures: 0,
    })
  })

  it('preserves completed non-keep and non-complete lane accounting', () => {
    const counters = createEmailGateBackfillCounters()

    accountEmailGateBackfillResult(
      counters,
      createResult({
        lane_a_decision: 'archive',
        lane_b_status: 'skipped',
        lane_d_status: 'skipped',
      })
    )

    expect(counters).toMatchObject({
      processed: 1,
      lane_a_keep: 0,
      lane_a_non_keep: 1,
      lane_b_complete: 0,
      lane_b_other: 1,
      lane_d_complete: 0,
      lane_d_other: 1,
      failures: 0,
    })
  })

  it('includes spam-blocked accounting in the progress report shape', () => {
    const counters = createEmailGateBackfillCounters()
    counters.scanned = 3
    counters.processed = 1
    counters.spam_blocked = 2

    expect(createEmailGateBackfillProgress(counters, 9)).toEqual({
      scanned: 3,
      processed: 1,
      spam_blocked: 2,
      failures: 0,
      inbound_candidates: 9,
    })
  })
})
