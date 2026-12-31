/**
 * — the skip read model.
 *
 * The shapes exercised here are the ones measured on the shared dev database on 2026-08-14, not
 * invented fixtures: a modern skip with `triage_step_status`, a legacy skip with only
 * `flags.sender_policy`, a legacy skip with no evidence at all, and a completed row still carrying
 * a stale `skipped_reason`.
 */
import { describe, expect, it } from 'vitest'
import {
  UNRECORDED_SKIP_REASON_LABEL,
  labelForSkipReason,
  normalizeProcessingState,
  summarizeEmailProcessing,
  summarizeProcessingMetrics,
} from './emailProcessingState'

describe('summarizeEmailProcessing', () => {
  it('reads the recorded bulk-band skip straight off triage_step_status', () => {
    const summary = summarizeEmailProcessing({
      ai_processing_state: 'skipped',
      flags: {
        triage_step_status: {
          step_a_done: true,
          step_b_done: false,
          skipped_reason: 'bulk_band',
          generated_at: '2026-08-11T10:00:00.000Z',
        },
      },
    })

    expect(summary.is_skipped).toBe(true)
    expect(summary.skip_reason).toBe('bulk_band')
    expect(summary.skip_reason_source).toBe('triage_step_status')
    expect(summary.skip_reason_label).toBe('Bulk band')
    expect(summary.step_a_done).toBe(true)
    expect(summary.step_b_done).toBe(false)
    expect(summary.status_generated_at).toBe('2026-08-11T10:00:00.000Z')
  })

  it('carries the sender-policy evidence alongside a recorded sender_policy_deny skip', () => {
    const summary = summarizeEmailProcessing({
      ai_processing_state: 'skipped',
      flags: {
        sender_policy: { action: 'deny', source: 'tenant_rule', reason: 'newsletter domain' },
        triage_step_status: { skipped_reason: 'sender_policy_deny', step_a_done: true },
      },
    })

    expect(summary.skip_reason).toBe('sender_policy_deny')
    expect(summary.skip_reason_source).toBe('triage_step_status')
    expect(summary.sender_policy_action).toBe('deny')
    expect(summary.sender_policy_source).toBe('tenant_rule')
    expect(summary.sender_policy_reason).toBe('newsletter domain')
  })

  it('infers sender_policy_deny for the 511 legacy skips that only carry flags.sender_policy', () => {
    const summary = summarizeEmailProcessing({
      ai_processing_state: 'skipped',
      flags: { sender_policy: { action: 'deny', source: 'suggestion' } },
    })

    expect(summary.skip_reason).toBe('sender_policy_deny')
    expect(summary.skip_reason_source).toBe('sender_policy')
    expect(summary.skip_reason_detail).toContain('Derived from flags.sender_policy')
  })

  it('says the reason was never recorded rather than inventing one', () => {
    const summary = summarizeEmailProcessing({
      ai_processing_state: 'skipped',
      flags: { labels: ['INBOX'], has_attachments: false },
    })

    expect(summary.is_skipped).toBe(true)
    expect(summary.skip_reason).toBeNull()
    expect(summary.skip_reason_source).toBe('none')
    expect(summary.skip_reason_label).toBe(UNRECORDED_SKIP_REASON_LABEL)
  })

  it('ignores a stale skipped_reason on a row that is no longer skipped', () => {
    const summary = summarizeEmailProcessing({
      ai_processing_state: 'completed',
      flags: { triage_step_status: { skipped_reason: 'sender_policy_deny', step_b_done: true } },
    })

    expect(summary.is_skipped).toBe(false)
    expect(summary.skip_reason).toBeNull()
    expect(summary.skip_reason_source).toBeNull()
    expect(summary.skip_reason_label).toBeNull()
    expect(summary.step_b_done).toBe(true)
  })

  it('surfaces the Step B fallback evidence on a failed row', () => {
    const summary = summarizeEmailProcessing({
      ai_processing_state: 'failed',
      flags: {
        triage_step_status: {
          step_a_done: true,
          step_b_done: false,
          step_b_fallback_used: true,
          step_b_fallback_reason: 'AI Step B returned fallback output.',
        },
      },
    })

    expect(summary.state).toBe('failed')
    expect(summary.step_b_fallback_used).toBe(true)
    expect(summary.step_b_fallback_reason).toBe('AI Step B returned fallback output.')
  })

  it('tolerates null flags and an unknown state without throwing', () => {
    const summary = summarizeEmailProcessing({ ai_processing_state: 'weird', flags: null })
    expect(summary.state).toBeNull()
    expect(summary.is_skipped).toBe(false)
    expect(normalizeProcessingState(undefined)).toBeNull()
  })
})

describe('labelForSkipReason', () => {
  it('humanises an unknown reason token instead of dropping it', () => {
    expect(labelForSkipReason('some_future_reason')).toBe('Some future reason')
  })

  it('labels a missing reason honestly', () => {
    expect(labelForSkipReason(null)).toBe(UNRECORDED_SKIP_REASON_LABEL)
  })
})

describe('summarizeProcessingMetrics', () => {
  it('counts states, ranks skip reasons, and keeps unrecorded skips visible', () => {
    const metrics = summarizeProcessingMetrics([
      summarizeEmailProcessing({
        ai_processing_state: 'skipped',
        flags: { triage_step_status: { skipped_reason: 'bulk_band' } },
      }),
      summarizeEmailProcessing({
        ai_processing_state: 'skipped',
        flags: { triage_step_status: { skipped_reason: 'bulk_band' } },
      }),
      summarizeEmailProcessing({
        ai_processing_state: 'skipped',
        flags: { sender_policy: { action: 'deny' } },
      }),
      summarizeEmailProcessing({ ai_processing_state: 'skipped', flags: {} }),
      summarizeEmailProcessing({ ai_processing_state: 'completed', flags: {} }),
      summarizeEmailProcessing({ ai_processing_state: 'pending', flags: {} }),
      summarizeEmailProcessing({ ai_processing_state: null, flags: {} }),
    ])

    expect(metrics.skipped).toBe(4)
    expect(metrics.completed).toBe(1)
    expect(metrics.pending).toBe(1)
    expect(metrics.unknown_state).toBe(1)
    expect(metrics.skipped_without_reason).toBe(1)
    expect(metrics.skip_reasons).toEqual([
      { reason: 'bulk_band', label: 'Bulk band', count: 2 },
      { reason: 'sender_policy_deny', label: 'Sender policy: deny', count: 1 },
    ])
  })

  it('returns an empty reason list when nothing was skipped', () => {
    const metrics = summarizeProcessingMetrics([
      summarizeEmailProcessing({ ai_processing_state: 'completed', flags: {} }),
    ])
    expect(metrics.skip_reasons).toEqual([])
    expect(metrics.skipped).toBe(0)
  })
})
