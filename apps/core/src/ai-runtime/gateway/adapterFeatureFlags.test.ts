import { describe, expect, it } from 'vitest'
import { resolveContextBudgetPolicy } from '../../ai-employees/canonical/runtime/contextBudget'
import { buildChatModelSelection } from '../capabilities/modelRegistry'
import { testResolvedProfile } from '../testHelpers'
import {
  assertProviderAdapterEnabled,
  rebindResolvedProfileToModel,
  toolSafeResolvedProfile,
} from './adapterFeatureFlags'

describe('adapter feature flags', () => {
  it('derives a tool-safe profile when OpenRouter reasoning cannot be replayed through tools', () => {
    const profile = testResolvedProfile(
      {
        provider: 'openrouter',
        protocol: 'openrouter_chat_completions',
        model: 'z-ai/glm-5.2',
        reasoning_enabled: true,
        reasoning_effort: 'high',
      },
      {
        provider: 'openrouter',
        protocol: 'openrouter_chat_completions',
        model: 'z-ai/glm-5.2',
        supportsReasoning: true,
        reasoningParamLocation: 'reasoning',
        supportedReasoningEfforts: ['high', 'xhigh'],
        requiresReasoningReplayForToolCalls: true,
        preservesNativeToolTranscript: false,
      }
    )

    const safe = toolSafeResolvedProfile({ profile, hasTools: true })

    expect(safe.profile.reasoning_enabled).toBe(false)
    expect(safe.profile.reasoning_effort).toBeNull()
    expect(safe.profile.thinking_enabled).toBe(false)
    expect(safe.profile.runtime_flags.tool_turn_reasoning_disabled).toBe(true)
    expect(safe.warnings.map((warning) => warning.code)).toContain(
      'TOOLS_REQUIRE_NATIVE_TRANSCRIPT_REPLAY'
    )
    expect(() => assertProviderAdapterEnabled({ profile: safe, hasTools: true })).not.toThrow()
  })

  it('leaves replay-capable profiles unchanged for tool turns', () => {
    const profile = testResolvedProfile(
      {
        thinking_enabled: true,
        reasoning_enabled: true,
        reasoning_effort: 'high',
      },
      {
        supportsThinking: true,
        supportsReasoning: true,
        reasoningParamLocation: 'reasoning_effort',
        supportedReasoningEfforts: ['high'],
        requiresReasoningReplayForToolCalls: true,
        preservesNativeToolTranscript: true,
      }
    )

    const safe = toolSafeResolvedProfile({ profile, hasTools: true })

    expect(safe).toBe(profile)
    expect(safe.profile.reasoning_enabled).toBe(true)
    expect(safe.profile.thinking_enabled).toBe(true)
  })

  it('leaves Qwen Thinking enabled because the compatible adapter replays its transcript', () => {
    const profile = testResolvedProfile(
      {
        provider: 'qwen',
        protocol: 'openai_chat_completions',
        model: 'qwen3.8-max',
        thinking_enabled: true,
      },
      {
        provider: 'qwen',
        protocol: 'openai_chat_completions',
        model: 'qwen3.8-max',
        supportsThinking: true,
        thinkingParamLocation: 'enable_thinking',
        requiresReasoningReplayForToolCalls: true,
        preservesNativeToolTranscript: true,
      }
    )

    const safe = toolSafeResolvedProfile({ profile, hasTools: true })

    expect(safe).toBe(profile)
    expect(safe.profile.thinking_enabled).toBe(true)
    expect(safe.warnings).toEqual([])
  })

  it('disables thinking when one exact structured-result tool is required', () => {
    const profile = testResolvedProfile(
      {
        thinking_enabled: true,
        reasoning_enabled: true,
        reasoning_effort: 'high',
      },
      {
        supportsThinking: true,
        supportsReasoning: true,
        reasoningParamLocation: 'reasoning_effort',
        supportedReasoningEfforts: ['high'],
        requiresReasoningReplayForToolCalls: false,
        preservesNativeToolTranscript: true,
      }
    )

    const safe = toolSafeResolvedProfile({
      profile,
      hasTools: true,
      forceReasoningOff: true,
    })

    expect(safe.profile.reasoning_enabled).toBe(false)
    expect(safe.profile.thinking_enabled).toBe(false)
    expect(safe.warnings.map((warning) => warning.code)).toContain(
      'REQUIRED_TOOL_CHOICE_DISALLOWS_REASONING'
    )
  })
})

