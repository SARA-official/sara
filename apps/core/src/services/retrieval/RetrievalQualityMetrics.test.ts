import { describe, expect, it } from 'vitest'
import {
  calculateRetrievalQualityMetrics,
  evaluateRetrievalQualityGate,
} from './RetrievalQualityMetrics'

describe('Retrieval quality metrics', () => {
  it('calculates ranking, context, staleness, and citation metrics from stable refs', () => {
    const metrics = calculateRetrievalQualityMetrics({
      fixture_id: 'fixture-1',
      ranked_refs: ['object:relevant-a', 'object:noise', 'object:relevant-b'],
      relevant_refs: ['object:relevant-a', 'object:relevant-b'],
      cited_refs: ['object:relevant-a', 'object:relevant-b'],
      stale_refs: ['object:noise'],
      k: 3,
    })

    expect(metrics.recall_at_k).toBe(1)
    expect(metrics.precision_at_k).toBeCloseTo(2 / 3)
    expect(metrics.mean_reciprocal_rank).toBe(1)
    expect(metrics.ndcg_at_k).toBeGreaterThan(0.9)
    expect(metrics.stale_hit_rate).toBeCloseTo(1 / 3)
    expect(metrics.citation_coverage).toBe(1)
  })

  it('fails promotion when a ranking threshold or stale-hit ceiling is violated', () => {
    const metrics = calculateRetrievalQualityMetrics({
      fixture_id: 'fixture-2',
      ranked_refs: ['object:stale', 'object:noise'],
      relevant_refs: ['object:missing'],
      cited_refs: [],
      stale_refs: ['object:stale'],
      k: 2,
    })
    const gate = evaluateRetrievalQualityGate(metrics, {
      min_recall_at_k: 0.8,
      min_precision_at_k: 0.5,
      min_mean_reciprocal_rank: 0.5,
      min_ndcg_at_k: 0.7,
      min_citation_coverage: 0.8,
      max_stale_hit_rate: 0,
    })

    expect(gate.passed).toBe(false)
    expect(gate.failures.map((failure) => failure.metric)).toEqual(
      expect.arrayContaining([
        'recall_at_k',
        'precision_at_k',
        'mean_reciprocal_rank',
        'ndcg_at_k',
        'citation_coverage',
        'stale_hit_rate',
      ])
    )
  })

  it('does not convert ranking metrics into probability-like confidence', () => {
    const metrics = calculateRetrievalQualityMetrics({
      fixture_id: 'fixture-3',
      ranked_refs: ['object:a'],
      relevant_refs: ['object:a'],
      cited_refs: ['object:a'],
      k: 1,
    })

    expect(metrics.schema).toBe('sara.retrieval-quality-metrics.v1')
    expect(metrics).not.toHaveProperty('confidence')
  })
})
