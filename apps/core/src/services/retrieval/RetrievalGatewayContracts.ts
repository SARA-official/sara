export const RETRIEVAL_GATEWAY_CONTRACT_VERSION = 'sara.retrieval-gateway.contract.v2'
export const RETRIEVAL_BRANCH_RESULT_VERSION = 'sara.retrieval-gateway.branch-result.v1'
export const RETRIEVAL_FUSION_INPUT_VERSION = 'sara.retrieval-gateway.fusion-input.v1'
export const RETRIEVAL_FUSION_RESULT_VERSION = 'sara.retrieval-gateway.fusion-result.v1'
export const RETRIEVAL_FUSION_VERSION = 'sara.retrieval-fusion.weighted-rrf.v1'

/**
 * Branch kinds in fusion order. `atomic` is the Atomic Unit representation branch
 * (AU-M05 / C10): it is appended last so existing sparse/dense/graph ordering,
 * budgets, and fused output stay byte-identical when the branch is withheld.
 */
export const RETRIEVAL_BRANCH_KINDS = ['sparse', 'dense', 'graph', 'atomic'] as const

export type RetrievalBranchKind = (typeof RETRIEVAL_BRANCH_KINDS)[number]
export type RetrievalFusionStatus = 'success' | 'partial' | 'failed'
export type RetrievalBranchStatus = 'success' | 'partial' | 'failed' | 'timed_out' | 'cancelled'
export type RetrievalBranchCoverageStatus = 'complete' | 'partial' | 'unavailable'

export const RETRIEVAL_GATEWAY_REQUEST_VERSION = 'sara.retrieval-gateway.request.v2'
export const RETRIEVAL_GATEWAY_RESULT_VERSION = 'sara.retrieval-gateway.result.v2'

export const RETRIEVAL_BUDGET_PROFILES = [
  'fast',
  'balanced',
  'deep',
  'forensic',
  'background_exhaustive',
] as const

export type RetrievalBudgetProfile = (typeof RETRIEVAL_BUDGET_PROFILES)[number]

export type RetrievalNoisePolicy =
  | 'chat_default'
  | 'evidence_research'
  | 'opportunity_research'
  | 'inbox_triage'
  | 'legal_forensic'

export interface RetrievalGatewayRequest {
  schema: typeof RETRIEVAL_GATEWAY_REQUEST_VERSION
  tenant_id: string
  capability_id: string
  profile_id: string
  mode: 'search' | 'trace' | 'verify' | 'classify' | 'build_dossier' | 'resolve_state'
  query: string
  query_terms?: string[]
  source_scope: 'prepared_objects'
  object_types?: string[]
  noise_policy: RetrievalNoisePolicy
  budget_profile: RetrievalBudgetProfile
  limit?: number
}

export interface RetrievalBudgetDefinition {
  profile: RetrievalBudgetProfile
  total_timeout_ms: number
  branch_timeout_ms: Record<RetrievalBranchKind, number>
  candidate_limit: number
  result_limit: number
  branches: RetrievalBranchKind[]
  allow_raw_body_scan: boolean
  allow_source_file_fallback: boolean
  allow_visual_rendering: boolean
  background_continuation: boolean
}

export interface RetrievalEvidencePack {
  candidate_ref: string
  object_ref: string
  source_refs: RetrievalStableSourceRef[]
  allowed_use: 'candidate_selection' | 'supporting_evidence'
  trust_state: 'prepared_tenant_source'
  freshness_state: 'current'
  contradiction_state: 'not_evaluated'
  limitations: string[]
}

export interface RetrievalGatewayResult {
  schema: typeof RETRIEVAL_GATEWAY_RESULT_VERSION
  status: RetrievalFusionStatus | 'cancelled' | 'timed_out'
  request: {
    capability_id: string
    profile_id: string
    mode: RetrievalGatewayRequest['mode']
    source_scope: RetrievalGatewayRequest['source_scope']
    budget_profile: RetrievalBudgetProfile
    noise_policy: RetrievalNoisePolicy
  }
  execution: {
    requested_branches: RetrievalBranchKind[]
    completed_branches: RetrievalBranchKind[]
    duration_ms: number
    budget_ms: number
    budget_exhausted: boolean
    background_continuation_allowed: boolean
    raw_body_scan_executed: false
    provider_payloads_included: false
    scores_are_calibrated_confidence: false
  }
  fusion: RetrievalFusionResult
  evidence_packs: RetrievalEvidencePack[]
  coverage_gaps: RetrievalCoverageGap[]
  exclusions: RetrievalExclusion[]
  limitations: string[]
}

