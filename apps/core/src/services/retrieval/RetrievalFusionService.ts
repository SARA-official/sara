import {
  RETRIEVAL_ATOMIC_CANDIDATE_REF_PREFIX,
  RETRIEVAL_BRANCH_KINDS,
  RETRIEVAL_BRANCH_RESULT_VERSION,
  RETRIEVAL_FUSION_INPUT_VERSION,
  RETRIEVAL_FUSION_RESULT_VERSION,
  RETRIEVAL_FUSION_VERSION,
  type RetrievalAcceptedGraphBranchHit,
  type RetrievalAtomicBranchHit,
  type RetrievalBranchKind,
  type RetrievalBranchResult,
  type RetrievalCoverageGap,
  type RetrievalDenseBranchHit,
  type RetrievalExclusion,
  type RetrievalFusedCandidate,
  type RetrievalFusionComponent,
  type RetrievalFusionInput,
  type RetrievalFusionResult,
  type RetrievalRankingScore,
  type RetrievalSparseBranchHit,
  type RetrievalStableSourceRef,
} from './RetrievalGatewayContracts'

const DEFAULT_RRF_K = 60
const DEFAULT_BRANCH_WEIGHTS: Record<RetrievalBranchKind, number> = {
  sparse: 1,
  dense: 1,
  graph: 1,
  atomic: 1,
}

type AnyBranchHit =
  | RetrievalSparseBranchHit
  | RetrievalDenseBranchHit
  | RetrievalAcceptedGraphBranchHit
  | RetrievalAtomicBranchHit

interface CandidateAccumulator {
  candidateRef: string
  objectRef: string
  chunkRef: string | null
  sourceRefs: Map<string, RetrievalStableSourceRef>
  sourceRefFingerprints: Map<string, string>
  components: RetrievalFusionComponent[]
  limitations: Set<string>
  excluded: boolean
}

function rankingScore(value: number): RetrievalRankingScore {
  return {
    kind: 'ranking_score',
    calibration: 'ranking_only',
    value,
  }
}

