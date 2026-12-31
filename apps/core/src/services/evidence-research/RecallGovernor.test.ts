import { describe, expect, it } from 'vitest'

import { getRetrievalBudgetProfile } from '../retrieval/RetrievalBudgetProfiles'
import {
  EVIDENCE_RESEARCH_BUDGET_PROFILES,
  EVIDENCE_RESEARCH_RUN_LIMIT_MS,
  inspectEvidenceResearchRecall,
  resolveEvidenceResearchRecallBudget,
} from './RecallGovernor'

describe('evidence research recall budget', () => {
  it('gives an operation long enough to actually deliver', () => {
    // The delivery deadline must be an operation scale, never a single
    // retrieval's timeout. Deriving it from RetrievalBudgetDefinition
    // total_timeout_ms gave `sufficient` a 120-second operation deadline, which
    // would seal a run before it could search anything. The runs that produced
    // usable answers took 3m51s and 6m16s.
    for (const goal of ['targeted', 'sufficient', 'exhaustive'] as const) {
      const budget = resolveEvidenceResearchRecallBudget({
        coverageGoal: goal,
        basePartitionCount: 3,
      })
      const retrievalTimeout = getRetrievalBudgetProfile(
        EVIDENCE_RESEARCH_BUDGET_PROFILES[goal]
      ).total_timeout_ms

      expect(budget.delivery_deadline_ms).toBe(3 * 3_600_000)
      if (goal !== 'exhaustive') {
        expect(budget.delivery_deadline_ms).toBeGreaterThan(retrievalTimeout)
      }
    }
  })

  it('keeps one deadline while scaling the candidate pool with the requested depth', () => {
    const targeted = resolveEvidenceResearchRecallBudget({
      coverageGoal: 'targeted',
      basePartitionCount: 3,
    })
    const exhaustive = resolveEvidenceResearchRecallBudget({
      coverageGoal: 'exhaustive',
      basePartitionCount: 3,
    })

    expect(exhaustive.delivery_deadline_ms).toBe(targeted.delivery_deadline_ms)
    expect(exhaustive.run_candidate_limit).toBeGreaterThan(targeted.run_candidate_limit)
    // Frontier partitions share the operation pool; depth must not multiply it.
    expect(exhaustive.run_candidate_limit).toBe(exhaustive.partition_candidate_limit * 3)
  })

  it('applies the same run clock to chronological reports without changing their candidate policy', () => {
    const budget = resolveEvidenceResearchRecallBudget({ coverageGoal: 'exhaustive',
      basePartitionCount: 3, reportFormat: 'chronological_activity' })
    expect(budget).toMatchObject({ partition_candidate_limit: null, run_candidate_limit: null,
      delivery_deadline_ms: EVIDENCE_RESEARCH_RUN_LIMIT_MS })
    expect(inspectEvidenceResearchRecall({ budget, runCandidates: 80_000,
      elapsedMs: EVIDENCE_RESEARCH_RUN_LIMIT_MS - 1 }).exhausted_reason).toBeNull()
    expect(inspectEvidenceResearchRecall({ budget, runCandidates: 80_000,
      elapsedMs: EVIDENCE_RESEARCH_RUN_LIMIT_MS }).exhausted_reason).toBe('delivery_deadline')
  })

  it('reports exhaustion only when a budget is actually spent', () => {
    const budget = resolveEvidenceResearchRecallBudget({
      coverageGoal: 'exhaustive',
      basePartitionCount: 3,
    })

    expect(
      inspectEvidenceResearchRecall({ budget, runCandidates: 120, elapsedMs: 30_000 })
    ).toMatchObject({ state: 'ample', exhausted_reason: null })

    expect(
      inspectEvidenceResearchRecall({
        budget,
        runCandidates: budget.run_candidate_limit + 1,
        elapsedMs: 30_000,
      })
    ).toMatchObject({ state: 'exhausted', exhausted_reason: 'candidate_budget' })

    expect(
      inspectEvidenceResearchRecall({
        budget,
        runCandidates: 10,
        elapsedMs: budget.delivery_deadline_ms + 1,
      })
    ).toMatchObject({ state: 'exhausted', exhausted_reason: 'delivery_deadline' })
  })

  it('warns while budget remains rather than only at exhaustion', () => {
    const budget = resolveEvidenceResearchRecallBudget({
      coverageGoal: 'exhaustive',
      basePartitionCount: 3,
    })
    expect(
      inspectEvidenceResearchRecall({
        budget,
        runCandidates: Math.floor(budget.run_candidate_limit * 0.9),
        elapsedMs: 60_000,
      }).state
    ).toBe('constrained')
  })
})
