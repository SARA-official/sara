/**
 * Context Budget
 *
 * Token budget management for context claims.
 * Ensures context fits within token limits while maintaining relevance.
 *
 * Strategy:
 * - Sort claims by relevance (descending)
 * - Keep top claims within budget
 * - Log content-free aggregate drop telemetry for monitoring
 * - Hard limit: never exceed budget by >10%
 */

import { ContextClaim, ContextTier } from './types'

export interface BudgetConfig {
  tier_1_max_tokens: number
  tier_2_max_tokens: number
  tier_3_max_tokens: number
  total_max_tokens: number
  overage_tolerance: number // Allow 10% overage
}

export interface BudgetResult {
  claims: ContextClaim[]
  token_count: number
  dropped_claims: number
  within_budget: boolean
  tier_breakdown: {
    tier_1: { count: number; tokens: number }
    tier_2: { count: number; tokens: number }
    tier_3: { count: number; tokens: number }
  }
}

/**
 * Context Budget Service
 *
 * Manages token budgets for context claims.
 */
export class ContextBudget {
  private readonly config: BudgetConfig = {
    tier_1_max_tokens: 200, // Entity details
    tier_2_max_tokens: 400, // Relations, interactions
    tier_3_max_tokens: 800, // Atomic context page default
    total_max_tokens: 800, // Total budget
    overage_tolerance: 0.1, // 10% overage allowed
  }

  /**
   * Estimate token count for text
   * Uses heuristic: 1 token ≈ 4 characters
   *
   * @param text - Text to estimate
   * @returns Estimated token count
   */
  estimateTokens(text: string): number {
    return Math.ceil(text.length / 4)
  }

  /**
   * Apply token budget to claims
   *
   * @param claims - All claims
   * @param tier - Target tier
   * @returns Budgeted claims
   */
  applyBudget(claims: ContextClaim[], tier: ContextTier): BudgetResult {
    // Estimate tokens for each claim
    const claimsWithTokens = claims.map((claim) => ({
      ...claim,
      token_estimate: claim.token_estimate || this.estimateTokens(claim.text),
    }))

    // Sort by relevance (descending), then by tier (ascending)
    const sortedClaims = claimsWithTokens.sort((a, b) => {
      if (a.relevance !== b.relevance) {
        return b.relevance - a.relevance // Higher relevance first
      }
      return a.tier - b.tier // Lower tier first (more important)
    })

    // Determine budget based on tier
    let tierLimits: { tier_1: number; tier_2: number; tier_3: number }

    switch (tier) {
      case ContextTier.TIER_1:
        tierLimits = {
          tier_1: this.config.tier_1_max_tokens,
          tier_2: 0,
          tier_3: 0,
        }
        break
      case ContextTier.TIER_2:
        tierLimits = {
          tier_1: this.config.tier_1_max_tokens,
          tier_2: this.config.tier_2_max_tokens,
          tier_3: 0,
        }
        break
      case ContextTier.TIER_3:
        tierLimits = {
          tier_1: this.config.tier_1_max_tokens,
          tier_2: this.config.tier_2_max_tokens,
          tier_3: this.config.tier_3_max_tokens,
        }
        break
    }

    // Select claims within budget
    const selectedClaims: ContextClaim[] = []
    const tierTotals = {
      tier_1: { count: 0, tokens: 0 },
      tier_2: { count: 0, tokens: 0 },
      tier_3: { count: 0, tokens: 0 },
    }
    const droppedTierTotals = {
      tier_1: { count: 0, tokens: 0 },
      tier_2: { count: 0, tokens: 0 },
      tier_3: { count: 0, tokens: 0 },
    }

    for (const claim of sortedClaims) {
      const tierKey = `tier_${claim.tier}` as keyof typeof tierTotals
      const currentTotal = tierTotals[tierKey].tokens
      const tierLimit = tierLimits[tierKey]

      // Check if claim fits in tier budget
      if (currentTotal + claim.token_estimate! <= tierLimit * (1 + this.config.overage_tolerance)) {
        selectedClaims.push(claim)
        tierTotals[tierKey].count++
        tierTotals[tierKey].tokens += claim.token_estimate!
      } else {
        droppedTierTotals[tierKey].count++
        droppedTierTotals[tierKey].tokens += claim.token_estimate!
      }
    }

    const totalTokens = Object.values(tierTotals).reduce((sum, tier) => sum + tier.tokens, 0)
    const droppedClaims = claims.length - selectedClaims.length
    const withinBudget = totalTokens <= this.config.total_max_tokens

    // Emit only aggregate operational telemetry. Claims and content-derived identifiers
    // can contain source text, prompts, provider payloads, or other sensitive values.
    if (droppedClaims > 0) {
      console.info('[ContextBudget] Claims dropped', {
        event: 'context_budget_claims_dropped',
        reason: 'tier_token_budget_exceeded',
        requested_tier: tier,
        input_count: claims.length,
        selected_count: selectedClaims.length,
        dropped_count: droppedClaims,
        selected_tokens: totalTokens,
        total_token_limit: this.config.total_max_tokens,
        within_budget: withinBudget,
        tiers: {
          tier_1: {
            selected_count: tierTotals.tier_1.count,
            selected_tokens: tierTotals.tier_1.tokens,
            dropped_count: droppedTierTotals.tier_1.count,
            dropped_tokens: droppedTierTotals.tier_1.tokens,
            token_limit: tierLimits.tier_1,
          },
          tier_2: {
            selected_count: tierTotals.tier_2.count,
            selected_tokens: tierTotals.tier_2.tokens,
            dropped_count: droppedTierTotals.tier_2.count,
            dropped_tokens: droppedTierTotals.tier_2.tokens,
            token_limit: tierLimits.tier_2,
          },
          tier_3: {
            selected_count: tierTotals.tier_3.count,
            selected_tokens: tierTotals.tier_3.tokens,
            dropped_count: droppedTierTotals.tier_3.count,
            dropped_tokens: droppedTierTotals.tier_3.tokens,
            token_limit: tierLimits.tier_3,
          },
        },
      })
    }

    return {
      claims: selectedClaims,
      token_count: totalTokens,
      dropped_claims: droppedClaims,
      within_budget: withinBudget,
      tier_breakdown: tierTotals,
    }
  }


