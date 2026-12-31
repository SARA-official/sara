import { describe, expect, it } from 'vitest'
import { getProviderModelCapability } from './modelRegistry'
import { directCallThinkingParams } from './thinkingControl'
import {
  applyThinkingChoice,
  resolveRuntimeThinking,
  chatThinkingChoices,
  chatThinkingOptions,
  currentThinkingState,
  thinkingBudgetWireParams,
  thinkingChoices,
  type ThinkingProfileFields,
} from './thinkingLevel'
import { validateRuntimeProfile } from './validateRuntimeProfile'
import { captureChatAnswerDispatch } from '../traces/AICallTraceService'

const off: ThinkingProfileFields = {
  thinking_enabled: false,
  reasoning_enabled: false,
  reasoning_effort: null,
  thinking_config: {},
}

function capability(provider: string, model: string) {
  const found = getProviderModelCapability({ provider, model })
  if (!found) throw new Error(`no capability for ${provider}/${model}`)
  return found
}

describe('thinking level control', () => {
  it('offers Qwen 3.8 the three documented budgets, never reasoning_effort', () => {
    const qwen = capability('qwen', 'qwen3.8-flash')
    expect(thinkingChoices(qwen)).toEqual(['off', 'provider_default', 'low', 'medium', 'high'])
    expect(qwen.thinkingLevels?.map((entry) => [entry.param, entry.value])).toEqual([
      ['thinking_budget', 4096],
      ['thinking_budget', 16384],
      ['thinking_budget', 262144],
    ])
    expect(qwen.reasoningParamLocation).toBe('none')

    const medium = applyThinkingChoice(off, qwen, 'medium')
    expect(medium).toEqual({
      thinking_enabled: true,
      reasoning_enabled: false,
      reasoning_effort: null,
      thinking_config: { thinking_budget: 16384 },
    })
    expect(currentThinkingState(medium!, qwen)).toBe('medium')
  })

  it('reads a free budget as custom and no budget as the provider default', () => {
    const qwen = capability('qwen', 'qwen3.8-flash')
    expect(
      currentThinkingState(
        { ...off, thinking_enabled: true, thinking_config: { thinking_budget: 9000 } },
        qwen
      )
    ).toBe('custom')
    expect(currentThinkingState({ ...off, thinking_enabled: true }, qwen)).toBe('provider_default')
    expect(currentThinkingState(off, qwen)).toBe('off')
  })

  it('switching off or back to the provider default removes the budget', () => {
    const qwen = capability('qwen', 'qwen3.8-flash')
    const high = applyThinkingChoice(off, qwen, 'high')!
    expect(applyThinkingChoice(high, qwen, 'off')?.thinking_config).toEqual({})
    const standard = applyThinkingChoice(high, qwen, 'provider_default')!
    expect(standard).toMatchObject({ thinking_enabled: true, thinking_config: {} })
  })

  it('offers DeepSeek only the levels that differ server-side', () => {
    const deepseek = capability('deepseek', 'deepseek-v4-flash')
    expect(thinkingChoices(deepseek)).toEqual(['off', 'provider_default', 'low', 'high', 'max'])
    expect(applyThinkingChoice(off, deepseek, 'max')).toEqual({
      thinking_enabled: true,
      reasoning_enabled: true,
      reasoning_effort: 'max',
      thinking_config: {},
    })
    expect(applyThinkingChoice(off, deepseek, 'medium')).toBeNull()
  })

  it('offers nothing for a model without thinking', () => {
    const glm = capability('zai', 'glm-4.5')
    expect(thinkingChoices(glm)).toEqual([])
    expect(applyThinkingChoice(off, glm, 'off')).toBeNull()
    expect(currentThinkingState(off, glm)).toBeNull()
  })

  it('offers on/off and a free budget, but no levels, where only the parameter is documented', () => {
    const plus = capability('qwen', 'qwen3.7-plus')
    expect(thinkingChoices(plus)).toEqual(['off', 'provider_default'])
    expect(plus.thinkingBudget).toEqual({ param: 'thinking_budget' })
  })

  it('puts the budget on the wire only when thinking is on and a number is set', () => {
    const qwen = capability('qwen', 'qwen3.8-flash')
    expect(
      thinkingBudgetWireParams({
        capability: qwen,
        thinkingEnabled: true,
        thinkingConfig: { thinking_budget: 4096 },
      })
    ).toEqual({ thinking_budget: 4096 })
    expect(
      thinkingBudgetWireParams({ capability: qwen, thinkingEnabled: true, thinkingConfig: {} })
    ).toEqual({})
    expect(
      thinkingBudgetWireParams({
        capability: qwen,
        thinkingEnabled: false,
        thinkingConfig: { thinking_budget: 4096 },
      })
    ).toEqual({})
    expect(
      thinkingBudgetWireParams({
        capability: capability('deepseek', 'deepseek-v4-flash'),
        thinkingEnabled: true,
        thinkingConfig: { thinking_budget: 4096 },
      })
    ).toEqual({})
  })

  it('carries the budget on the direct-call path as well', () => {
    expect(
      directCallThinkingParams({
        provider: 'qwen',
        model: 'qwen3.8-flash',
        thinkingEnabled: true,
        thinkingConfig: { thinking_budget: 16384 },
      })
    ).toEqual({ enable_thinking: true, thinking_budget: 16384 })
    expect(directCallThinkingParams({ provider: 'qwen', model: 'qwen3.8-flash' })).toEqual({
      enable_thinking: false,
    })
  })

  it('rejects a budget outside the documented range and accepts one inside it', () => {
    const base = {
      provider: 'qwen',
      model: 'qwen3.8-flash',
      thinking_enabled: true,
      tool_mode: 'auto',
    }
    expect(
      validateRuntimeProfile({ ...base, thinking_config: { thinking_budget: 16384 } }).valid
    ).toBe(true)
    const tooLarge = validateRuntimeProfile({
      ...base,
      thinking_config: { thinking_budget: 262145 },
    })
    expect(tooLarge.errors.map((issue) => issue.code)).toContain('THINKING_BUDGET_OUT_OF_RANGE')
  })
})


