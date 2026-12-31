import { env } from '../../config/env'
import { resolveContextBudgetPolicy } from '../../ai-employees/canonical/runtime/contextBudget'
import { getCapabilityByModel, parseChatModelSelection } from '../capabilities/modelRegistry'
import type { ResolvedRuntimeProfile } from '../profiles'
import type { ProviderModelCapability } from '../capabilities/types'
import { resolveRuntimeThinking } from '../capabilities/thinkingLevel'

function needsReasoningReplayGuard(input: {
  profile: ResolvedRuntimeProfile
  hasTools: boolean
}): boolean {
  const { capability, profile } = input.profile
  return Boolean(
    input.hasTools &&
    (profile.thinking_enabled || profile.reasoning_enabled) &&
    capability.requiresReasoningReplayForToolCalls &&
    !capability.preservesNativeToolTranscript
  )
}

export function toolSafeResolvedProfile(input: {
  profile: ResolvedRuntimeProfile
  hasTools: boolean
  forceReasoningOff?: boolean
}): ResolvedRuntimeProfile {
  if (!input.forceReasoningOff && !needsReasoningReplayGuard(input)) return input.profile

  const field = input.profile.profile.thinking_enabled ? 'thinking_enabled' : 'reasoning_enabled'
  return {
    ...input.profile,
    profile: {
      ...input.profile.profile,
      reasoning_enabled: false,
      reasoning_effort: null,
      thinking_enabled: false,
      thinking_config: {},
      runtime_flags: {
        ...input.profile.profile.runtime_flags,
        tool_turn_reasoning_disabled: true,
      },
    },
    warnings: [
      ...input.profile.warnings,
      {
        code: input.forceReasoningOff
          ? 'REQUIRED_TOOL_CHOICE_DISALLOWS_REASONING'
          : 'TOOLS_REQUIRE_NATIVE_TRANSCRIPT_REPLAY',
        field,
        message: input.forceReasoningOff
          ? 'Thinking/reasoning was disabled because this turn requires one exact structured-result tool.'
          : 'Thinking/reasoning was disabled for this tool turn because the provider cannot safely replay hidden reasoning across tool calls.',
      },
    ],
  }
}

export function assertProviderAdapterEnabled(input: {
  profile: ResolvedRuntimeProfile
  hasTools: boolean
}) {
  const { capability } = input.profile

  if (capability.protocol === 'openai_responses' && !env.AI_OPENAI_RESPONSES_ENABLED) {
    throw new Error(
      'OpenAI Responses adapter is disabled. Set AI_OPENAI_RESPONSES_ENABLED=true to use this protocol.'
    )
  }

  if (capability.protocol === 'anthropic_messages' && !env.AI_ANTHROPIC_MESSAGES_ENABLED) {
    throw new Error(
      'Anthropic Messages adapter is disabled. Set AI_ANTHROPIC_MESSAGES_ENABLED=true to use this protocol.'
    )
  }

  if (capability.protocol === 'zai_chat_completions' && !env.AI_ZAI_ADAPTER_ENABLED) {
    throw new Error(
      'z.ai adapter is disabled. Set AI_ZAI_ADAPTER_ENABLED=true to use this protocol.'
    )
  }

  const transcriptReplayAllowed =
    capability.provider === 'deepseek'
      ? capability.preservesNativeToolTranscript || env.AI_DEEPSEEK_THINKING_TOOLS_ENABLED
      : capability.preservesNativeToolTranscript

  if (needsReasoningReplayGuard(input) && !transcriptReplayAllowed) {
    throw new Error(
      'Thinking/reasoning with tools requires native provider transcript replay. Disable thinking/reasoning or tools for this runtime profile.'
    )
  }
}

/**
 * The same runtime profile, bound to a different model.
 *
 * A fallback model is a second *binding*, not a second configuration: the tenant's sampling, output
 * ceiling and tool mode are their choices and stay as they are. The model's context window follows
 * the new capability so a window inherited from the old model cannot overstate it. Only what
 * identifies the provider call — provider, model, protocol — moves, together with the reasoning and
 * thinking switches, which are properties of the model rather than of the tenant's intent and are
 * turned off when the fallback cannot honour them.
 *
 * Returns `null` when the model is not in the capability registry, which is the honest answer:
 * without a capability there is no adapter, no protocol, and no way to call it.
 */
export function rebindResolvedProfileToModel(input: {
  profile: ResolvedRuntimeProfile
  model: string
  /** Server-hydrated capability for a discovered selector; omitted for ordinary registry rebinds. */
  capability?: ProviderModelCapability
}): ResolvedRuntimeProfile | null {
  const capability = input.capability ?? getCapabilityByModel(input.model)
  // The resolver reports a catalog selection by its native id. That id names the profile's own
  // model, not a second binding; only an id the registry knows by itself is one.
  if (!capability && parseChatModelSelection(input.profile.profile.model)?.nativeModel === input.model)
    return input.profile
  if (capability && capability.model !== input.model) return null
  if (!capability || capability.deprecated) return null

  const source = input.profile.profile
  const thinking = resolveRuntimeThinking(source, capability)
  const effective = { ...source, ...thinking.fields }
  const bindingChanged =
    source.provider !== capability.provider || source.model !== capability.model
  const contextBudget = source.runtime_flags.context_budget
  let runtimeFlags = source.runtime_flags

  if (
    bindingChanged &&
    contextBudget !== null &&
    typeof contextBudget === 'object' &&
    !Array.isArray(contextBudget) &&
    ('context_window_tokens' in contextBudget || 'compression_trigger_tokens' in contextBudget)
  ) {
    const reboundContextBudget = { ...contextBudget } as Record<string, unknown>
    // Convert an old absolute setting before dropping its original window on a model change.
    if (typeof reboundContextBudget.compression_trigger_tokens === 'number') {
      reboundContextBudget.compression_trigger_ratio = resolveContextBudgetPolicy({
        runtimeFlags: source.runtime_flags, capability: input.profile.capability,
      }).compressionTriggerRatio
      delete reboundContextBudget.compression_trigger_tokens
    }
    delete reboundContextBudget.context_window_tokens
    runtimeFlags = {
      ...source.runtime_flags,
      context_budget: reboundContextBudget,
    }
  }

  return {
    ...input.profile,
    capability,
    profile: {
      ...effective,
      provider: capability.provider,
      model: capability.model,
      protocol: capability.protocol,
      reasoning_enabled: effective.reasoning_enabled && capability.supportsReasoning,
      reasoning_effort: capability.supportsReasoning ? effective.reasoning_effort : null,
      thinking_enabled: effective.thinking_enabled && capability.supportsThinking,
      thinking_config: capability.supportsThinking ? effective.thinking_config : {},
      runtime_flags: runtimeFlags,
    },
    warnings: [
      ...input.profile.warnings,
      ...thinking.warnings,
      {
        code: 'FALLBACK_MODEL_BINDING',
        field: 'model',
        message: `Bound to the fallback model "${capability.model}" because the primary model's call failed.`,
      },
    ],
  }
}
