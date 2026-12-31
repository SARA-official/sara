/**
 * — the workspace reason chips have to lead with "this was skipped".
 *
 * The chip list is capped at six entries, so ordering is not cosmetic: if the skip chip sorted
 * below the lane chips it would fall off a busy row and the message would look processed.
 */
import { describe, expect, it } from 'vitest'
import { buildReasonChips } from './EmailGateEmailsService'
import { summarizeEmailProcessing } from './emailProcessingState'

function rowWith(overrides: Record<string, unknown>) {
  return {
    processing: summarizeEmailProcessing({ ai_processing_state: 'completed', flags: {} }),
    lane_a: {},
    lane_b: {},
    lane_d: {},
    ...overrides,
  }
}

describe('buildReasonChips', () => {
  it('leads with the skip chip and names the reason', () => {
    const chips = buildReasonChips(
      rowWith({
        processing: summarizeEmailProcessing({
          ai_processing_state: 'skipped',
          flags: { triage_step_status: { skipped_reason: 'bulk_band' } },
        }),
        lane_d: { importance_band: 'high', urgency_band: 'high' },
        lane_b: { route_decision: 'priority' },
      })
    )

    expect(chips[0]).toBe('skipped: Bulk band')
  })

  it('keeps the skip chip when the reason was never recorded', () => {
    const chips = buildReasonChips(
      rowWith({
        processing: summarizeEmailProcessing({ ai_processing_state: 'skipped', flags: {} }),
      })
    )

    expect(chips[0]).toBe('skipped: Reason not recorded')
  })

  it('survives the six-chip cap on a maximally busy row', () => {
    const chips = buildReasonChips(
      rowWith({
        processing: summarizeEmailProcessing({
          ai_processing_state: 'skipped',
          flags: { triage_step_status: { skipped_reason: 'sender_policy_deny' } },
        }),
        lane_a: { gate_decision: 'quarantine' },
        lane_b: { route_decision: 'suppress' },
        lane_d: {
          importance_band: 'high',
          urgency_band: 'high',
          takeover_status: 'suggested',
          sender_known: true,
          reciprocal_thread_count: 3,
        },
      })
    )

    expect(chips).toHaveLength(6)
    expect(chips[0]).toBe('skipped: Sender policy: deny')
  })

  it('flags a failed enrich run without claiming it was skipped', () => {
    const chips = buildReasonChips(
      rowWith({
        processing: summarizeEmailProcessing({ ai_processing_state: 'failed', flags: {} }),
      })
    )

    expect(chips).toContain('enrich failed')
    expect(chips.some((chip) => chip.startsWith('skipped'))).toBe(false)
  })

  it('adds no processing chip for an ordinary completed row', () => {
    const chips = buildReasonChips(rowWith({ lane_d: { importance_band: 'high' } }))
    expect(chips).toEqual(['high importance'])
  })
})
