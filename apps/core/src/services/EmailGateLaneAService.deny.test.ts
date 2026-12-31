import { describe, expect, it } from 'vitest'
import {
  resolveGateDecision,
  type GateDecisionInput,
  type GateDecisionOutcome,
} from './EmailGateLaneAService'

/**
 * Candidate 4(a) of docs/email-inbound/findings/triage-quality-2026-08-10.md.
 *
 * Measured before this change: `email_sender_policy.action = 'deny'` was worth -30 trust against a
 * base of 50 plus up to +24 for auth passes, so it never reached the drop threshold of 15 or the
 * quarantine threshold of 30 — all 2,938 messages from the 34 actively denied senders came out
 * KEEP. These tests pin the new rung order, and pin that turning the setting off restores exactly
 * the old ladder.
 *
 * Thresholds below are the shipped Lane A defaults, asserted as literals on purpose.
 */

function decide(overrides: Partial<GateDecisionInput> = {}): GateDecisionOutcome {
  return resolveGateDecision({
    extraction_status: 'complete',
    trust_score: 60,
    relevance_hint_score: 0,
    salvage_candidate_flag: false,
    quarantine_conflict_flag: false,
    sender_policy_action: null,
    deny_decisive_enabled: true,
    trust_drop_threshold: 15,
    trust_quarantine_threshold: 30,
    relevance_keep_high_threshold: 70,
    relevance_keep_normal_threshold: 35,
    ...overrides,
  })
}

describe('resolveGateDecision — decisive deny', () => {
  it('a denied sender drops instead of keeping, at the trust score the old nudge actually produced', () => {
    // 50 base - 30 deny + 24 auth = 44, which is the shape that kept every measured denied message.
    const result = decide({ sender_policy_action: 'deny', trust_score: 44 })
    expect(result).toEqual({ decision: 'drop', deny_decisive: true })
  })

  it('a denied sender drops even with a keep-level relevance score', () => {
    expect(decide({ sender_policy_action: 'deny', relevance_hint_score: 100 })).toEqual({
      decision: 'drop',
      deny_decisive: true,
    })
  })

  it('deny outranks the extraction fallback', () => {
    expect(
      decide({ sender_policy_action: 'deny', extraction_status: 'unavailable' }).decision
    ).toBe('drop')
    expect(decide({ sender_policy_action: 'deny', extraction_status: 'error' }).decision).toBe(
      'drop'
    )
  })

  it('the quarantine-conflict machinery does not rescue a denied sender', () => {
    const result = decide({
      sender_policy_action: 'deny',
      trust_score: 20,
      quarantine_conflict_flag: true,
      salvage_candidate_flag: true,
    })
    expect(result).toEqual({ decision: 'drop', deny_decisive: true })
  })

  it('still quarantines an undenied low-trust message that has conflicting keep-signals', () => {
    expect(decide({ trust_score: 20, quarantine_conflict_flag: true })).toEqual({
      decision: 'quarantine',
      deny_decisive: false,
    })
  })
})

describe('resolveGateDecision — allow and review are unaffected', () => {
  it.each(['allow', 'review', null] as const)('%s keeps a normal message', (action) => {
    expect(decide({ sender_policy_action: action })).toEqual({
      decision: 'keep_low',
      deny_decisive: false,
    })
  })

  it('allow and review never set deny_decisive, whatever the rest of the ladder does', () => {
    expect(decide({ sender_policy_action: 'allow', relevance_hint_score: 80 })).toEqual({
      decision: 'keep_high',
      deny_decisive: false,
    })
    expect(decide({ sender_policy_action: 'review', trust_score: 10 })).toEqual({
      decision: 'drop',
      deny_decisive: false,
    })
  })
})

describe('resolveGateDecision — the setting is a real off switch', () => {
  it('with the setting off, deny falls back to the pre-Candidate-4 keep', () => {
    const result = decide({
      sender_policy_action: 'deny',
      trust_score: 44,
      deny_decisive_enabled: false,
    })
    expect(result).toEqual({ decision: 'keep_low', deny_decisive: false })
  })

  it('with the setting off, a denied sender can still be quarantine-rescued', () => {
    expect(
      decide({
        sender_policy_action: 'deny',
        trust_score: 20,
        quarantine_conflict_flag: true,
        deny_decisive_enabled: false,
      })
    ).toEqual({ decision: 'quarantine', deny_decisive: false })
  })

  it('the setting on its own changes nothing for an undenied sender', () => {
    for (const enabled of [true, false]) {
      expect(decide({ deny_decisive_enabled: enabled, relevance_hint_score: 40 })).toEqual({
        decision: 'keep_normal',
        deny_decisive: false,
      })
    }
  })
})

describe('resolveGateDecision — the untouched rungs still hold', () => {
  it('review_fallback on a failed extraction', () => {
    expect(decide({ extraction_status: 'unavailable' }).decision).toBe('review_fallback')
    expect(decide({ extraction_status: 'error' }).decision).toBe('review_fallback')
    expect(decide({ extraction_status: 'headers_only' }).decision).toBe('keep_low')
  })

  it('drops below the drop threshold regardless of conflict signals', () => {
    expect(decide({ trust_score: 14, quarantine_conflict_flag: true }).decision).toBe('drop')
  })

  it('drops between drop and quarantine thresholds without conflict signals', () => {
    expect(decide({ trust_score: 20 }).decision).toBe('drop')
  })

  it('keeps by relevance band', () => {
    expect(decide({ relevance_hint_score: 70 }).decision).toBe('keep_high')
    expect(decide({ relevance_hint_score: 35 }).decision).toBe('keep_normal')
    expect(decide({ relevance_hint_score: 34 }).decision).toBe('keep_low')
    expect(decide({ relevance_hint_score: 0, salvage_candidate_flag: true }).decision).toBe(
      'keep_normal'
    )
  })
})
