import { describe, expect, it } from 'vitest'
import { RuntimeProfileValidationError, RuntimeProfileValidator } from './RuntimeProfileValidator'
import type { RuntimeProfileInput } from './types'

function profile(overrides: Partial<RuntimeProfileInput> = {}): RuntimeProfileInput {
  return {
    profile_key: 'test.fast',
    label: 'Test Fast',
    description: null,
    provider: 'deepseek',
    model: 'deepseek-v4-flash',
    protocol: 'deepseek_chat_completions',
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
  }
}

describe('RuntimeProfileValidator', () => {
  const validator = new RuntimeProfileValidator()

  it('accepts a normal fast chat profile', () => {
    const result = validator.validate(profile())
    expect(result.valid).toBe(true)
    expect(result.capability?.model).toBe('deepseek-v4-flash')
  })

  it('keeps deprecated rows readable as warnings but rejects new persistence', () => {
    const deprecated = profile({ model: 'deepseek-chat' })
    const existingResult = validator.validate(deprecated)

    expect(existingResult.valid).toBe(true)
    expect(existingResult.warnings.map((warning) => warning.code)).toContain('MODEL_DEPRECATED')
    expect(() => validator.validateForPersistence(deprecated)).toThrow(
      RuntimeProfileValidationError
    )

    try {
      validator.validateForPersistence(deprecated)
    } catch (error) {
      expect(error).toBeInstanceOf(RuntimeProfileValidationError)
      expect((error as RuntimeProfileValidationError).result.valid).toBe(false)
      expect((error as RuntimeProfileValidationError).result.errors[0]?.code).toBe(
        'MODEL_DEPRECATED'
      )
    }
  })

  it('rejects thinking on a model without thinking support', () => {
    expect(() =>
      validator.validate(
        profile({
          provider: 'zai',
          model: 'glm-4.5',
          protocol: 'zai_chat_completions',
          thinking_enabled: true,
          tool_mode: 'none',
        })
      )
    ).toThrow(RuntimeProfileValidationError)
  })

  it('rejects reasoning on a model without reasoning support', () => {
    expect(() =>
      validator.validate(
        profile({
          provider: 'zai',
          model: 'glm-4.5',
          protocol: 'zai_chat_completions',
          reasoning_enabled: true,
          tool_mode: 'none',
        })
      )
    ).toThrow(RuntimeProfileValidationError)
  })

  it('warns and disables sampling params when thinking is enabled', () => {
    const result = validator.validate(
      profile({
        thinking_enabled: true,
        tool_mode: 'none',
        temperature: 0.7,
        top_p: 0.9,
      })
    )

    expect(result.valid).toBe(true)
    expect(result.disabled_parameters).toEqual(['temperature', 'top_p'])
    expect(result.warnings.map((warning) => warning.code)).toContain(
      'SAMPLING_DISABLED_WHEN_THINKING'
    )
  })

  it('accepts DeepSeek thinking plus tools when native transcript replay is supported', () => {
    const result = validator.validate(
      profile({
        thinking_enabled: true,
        reasoning_enabled: true,
        reasoning_effort: 'high',
        tool_mode: 'auto',
        temperature: null,
      })
    )

    expect(result.valid).toBe(true)
  })

  it('accepts Auto reasoning effort as null when thinking is enabled', () => {
    const result = validator.validate(
      profile({
        thinking_enabled: true,
        reasoning_enabled: true,
        reasoning_effort: null,
        tool_mode: 'auto',
        temperature: null,
      })
    )

    expect(result.valid).toBe(true)
  })

  it('accepts DeepSeek compatibility reasoning effort values', () => {
    const result = validator.validate(
      profile({
        thinking_enabled: true,
        reasoning_enabled: true,
        reasoning_effort: 'xhigh',
        tool_mode: 'none',
        temperature: null,
      })
    )

    expect(result.valid).toBe(true)
  })

  it('blocks required tool mode when tool_choice is unsupported', () => {
    expect(() => validator.validate(profile({ tool_mode: 'required' }))).toThrow(
      RuntimeProfileValidationError
    )
  })

  it('accepts thinking with tool mode none when supported', () => {
    const result = validator.validate(
      profile({
        thinking_enabled: true,
        reasoning_enabled: true,
        reasoning_effort: 'high',
        tool_mode: 'none',
        temperature: null,
      })
    )

    expect(result.valid).toBe(true)
  })

  it('accepts OpenRouter GLM 5.2 with tools when reasoning is disabled', () => {
    const result = validator.validate(
      profile({
        provider: 'openrouter',
        model: 'z-ai/glm-5.2',
        protocol: 'openrouter_chat_completions',
        max_tokens: 8192,
        reasoning_enabled: false,
        reasoning_effort: null,
        tool_mode: 'auto',
      })
    )

    expect(result.valid).toBe(true)
    expect(result.capability?.provider).toBe('openrouter')
  })

  it('allows OpenRouter hidden reasoning with tools but warns that tool turns disable reasoning', () => {
    const result = validator.validate(
      profile({
        provider: 'openrouter',
        model: 'z-ai/glm-5.2',
        protocol: 'openrouter_chat_completions',
        max_tokens: 8192,
        reasoning_enabled: true,
        reasoning_effort: 'high',
        tool_mode: 'auto',
      })
    )

    expect(result.valid).toBe(true)
    expect(result.warnings.map((warning) => warning.code)).toContain(
      'TOOLS_REQUIRE_NATIVE_TRANSCRIPT_REPLAY'
    )
  })
})
