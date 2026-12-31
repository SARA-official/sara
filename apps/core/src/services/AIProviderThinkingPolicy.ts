import { directCallThinkingParams } from '../ai-runtime/capabilities/thinkingControl'
import { getProviderModelCapability } from '../ai-runtime/capabilities/modelRegistry'

export type AIProviderThinkingMode = 'provider_default' | 'disabled'

/** Only an explicit workload setting may disable thinking; requiring a tool never does. */
export function providerThinkingRequestOptions(input: {
  resolvedProvider: string
  model?: string
  thinkingMode: AIProviderThinkingMode
  requiredToolName?: string
}): Record<string, unknown> {
  if (input.thinkingMode !== 'disabled') return {}
  const provider = input.resolvedProvider.trim().toLowerCase()
  if (provider === 'deepseek') return { thinking: { type: 'disabled' } }
  return directCallThinkingParams({ provider, model: input.model, thinkingEnabled: false })
}

/** Use the registered capability; Alibaba's thinking mode additionally forbids forced choice. */
export function providerAllowsForcedToolChoice(input: {
  resolvedProvider: string
  model: string
  thinkingEnabled: boolean
}): boolean {
  if (!input.thinkingEnabled) return true
  const capability = getProviderModelCapability({ provider: input.resolvedProvider, model: input.model })
  // Unknown SDK model bindings retain their existing request; no capability is invented here.
  if (!capability) return true
  if (!capability.supportsToolChoice) return false
  // Model Studio Function Calling, "Tool calling for deep thinking models", read 2026-11-08:
  // https://www.alibabacloud.com/help/en/model-studio/qwen-function-calling
  return !(['qwen', 'tokenplan'].includes(capability.provider) && capability.supportsThinking)
}
