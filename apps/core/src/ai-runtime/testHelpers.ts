import { normalizeProviderKey, type ProviderProtocol } from './capabilities'
import type { ResolvedRuntimeProfile } from './profiles'

function isProviderProtocol(value: string | null | undefined): value is ProviderProtocol {
  return (
    value === 'openai_responses' ||
    value === 'openai_chat_completions' ||
    value === 'openrouter_chat_completions' ||
    value === 'deepseek_chat_completions' ||
    value === 'anthropic_messages' ||
    value === 'zai_chat_completions'
  )
}

export function testResolvedProfile(
  overrides: Partial<ResolvedRuntimeProfile['profile']> = {},
  capabilityOverrides: Partial<ResolvedRuntimeProfile['capability']> = {}
): ResolvedRuntimeProfile {
  const provider =
    capabilityOverrides.provider ?? normalizeProviderKey(overrides.provider) ?? 'deepseek'
  const protocol =
    capabilityOverrides.protocol ??
    (isProviderProtocol(overrides.protocol) ? overrides.protocol : 'deepseek_chat_completions')
  const model = capabilityOverrides.model || overrides.model || 'deepseek-v4-flash'
  return {
    profile: {
      id: 'profile_1',
      tenant_id: 'tenant_1',
      profile_key: 'test.profile',
      label: 'Test Profile',
      description: null,
      provider,
      model,
      protocol,
      is_enabled: true,
      is_system: false,
      max_tokens: 4096,
      temperature: 0.2,
      top_p: null,
      presence_penalty: null,
      frequency_penalty: null,
      response_format: {},
      reasoning_enabled: false,
      reasoning_effort: null,
      thinking_enabled: false,
      thinking_config: {},
      tool_mode: 'auto',
      runtime_flags: {},
      ...overrides,
    },
    capability: {
      provider,
      model,
      label: model,
      protocol,
      supportsTools: true,
      supportsParallelTools: false,
      supportsToolChoice: false,
      supportsReasoning: false,
      reasoningParamLocation: 'none',
      supportedReasoningEfforts: [],
      supportsThinking: false,
      thinkingParamLocation: 'none',
      supportedThinkingModes: [],
      requiresReasoningReplayForToolCalls: false,
      preservesNativeToolTranscript: false,
      supportsResponseFormatJson: true,
      supportsStructuredOutput: true,
      supportsStreaming: true,
      disabledParamsWhenThinking: [],
      ...capabilityOverrides,
    },
    source: 'runtime_profile_binding',
    binding_id: 'binding_1',
    profile_id: 'profile_1',
    warnings: [],
    disabled_parameters: [],
    resolution_trace: [],
  }
}
