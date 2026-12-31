import { describe, expect, it } from 'vitest'
import {
  evaluateIdentityPairs,
  evaluateM11Gate,
  evaluateMemoryPromotion,
} from './MemoryFirewallEvaluation'

describe('M11 evaluation scorecards', () => {
  it('measures false merges independently from review candidates', () => {
    const score = evaluateIdentityPairs([
      { pair_id: 'exact-1', expected_same: true, predicted_disposition: 'auto_accept' },
      { pair_id: 'ambiguous-1', expected_same: true, predicted_disposition: 'review' },
      { pair_id: 'different-1', expected_same: false, predicted_disposition: 'review' },
    ])
    expect(score.precision).toBe(1)
    expect(score.recall).toBe(0.5)
    expect(score.false_merge_rate).toBe(0)
    expect(score.duplicate_growth_rate).toBe(0)
    expect(score.review_rate).toBeCloseTo(2 / 3)
  })

  it('measures promotion precision, contradictions, and stale hits', () => {
    const score = evaluateMemoryPromotion([
      { case_id: 'good', expected_promotable: true, promoted: true },
      { case_id: 'blocked', expected_promotable: false, promoted: false, contradicted: true },
      { case_id: 'stale', expected_promotable: false, promoted: false, stale_hit: false },
    ])
    expect(score.promotion_precision).toBe(1)
    expect(score.promotion_recall).toBe(1)
    expect(score.contradiction_rate).toBe(0)
    expect(score.stale_memory_hit_rate).toBe(0)
  })

  it('fails the rollout gate on duplicate canonical growth or unsafe promoted memory', () => {
    const identity = evaluateIdentityPairs([
      {
        pair_id: 'same-1',
        canonical_key: 'person:1',
        expected_same: true,
        predicted_disposition: 'auto_accept',
      },
      {
        pair_id: 'same-2',
        canonical_key: 'person:1',
        expected_same: true,
        predicted_disposition: 'auto_accept',
      },
    ])
    const memory = evaluateMemoryPromotion([
      { case_id: 'unsafe', expected_promotable: false, promoted: true, contradicted: true },
      { case_id: 'stale', expected_promotable: false, promoted: false, stale_hit: true },
    ])

    expect(evaluateM11Gate({ identity, memory })).toEqual({
      passed: false,
      failures: expect.arrayContaining([
        'duplicate_growth_rate',
        'memory_promotion_precision',
        'contradiction_rate',
        'stale_memory_hit_rate',
      ]),
    })
  })

  it('passes the rollout gate for a conservative high-precision fixture', () => {
    const identity = evaluateIdentityPairs([
      { pair_id: 'exact-1', expected_same: true, predicted_disposition: 'auto_accept' },
      { pair_id: 'exact-2', expected_same: true, predicted_disposition: 'auto_accept' },
      { pair_id: 'ambiguous', expected_same: false, predicted_disposition: 'review' },
    ])
    const memory = evaluateMemoryPromotion([
      { case_id: 'supported', expected_promotable: true, promoted: true },
      { case_id: 'blocked', expected_promotable: false, promoted: false },
    ])

    expect(evaluateM11Gate({ identity, memory })).toEqual({ passed: true, failures: [] })
  })
})
