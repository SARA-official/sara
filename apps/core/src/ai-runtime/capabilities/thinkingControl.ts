import { getProviderModelCapability } from './modelRegistry'
import { thinkingBudgetWireParams, type ThinkingProfileFields } from './thinkingLevel'

/**
 * The thinking switch a DIRECT provider call must put on the wire, derived from the same
 * capability entry the adapters read.
 *
 * Two services call a provider without going through `AIProviderAdapter` — the object wiki
 * projection and the email semantic extractor — because they need a bare
 * `chat.completions.create` with `response_format: json_object` and the transport's accounting
 * fetch, not the agent gateway. That bypass silently dropped the thinking parameter, and omitting
 * it is not "thinking off": every model that declares a thinking location here is a hybrid model
 * that thinks BY DEFAULT, so a raw call gets reasoning nobody asked for and the reasoning eats the
 * `max_tokens` output budget (measured on deepseek: 5/25 object-wiki attempts
 * and 117/749 `knowledge.generation` attempts finished with `output_tokens == reasoning_tokens`
 * and empty content).
 *
 * The discriminator is `thinkingParamLocation`, never a provider name: `OpenAIChatCompletionsAdapter`
 * sends `enable_thinking` for it, `DeepSeekChatCompletionsAdapter` sends `thinking`, and a model
 * that declares 'none' — every OpenAI chat model — contributes nothing, so its request body is
 * unchanged. A provider/model pair the registry does not know contributes nothing either, so an
 * unknown field can never reach an endpoint that would reject it.
 */
export function directCallThinkingParams(input: {
  readonly provider: string | null | undefined
  readonly model: string | null | undefined
  /**
   * Deterministic JSON producers pass nothing and get thinking OFF. The parameter exists so a
   * caller that does resolve a runtime profile can hand `thinking_enabled` straight through
   * instead of re-deriving the spelling.
   */
  readonly thinkingEnabled?: boolean
  /**
   * The profile's `thinking_config`, for a caller that resolves one. Only its `thinking_budget`
   * is read, and only for a model that declares a budget parameter while thinking is on.
   */
  readonly thinkingConfig?: Record<string, unknown> | null
}): Record<string, unknown> {
  if (!input.provider || !input.model) return {}
  const capability = getProviderModelCapability({ provider: input.provider, model: input.model })
  if (!capability) return {}
  const enabled = Boolean(input.thinkingEnabled)

  if (capability.thinkingParamLocation === 'enable_thinking') {
    // Sent either way, exactly as the adapter sends it: only an explicit false turns it off.
    return {
      enable_thinking: enabled,
      ...thinkingBudgetWireParams({
        capability,
        thinkingEnabled: enabled,
        thinkingConfig: input.thinkingConfig,
      }),
    }
  }
  if (capability.thinkingParamLocation === 'thinking') {
    if (enabled) return { thinking: { type: 'enabled' } }
    // `deepseek-reasoner` declares 'enabled' alone — that alias IS the thinking route and cannot
    // be talked out of it, so sending a disabled object would be a request the model rejects.
    if (!capability.supportedThinkingModes.includes('disabled')) return {}
    return { thinking: { type: 'disabled' } }
  }
  return {}
}

/**
 * The whole stored thinking choice of a workload as wire parameters: the switch, the budget, and
 * the effort when the profile names one. No effort means the provider's own default depth.
 */
export function storedThinkingParams(input: {
  readonly provider: string | null | undefined
  readonly model: string | null | undefined
  readonly thinking: ThinkingProfileFields
}): Record<string, unknown> {
  const { provider, model, thinking } = input
  const effort =
    provider && model && thinking.reasoning_enabled && thinking.reasoning_effort &&
    getProviderModelCapability({ provider, model })?.reasoningParamLocation === 'reasoning_effort'
      ? { reasoning_effort: thinking.reasoning_effort }
      : {}
  return {
    ...directCallThinkingParams({
      provider,
      model,
      thinkingEnabled: thinking.thinking_enabled,
      thinkingConfig: thinking.thinking_config,
    }),
    ...effort,
  }
}
