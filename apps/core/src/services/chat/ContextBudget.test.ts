import { afterEach, describe, expect, it, vi } from 'vitest'

import { ContextBudget } from './ContextBudget'
import { ClaimSource, ContextTier, ContextType, type ContextClaim } from './types'

function claim(input: {
  id: string
  tier: ContextTier
  relevance: number
  tokenEstimate: number
  text: string
  metadata?: Record<string, unknown>
}): ContextClaim {
  return {
    id: input.id,
    relevance: input.relevance,
    source: ClaimSource.RAG,
    tier: input.tier,
    entity_ref: {
      type: ContextType.PROJECT,
      id: `project-${input.id}`,
    },
    text: input.text,
    metadata: input.metadata,
    token_estimate: input.tokenEstimate,
  }
}

describe('ContextBudget telemetry', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('reports useful aggregate drop counts without logging claim content or metadata', () => {
    const secretMarker = 'CONTEXT_BUDGET_SECRET_7d14f634'
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const budget = new ContextBudget()

    const result = budget.applyBudget(
      [
        claim({
          id: 'selected-tier-1',
          tier: ContextTier.TIER_1,
          relevance: 1,
          tokenEstimate: 100,
          text: 'safe selected claim',
        }),
        claim({
          id: `dropped-tier-1-${secretMarker}`,
          tier: ContextTier.TIER_1,
          relevance: 0.9,
          tokenEstimate: 150,
          text: `private claim text ${secretMarker}`,
          metadata: {
            email: `${secretMarker}@example.test`,
            prompt: `private prompt ${secretMarker}`,
            provider_payload: { secret: secretMarker },
          },
        }),
        claim({
          id: 'selected-tier-2',
          tier: ContextTier.TIER_2,
          relevance: 0.8,
          tokenEstimate: 50,
          text: 'another safe selected claim',
        }),
        claim({
          id: `dropped-tier-2-${secretMarker}`,
          tier: ContextTier.TIER_2,
          relevance: 0.7,
          tokenEstimate: 500,
          text: `provider response ${secretMarker}`,
        }),
      ],
      ContextTier.TIER_2
    )

    expect(result).toMatchObject({
      token_count: 150,
      dropped_claims: 2,
      within_budget: true,
      tier_breakdown: {
        tier_1: { count: 1, tokens: 100 },
        tier_2: { count: 1, tokens: 50 },
        tier_3: { count: 0, tokens: 0 },
      },
    })
    expect(info).toHaveBeenCalledTimes(1)
    expect(info).toHaveBeenCalledWith('[ContextBudget] Claims dropped', {
      event: 'context_budget_claims_dropped',
      reason: 'tier_token_budget_exceeded',
      requested_tier: ContextTier.TIER_2,
      input_count: 4,
      selected_count: 2,
      dropped_count: 2,
      selected_tokens: 150,
      total_token_limit: 800,
      within_budget: true,
      tiers: {
        tier_1: {
          selected_count: 1,
          selected_tokens: 100,
          dropped_count: 1,
          dropped_tokens: 150,
          token_limit: 200,
        },
        tier_2: {
          selected_count: 1,
          selected_tokens: 50,
          dropped_count: 1,
          dropped_tokens: 500,
          token_limit: 400,
        },
        tier_3: {
          selected_count: 0,
          selected_tokens: 0,
          dropped_count: 0,
          dropped_tokens: 0,
          token_limit: 0,
        },
      },
    })
    expect(JSON.stringify(info.mock.calls)).not.toContain(secretMarker)
  })
})
