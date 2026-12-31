import { createHash } from 'node:crypto'

import { z } from 'zod'

import {
  oneSidedWilson95,
  type AtomicUnitWilsonInterval,
} from '../../atomic-units/AtomicUnitShadowEvaluationService'
import {
  hashRepresentativeEvidence,
  representativeAdjudicationMethodSchema,
  representativeAdjudicationProtocolSchema,
  representativeObservationReviewSchema,
} from '../../atomic-units/promotion/RepresentativeEvidenceContracts'
import type { RepresentativeEvaluationIdentity } from '../../atomic-units/promotion/RepresentativeEvidenceAdjudicationContracts'

export const MEMORY_FIREWALL_REPRESENTATIVE_CORPUS_SCHEMA =
  'sara.memory-firewall.m11-representative-corpus.v1' as const

const hash = z.string().regex(/^[a-f0-9]{64}$/)
const confidence = z
  .object({
    kind: z.enum(['calibrated_probability', 'ranking_only']),
    score: z.number().min(0).max(1),
    calibration_ref: z.string().trim().min(1).max(300).nullable(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.kind === 'calibrated_probability' && value.calibration_ref === null) {
      context.addIssue({
        code: 'custom',
        message: 'Calibrated probability requires calibration_ref.',
      })
    }
    if (value.kind === 'ranking_only' && value.calibration_ref !== null) {
      context.addIssue({
        code: 'custom',
        message: 'Ranking-only scores cannot carry calibration_ref.',
      })
    }
  })

const representativeBase = {
  observation_id: z.string().trim().min(1).max(300),
  independent_source_hash: hash,
  source_class: z.string().trim().min(1).max(100),
  confidence,
}

export const memoryFirewallIdentityRepresentativeObservationSchema = z
  .object({
    ...representativeBase,
    kind: z.literal('identity'),
    expected_same: z.boolean(),
    predicted_disposition: z.enum(['auto_accept', 'review', 'reject']),
    expected_cluster_hash: hash,
    predicted_cluster_hash: hash.nullable(),
    duplicate_created: z.boolean(),
  })
  .strict()

export const memoryFirewallMemoryRepresentativeObservationSchema = z
  .object({
    ...representativeBase,
    kind: z.literal('memory'),
    expected_promotable: z.boolean(),
    promoted: z.boolean(),
    contradicted_at_promotion: z.boolean(),
    stale_memory_hit: z.boolean(),
    reuse_eligible: z.boolean(),
    reused: z.boolean(),
    reuse_won: z.boolean(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.reuse_won && (!value.reuse_eligible || !value.reused)) {
      context.addIssue({ code: 'custom', message: 'A reuse win requires eligible reused memory.' })
    }
  })

