import {
  constrainRetrievalResultLimit,
  getRetrievalBudgetProfile,
} from '../retrieval/RetrievalBudgetProfiles'
import type { RetrievalBudgetProfile } from '../retrieval/RetrievalGatewayContracts'
import type { EvidenceResearchCoverageGoal } from '../../workplanner/EvidenceResearchPlanBuilder'

/**
 * Resource budget for one Evidence Research operation. Exhaustive reports drain
 * persisted source cursors until the shared run clock expires. Expiry is disclosed
 * as partial coverage and leaves report construction and delivery available.
 *
 * Candidate ceilings are derived from the canonical `RetrievalBudgetProfiles`, which
 * already expresses what a retrieval of each depth may consume. Evidence
 * Research bypassed that module entirely and drained candidates until the
 * provider ran out, which is how one operation reached 71,495 candidates and
 * delivered nothing.
 *
 * These are resource ceilings, not relevance judgements. Nothing here inspects
 * or selects search vocabulary (CHAT-009, CHAT-011).
 */
export interface EvidenceResearchRecallBudget {
  profile: RetrievalBudgetProfile
  /** Candidates one partition may drain before it must stop and say so. */
  partition_candidate_limit: number | null
  /** Candidates the whole operation may drain before expansion is sealed. */
  run_candidate_limit: number | null
  /** Wall clock after which the operation must deliver what it has. */
  delivery_deadline_ms: number | null
}

export const EVIDENCE_RESEARCH_BUDGET_PROFILES: Record<
  EvidenceResearchCoverageGoal,
  RetrievalBudgetProfile
> = {
  targeted: 'deep',
  sufficient: 'forensic',
  exhaustive: 'background_exhaustive',
}

/** One run-wide recall clock; report construction and delivery continue after expiry. */
export const EVIDENCE_RESEARCH_RUN_LIMIT_MS = 3 * 3_600_000
export const EVIDENCE_RESEARCH_NODE_TIMEOUT_MS = EVIDENCE_RESEARCH_RUN_LIMIT_MS

export const EVIDENCE_RESEARCH_DELIVERY_DEADLINE_MS: Record<EvidenceResearchCoverageGoal, number> = {
  targeted: EVIDENCE_RESEARCH_RUN_LIMIT_MS,
  sufficient: EVIDENCE_RESEARCH_RUN_LIMIT_MS,
  exhaustive: EVIDENCE_RESEARCH_RUN_LIMIT_MS,
}

export function resolveEvidenceResearchRecallBudget(input: {
  coverageGoal: EvidenceResearchCoverageGoal
  basePartitionCount: number
  reportFormat?: 'chronological_activity'
}): EvidenceResearchRecallBudget {
  const profile = EVIDENCE_RESEARCH_BUDGET_PROFILES[input.coverageGoal] ?? 'background_exhaustive'
  const definition = getRetrievalBudgetProfile(profile)
  const partitions = Math.max(1, Math.trunc(input.basePartitionCount) || 1)
  const continuousReport =
    input.coverageGoal === 'exhaustive' && input.reportFormat === 'chronological_activity'
  return {
    profile,
    partition_candidate_limit: continuousReport ? null : definition.candidate_limit,
    // Frontier partitions share the operation pool rather than each receiving a
    // fresh allowance; otherwise expansion depth silently multiplies the budget.
    run_candidate_limit: continuousReport ? null : definition.candidate_limit * partitions,
    delivery_deadline_ms: EVIDENCE_RESEARCH_RUN_LIMIT_MS,
  }
}

/**
 * Character budget for a model stage's evidence pack.
 *
 * Deliberately a character bound rather than a finding count. The run that
 * produced the best answer to date put all 791 of its findings into the
 * synthesis prompt; capping by `result_limit` (250) would have degraded it.
 * Prompt size is a mechanical safety limit — how many findings are worth reading
 * is a relevance judgement that belongs to the model.
 */
export function resolveEvidenceSynthesisCharacterBudget(
  profile: RetrievalBudgetProfile,
  maxTokens: number
): number {
  // ~4 characters per token, leaving roughly a third of the window for the
  // question, instructions, and the answer itself.
  const promptCharacters = Math.max(8_000, Math.trunc(maxTokens * 4 * 2))
  return Math.min(promptCharacters, constrainRetrievalResultLimit(profile, undefined) * 4_000)
}

export type EvidenceResearchRecallState = 'ample' | 'constrained' | 'exhausted'

/**
 * Compares consumption against the budget. Pure arithmetic — no interpretation
 * of what was found or what it means.
 */
export function inspectEvidenceResearchRecall(input: {
  budget: EvidenceResearchRecallBudget
  runCandidates: number
  elapsedMs: number
}): {
  state: EvidenceResearchRecallState
  remaining_run_candidates: number | null
  remaining_ms: number | null
  exhausted_reason: 'candidate_budget' | 'delivery_deadline' | null
} {
  const remainingCandidates =
    input.budget.run_candidate_limit === null
      ? null
      : input.budget.run_candidate_limit - input.runCandidates
  const remainingMs =
    input.budget.delivery_deadline_ms === null
      ? null
      : input.budget.delivery_deadline_ms - input.elapsedMs
  const exhaustedReason =
    remainingCandidates !== null && remainingCandidates <= 0
      ? ('candidate_budget' as const)
      : remainingMs !== null && remainingMs <= 0
        ? ('delivery_deadline' as const)
        : null
  const state: EvidenceResearchRecallState = exhaustedReason
    ? 'exhausted'
    : (remainingCandidates !== null &&
          remainingCandidates <= input.budget.run_candidate_limit! / 4) ||
        (remainingMs !== null && remainingMs <= input.budget.delivery_deadline_ms! / 4)
      ? 'constrained'
      : 'ample'
  return {
    state,
    remaining_run_candidates:
      remainingCandidates === null ? null : Math.max(0, remainingCandidates),
    remaining_ms: remainingMs === null ? null : Math.max(0, remainingMs),
    exhausted_reason: exhaustedReason,
  }
}

export function describeEvidenceResearchSeal(input: {
  reason: 'candidate_budget' | 'delivery_deadline'
  runCandidates: number
  budget: EvidenceResearchRecallBudget
}): string {
  return input.reason === 'candidate_budget'
    ? `Evidence expansion stopped after ${input.runCandidates} candidates reached the ${input.budget.profile} operation budget of ${input.budget.run_candidate_limit}. Remaining leads were not examined.`
    : `Evidence expansion stopped after the ${Math.round((input.budget.delivery_deadline_ms ?? 0) / 60_000)}-minute delivery deadline for the ${input.budget.profile} budget. Remaining leads were not examined.`
}