it('reuses only the immutable capability menu per process, while keeping profile state independent', () => {
  const qwen = capability('qwen', 'qwen3.8-flash')
  const choices = chatThinkingChoices(qwen)
  const options = chatThinkingOptions(qwen)
  expect(choices).toEqual(['off', 'low', 'medium', 'high'])
  expect(chatThinkingChoices(qwen)).toBe(choices)
  expect(chatThinkingOptions(qwen)).toBe(options)
  expect(chatThinkingOptions({ ...qwen, model: 'credential-qualified-model' })).toBe(options)
  expect(options.find(option => option.choice === 'medium')).toEqual({ choice: 'medium', param: 'thinking_budget', value: 16384 })
  expect(Object.isFrozen(options)).toBe(true)
  expect(options.every(Object.isFrozen)).toBe(true)
  expect(chatThinkingChoices(null)).toEqual([])
  expect(chatThinkingOptions(capability('zai', 'glm-4.5'))).toEqual([])
  expect(currentThinkingState(off, qwen)).toBe('off')
  expect(currentThinkingState({ ...off, thinking_enabled: true, thinking_config: { thinking_budget: 16384 } }, qwen)).toBe('medium')
})

describe('runtime thinking fallback', () => {
  it('runs provider default for a stored off choice on a thinking-only model without changing the stored choice', () => {
    const saved = { ...off }
    const model = capability('tokenplan', 'tokenplan/glm-5.3')
    const resolved = resolveRuntimeThinking(saved, model)
    expect(resolved.fields).toMatchObject({ thinking_enabled: true, reasoning_effort: null })
    expect(resolved.warnings[0]).toMatchObject({ code: 'THINKING_LEVEL_ADJUSTED', field: 'thinking_enabled',
      message: expect.stringContaining('this run uses "provider_default"') })
    expect(validateRuntimeProfile({ provider: model.provider, model: model.model, ...resolved.fields }).valid).toBe(true)
    expect(saved).toEqual(off)
  })

  it('runs off for a stored on choice on a model without thinking and preserves valid off and unknown paths', () => {
    const model = capability('zai', 'glm-4.5')
    const saved = { ...off, thinking_enabled: true, reasoning_enabled: true, reasoning_effort: 'high' }
    const snapshot = structuredClone(saved)
    const resolved = resolveRuntimeThinking(saved, model)
    expect(resolved.fields).toEqual(off)
    expect(resolved.warnings[0]?.message).toContain('this run uses "off"')
    expect(saved).toEqual(snapshot)
    expect(resolveRuntimeThinking(off, model)).toEqual({ fields: off, warnings: [] })
    expect(resolveRuntimeThinking(saved, null)).toEqual({ fields: saved, warnings: [] })
    expect(resolveRuntimeThinking(saved, { ...model, capabilitiesUnknown: true })).toEqual({ fields: saved, warnings: [] })
  })

  it('uses the nearest declared effort with a lower tie-break without mutating the stored choice', () => {
    const model = capability('tokenplan', 'tokenplan/deepseek-v4.1-flash')
    const saved = { ...off, thinking_enabled: true, reasoning_enabled: true, reasoning_effort: 'medium' }
    const snapshot = structuredClone(saved)
    const resolved = resolveRuntimeThinking(saved, model)
    expect(resolved.fields.reasoning_effort).toBe('low')
    expect(resolved.warnings).toEqual([expect.objectContaining({ code: 'THINKING_LEVEL_ADJUSTED',
      message: expect.stringContaining('The stored choice is unchanged.') })])
    expect(saved).toEqual(snapshot)
    expect(validateRuntimeProfile({ provider: model.provider, model: model.model, ...resolved.fields }).valid).toBe(true)
    expect(validateRuntimeProfile({ provider: model.provider, model: model.model, ...saved }).valid).toBe(false)
  })

  it('preserves valid model efforts and custom budgets exactly', () => {
    const valid = { ...off, thinking_enabled: true, reasoning_enabled: true, reasoning_effort: 'medium' }
    expect(resolveRuntimeThinking(valid, capability('tokenplan', 'tokenplan/deepseek-v4.1-flash-1017')))
      .toEqual({ fields: valid, warnings: [] })
    expect(resolveRuntimeThinking(valid, capability('tokenplan', 'tokenplan/deepseek-v4.1-flash-1214')))
      .toEqual({ fields: valid, warnings: [] })
    const custom = { ...off, thinking_enabled: true, thinking_config: { thinking_budget: 9000, keep: true } }
    expect(resolveRuntimeThinking(custom, capability('qwen', 'qwen3.8-flash')))
      .toEqual({ fields: custom, warnings: [] })
  })

  it('keeps a valid custom budget when the profile also contains a stale unsupported effort', () => {
    const saved = { ...off, thinking_enabled: true, reasoning_enabled: true, reasoning_effort: 'max',
      thinking_config: { thinking_budget: 9000, keep: true } }
    const resolved = resolveRuntimeThinking(saved, capability('qwen', 'qwen3.8-flash'))
    expect(resolved.fields).toEqual({ ...saved, reasoning_enabled: false, reasoning_effort: null })
    expect(resolved.warnings[0]?.message).toContain('custom budget 9000')
    expect(saved.reasoning_effort).toBe('max')
  })

  it('maps an unavailable named effort to a declared budget after a model change', () => {
    const saved = { ...off, thinking_enabled: true, reasoning_enabled: true, reasoning_effort: 'max' }
    const resolved = resolveRuntimeThinking(saved, capability('qwen', 'qwen3.8-flash'))
    expect(resolved.fields).toMatchObject({ reasoning_enabled: false, reasoning_effort: null,
      thinking_enabled: true, thinking_config: { thinking_budget: 262144 } })
  })
})

describe('the thinking level recorded for an answer', () => {
  const dispatched = (model: string, request: Record<string, unknown>) => captureChatAnswerDispatch(
    { request, protocol: 'openai_chat_completions' } as never,
    { capability: capability('tokenplan', model), profile: { model } } as never).thinking

  it('is the published default when thinking is on and the request names none', () => {
    expect(dispatched('deepseek-v4.1-flash-1214', { enable_thinking: true })).toMatchObject({ enabled: true, effort: 'high' })
  })

  it('is what the request named, none when thinking is off, and unknown without a published default', () => {
    expect(dispatched('deepseek-v4.1-flash-1214', { enable_thinking: true, reasoning_effort: 'max' })).toMatchObject({ effort: 'max' })
    expect(dispatched('deepseek-v4.1-flash-1214', { enable_thinking: false })).toMatchObject({ enabled: false, effort: null })
    expect(dispatched('qwen3.8-flash', { enable_thinking: true })).toMatchObject({ enabled: true, effort: null })
  })
})