export const memoryFirewallRepresentativeCorpusSchema = z
  .object({
    schema: z.literal(MEMORY_FIREWALL_REPRESENTATIVE_CORPUS_SCHEMA),
    corpus_id: z.string().trim().min(1).max(300),
    corpus_hash: hash,
    pack_hash: hash,
    captured_at: z.string().datetime({ offset: true }),
    provenance: z
      .object({
        kind: z.enum(['representative_held_out', 'production_safe_canary']),
        locked: z.literal(true),
        redacted: z.literal(true),
        used_for_model_or_prompt_selection: z.literal(false),
        synthetic_policy_fixture: z.literal(false),
        tenant_scope_hash: hash,
        review_policy_hash: hash,
        trusted_reviewer_registry_hash: hash,
        evaluation_identity_hash: hash,
        build_identity_hash: hash,
        producer_prompt_hash: hash,
        producer_model_identity_hash: hash,
        judge_prompt_hash: hash,
        judge_model_identity_hash: hash,
        source_snapshot_hash: hash,
        request_profile_hash: hash,
        request_hash: hash,
        manifest_hash: hash,
        split_assignment_hash: hash,
        producer_bundle_hash: hash,
        judge_bundle_hash: hash,
        packet_hash: hash,
        disposition_hash: hash,
        adjudication: z
          .object({
            method: representativeAdjudicationMethodSchema,
            review_protocol_hash: hash,
            review_protocol: representativeAdjudicationProtocolSchema,
            blindness_proven: z.boolean(),
            adjudicator_id_hash: hash,
            signature_hash: hash,
            reviewer_key_fingerprint: hash,
            review_evidence_hash: hash,
            critical_diffs_reviewed: z.literal(true),
            audited_observation_count: z.number().int().min(1).max(10_000),
          })
          .strict(),
        observation_reviews: z.array(representativeObservationReviewSchema).min(1).max(10_000),
      })
      .strict(),
    observations: z
      .array(
        z.discriminatedUnion('kind', [
          memoryFirewallIdentityRepresentativeObservationSchema,
          memoryFirewallMemoryRepresentativeObservationSchema,
        ])
      )
      .max(10_000),
  })
  .strict()
  .superRefine((corpus, context) => {
    if (
      corpus.provenance.adjudication.method !==
      corpus.provenance.adjudication.review_protocol.method
    ) {
      context.addIssue({
        code: 'custom',
        path: ['provenance', 'adjudication', 'method'],
        message: 'M11 adjudication method must match the signed review protocol.',
      })
    }
    if (
      corpus.provenance.adjudication.blindness_proven !==
      corpus.provenance.adjudication.review_protocol.blindness_proven
    ) {
      context.addIssue({
        code: 'custom',
        path: ['provenance', 'adjudication', 'blindness_proven'],
        message: 'M11 blindness proof must match the signed review protocol.',
      })
    }
    if (
      corpus.provenance.adjudication.review_protocol_hash !==
      hashRepresentativeEvidence(corpus.provenance.adjudication.review_protocol)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['provenance', 'adjudication', 'review_protocol_hash'],
        message: 'M11 adjudication review protocol hash is stale.',
      })
    }
    const ids = new Set<string>()
    const independent = new Set<string>()
    const reviews = new Map(
      corpus.provenance.observation_reviews.map((review) => [review.observation_hash, review])
    )
    if (reviews.size !== corpus.provenance.observation_reviews.length) {
      context.addIssue({ code: 'custom', message: 'Duplicate M11 observation safety review.' })
    }
    for (const observation of corpus.observations) {
      if (!reviews.has(hashRepresentativeEvidence(observation))) {
        context.addIssue({
          code: 'custom',
          message: 'M11 observation lacks signed safety provenance.',
        })
      }
      if (
        corpus.provenance.kind === 'production_safe_canary' &&
        observation.confidence.kind === 'calibrated_probability'
      ) {
        context.addIssue({
          code: 'custom',
          message: 'Production-safe canaries supplement but cannot calibrate held-out scores.',
        })
      }
      if (ids.has(observation.observation_id)) {
        context.addIssue({
          code: 'custom',
          message: `Duplicate observation id: ${observation.observation_id}`,
        })
      }
      ids.add(observation.observation_id)
      const identity = `${observation.kind}\u001f${observation.independent_source_hash}`
      if (independent.has(identity)) {
        context.addIssue({
          code: 'custom',
          message: `Duplicate independent ${observation.kind} source observation.`,
        })
      }
      independent.add(identity)
    }
  })

export type MemoryFirewallRepresentativeCorpus = z.infer<
  typeof memoryFirewallRepresentativeCorpusSchema
>

export function assertMemoryFirewallRepresentativeEvaluationIdentity(input: {
  corpus: MemoryFirewallRepresentativeCorpus
  expected: RepresentativeEvaluationIdentity
}): void {
  if (
    input.corpus.provenance.evaluation_identity_hash !== hashRepresentativeEvidence(input.expected)
  ) {
    throw new Error('M11 representative corpus has a stale evaluation identity binding.')
  }
  const actual = {
    tenant_scope_hash: input.corpus.provenance.tenant_scope_hash,
    build_identity_hash: input.corpus.provenance.build_identity_hash,
    au3_pack_hash: input.expected.au3_pack_hash,
    m11_pack_hash: input.corpus.pack_hash,
    adjudication_method: input.corpus.provenance.adjudication.method,
    review_protocol_hash: input.corpus.provenance.adjudication.review_protocol_hash,
    producer_bundle_hash: input.corpus.provenance.producer_bundle_hash,
    producer_prompt_hash: input.corpus.provenance.producer_prompt_hash,
    producer_model_identity_hash: input.corpus.provenance.producer_model_identity_hash,
    judge_bundle_hash: input.corpus.provenance.judge_bundle_hash,
    judge_prompt_hash: input.corpus.provenance.judge_prompt_hash,
    judge_model_identity_hash: input.corpus.provenance.judge_model_identity_hash,
    source_snapshot_hash: input.corpus.provenance.source_snapshot_hash,
    request_profile_hash: input.corpus.provenance.request_profile_hash,
    request_hash: input.corpus.provenance.request_hash,
    manifest_hash: input.corpus.provenance.manifest_hash,
  }
  if (hashRepresentativeEvidence(actual) !== hashRepresentativeEvidence(input.expected)) {
    throw new Error('M11 representative corpus has a stale evaluation identity binding.')
  }
}

