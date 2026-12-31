/**
 * Context Intent Service
 *
 * Detects user intent from message content and conversation history.
 * Determines which context tiers are needed for the query.
 *
 * Phase 1: Rule-based keyword matching
 * Phase 2: Pattern-based detection (future)
 * Phase 3: ML-based classification (future)
 */

import { ContextIntent, ContextMode, ContextTier, ContextType } from './types'

export interface IntentDetectionResult {
  intent: ContextIntent
  tier: ContextTier
  confidence: number
  keywords: string[]
}

/**
 * Context Intent Service
 *
 * Detects what the user is asking for to determine appropriate context depth.
 */
export class ContextIntentService {
  // Keyword patterns for each intent type
  private readonly intentKeywords: Record<ContextIntent, string[]> = {
    [ContextIntent.BASIC]: [
      'who is',
      'what is',
      'tell me about',
      'show me',
      'get',
      'list',
      'contact info',
      'email',
      'phone',
      'address',
      'basic info',
    ],
    [ContextIntent.RELATIONSHIP]: [
      'relationship',
      'connected to',
      'related to',
      'knows',
      'works with',
      'colleague',
      'coworker',
      'manager',
      'reports to',
      'team',
      'network',
      'introduction',
      'connection',
    ],
    [ContextIntent.RESEARCH]: [
      'research',
      'deep dive',
      'background',
      'history',
      'timeline',
      'everything about',
      'comprehensive',
      'detailed',
      'all information',
      'tell me everything',
      'what do we know',
    ],
    [ContextIntent.SALES]: [
      'opportunity',
      'deal',
      'pipeline',
      'proposal',
      'sales',
      'budget',
      'timeline',
      'decision maker',
      'lead',
      'prospect',
      'customer',
      'client',
      'pricing',
      'contract',
    ],
    [ContextIntent.SUPPORT]: [
      'issue',
      'problem',
      'ticket',
      'bug',
      'help',
      'support',
      'question',
      'answer',
      'resolved',
      'pending',
      'status',
      'escalation',
      'follow up',
    ],
    [ContextIntent.UNKNOWN]: [],
  }

  /**
   * Detect intent from message content
   *
   * @param message - User message
   * @param contextType - Type of context (contact, company, project)
   * @param mode - Context mode (standard, extended, minimal)
   * @returns Detected intent and tier
   */
  detectIntent(
    message: string,
    contextType: ContextType,
    mode: ContextMode = ContextMode.STANDARD
  ): IntentDetectionResult {
    // Mode overrides
    if (mode === ContextMode.MINIMAL) {
      return {
        intent: ContextIntent.BASIC,
        tier: ContextTier.TIER_1,
        confidence: 1.0,
        keywords: [],
      }
    }

    if (mode === ContextMode.EXTENDED) {
      return {
        intent: ContextIntent.RESEARCH,
        tier: ContextTier.TIER_3,
        confidence: 1.0,
        keywords: [],
      }
    }

    // Standard mode: detect intent from message
    const normalizedMessage = message.toLowerCase()
    const detectedIntents: Array<{ intent: ContextIntent; score: number; keywords: string[] }> = []

    // Score each intent based on keyword matches
    for (const [intent, keywords] of Object.entries(this.intentKeywords)) {
      if (intent === ContextIntent.UNKNOWN) continue

      const matchedKeywords = keywords.filter((keyword) =>
        normalizedMessage.includes(keyword.toLowerCase())
      )

      if (matchedKeywords.length > 0) {
        detectedIntents.push({
          intent: intent as ContextIntent,
          score: matchedKeywords.length,
          keywords: matchedKeywords,
        })
      }
    }

    // Sort by score descending
    detectedIntents.sort((a, b) => b.score - a.score)

    // Determine intent and tier
    if (detectedIntents.length > 0) {
      const best = detectedIntents[0]
      const tier = this.intentToTier(best.intent)

      return {
        intent: best.intent,
        tier,
        confidence: Math.min(best.score * 0.2, 1.0), // Simple confidence scoring
        keywords: best.keywords,
      }
    }

    // Default to BASIC intent
    return {
      intent: ContextIntent.BASIC,
      tier: ContextTier.TIER_1,
      confidence: 0.5,
      keywords: [],
    }
  }

  /**
   * Map intent to context tier
   *
   * @param intent - Detected intent
   * @returns Required context tier
   */
  private intentToTier(intent: ContextIntent): ContextTier {
    switch (intent) {
      case ContextIntent.BASIC:
        return ContextTier.TIER_1
      case ContextIntent.RELATIONSHIP:
      case ContextIntent.SALES:
      case ContextIntent.SUPPORT:
        return ContextTier.TIER_2
      case ContextIntent.RESEARCH:
        return ContextTier.TIER_3
      default:
        return ContextTier.TIER_1
    }
  }

  /**
   * Detect intent from conversation history
   *
   * @param history - Conversation history
   * @param contextType - Type of context
   * @returns Detected intent
   */
  detectIntentFromHistory(
    history: Array<{ role: string; content: string; timestamp: Date }>,
    contextType: ContextType
  ): IntentDetectionResult {
    if (history.length === 0) {
      return {
        intent: ContextIntent.BASIC,
        tier: ContextTier.TIER_1,
        confidence: 0.5,
        keywords: [],
      }
    }

    // Look at last few messages for patterns
    const recentMessages = history.slice(-5).reverse()

    // Check if conversation is deepening (research intent)
    const researchPatterns = ['more detail', 'tell me more', 'what else', 'additionally', 'also']
    const hasResearchPattern = recentMessages.some((msg) =>
      researchPatterns.some((pattern) => msg.content.toLowerCase().includes(pattern))
    )

    if (hasResearchPattern) {
      return {
        intent: ContextIntent.RESEARCH,
        tier: ContextTier.TIER_3,
        confidence: 0.7,
        keywords: [],
      }
    }

    // Default: analyze last user message
    const lastUserMessage = recentMessages.find((msg) => msg.role === 'user')
    if (lastUserMessage) {
      return this.detectIntent(lastUserMessage.content, contextType)
    }

    return {
      intent: ContextIntent.BASIC,
      tier: ContextTier.TIER_1,
      confidence: 0.5,
      keywords: [],
    }
  }

  /**
   * Check if intent requires a specific tier
   *
   * @param intent - Intent to check
   * @param tier - Tier to check
   * @returns true if intent requires at least this tier
   */
  intentRequiresTier(intent: ContextIntent, tier: ContextTier): boolean {
    const requiredTier = this.intentToTier(intent)
    return requiredTier >= tier
  }
}

// Export singleton instance
export const contextIntentService = new ContextIntentService()
