import { env } from '../../config/env'
import type { ObjectRefSourceKind } from '../../config/database'

const PROMPT_1_DEFAULT_EXCLUDED_OBJECT_TYPES = new Set([
  'task',
  'note',
  'contact',
  'company',
  'initiative',
  'initiative_goal',
  'initiative_deliverable',
  'ai_proposal',
  'agent_todo',
  'calendar_event',
])

const HIGH_INTENT_OBJECT_TYPES = new Set([
  'task',
  'note',
  'contact',
  'company',
  'initiative',
  'initiative_goal',
  'initiative_deliverable',
  'ai_proposal',
  'agent_todo',
  'calendar_event',
  'email_message',
  'email_thread',
])

export interface PreparedObjectRoutingInput {
  objectType: string
  sourceKind: ObjectRefSourceKind | string
  fullEnrichmentEligible?: boolean
}

export interface PreparedObjectRoutingDecision {
  fullEnrichmentEligible: boolean
  prompt1DefaultExcluded: boolean
  prompt1Eligible: boolean
  prompt2Eligible: boolean
  detailRequired: boolean
  safeToAnswerFromOverview: boolean
  confidenceScore: number
  intentLevel: 'low' | 'medium' | 'high' | 'unknown'
  importanceLevel: 'low' | 'medium' | 'high' | 'unknown'
  missingContextFlags: string[]
  recommendedNextToolCalls: Array<{
    tool: string
    reason: string
    payload_preview: Record<string, unknown>
  }>
  reasoningHints: string[]
}

export class PreparedObjectRouterService {
  route(input: PreparedObjectRoutingInput): PreparedObjectRoutingDecision {
    const highIntent =
      input.fullEnrichmentEligible ?? HIGH_INTENT_OBJECT_TYPES.has(input.objectType)
    const manualOrAgentSource =
      input.sourceKind === 'user_created' || input.sourceKind === 'agent_created'
    const realCalendarEvent =
      input.objectType === 'calendar_event' && input.sourceKind === 'provider_synced'
    const prompt1DefaultExcluded =
      highIntent ||
      realCalendarEvent ||
      (manualOrAgentSource && PROMPT_1_DEFAULT_EXCLUDED_OBJECT_TYPES.has(input.objectType))
    const prompt2Disabled = highIntent && !env.PREPARED_OBJECTS_AGENTIC_ENABLED

    return {
      fullEnrichmentEligible: highIntent,
      prompt1DefaultExcluded,
      prompt1Eligible: !prompt1DefaultExcluded,
      prompt2Eligible: highIntent,
      detailRequired: highIntent,
      safeToAnswerFromOverview: !highIntent,
      confidenceScore: highIntent ? 0.55 : 0.7,
      intentLevel: highIntent ? 'high' : 'unknown',
      importanceLevel: highIntent ? 'medium' : 'unknown',
      missingContextFlags: [
        ...(highIntent ? ['full_enrichment_required_for_ranking_or_final_answer'] : []),
        ...(prompt2Disabled ? ['full_enrichment_skipped'] : []),
      ],
      recommendedNextToolCalls:
        highIntent && !prompt2Disabled
          ? [
              {
                tool: 'object_enrichment',
                reason: 'High-intent object needs full enrichment before final ranking or answer.',
                payload_preview: {},
              },
            ]
          : [],
      reasoningHints: [
        ...(prompt1DefaultExcluded ? ['prompt_1_not_default_for_this_object_class'] : []),
        ...(prompt2Disabled ? ['prompt_2_feature_flag_disabled'] : []),
      ],
    }
  }
}

export const preparedObjectRouterService = new PreparedObjectRouterService()