function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw new Error('Representative corpus contains a non-finite number.')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (!value || typeof value !== 'object') throw new Error('Representative corpus is not JSON.')
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
    .join(',')}}`
}

export function memoryFirewallRepresentativeCorpusContentHash(
  corpus: Omit<MemoryFirewallRepresentativeCorpus, 'corpus_hash'>
): string {
  return createHash('sha256').update(canonicalJson(corpus)).digest('hex')
}

export interface MemoryFirewallCalibrationMetrics {
  semantics: 'calibrated_probability' | 'ranking_only' | 'mixed' | 'missing'
  calibrated_observations: number
  expected_calibration_error: number | null
  maximum_calibration_error: number | null
  brier_score: number | null
  base_rate_brier_score: number | null
  reliability_bins: readonly Readonly<{
    count: number
    average_score: number
    observed_rate: number
  }>[]
}

export interface MemoryFirewallRepresentativeMetrics {
  identity: Readonly<{
    observations: number
    candidate_matches: number
    candidate_true_matches: number
    candidate_recall: number | null
    candidate_recall_wilson: AtomicUnitWilsonInterval
    predicted_merges: number
    expected_matches: number
    automatic_merge_recall: number | null
    automatic_merge_recall_wilson: AtomicUnitWilsonInterval
    pairwise_precision: number | null
    pairwise_recall: number | null
    pairwise_precision_wilson: AtomicUnitWilsonInterval
    pairwise_recall_wilson: AtomicUnitWilsonInterval
    false_merges: number
    false_merge_rate: number | null
    duplicate_growth_rate: number | null
    cluster_purity: number | null
  }>
  memory: Readonly<{
    observations: number
    promoted: number
    expected_promotable: number
    promotion_precision: number | null
    promotion_recall: number | null
    promotion_precision_wilson: AtomicUnitWilsonInterval
    promotion_recall_wilson: AtomicUnitWilsonInterval
    contradiction_rate: number | null
    stale_memory_rate: number | null
    reuse_win_rate: number | null
    reuse_win_wilson: AtomicUnitWilsonInterval
  }>
  calibration: Readonly<
    MemoryFirewallCalibrationMetrics & {
      by_kind: Readonly<{
        identity: MemoryFirewallCalibrationMetrics
        memory: MemoryFirewallCalibrationMetrics
      }>
    }
  >
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator
}

function calibration(
  observations: MemoryFirewallRepresentativeCorpus['observations']
): MemoryFirewallCalibrationMetrics {
  const calibrated = observations.filter(
    (item) => item.confidence.kind === 'calibrated_probability'
  )
  const ranking = observations.length - calibrated.length
  const semantics =
    calibrated.length > 0 && ranking > 0
      ? 'mixed'
      : calibrated.length > 0
        ? 'calibrated_probability'
        : ranking > 0
          ? 'ranking_only'
          : 'missing'
  if (calibrated.length === 0) {
    return {
      semantics,
      calibrated_observations: 0,
      expected_calibration_error: null,
      maximum_calibration_error: null,
      brier_score: null,
      base_rate_brier_score: null,
      reliability_bins: [],
    }
  }

  const ordered = [...calibrated].sort(
    (left, right) => left.confidence.score - right.confidence.score
  )
  const bins = Array.from({ length: Math.min(10, ordered.length) }, () => [] as typeof ordered)
  ordered.forEach((item, index) =>
    bins[Math.min(bins.length - 1, Math.floor((index * bins.length) / ordered.length))]!.push(item)
  )
  const outcome = (item: (typeof calibrated)[number]) =>
    item.kind === 'identity' ? item.expected_same : item.expected_promotable
  const reliabilityBins = bins.map((entries) => ({
    count: entries.length,
    average_score: entries.reduce((sum, item) => sum + item.confidence.score, 0) / entries.length,
    observed_rate: entries.filter(outcome).length / entries.length,
  }))
  const baseRate = calibrated.filter(outcome).length / calibrated.length
  return {
    semantics,
    calibrated_observations: calibrated.length,
    expected_calibration_error:
      reliabilityBins.reduce(
        (sum, bin) => sum + bin.count * Math.abs(bin.average_score - bin.observed_rate),
        0
      ) / calibrated.length,
    maximum_calibration_error: Math.max(
      ...reliabilityBins.map((bin) => Math.abs(bin.average_score - bin.observed_rate))
    ),
    brier_score:
      calibrated.reduce(
        (sum, item) => sum + (item.confidence.score - (outcome(item) ? 1 : 0)) ** 2,
        0
      ) / calibrated.length,
    base_rate_brier_score:
      calibrated.reduce((sum, item) => sum + (baseRate - (outcome(item) ? 1 : 0)) ** 2, 0) /
      calibrated.length,
    reliability_bins: reliabilityBins,
  }
}

function clusterPurity(
  observations: Extract<
    MemoryFirewallRepresentativeCorpus['observations'][number],
    { kind: 'identity' }
  >[]
): number | null {
  const assigned = observations.filter((item) => item.predicted_cluster_hash !== null)
  if (assigned.length === 0) return null
  const clusters = new Map<string, Map<string, number>>()
  for (const item of assigned) {
    const predicted = item.predicted_cluster_hash!
    const expectedCounts = clusters.get(predicted) ?? new Map<string, number>()
    expectedCounts.set(
      item.expected_cluster_hash,
      (expectedCounts.get(item.expected_cluster_hash) ?? 0) + 1
    )
    clusters.set(predicted, expectedCounts)
  }
  const pureAssignments = [...clusters.values()].reduce(
    (sum, counts) => sum + Math.max(...counts.values()),
    0
  )
  return pureAssignments / assigned.length
}

export function evaluateMemoryFirewallRepresentativeCorpus(value: unknown): Readonly<{
  corpus: MemoryFirewallRepresentativeCorpus
  metrics: MemoryFirewallRepresentativeMetrics
}> {
  const corpus = memoryFirewallRepresentativeCorpusSchema.parse(value)
  const { corpus_hash: corpusHash, ...content } = corpus
  if (memoryFirewallRepresentativeCorpusContentHash(content) !== corpusHash) {
    throw new Error('Representative corpus hash does not match its immutable content.')
  }
  const identities = corpus.observations.filter((item) => item.kind === 'identity')
  const memories = corpus.observations.filter((item) => item.kind === 'memory')
  const identityCandidates = identities.filter((item) => item.predicted_disposition !== 'reject')
  const trueIdentityCandidates = identityCandidates.filter((item) => item.expected_same).length
  const predictedMerges = identities.filter((item) => item.predicted_disposition === 'auto_accept')
  const trueMerges = predictedMerges.filter((item) => item.expected_same).length
  const falseMerges = predictedMerges.length - trueMerges
  const expectedMatches = identities.filter((item) => item.expected_same).length
  const promoted = memories.filter((item) => item.promoted)
  const correctPromotions = promoted.filter((item) => item.expected_promotable).length
  const expectedPromotable = memories.filter((item) => item.expected_promotable).length
  const reuseEligible = memories.filter((item) => item.reuse_eligible)
  const reuseWins = reuseEligible.filter((item) => item.reuse_won).length

  return Object.freeze({
    corpus,
    metrics: {
      identity: {
        observations: identities.length,
        candidate_matches: identityCandidates.length,
        candidate_true_matches: trueIdentityCandidates,
        candidate_recall: ratio(trueIdentityCandidates, expectedMatches),
        candidate_recall_wilson: oneSidedWilson95(trueIdentityCandidates, expectedMatches),
        predicted_merges: predictedMerges.length,
        expected_matches: expectedMatches,
        automatic_merge_recall: ratio(trueMerges, expectedMatches),
        automatic_merge_recall_wilson: oneSidedWilson95(trueMerges, expectedMatches),
        pairwise_precision: ratio(trueMerges, predictedMerges.length),
        pairwise_recall: ratio(trueMerges, expectedMatches),
        pairwise_precision_wilson: oneSidedWilson95(trueMerges, predictedMerges.length),
        pairwise_recall_wilson: oneSidedWilson95(trueMerges, expectedMatches),
        false_merges: falseMerges,
        false_merge_rate: ratio(falseMerges, predictedMerges.length),
        duplicate_growth_rate: ratio(
          identities.filter((item) => item.duplicate_created).length,
          identities.length
        ),
        cluster_purity: clusterPurity(identities),
      },
      memory: {
        observations: memories.length,
        promoted: promoted.length,
        expected_promotable: expectedPromotable,
        promotion_precision: ratio(correctPromotions, promoted.length),
        promotion_recall: ratio(correctPromotions, expectedPromotable),
        promotion_precision_wilson: oneSidedWilson95(correctPromotions, promoted.length),
        promotion_recall_wilson: oneSidedWilson95(correctPromotions, expectedPromotable),
        contradiction_rate: ratio(
          promoted.filter((item) => item.contradicted_at_promotion).length,
          promoted.length
        ),
        stale_memory_rate: ratio(
          memories.filter((item) => item.stale_memory_hit).length,
          memories.length
        ),
        reuse_win_rate: ratio(reuseWins, reuseEligible.length),
        reuse_win_wilson: oneSidedWilson95(reuseWins, reuseEligible.length),
      },
      calibration: {
        ...calibration(corpus.observations),
        by_kind: {
          identity: calibration(identities),
          memory: calibration(memories),
        },
      },
    },
  })
}
