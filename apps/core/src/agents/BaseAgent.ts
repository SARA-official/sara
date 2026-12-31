/**
 * Base Agent Class
 *
 * Abstract base class for all AI agents in the system
 * Following spec Chapter 5: AI & Agent Layer
 *
 * Provides:
 * - LLM abstraction layer
 * - Token counting and cost tracking
 * - Context window management
 * - Tool calling framework
 */

export interface Message {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface AgentConfig {
  modelId: string
  temperature?: number
  maxTokens?: number
  apiKey?: string
}

export interface AgentResponse {
  content: string
  tokensUsed: {
    prompt: number
    completion: number
    total: number
  }
  cost: number
  model: string
}

export interface ToolCall {
  name: string
  arguments: Record<string, unknown>
}

/**
 * Abstract base class for AI agents
 */
export abstract class BaseAgent {
  protected config: AgentConfig
  protected model: string
  protected apiKey: string

  constructor(config: AgentConfig) {
    this.config = {
      temperature: 0.7,
      maxTokens: 4096,
      ...config,
    }
    this.model = config.modelId
    this.apiKey = config.apiKey || ''
  }

  /**
   * Execute the agent with the given messages
   * Must be implemented by concrete agent classes
   */
  abstract execute(messages: Message[], tools?: Record<string, unknown>[]): Promise<AgentResponse>

  /**
   * Count tokens in a message array
   * Uses tiktoken for accurate token counting
   */
  protected countTokens(messages: Message[]): number {
    // TODO: Implement tiktoken-based token counting
    // For now, use a rough estimate: ~4 characters per token
    const totalCharacters = messages.reduce((sum, msg) => sum + msg.content.length, 0)
    return Math.ceil(totalCharacters / 4)
  }

  /**
   * Calculate cost based on token usage
   * Cost varies by model
   */
  protected calculateCost(promptTokens: number, completionTokens: number): number {
    // TODO: Implement actual pricing per model
    // For now, using GPT-4o pricing as default
    const INPUT_PRICE_PER_1K = 0.000005 // $0.005 per 1M tokens
    const OUTPUT_PRICE_PER_1K = 0.000015 // $0.015 per 1M tokens

    const inputCost = (promptTokens / 1000) * INPUT_PRICE_PER_1K
    const outputCost = (completionTokens / 1000) * OUTPUT_PRICE_PER_1K

    return inputCost + outputCost
  }

  /**
   * Build system prompt for the agent
   * Must be implemented by concrete agent classes
   */
  protected abstract buildSystemPrompt(): string

  /**
   * Prepare context for the agent
   * Includes relevant history, entity states, etc.
   */
  protected async prepareContext(_context: {
    tenantId: string
    contactId?: string
    projectId?: string
    interactionId?: string
  }): Promise<Message[]> {
    // TODO: Implement context preparation
    // - Load recent interactions
    // - Load person/project state
    // - Load relevant knowledge fragments
    return []
  }

  /**
   * Validate response format
   * Ensures response matches expected schema
   */
  protected validateResponse(response: string, schema?: Record<string, unknown>): boolean {
    if (!schema) {
      return response.length > 0
    }

    // TODO: Implement Zod schema validation
    return true
  }

  /**
   * Handle tool calls in the response
   * Executes tools and returns results
   */
  protected async handleToolCalls(
    toolCalls: ToolCall[],
    context: {
      tenantId: string
      userId?: string
      requestId: string
    }
  ): Promise<Record<string, unknown>[]> {
    const { getToolRegistry } = await import('../tools/ToolRegistry')
    const registry = getToolRegistry()

    const results: Record<string, unknown>[] = []

    for (const toolCall of toolCalls) {
      const result = await registry.execute(toolCall.name, toolCall.arguments, context)

      results.push({
        tool: toolCall.name,
        ...result,
      })
    }

    return results
  }

  /**
   * Estimate if context will fit in model's context window
   */
  protected willContextFit(messages: Message[], maxTokens: number): boolean {
    const estimatedTokens = this.countTokens(messages)
    const reservedForCompletion = this.config.maxTokens || 4096
    return estimatedTokens + reservedForCompletion <= maxTokens
  }

  /**
   * Truncate messages to fit in context window
   * Keeps most recent messages
   */
  protected truncateMessagesToFit(messages: Message[], maxTokens: number): Message[] {
    // Keep system prompt
    const systemMessage = messages.find((m) => m.role === 'system')
    const conversationMessages = messages.filter((m) => m.role !== 'system')

    // Add messages until we exceed context window
    const fittingMessages: Message[] = []
    let currentTokens = 0
    const reservedForCompletion = this.config.maxTokens || 4096
    const availableTokens = maxTokens - reservedForCompletion

    if (systemMessage) {
      fittingMessages.push(systemMessage)
      currentTokens += this.countTokens([systemMessage])
    }

    // Add messages in reverse order (most recent first)
    for (let i = conversationMessages.length - 1; i >= 0; i--) {
      const messageTokens = this.countTokens([conversationMessages[i]])
      if (currentTokens + messageTokens > availableTokens) {
        break
      }
      fittingMessages.unshift(conversationMessages[i])
      currentTokens += messageTokens
    }

    return fittingMessages
  }
}