function branchOrder(branch: RetrievalBranchKind): number {
  return RETRIEVAL_BRANCH_KINDS.indexOf(branch)
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function stableSourceRefFingerprint(ref: RetrievalStableSourceRef): string {
  return JSON.stringify([ref.ref, ref.kind, ref.object_ref, ref.source_hash, ref.version])
}

function sortedUniqueStrings(values: string[]): string[] {
  return [...new Set(values)].sort(compareStrings)
}

function sortedSourceRefs(values: Iterable<RetrievalStableSourceRef>): RetrievalStableSourceRef[] {
  return [...values].sort((left, right) => compareStrings(left.ref, right.ref))
}

function normalizedRequestedBranches(values: RetrievalBranchKind[]): RetrievalBranchKind[] {
  const unique = [...new Set(values)]
  if (unique.length === 0) throw new Error('RETRIEVAL_FUSION_REQUIRES_BRANCH')
  return unique.sort((left, right) => branchOrder(left) - branchOrder(right))
}

function normalizedConfig(input: RetrievalFusionInput): {
  requestedBranches: RetrievalBranchKind[]
  limit: number
  rrfK: number
  weights: Record<RetrievalBranchKind, number>
} {
  if (input.schema !== RETRIEVAL_FUSION_INPUT_VERSION) {
    throw new Error('RETRIEVAL_FUSION_SCHEMA_UNSUPPORTED')
  }
  if (!Number.isSafeInteger(input.limit) || input.limit <= 0) {
    throw new Error('RETRIEVAL_FUSION_LIMIT_INVALID')
  }
  const rrfK = input.rrf_k ?? DEFAULT_RRF_K
  if (!Number.isFinite(rrfK) || rrfK <= 0) {
    throw new Error('RETRIEVAL_FUSION_RRF_K_INVALID')
  }
  const weights = { ...DEFAULT_BRANCH_WEIGHTS, ...input.branch_weights }
  for (const branch of RETRIEVAL_BRANCH_KINDS) {
    if (!Number.isFinite(weights[branch]) || weights[branch] <= 0) {
      throw new Error(`RETRIEVAL_FUSION_WEIGHT_INVALID:${branch}`)
    }
  }
  return {
    requestedBranches: normalizedRequestedBranches(input.requested_branches),
    limit: input.limit,
    rrfK,
    weights,
  }
}

function makeGap(input: {
  branch: RetrievalBranchKind | null
  code: string
  message: string
  severity?: 'warning' | 'error'
  retryable?: boolean
  resumeToken?: string | null
}): RetrievalCoverageGap {
  return {
    gap_ref: `${input.branch ?? 'fusion'}:${input.code}`,
    branch: input.branch,
    code: input.code,
    severity: input.severity ?? 'warning',
    message: input.message,
    retryable: input.retryable ?? false,
    resume_token: input.resumeToken ?? null,
  }
}

function makeExclusion(input: {
  branch: RetrievalBranchKind | null
  candidateRef: string | null
  code: string
  disposition: RetrievalExclusion['disposition']
  message: string
  sourceRefs?: RetrievalStableSourceRef[]
}): RetrievalExclusion {
  return {
    exclusion_ref: `${input.branch ?? 'fusion'}:${input.candidateRef ?? 'branch'}:${input.code}`,
    candidate_ref: input.candidateRef,
    branch: input.branch,
    code: input.code,
    disposition: input.disposition,
    message: input.message,
    source_refs: sortedSourceRefs(input.sourceRefs ?? []),
  }
}

function isValidHit(hit: AnyBranchHit): boolean {
  return (
    typeof hit.candidate_ref === 'string' &&
    hit.candidate_ref.length > 0 &&
    typeof hit.object_ref === 'string' &&
    hit.object_ref.length > 0 &&
    Number.isSafeInteger(hit.rank) &&
    hit.rank > 0 &&
    Array.isArray(hit.source_refs) &&
    hit.source_refs.length > 0 &&
    hit.source_refs.every((ref) => typeof ref.ref === 'string' && ref.ref.length > 0) &&
    hit.score?.kind === 'ranking_score' &&
    hit.score.calibration === 'ranking_only' &&
    Number.isFinite(hit.score.value)
  )
}

/**
 * An atomic hit is one Unit: its candidate reference must be derived from the
 * Unit id so fusion collapses representations of one Unit and never collapses
 * two Units that happen to share a source.
 */
function atomicHitIsWellFormed(hit: RetrievalAtomicBranchHit): boolean {
  return (
    typeof hit.unit_id === 'string' &&
    hit.unit_id.trim().length > 0 &&
    hit.candidate_ref === `${RETRIEVAL_ATOMIC_CANDIDATE_REF_PREFIX}${hit.unit_id}` &&
    typeof hit.label_key === 'string' &&
    hit.label_key.trim().length > 0 &&
    (Number.isSafeInteger(hit.head_version) ||
      (hit.label_key.startsWith('dev.') && hit.head_key === null && hit.head_version === null)) &&
    typeof hit.semantic_fingerprint === 'string' &&
    hit.semantic_fingerprint.trim().length > 0
  )
}

function componentFor(
  branch: RetrievalBranchKind,
  hit: AnyBranchHit,
  weight: number,
  rrfK: number
): RetrievalFusionComponent {
  const base = {
    branch,
    rank: hit.rank,
    branch_score: hit.score,
    weight,
    rrf_contribution: rankingScore(weight / (rrfK + hit.rank)),
  }
  if (branch === 'sparse') {
    const sparseHit = hit as RetrievalSparseBranchHit
    return {
      ...base,
      branch,
      matched_terms: sortedUniqueStrings(sparseHit.matched_terms),
      exact_identifier_match: sparseHit.exact_identifier_match,
    }
  }
  if (branch === 'dense') {
    const denseHit = hit as RetrievalDenseBranchHit
    return {
      ...base,
      branch,
      embedding_model: denseHit.embedding_model,
      vector_distance: denseHit.vector_distance,
    }
  }
  if (branch === 'atomic') {
    const atomicHit = hit as RetrievalAtomicBranchHit
    return {
      ...base,
      branch,
      unit_id: atomicHit.unit_id,
      label_key: atomicHit.label_key,
      label_schema_version: atomicHit.label_schema_version,
      head_key: atomicHit.head_key,
      head_version: atomicHit.head_version,
      semantic_fingerprint: atomicHit.semantic_fingerprint,
      owner_kind: atomicHit.owner_kind,
      representation_revision: { ...atomicHit.representation_revision },
      embedding_revision: { ...atomicHit.embedding_revision },
      embedding_model: atomicHit.embedding_model,
      vector_distance: atomicHit.vector_distance,
    }
  }
  const graphHit = hit as RetrievalAcceptedGraphBranchHit
  return {
    ...base,
    branch,
    edge_refs: sortedUniqueStrings(graphHit.edge_refs),
    expansion_reason: graphHit.expansion_reason,
  }
}

function compareHits(left: AnyBranchHit, right: AnyBranchHit): number {
  return (
    left.rank - right.rank ||
    right.score.value - left.score.value ||
    compareStrings(left.candidate_ref, right.candidate_ref)
  )
}

function compareExclusions(left: RetrievalExclusion, right: RetrievalExclusion): number {
  return compareStrings(left.exclusion_ref, right.exclusion_ref)
}

function compareGaps(left: RetrievalCoverageGap, right: RetrievalCoverageGap): number {
  return compareStrings(left.gap_ref, right.gap_ref)
}

function dedupeByRef<T extends { exclusion_ref: string }>(values: T[]): T[] {
  const byRef = new Map<string, T>()
  for (const value of values)
    if (!byRef.has(value.exclusion_ref)) byRef.set(value.exclusion_ref, value)
  return [...byRef.values()]
}

function dedupeGaps(values: RetrievalCoverageGap[]): RetrievalCoverageGap[] {
  const byRef = new Map<string, RetrievalCoverageGap>()
  for (const value of values) if (!byRef.has(value.gap_ref)) byRef.set(value.gap_ref, value)
  return [...byRef.values()]
}

function addSourceRefs(
  accumulator: CandidateAccumulator,
  refs: RetrievalStableSourceRef[]
): boolean {
  for (const ref of refs) {
    if (!ref.ref) return false
    const fingerprint = stableSourceRefFingerprint(ref)
    const currentFingerprint = accumulator.sourceRefFingerprints.get(ref.ref)
    if (currentFingerprint && currentFingerprint !== fingerprint) return false
    accumulator.sourceRefFingerprints.set(ref.ref, fingerprint)
    accumulator.sourceRefs.set(ref.ref, ref)
  }
  return true
}

function fusedCandidate(accumulator: CandidateAccumulator): RetrievalFusedCandidate {
  const components = [...accumulator.components].sort(
    (left, right) => branchOrder(left.branch) - branchOrder(right.branch) || left.rank - right.rank
  )
  const contributionByBranch: Record<RetrievalBranchKind, RetrievalRankingScore | null> = {
    sparse: null,
    dense: null,
    graph: null,
    atomic: null,
  }
  let total = 0
  for (const component of components) {
    contributionByBranch[component.branch] = component.rrf_contribution
    total += component.rrf_contribution.value
  }
  return {
    candidate_ref: accumulator.candidateRef,
    object_ref: accumulator.objectRef,
    chunk_ref: accumulator.chunkRef,
    source_refs: sortedSourceRefs(accumulator.sourceRefs.values()),
    ranking_score: {
      ...rankingScore(total),
      fusion_version: RETRIEVAL_FUSION_VERSION,
    },
    score_breakdown: contributionByBranch,
    branch_support_count: components.length,
    best_rank: Math.min(...components.map((component) => component.rank)),
    components,
    limitations: sortedUniqueStrings([...accumulator.limitations]),
  }
}

function compareFusedCandidates(
  left: RetrievalFusedCandidate,
  right: RetrievalFusedCandidate
): number {
  return (
    right.ranking_score.value - left.ranking_score.value ||
    left.best_rank - right.best_rank ||
    right.branch_support_count - left.branch_support_count ||
    compareStrings(left.candidate_ref, right.candidate_ref)
  )
}

export class RetrievalFusionService {
  fuse(input: RetrievalFusionInput): RetrievalFusionResult {
    const config = normalizedConfig(input)
    const requested = new Set(config.requestedBranches)
    const byBranch = new Map<RetrievalBranchKind, RetrievalBranchResult>()
    const exclusions: RetrievalExclusion[] = []
    const gaps: RetrievalCoverageGap[] = []
    const limitations = new Set<string>()

    for (const result of [...input.branch_results].sort(
      (left, right) => branchOrder(left.branch) - branchOrder(right.branch)
    )) {
      if (result.schema !== RETRIEVAL_BRANCH_RESULT_VERSION) {
        throw new Error(`RETRIEVAL_BRANCH_SCHEMA_UNSUPPORTED:${result.branch}`)
      }
      if (!requested.has(result.branch)) {
        exclusions.push(
          makeExclusion({
            branch: result.branch,
            candidateRef: null,
            code: 'unrequested_branch',
            disposition: 'ignored_unrequested_branch',
            message: 'A branch result was ignored because the branch was not requested.',
          })
        )
        continue
      }
      if (byBranch.has(result.branch)) {
        throw new Error(`RETRIEVAL_FUSION_DUPLICATE_BRANCH_RESULT:${result.branch}`)
      }
      byBranch.set(result.branch, result)
      exclusions.push(...result.exclusions)
      gaps.push(...result.coverage.gaps)
      for (const limitation of result.coverage.limitations) limitations.add(limitation)
    }

    const missingBranches = config.requestedBranches.filter((branch) => !byBranch.has(branch))
    for (const branch of missingBranches) {
      gaps.push(
        makeGap({
          branch,
          code: 'branch_missing',
          message: 'The requested retrieval branch did not return a result.',
          severity: 'error',
          retryable: true,
        })
      )
    }

    const accumulators = new Map<string, CandidateAccumulator>()
    for (const branch of config.requestedBranches) {
      const result = byBranch.get(branch)
      if (!result) continue
      if (result.status !== 'success') {
        const failure = result.error
        gaps.push(
          makeGap({
            branch,
            code: `branch_${result.status}`,
            message:
              failure?.message ?? `The ${branch} retrieval branch returned partial coverage.`,
            severity: result.status === 'partial' ? 'warning' : 'error',
            retryable: failure?.retryable ?? result.status === 'partial',
            resumeToken: failure?.resume_token ?? result.coverage.next_cursor,
          })
        )
      }
      if (result.coverage.status !== 'complete') {
        gaps.push(
          makeGap({
            branch,
            code: `coverage_${result.coverage.status}`,
            message: `The ${branch} retrieval branch has ${result.coverage.status} coverage.`,
            severity: result.coverage.status === 'partial' ? 'warning' : 'error',
            retryable: result.coverage.next_cursor !== null,
            resumeToken: result.coverage.next_cursor,
          })
        )
      }
      if (
        result.status === 'failed' ||
        result.status === 'timed_out' ||
        result.status === 'cancelled'
      ) {
        continue
      }

      const seenInBranch = new Map<string, AnyBranchHit>()
      for (const hit of [...result.hits].sort(compareHits)) {
        if (!isValidHit(hit)) {
          exclusions.push(
            makeExclusion({
              branch,
              candidateRef: hit.candidate_ref || null,
              code: 'invalid_branch_hit',
              disposition: 'excluded',
              message: 'A malformed branch hit was excluded before fusion.',
              sourceRefs: hit.source_refs,
            })
          )
          gaps.push(
            makeGap({
              branch,
              code: 'invalid_branch_hit',
              message: 'At least one malformed branch hit was excluded before fusion.',
            })
          )
          continue
        }
        if (
          branch === 'graph' &&
          (hit as RetrievalAcceptedGraphBranchHit & { edge_status?: unknown }).edge_status !==
            'accepted'
        ) {
          exclusions.push(
            makeExclusion({
              branch,
              candidateRef: hit.candidate_ref,
              code: 'graph_edge_not_accepted',
              disposition: 'excluded',
              message: 'Graph evidence was excluded because its edge was not accepted.',
              sourceRefs: hit.source_refs,
            })
          )
          gaps.push(
            makeGap({
              branch,
              code: 'graph_edge_not_accepted',
              message: 'Unaccepted graph evidence was excluded from fusion.',
            })
          )
          continue
        }
        if (branch === 'atomic' && !atomicHitIsWellFormed(hit as RetrievalAtomicBranchHit)) {
          exclusions.push(
            makeExclusion({
              branch,
              candidateRef: hit.candidate_ref,
              code: 'atomic_hit_contract_invalid',
              disposition: 'excluded',
              message:
                'An Atomic Unit hit was excluded because it does not identify one Unit head.',
              sourceRefs: hit.source_refs,
            })
          )
          gaps.push(
            makeGap({
              branch,
              code: 'atomic_hit_contract_invalid',
              message: 'At least one malformed Atomic Unit hit was excluded from fusion.',
            })
          )
          continue
        }
        const previous = seenInBranch.get(hit.candidate_ref)
        if (previous) {
          exclusions.push(
            makeExclusion({
              branch,
              candidateRef: hit.candidate_ref,
              code: 'duplicate_branch_hit',
              disposition: 'ignored_duplicate',
              message: 'A duplicate candidate in one branch was ignored for rank contribution.',
              sourceRefs: hit.source_refs,
            })
          )
          const accumulator = accumulators.get(hit.candidate_ref)
          if (accumulator && !addSourceRefs(accumulator, hit.source_refs)) {
            accumulator.excluded = true
          }
          continue
        }
        seenInBranch.set(hit.candidate_ref, hit)

        const accumulator = accumulators.get(hit.candidate_ref) ?? {
          candidateRef: hit.candidate_ref,
          objectRef: hit.object_ref,
          chunkRef: hit.chunk_ref,
          sourceRefs: new Map<string, RetrievalStableSourceRef>(),
          sourceRefFingerprints: new Map<string, string>(),
          components: [],
          limitations: new Set<string>(),
          excluded: false,
        }
        if (
          accumulator.objectRef !== hit.object_ref ||
          (accumulator.chunkRef !== null &&
            hit.chunk_ref !== null &&
            accumulator.chunkRef !== hit.chunk_ref)
        ) {
          accumulator.excluded = true
          exclusions.push(
            makeExclusion({
              branch,
              candidateRef: hit.candidate_ref,
              code: 'candidate_identity_conflict',
              disposition: 'excluded',
              message: 'Conflicting stable identity fields prevented candidate fusion.',
              sourceRefs: hit.source_refs,
            })
          )
          gaps.push(
            makeGap({
              branch,
              code: 'candidate_identity_conflict',
              message: 'At least one candidate had conflicting stable identity fields.',
            })
          )
        } else {
          accumulator.chunkRef ??= hit.chunk_ref
        }
        if (!addSourceRefs(accumulator, hit.source_refs)) {
          accumulator.excluded = true
          exclusions.push(
            makeExclusion({
              branch,
              candidateRef: hit.candidate_ref,
              code: 'source_ref_conflict',
              disposition: 'excluded',
              message: 'Conflicting data for one stable source reference prevented fusion.',
              sourceRefs: hit.source_refs,
            })
          )
          gaps.push(
            makeGap({
              branch,
              code: 'source_ref_conflict',
              message: 'At least one candidate had conflicting stable source references.',
            })
          )
        }
        accumulator.components.push(componentFor(branch, hit, config.weights[branch], config.rrfK))
        for (const limitation of hit.limitations) accumulator.limitations.add(limitation)
        accumulators.set(hit.candidate_ref, accumulator)
      }
    }

    const ranked = [...accumulators.values()]
      .filter((candidate) => !candidate.excluded && candidate.components.length > 0)
      .map(fusedCandidate)
      .sort(compareFusedCandidates)
    const candidateCountBeforeLimit = ranked.length
    const results = ranked.slice(0, config.limit)

    const completedBranches = config.requestedBranches.filter(
      (branch) => byBranch.get(branch)?.status === 'success'
    )
    const partialBranches = config.requestedBranches.filter(
      (branch) => byBranch.get(branch)?.status === 'partial'
    )
    const failedBranches = config.requestedBranches.filter(
      (branch) => byBranch.get(branch)?.status === 'failed'
    )
    const timedOutBranches = config.requestedBranches.filter(
      (branch) => byBranch.get(branch)?.status === 'timed_out'
    )
    const cancelledBranches = config.requestedBranches.filter(
      (branch) => byBranch.get(branch)?.status === 'cancelled'
    )
    const normalizedGaps = dedupeGaps(gaps).sort(compareGaps)
    const completeForRequest =
      missingBranches.length === 0 &&
      config.requestedBranches.every((branch) => {
        const result = byBranch.get(branch)
        return result?.status === 'success' && result.coverage.status === 'complete'
      }) &&
      normalizedGaps.length === 0
    const hasUsableBranch = config.requestedBranches.some((branch) => {
      const status = byBranch.get(branch)?.status
      return status === 'success' || status === 'partial'
    })
    const status = completeForRequest ? 'success' : hasUsableBranch ? 'partial' : 'failed'

    return {
      schema: RETRIEVAL_FUSION_RESULT_VERSION,
      status,
      fusion: {
        version: RETRIEVAL_FUSION_VERSION,
        algorithm: 'weighted_reciprocal_rank_fusion',
        rrf_k: config.rrfK,
        branch_weights: config.weights,
        scores_are_calibrated_confidence: false,
      },
      results,
      coverage: {
        complete_for_request: completeForRequest,
        requested_branches: config.requestedBranches,
        completed_branches: completedBranches,
        partial_branches: partialBranches,
        failed_branches: failedBranches,
        timed_out_branches: timedOutBranches,
        cancelled_branches: cancelledBranches,
        missing_branches: missingBranches,
        branch_coverage: config.requestedBranches.flatMap((branch) => {
          const coverage = byBranch.get(branch)?.coverage
          return coverage
            ? [
                {
                  branch,
                  status: coverage.status,
                  examined_count: coverage.examined_count,
                  eligible_count: coverage.eligible_count,
                  returned_count: coverage.returned_count,
                  remaining_estimate: coverage.remaining_estimate,
                  next_cursor: coverage.next_cursor,
                },
              ]
            : []
        }),
        candidate_count_before_limit: candidateCountBeforeLimit,
        returned_count: results.length,
        omitted_count: candidateCountBeforeLimit - results.length,
        gaps: normalizedGaps,
      },
      exclusions: dedupeByRef(exclusions).sort(compareExclusions),
      branch_failures: config.requestedBranches.flatMap((branch) => {
        const failure = byBranch.get(branch)?.error
        return failure ? [failure] : []
      }),
      limitations: sortedUniqueStrings([...limitations]),
    }
  }
}

export function fuseRetrievalBranches(input: RetrievalFusionInput): RetrievalFusionResult {
  return new RetrievalFusionService().fuse(input)
}
