import { describe, expect, it } from 'vitest'
import { PROVIDER_MODEL_CAPABILITIES } from './providerCapabilities'
import { getProviderModelCapability } from './modelRegistry'
import {
  fitRequestOutputToWindow,
  ProviderOutputLimitRequiredError,
  requireRequestOutputLimit,
  resolveRequestOutputLimit,
} from './outputLimit'
import { buildSamplingParams } from '../adapters/shared'
import { effectiveProfileMaxTokens } from '../profiles/RuntimeProfileService'

// Decided 2026-10-08
describe('no default output-token cap', () => {
  it('registers no fallback cap for any model', () => {
    for (const capability of PROVIDER_MODEL_CAPABILITIES) {
      expect(capability.defaultMaxTokens, capability.model).toBeUndefined()
    }
  })

  it('omits the field where the provider default already is the model maximum (Qwen)', () => {
    const capability = getProviderModelCapability({ provider: 'qwen', model: 'qwen3.8-flash' })
    expect(resolveRequestOutputLimit({ explicit: null, capability })).toEqual({
      maxTokens: null,
      source: 'none',
    })
    expect(
      buildSamplingParams({ profile: { max_tokens: null }, capability } as never)
    ).not.toHaveProperty('max_tokens')
  })

  it('sends the documented maximum where the provider would apply a lower default (DeepSeek)', () => {
    const capability = getProviderModelCapability({
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
    })
    expect(resolveRequestOutputLimit({ explicit: null, capability })).toEqual({
      maxTokens: 393_216,
      source: 'model_maximum',
    })
    expect(
      buildSamplingParams({ profile: { max_tokens: null }, capability } as never).max_tokens
    ).toBe(393_216)
  })

  it('lets the owner limit win over everything', () => {
    const capability = getProviderModelCapability({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
    })
    expect(resolveRequestOutputLimit({ explicit: 1500, capability })).toEqual({
      maxTokens: 1500,
      source: 'explicit',
    })
  })

  it('omits the field for a model with no documented maximum instead of guessing', () => {
    const capability = getProviderModelCapability({ provider: 'deepseek', model: 'deepseek-chat' })
    expect(capability?.maxOutputTokens).toBeUndefined()
    expect(resolveRequestOutputLimit({ explicit: null, capability }).maxTokens).toBeNull()
    expect(resolveRequestOutputLimit({ explicit: null, capability: null }).maxTokens).toBeNull()
  })

  it('never uses the context window as an output ceiling', () => {
    expect(
      resolveRequestOutputLimit({
        explicit: null,
        capability: { contextWindow: 1_000_000, omittedMaxTokens: 'lower_default' } as never,
      }).maxTokens
    ).toBeNull()
  })

  it('stops with a typed error where the protocol requires a limit and none is known', () => {
    expect(requireRequestOutputLimit({ explicit: 900, capability: null, model: 'm' })).toBe(900)
    expect(
      requireRequestOutputLimit({ explicit: null, capability: { maxOutputTokens: 64_000 }, model: 'm' })
    ).toBe(64_000)
    expect(() =>
      requireRequestOutputLimit({ explicit: null, capability: null, model: 'claude-x' })
    ).toThrow(ProviderOutputLimitRequiredError)
  })
})

describe('Measured MAIN input', () => {
  it.each([
    ['tokenplan', 'deepseek-v4.1-flash-1214', 800_000, undefined],
    ['deepseek', 'deepseek-v4-flash', 800_000, 200_000],
    ['deepseek', 'deepseek-v4-flash', 612_345, 387_655],
    ['deepseek', 'deepseek-v4-flash', 123_456, 393_216],
    ['anthropic', 'claude-haiku-4-5-20251001', 160_000, 40_000],
  ] as const)('fits %s %s to the remaining window at %i input tokens', (provider, model, input, expected) => {
    const capability = getProviderModelCapability({ provider, model })!
    const sent = resolveRequestOutputLimit({ capability, explicit: null }).maxTokens
    const request = sent === null ? {} : { max_tokens: sent }
    fitRequestOutputToWindow(request, capability.contextWindow!, input)
    expect(request).toStrictEqual(expected === undefined ? {} : { max_tokens: expected })
  })

  it('keeps a smaller explicit output and never changes the input', () => {
    const request = { max_tokens: 300, messages: ['full text'] }
    fitRequestOutputToWindow(request, 1_000_000, 800_000)
    expect(request).toEqual({ max_tokens: 300, messages: ['full text'] })
  })
})

describe('legacy seeded profile limits', () => {
  const created = new Date('2026-08-01T10:00:00.000Z')
  const row = (patch: Record<string, unknown>) =>
    ({
      profile_key: 'default.fast_chat',
      is_system: true,
      max_tokens: 4096,
      created_at: created,
      updated_at: new Date(created),
      ...patch,
    }) as never

  it('reads a never-edited system row that still holds the seeded number as unset', () => {
    expect(effectiveProfileMaxTokens(row({}))).toBeNull()
    expect(
      effectiveProfileMaxTokens(
        row({ profile_key: 'canonical_agent.relationship_research', max_tokens: 8192 })
      )
    ).toBeNull()
  })

  it('keeps every number that may be an owner choice', () => {
    // edited after insert — even if the limit itself was not what changed
    expect(
      effectiveProfileMaxTokens(row({ updated_at: new Date('2026-09-01T00:00:00.000Z') }))
    ).toBe(4096)
    // a different number than the seed wrote for this key
    expect(effectiveProfileMaxTokens(row({ max_tokens: 6000 }))).toBe(6000)
    // not a system row
    expect(effectiveProfileMaxTokens(row({ is_system: false }))).toBe(4096)
    // a key the seed never wrote
    expect(effectiveProfileMaxTokens(row({ profile_key: 'chat_preset.auto' }))).toBe(4096)
    expect(effectiveProfileMaxTokens(row({ max_tokens: null }))).toBeNull()
  })
})
