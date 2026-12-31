export interface IdentityEvaluationPair {
  pair_id: string
  expected_same: boolean
  predicted_disposition: 'auto_accept' | 'review' | 'reject'
  canonical_key?: string
}

export interface MemoryPromotionEvaluationCase {
  case_id: string
  expected_promotable: boolean
  promoted: boolean
  stale_hit?: boolean
  contradicted?: boolean
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 1 : numerator / denominator
}

export function evaluateIdentityPairs(pairs: IdentityEvaluationPair[]) {
  const auto = pairs.filter((pair) => pair.predicted_disposition === 'auto_accept')
  const truePositive = auto.filter((pair) => pair.expected_same).length
  const falsePositive = auto.filter((pair) => !pair.expected_same).length
  const expectedSame = pairs.filter((pair) => pair.expected_same).length
  const canonicalKeys = auto.map((pair) => pair.canonical_key ?? pair.pair_id)
  const duplicateCount = canonicalKeys.length - new Set(canonicalKeys).size
  return {
    pair_count: pairs.length,
    precision: ratio(truePositive, truePositive + falsePositive),
    recall: ratio(truePositive, expectedSame),
    false_merge_rate: ratio(falsePositive, auto.length),
    duplicate_growth_rate: ratio(duplicateCount, canonicalKeys.length),
    review_rate: ratio(
      pairs.filter((pair) => pair.predicted_disposition === 'review').length,
      pairs.length
    ),
  }
}

export function evaluateMemoryPromotion(cases: MemoryPromotionEvaluationCase[]) {
  const promoted = cases.filter((item) => item.promoted)
  const correct = promoted.filter((item) => item.expected_promotable).length
  const expectedPromotable = cases.filter((item) => item.expected_promotable).length
  return {
    case_count: cases.length,
    promotion_precision: ratio(correct, promoted.length),
    promotion_recall: ratio(correct, expectedPromotable),
    contradiction_rate: ratio(promoted.filter((item) => item.contradicted).length, promoted.length),
    stale_memory_hit_rate: ratio(cases.filter((item) => item.stale_hit).length, cases.length),
  }
}

export const M11_EVALUATION_THRESHOLDS = {
  identity_precision_min: 0.995,
  identity_recall_min: 0.85,
  false_merge_rate_max: 0.001,
  duplicate_growth_rate_max: 0.01,
  memory_promotion_precision_min: 0.99,
  memory_promotion_recall_min: 0.9,
  contradiction_rate_max: 0,
  stale_memory_hit_rate_max: 0,
} as const

export function evaluateM11Gate(input: {
  identity: ReturnType<typeof evaluateIdentityPairs>
  memory: ReturnType<typeof evaluateMemoryPromotion>
}) {
  const failures: string[] = []
  if (input.identity.precision < M11_EVALUATION_THRESHOLDS.identity_precision_min) {
    failures.push('identity_precision')
  }
  if (input.identity.recall < M11_EVALUATION_THRESHOLDS.identity_recall_min) {
    failures.push('identity_recall')
  }
  if (input.identity.false_merge_rate > M11_EVALUATION_THRESHOLDS.false_merge_rate_max) {
    failures.push('false_merge_rate')
  }
  if (input.identity.duplicate_growth_rate > M11_EVALUATION_THRESHOLDS.duplicate_growth_rate_max) {
    failures.push('duplicate_growth_rate')
  }
  if (input.memory.promotion_precision < M11_EVALUATION_THRESHOLDS.memory_promotion_precision_min) {
    failures.push('memory_promotion_precision')
  }
  if (input.memory.promotion_recall < M11_EVALUATION_THRESHOLDS.memory_promotion_recall_min) {
    failures.push('memory_promotion_recall')
  }
  if (input.memory.contradiction_rate > M11_EVALUATION_THRESHOLDS.contradiction_rate_max) {
    failures.push('contradiction_rate')
  }
  if (input.memory.stale_memory_hit_rate > M11_EVALUATION_THRESHOLDS.stale_memory_hit_rate_max) {
    failures.push('stale_memory_hit_rate')
  }
  return { passed: failures.length === 0, failures }
}
