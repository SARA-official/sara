/**
 * — how a skipped message reads on `/emails`.
 */
import { describe, expect, it } from 'vitest'
import type { EmailWorkspaceProcessing, EmailWorkspaceResponse } from '@/lib/api/email-gate-emails'
import {
  buildSkipReasonOptions,
  describeProcessing,
  processingStateLabel,
  processingTone,
  summarizeProcessingMetrics,
} from './processing-view'

function processing(overrides: Partial<EmailWorkspaceProcessing> = {}): EmailWorkspaceProcessing {
  return {
    state: 'completed',
    is_skipped: false,
    skip_reason: null,
    skip_reason_source: null,
    skip_reason_label: null,
    skip_reason_detail: null,
    step_a_done: true,
    step_b_done: true,
    step_b_fallback_used: null,
    step_b_fallback_reason: null,
    sender_policy_action: null,
    sender_policy_source: null,
    sender_policy_reason: null,
    status_generated_at: null,
    ...overrides,
  }
}

function metrics(
  overrides: Partial<EmailWorkspaceResponse['metrics']['processing']> = {}
): EmailWorkspaceResponse['metrics'] {
  return {
    total_rows: 10,
    processing: {
      pending: 0,
      processing: 0,
      completed: 0,
      failed: 0,
      skipped: 0,
      unknown_state: 0,
      skipped_without_reason: 0,
      skip_reasons: [],
      ...overrides,
    },
    lane_a: { keep: 0, quarantine: 0, drop: 0 },
    lane_b: { priority: 0, normal: 0, hold: 0, suppress: 0 },
    lane_d: {
      importance_high: 0,
      urgency_high: 0,
      takeover_suggested: 0,
      decision_complete: 0,
    },
    top_hats: [],
  }
}

describe('processingTone / processingStateLabel', () => {
  it('maps every state to a distinct tone', () => {
    expect(processingTone('skipped')).toBe('skipped')
    expect(processingTone('failed')).toBe('failed')
    expect(processingTone('pending')).toBe('pending')
    expect(processingTone('processing')).toBe('pending')
    expect(processingTone('completed')).toBe('complete')
    expect(processingTone(null)).toBe('unknown')
  })

  it('calls a completed enrich "Enriched", not "Completed"', () => {
    expect(processingStateLabel('completed')).toBe('Enriched')
    expect(processingStateLabel(null)).toBe('Unknown')
  })
})

describe('describeProcessing', () => {
  it('names the skip reason', () => {
    const described = describeProcessing(
      processing({
        state: 'skipped',
        is_skipped: true,
        skip_reason: 'bulk_band',
        skip_reason_label: 'Bulk band',
      })
    )

    expect(described).toEqual({ label: 'Skipped', detail: 'Bulk band', tone: 'skipped' })
  })

  it('says the reason was never recorded rather than showing an empty detail', () => {
    const described = describeProcessing(
      processing({ state: 'skipped', is_skipped: true, skip_reason_label: null })
    )
    expect(described.detail).toBe('Reason not recorded')
  })

  it('surfaces the Step B fallback reason on a failed row', () => {
    const described = describeProcessing(
      processing({
        state: 'failed',
        step_b_fallback_used: true,
        step_b_fallback_reason: 'AI Step B returned fallback output.',
      })
    )
    expect(described).toMatchObject({
      label: 'Failed',
      detail: 'AI Step B returned fallback output.',
      tone: 'failed',
    })
  })

  it('flags a completed row whose Step B never ran', () => {
    expect(describeProcessing(processing({ step_b_done: false })).detail).toBe('Step B not run')
  })

  it('adds no detail to an ordinary enriched row', () => {
    expect(describeProcessing(processing()).detail).toBeNull()
  })

  it('degrades to Unknown for a payload without the block', () => {
    expect(describeProcessing(null)).toMatchObject({ label: 'Unknown', tone: 'unknown' })
  })
})

describe('buildSkipReasonOptions', () => {
  it('builds options from the reasons actually present, with counts', () => {
    const options = buildSkipReasonOptions(
      metrics({
        skipped: 5,
        skip_reasons: [
          { reason: 'bulk_band', label: 'Bulk band', count: 3 },
          { reason: 'sender_policy_deny', label: 'Sender policy: deny', count: 1 },
        ],
        skipped_without_reason: 1,
      })
    )

    expect(options).toEqual([
      { value: '', label: 'All' },
      { value: 'bulk_band', label: 'Bulk band (3)' },
      { value: 'sender_policy_deny', label: 'Sender policy: deny (1)' },
      { value: 'unrecorded', label: 'Reason not recorded (1)' },
    ])
  })

  it('omits the unrecorded option when there is no blind spot', () => {
    const options = buildSkipReasonOptions(
      metrics({ skip_reasons: [{ reason: 'bulk_band', label: 'Bulk band', count: 2 }] })
    )
    expect(options.map((option) => option.value)).toEqual(['', 'bulk_band'])
  })

  it('returns just "All" when metrics are missing', () => {
    expect(buildSkipReasonOptions(null)).toEqual([{ value: '', label: 'All' }])
  })

  it('keeps the active selection listed once filtering has narrowed the metrics away', () => {
    const options = buildSkipReasonOptions(metrics({ skip_reasons: [] }), 'bulk_band')
    expect(options).toEqual([
      { value: '', label: 'All' },
      { value: 'bulk_band', label: 'Bulk band (0)' },
    ])
  })

  it('does not duplicate a selection the metrics already list', () => {
    const options = buildSkipReasonOptions(
      metrics({ skip_reasons: [{ reason: 'bulk_band', label: 'Bulk band', count: 3 }] }),
      'bulk_band'
    )
    expect(options.filter((option) => option.value === 'bulk_band')).toHaveLength(1)
  })

  it('keeps the unrecorded sentinel selectable when its count drops to zero', () => {
    const options = buildSkipReasonOptions(metrics(), 'unrecorded')
    expect(options[1]).toEqual({ value: 'unrecorded', label: 'Reason not recorded (0)' })
  })
})

describe('summarizeProcessingMetrics', () => {
  it('leads with the skip count and calls out unrecorded reasons', () => {
    expect(
      summarizeProcessingMetrics(
        metrics({ skipped: 12, failed: 2, pending: 4, skipped_without_reason: 9 })
      )
    ).toBe('12 skipped · 2 failed · 4 pending (9 skipped without a recorded reason)')
  })

  it('omits zero buckets', () => {
    expect(summarizeProcessingMetrics(metrics({ failed: 1 }))).toBe('1 failed')
  })

  it('returns null when everything was enriched cleanly', () => {
    expect(summarizeProcessingMetrics(metrics({ completed: 10 }))).toBeNull()
    expect(summarizeProcessingMetrics(null)).toBeNull()
  })
})