describe('rebinding a profile to a fallback model', () => {
  it('keeps the profile when the resolver reports its catalog selection by the native model id', () => {
    // The small chat helpers follow the workspace default, which is stored as a catalog selection.
    const { selectionModel } = buildChatModelSelection({ credentialId: 'credential-a', provider: 'tokenplan',
      protocol: 'openai_chat_completions', nativeModel: 'deepseek-v4.1-flash-1214' })
    const profile = testResolvedProfile({ provider: 'tokenplan', protocol: 'openai_chat_completions', model: selectionModel })
    expect(rebindResolvedProfileToModel({ profile, model: 'deepseek-v4.1-flash-1214' })).toBe(profile)
    expect(rebindResolvedProfileToModel({ profile, model: 'another-unknown-model' })).toBeNull()
  })

  it('uses the selected model window while preserving the other budget choices', () => {
    const profile = testResolvedProfile(
      {
        provider: 'deepseek',
        protocol: 'deepseek_chat_completions',
        model: 'deepseek-v4-flash',
        max_tokens: 4096,
        runtime_flags: {
          context_budget: {
            context_window_tokens: 1_000_000,
            compression_trigger_ratio: 0.8,
            preserve_recent_messages: 17,
          },
          tracing_enabled: false,
        },
      },
      { provider: 'deepseek', protocol: 'deepseek_chat_completions', model: 'deepseek-v4-flash' }
    )
    const originalFlags = profile.profile.runtime_flags

    const rebound = rebindResolvedProfileToModel({ profile, model: 'qwen3.8-flash' })

    expect(rebound?.profile.runtime_flags).toEqual({
      context_budget: {
        compression_trigger_ratio: 0.8,
        preserve_recent_messages: 17,
      },
      tracing_enabled: false,
    })
    expect(profile.profile.runtime_flags).toBe(originalFlags)
    expect(profile.profile.runtime_flags.context_budget).toEqual({
      context_window_tokens: 1_000_000,
      compression_trigger_ratio: 0.8,
      preserve_recent_messages: 17,
    })

    const policy = resolveContextBudgetPolicy({
      runtimeFlags: rebound?.profile.runtime_flags,
      capability: rebound?.capability,
      maxOutputTokens: rebound?.profile.max_tokens,
    })
    expect(policy.contextWindowTokens).toBe(1_000_000)
    expect(policy.effectivePromptTriggerTokens).toBe(800_000)
  })

  it('carries a legacy threshold as the same share when the chosen window changes', () => {
    const profile = testResolvedProfile({
      runtime_flags: { context_budget: { compression_trigger_tokens: 600_000 } },
    }, { contextWindow: 1_000_000 })
    const rebound = rebindResolvedProfileToModel({ profile, model: 'qwen3.8-max' })
    const policy = resolveContextBudgetPolicy({ runtimeFlags: rebound?.profile.runtime_flags,
      capability: rebound?.capability })
    expect(policy.contextWindowTokens).toBe(129_024)
    expect(policy.compressionTriggerRatio).toBe(0.6)
    expect(policy.effectivePromptTriggerTokens).toBe(77_414)
    expect(profile.profile.runtime_flags.context_budget).toEqual({ compression_trigger_tokens: 600_000 })
  })

  it('keeps an explicit context window when the model binding stays the same', () => {
    const profile = testResolvedProfile(
      {
        provider: 'deepseek',
        protocol: 'deepseek_chat_completions',
        model: 'deepseek-v4-flash',
        runtime_flags: { context_budget: { context_window_tokens: 1_000_000 } },
      },
      { provider: 'deepseek', protocol: 'deepseek_chat_completions', model: 'deepseek-v4-flash' }
    )

    const rebound = rebindResolvedProfileToModel({ profile, model: 'deepseek-v4-flash' })

    expect(rebound?.profile.runtime_flags).toBe(profile.profile.runtime_flags)
    expect(rebound?.profile.runtime_flags.context_budget).toEqual({
      context_window_tokens: 1_000_000,
    })
  })

  it('preserves malformed context budget flags on a model change', () => {
    const profile = testResolvedProfile(
      {
        provider: 'deepseek',
        protocol: 'deepseek_chat_completions',
        model: 'deepseek-v4-flash',
        runtime_flags: { context_budget: ['invalid'] },
      },
      { provider: 'deepseek', protocol: 'deepseek_chat_completions', model: 'deepseek-v4-flash' }
    )

    const rebound = rebindResolvedProfileToModel({ profile, model: 'qwen3.8-flash' })

    expect(rebound?.profile.runtime_flags).toBe(profile.profile.runtime_flags)
    expect(rebound?.profile.runtime_flags).toEqual({ context_budget: ['invalid'] })
  })

  it('moves the binding and keeps the tenant’s own settings', () => {
    const profile = testResolvedProfile(
      {
        provider: 'deepseek',
        protocol: 'deepseek_chat_completions',
        model: 'deepseek-v4-flash',
        max_tokens: 1234,
        temperature: 0.4,
        tool_mode: 'auto',
      },
      { provider: 'deepseek', protocol: 'deepseek_chat_completions', model: 'deepseek-v4-flash' }
    )

    const rebound = rebindResolvedProfileToModel({ profile, model: 'qwen3.8-max' })

    expect(rebound?.profile.provider).toBe('qwen')
    expect(rebound?.profile.model).toBe('qwen3.8-max')
    expect(rebound?.profile.protocol).toBe('openai_chat_completions')
    expect(rebound?.capability.model).toBe('qwen3.8-max')
    // The tenant chose these; a failover is a different binding, not a different configuration.
    expect(rebound?.profile.max_tokens).toBe(1234)
    expect(rebound?.profile.temperature).toBe(0.4)
    expect(rebound?.profile.tool_mode).toBe('auto')
    expect(rebound?.warnings.map((warning) => warning.code)).toContain('FALLBACK_MODEL_BINDING')
  })

  it('turns off reasoning and thinking the fallback cannot honour', () => {
    const profile = testResolvedProfile(
      {
        provider: 'deepseek',
        protocol: 'deepseek_chat_completions',
        model: 'deepseek-v4-flash',
        reasoning_enabled: true,
        reasoning_effort: 'high',
        thinking_enabled: true,
        thinking_config: { mode: 'enabled' },
      },
      { provider: 'deepseek', protocol: 'deepseek_chat_completions', model: 'deepseek-v4-flash' }
    )

    // glm-4.5 is registered with the conservative baseline: no reasoning, no thinking.
    const rebound = rebindResolvedProfileToModel({ profile, model: 'glm-4.5' })

    expect(rebound?.profile.reasoning_enabled).toBe(false)
    expect(rebound?.profile.reasoning_effort).toBeNull()
    expect(rebound?.profile.thinking_enabled).toBe(false)
    expect(rebound?.profile.thinking_config).toEqual({})
  })

  // The two switches are separate claims, and a fallback can honour one without
  // the other. Qwen declares thinking but no reasoning-effort control, so the
  // rebind has to keep the thinking the tenant asked for and drop only the depth
  // the new model cannot take — not turn both off because one is unsupported.
  it('keeps the half of the fallback the model does support', () => {
    const profile = testResolvedProfile(
      {
        provider: 'deepseek',
        protocol: 'deepseek_chat_completions',
        model: 'deepseek-v4-flash',
        reasoning_enabled: true,
        reasoning_effort: 'high',
        thinking_enabled: true,
        thinking_config: { mode: 'enabled' },
      },
      { provider: 'deepseek', protocol: 'deepseek_chat_completions', model: 'deepseek-v4-flash' }
    )

    const rebound = rebindResolvedProfileToModel({ profile, model: 'qwen3.8-max' })

    expect(rebound?.profile.thinking_enabled).toBe(true)
    expect(rebound?.profile.reasoning_enabled).toBe(false)
    expect(rebound?.profile.reasoning_effort).toBeNull()
  })

  it('refuses a model the registry does not know, rather than guessing a protocol', () => {
    const profile = testResolvedProfile({}, {})

    expect(rebindResolvedProfileToModel({ profile, model: 'not-a-registered-model' })).toBeNull()
    expect(rebindResolvedProfileToModel({ profile, model: '' })).toBeNull()
  })
})

describe('runtime thinking fallback binding', () => {
  it('uses the nearest valid effort on the actual fallback binding without changing the primary profile', () => {
    const profile = testResolvedProfile({ provider: 'tokenplan', model: 'tokenplan/deepseek-v4.1-flash-1017',
      protocol: 'openai_chat_completions', reasoning_enabled: true, reasoning_effort: 'medium', thinking_enabled: true },
      { provider: 'tokenplan', model: 'tokenplan/deepseek-v4.1-flash-1017', protocol: 'openai_chat_completions' })
    const saved = structuredClone(profile)
    const rebound = rebindResolvedProfileToModel({ profile, model: 'tokenplan/deepseek-v4.1-flash' })!
    expect(rebound.profile.reasoning_effort).toBe('low')
    expect(rebound.warnings.map(warning => warning.code)).toContain('THINKING_LEVEL_ADJUSTED')
    expect(profile).toEqual(saved)
  })
})