  /**
   * Calculate optimal claim distribution
   *
   * @param claims - All claims
   * @param tier - Target tier
   * @returns Suggested claim counts per tier
   */
  calculateDistribution(
    claims: ContextClaim[],
    tier: ContextTier
  ): { tier_1: number; tier_2: number; tier_3: number } {
    const claimsByTier = {
      tier_1: claims.filter((c) => c.tier === ContextTier.TIER_1),
      tier_2: claims.filter((c) => c.tier === ContextTier.TIER_2),
      tier_3: claims.filter((c) => c.tier === ContextTier.TIER_3),
    }

    const avgTokenPerClaim = {
      tier_1: this.averageTokens(claimsByTier.tier_1),
      tier_2: this.averageTokens(claimsByTier.tier_2),
      tier_3: this.averageTokens(claimsByTier.tier_3),
    }

    const distribution = {
      tier_1: 0,
      tier_2: 0,
      tier_3: 0,
    }

    // Calculate how many claims fit per tier
    if (tier >= ContextTier.TIER_1) {
      distribution.tier_1 = Math.floor(
        this.config.tier_1_max_tokens / Math.max(avgTokenPerClaim.tier_1, 1)
      )
    }

    if (tier >= ContextTier.TIER_2) {
      distribution.tier_2 = Math.floor(
        this.config.tier_2_max_tokens / Math.max(avgTokenPerClaim.tier_2, 1)
      )
    }

    if (tier >= ContextTier.TIER_3) {
      distribution.tier_3 = Math.floor(
        this.config.tier_3_max_tokens / Math.max(avgTokenPerClaim.tier_3, 1)
      )
    }

    return distribution
  }

  /**
   * Calculate average tokens per claim
   *
   * @param claims - Claims to analyze
   * @returns Average token count
   */
  private averageTokens(claims: ContextClaim[]): number {
    if (claims.length === 0) return 0

    const totalTokens = claims.reduce(
      (sum, claim) => sum + (claim.token_estimate || this.estimateTokens(claim.text)),
      0
    )

    return totalTokens / claims.length
  }

  /**
   * Get budget configuration
   *
   * @returns Current config
   */
  getConfig(): BudgetConfig {
    return { ...this.config }
  }

  /**
   * Update budget configuration
   *
   * @param config - New config
   */
  setConfig(config: Partial<BudgetConfig>): void {
    Object.assign(this.config, config)
  }
}

// Export singleton instance
export const contextBudget = new ContextBudget()
