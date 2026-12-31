import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { env } from '../../config/env'
import { PreparedObjectRouterService } from './PreparedObjectRouterService'

describe('PreparedObjectRouterService', () => {
  const originalAgenticEnabled = env.PREPARED_OBJECTS_AGENTIC_ENABLED

  beforeEach(() => {
    env.PREPARED_OBJECTS_AGENTIC_ENABLED = false
  })

  afterEach(() => {
    env.PREPARED_OBJECTS_AGENTIC_ENABLED = originalAgenticEnabled
  })

  it('keeps Prompt 1 out of user-created high-intent defaults', () => {
    const route = new PreparedObjectRouterService().route({
      objectType: 'task',
      sourceKind: 'user_created',
    })

    expect(route.fullEnrichmentEligible).toBe(true)
    expect(route.prompt1DefaultExcluded).toBe(true)
    expect(route.prompt1Eligible).toBe(false)
    expect(route.prompt2Eligible).toBe(true)
    expect(route.detailRequired).toBe(true)
    expect(route.safeToAnswerFromOverview).toBe(false)
    expect(route.missingContextFlags).toContain(
      'full_enrichment_required_for_ranking_or_final_answer'
    )
    expect(route.missingContextFlags).toContain('full_enrichment_skipped')
    expect(route.reasoningHints).toContain('prompt_1_not_default_for_this_object_class')
    expect(route.reasoningHints).toContain('prompt_2_feature_flag_disabled')
    expect(route.recommendedNextToolCalls).toEqual([])
  })

  it('advertises object enrichment only when live Prompt 2 enrichment is enabled', () => {
    env.PREPARED_OBJECTS_AGENTIC_ENABLED = true

    const route = new PreparedObjectRouterService().route({
      objectType: 'task',
      sourceKind: 'user_created',
    })

    expect(route.fullEnrichmentEligible).toBe(true)
    expect(route.reasoningHints).not.toContain('prompt_2_feature_flag_disabled')
    expect(route.recommendedNextToolCalls).toEqual([
      expect.objectContaining({
        tool: 'object_enrichment',
        reason: 'High-intent object needs full enrichment before final ranking or answer.',
      }),
    ])
  })

  it('treats real synced calendar events as high intent without Prompt 1 default routing', () => {
    const route = new PreparedObjectRouterService().route({
      objectType: 'calendar_event',
      sourceKind: 'provider_synced',
    })

    expect(route.fullEnrichmentEligible).toBe(true)
    expect(route.prompt1DefaultExcluded).toBe(true)
    expect(route.prompt1Eligible).toBe(false)
    expect(route.detailRequired).toBe(true)
  })

  it('keeps low-intent imported assets deterministic-safe by default', () => {
    const route = new PreparedObjectRouterService().route({
      objectType: 'asset',
      sourceKind: 'imported',
    })

    expect(route.fullEnrichmentEligible).toBe(false)
    expect(route.prompt1DefaultExcluded).toBe(false)
    expect(route.prompt1Eligible).toBe(true)
    expect(route.prompt2Eligible).toBe(false)
    expect(route.detailRequired).toBe(false)
    expect(route.safeToAnswerFromOverview).toBe(true)
    expect(route.recommendedNextToolCalls).toEqual([])
  })

  it('honors producer eligibility for deterministic-only email objects', () => {
    const route = new PreparedObjectRouterService().route({
      objectType: 'email_message',
      sourceKind: 'provider_synced',
      fullEnrichmentEligible: false,
    })

    expect(route.fullEnrichmentEligible).toBe(false)
    expect(route.prompt1DefaultExcluded).toBe(false)
    expect(route.prompt1Eligible).toBe(true)
    expect(route.prompt2Eligible).toBe(false)
    expect(route.detailRequired).toBe(false)
    expect(route.safeToAnswerFromOverview).toBe(true)
  })
})
