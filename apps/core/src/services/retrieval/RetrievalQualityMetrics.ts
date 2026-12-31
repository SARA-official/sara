export const RETRIEVAL_QUALITY_METRICS_VERSION = 'sara.retrieval-quality-metrics.v1'

export interface RetrievalQualityFixture {
  fixture_id: string
  ranked_refs: string[]
  relevant_refs: string[]
  cited_refs?: string[]
  stale_refs?: string[]
  k: number
}

export interface RetrievalQualityMetrics {
  schema: typeof RETRIEVAL_QUALITY_METRICS_VERSION
  fixture_id: string
  k: number
  recall_at_k: number
  precision_at_k: number
  mean_reciprocal_rank: number
  ndcg_at_k: number
  context_precision: number
  context_recall: number
  stale_hit_rate: number
  citation_coverage: number
}

export interface RetrievalQualityThresholds {
  min_recall_at_k: number
  min_precision_at_k: number
  min_mean_reciprocal_rank: number
  min_ndcg_at_k: number
  min_citation_coverage: number
  max_stale_hit_rate: number
}

export interface RetrievalQualityGateResult {
  passed: boolean
  failures: Array<{ metric: keyof RetrievalQualityMetrics; actual: number; threshold: number }>
}

function boundedRatio(numerator: number, denominator: number): number {
  return denominator > 0 ? Math.max(0, Math.min(1, numerator / denominator)) : 0
}

function unique(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))]
}

export function calculateRetrievalQualityMetrics(
  fixture: RetrievalQualityFixture
): RetrievalQualityMetrics {
  const k = Math.max(1, Math.floor(fixture.k))
  const ranked = unique(fixture.ranked_refs).slice(0, k)
  const relevant = new Set(unique(fixture.relevant_refs))
  const cited = new Set(unique(fixture.cited_refs ?? []))
  const stale = new Set(unique(fixture.stale_refs ?? []))
  const relevantRetrieved = ranked.filter((ref) => relevant.has(ref))
  const firstRelevantRank = ranked.findIndex((ref) => relevant.has(ref))
  const dcg = ranked.reduce(
    (total, ref, index) => total + (relevant.has(ref) ? 1 / Math.log2(index + 2) : 0),
    0
  )
  const idealCount = Math.min(relevant.size, k)
  const idealDcg = Array.from({ length: idealCount }).reduce<number>(
    (total, _value, index) => total + 1 / Math.log2(index + 2),
    0
  )
  const citedRelevant = [...relevant].filter((ref) => cited.has(ref)).length

  return {
    schema: RETRIEVAL_QUALITY_METRICS_VERSION,
    fixture_id: fixture.fixture_id,
    k,
    recall_at_k: boundedRatio(relevantRetrieved.length, relevant.size),
    precision_at_k: boundedRatio(relevantRetrieved.length, ranked.length),
    mean_reciprocal_rank: firstRelevantRank >= 0 ? 1 / (firstRelevantRank + 1) : 0,
    ndcg_at_k: boundedRatio(dcg, idealDcg),
    context_precision: boundedRatio(relevantRetrieved.length, ranked.length),
    context_recall: boundedRatio(relevantRetrieved.length, relevant.size),
    stale_hit_rate: boundedRatio(ranked.filter((ref) => stale.has(ref)).length, ranked.length),
    citation_coverage: boundedRatio(citedRelevant, relevant.size),
  }
}

export function evaluateRetrievalQualityGate(
  metrics: RetrievalQualityMetrics,
  thresholds: RetrievalQualityThresholds
): RetrievalQualityGateResult {
  const failures: RetrievalQualityGateResult['failures'] = []
  const minimums: Array<[keyof RetrievalQualityMetrics, number, number]> = [
    ['recall_at_k', metrics.recall_at_k, thresholds.min_recall_at_k],
    ['precision_at_k', metrics.precision_at_k, thresholds.min_precision_at_k],
    ['mean_reciprocal_rank', metrics.mean_reciprocal_rank, thresholds.min_mean_reciprocal_rank],
    ['ndcg_at_k', metrics.ndcg_at_k, thresholds.min_ndcg_at_k],
    ['citation_coverage', metrics.citation_coverage, thresholds.min_citation_coverage],
  ]
  for (const [metric, actual, threshold] of minimums) {
    if (actual < threshold) failures.push({ metric, actual, threshold })
  }
  if (metrics.stale_hit_rate > thresholds.max_stale_hit_rate) {
    failures.push({
      metric: 'stale_hit_rate',
      actual: metrics.stale_hit_rate,
      threshold: thresholds.max_stale_hit_rate,
    })
  }
  return { passed: failures.length === 0, failures }
}