export interface RetrievalRankingScore {
  kind: 'ranking_score'
  calibration: 'ranking_only'
  value: number
}

export type RetrievalSourceRefKind =
  | 'object'
  | 'chunk'
  | 'evidence'
  | 'graph_edge'
  | 'provider_record'
  | 'source'

export interface RetrievalStableSourceRef {
  ref: string
  kind: RetrievalSourceRefKind
  object_ref: string | null
  source_hash: string | null
  version: string | null
}

export interface RetrievalCoverageGap {
  gap_ref: string
  branch: RetrievalBranchKind | null
  code: string
  severity: 'warning' | 'error'
  message: string
  retryable: boolean
  resume_token: string | null
}

export interface RetrievalExclusion {
  exclusion_ref: string
  candidate_ref: string | null
  branch: RetrievalBranchKind | null
  code: string
  disposition: 'excluded' | 'ignored_duplicate' | 'ignored_unrequested_branch'
  message: string
  source_refs: RetrievalStableSourceRef[]
}

export interface RetrievalBranchFailure {
  branch: RetrievalBranchKind
  code: string
  message: string
  retryable: boolean
  resume_token: string | null
}

export interface RetrievalBranchCoverage {
  status: RetrievalBranchCoverageStatus
  examined_count: number
  eligible_count: number
  returned_count: number
  remaining_estimate: number | null
  next_cursor: string | null
  gaps: RetrievalCoverageGap[]
  limitations: string[]
}

interface RetrievalBranchHitBase {
  candidate_ref: string
  object_ref: string
  chunk_ref: string | null
  rank: number
  score: RetrievalRankingScore
  source_refs: RetrievalStableSourceRef[]
  limitations: string[]
}

export interface RetrievalSparseBranchHit extends RetrievalBranchHitBase {
  matched_terms: string[]
  exact_identifier_match: boolean
}

export interface RetrievalDenseBranchHit extends RetrievalBranchHitBase {
  embedding_model: string
  vector_distance: number | null
}

export interface RetrievalAcceptedGraphBranchHit extends RetrievalBranchHitBase {
  edge_status: 'accepted'
  edge_refs: string[]
  expansion_reason: string
}

export const RETRIEVAL_ATOMIC_INDEX_CONTRACT = 'representation-binding-and-embedding-only'
export const RETRIEVAL_ATOMIC_CANDIDATE_REF_PREFIX = 'atomic_unit:'

export type RetrievalAtomicOwnerKind = 'stored_unit' | 'virtual_unit'

export interface RetrievalAtomicRepresentationRevision {
  owner_generation: string
  representation_contract: string
  renderer: string
}

export interface RetrievalAtomicEmbeddingRevision {
  provider: string
  model: string
  runtime: string
  dimensions: number
  index_contract: string
}

/**
 * A direct Atomic Unit hit. `candidate_ref` is `atomic_unit:<unit_id>` so fusion
 * collapses every representation of one Unit into one candidate while two Units
 * extracted from the same source stay two candidates. `source_refs` carries the
 * lineage object the Unit was derived from plus the representation chunk.
 */
export interface RetrievalAtomicBranchHit extends RetrievalBranchHitBase {
  unit_id: string
  label_key: string
  label_schema_version: number
  head_key: string | null
  head_version: number | null
  semantic_fingerprint: string
  owner_kind: RetrievalAtomicOwnerKind
  representation_revision: RetrievalAtomicRepresentationRevision
  embedding_revision: RetrievalAtomicEmbeddingRevision
  embedding_model: string
  vector_distance: number | null
}

interface RetrievalBranchResultBase<TBranch extends RetrievalBranchKind, THit> {
  schema: typeof RETRIEVAL_BRANCH_RESULT_VERSION
  branch: TBranch
  hits: THit[]
  coverage: RetrievalBranchCoverage
  exclusions: RetrievalExclusion[]
}

type RetrievalBranchOutcome =
  | { status: 'success'; error: null }
  | { status: 'partial'; error: RetrievalBranchFailure | null }
  | {
      status: 'failed' | 'timed_out' | 'cancelled'
      error: RetrievalBranchFailure
    }

export type RetrievalSparseBranchResult = RetrievalBranchResultBase<
  'sparse',
  RetrievalSparseBranchHit
> &
  RetrievalBranchOutcome

export type RetrievalDenseBranchResult = RetrievalBranchResultBase<
  'dense',
  RetrievalDenseBranchHit
> &
  RetrievalBranchOutcome

export type RetrievalGraphBranchResult = RetrievalBranchResultBase<
  'graph',
  RetrievalAcceptedGraphBranchHit
> &
  RetrievalBranchOutcome

export type RetrievalAtomicBranchResult = RetrievalBranchResultBase<
  'atomic',
  RetrievalAtomicBranchHit
> &
  RetrievalBranchOutcome

export type RetrievalBranchResult =
  | RetrievalSparseBranchResult
  | RetrievalDenseBranchResult
  | RetrievalGraphBranchResult
  | RetrievalAtomicBranchResult

export interface RetrievalFusionInput {
  schema: typeof RETRIEVAL_FUSION_INPUT_VERSION
  requested_branches: RetrievalBranchKind[]
  branch_results: RetrievalBranchResult[]
  limit: number
  rrf_k?: number
  branch_weights?: Partial<Record<RetrievalBranchKind, number>>
}

interface RetrievalFusionComponentBase {
  branch: RetrievalBranchKind
  rank: number
  branch_score: RetrievalRankingScore
  weight: number
  rrf_contribution: RetrievalRankingScore
}

export interface RetrievalSparseFusionComponent extends RetrievalFusionComponentBase {
  branch: 'sparse'
  matched_terms: string[]
  exact_identifier_match: boolean
}

export interface RetrievalDenseFusionComponent extends RetrievalFusionComponentBase {
  branch: 'dense'
  embedding_model: string
  vector_distance: number | null
}

export interface RetrievalGraphFusionComponent extends RetrievalFusionComponentBase {
  branch: 'graph'
  edge_refs: string[]
  expansion_reason: string
}

export interface RetrievalAtomicFusionComponent extends RetrievalFusionComponentBase {
  branch: 'atomic'
  unit_id: string
  label_key: string
  label_schema_version: number
  head_key: string | null
  head_version: number | null
  semantic_fingerprint: string
  owner_kind: RetrievalAtomicOwnerKind
  representation_revision: RetrievalAtomicRepresentationRevision
  embedding_revision: RetrievalAtomicEmbeddingRevision
  embedding_model: string
  vector_distance: number | null
}

export type RetrievalFusionComponent =
  | RetrievalSparseFusionComponent
  | RetrievalDenseFusionComponent
  | RetrievalGraphFusionComponent
  | RetrievalAtomicFusionComponent

export interface RetrievalFusedCandidate {
  candidate_ref: string
  object_ref: string
  chunk_ref: string | null
  source_refs: RetrievalStableSourceRef[]
  ranking_score: RetrievalRankingScore & {
    fusion_version: typeof RETRIEVAL_FUSION_VERSION
  }
  score_breakdown: Record<RetrievalBranchKind, RetrievalRankingScore | null>
  branch_support_count: number
  best_rank: number
  components: RetrievalFusionComponent[]
  limitations: string[]
}

export interface RetrievalFusionCoverage {
  complete_for_request: boolean
  requested_branches: RetrievalBranchKind[]
  completed_branches: RetrievalBranchKind[]
  partial_branches: RetrievalBranchKind[]
  failed_branches: RetrievalBranchKind[]
  timed_out_branches: RetrievalBranchKind[]
  cancelled_branches: RetrievalBranchKind[]
  missing_branches: RetrievalBranchKind[]
  branch_coverage: Array<{
    branch: RetrievalBranchKind
    status: RetrievalBranchCoverageStatus
    examined_count: number
    eligible_count: number
    returned_count: number
    remaining_estimate: number | null
    next_cursor: string | null
  }>
  candidate_count_before_limit: number
  returned_count: number
  omitted_count: number
  gaps: RetrievalCoverageGap[]
}

export interface RetrievalFusionResult {
  schema: typeof RETRIEVAL_FUSION_RESULT_VERSION
  status: RetrievalFusionStatus
  fusion: {
    version: typeof RETRIEVAL_FUSION_VERSION
    algorithm: 'weighted_reciprocal_rank_fusion'
    rrf_k: number
    branch_weights: Record<RetrievalBranchKind, number>
    scores_are_calibrated_confidence: false
  }
  results: RetrievalFusedCandidate[]
  coverage: RetrievalFusionCoverage
  exclusions: RetrievalExclusion[]
  branch_failures: RetrievalBranchFailure[]
  limitations: string[]
}
