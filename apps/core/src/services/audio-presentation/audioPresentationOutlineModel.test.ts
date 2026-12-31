import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  getProfileByKey: vi.fn(),
  capability: vi.fn(),
}))

vi.mock('openai', () => ({ default: class {} }))
vi.mock('../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../../ai-runtime/gateway/AIModelGateway', () => ({ AIModelGateway: class {} }))
vi.mock('../../ai-runtime/usage/ProviderAttemptAccounting', () => ({
  ProviderAttemptAccounting: class {},
}))
vi.mock('../AIModelRuntimeResolver', () => ({ aiModelRuntimeResolver: {} }))
vi.mock('../TenantEffectiveAISettingsResolver', () => ({
  TenantEffectiveAISettingsResolver: { forDatabase: () => ({}) },
}))
vi.mock('../TenantProviderTransport', () => ({ createProtectedProviderFetch: vi.fn() }))
vi.mock('../../ai-runtime/profiles/RuntimeProfileResolver', () => ({
  runtimeProfileResolver: { resolve: mocks.resolve },
}))
vi.mock('../../ai-runtime/profiles/RuntimeProfileService', () => ({
  runtimeProfileService: { getProfileByKey: mocks.getProfileByKey },
}))
vi.mock('../../ai-runtime/capabilities/modelRegistry', async (original) => ({
  ...(await original<typeof import('../../ai-runtime/capabilities/modelRegistry')>()),
  getProviderModelCapability: mocks.capability,
}))

import { getProviderModelCapability as realCapability } from '../../ai-runtime/capabilities/modelRegistry'
import { AIBudgetExceededError } from '../../ai-runtime/usage/budget/errors'
import {
  AUDIO_PRESENTATION_OUTLINE_REQUEST_TIMEOUT_MS,
  AudioPresentationOutlineModelError,
  AudioPresentationProfileError,
  applyOutlineThinking,
  createOutlineModel,
  outlineFailureKind,
  outlineModelProfileProblem,
  type OutlineCompletionRequest,
} from './audioPresentationOutlineModel'

const TENANT = '00000000-0000-4000-8000-00000000000a'
const USER = '00000000-0000-4000-8000-00000000000b'
const JOB = '00000000-0000-4000-8000-0000000000aa'

/** A hybrid thinking model as the capability record describes one (off / default / levels). */
const thinkingCapability = {
  provider: 'qwen',
  model: 'think-flash',
  protocol: 'openai_chat_completions',
  contextWindow: 128_000,
  supportsThinking: true,
  supportsReasoning: false,
  thinkingParamLocation: 'enable_thinking',
  reasoningParamLocation: 'none',
  supportedThinkingModes: ['enabled', 'disabled'],
  supportedReasoningEfforts: [],
  thinkingLevels: [
    { level: 'low', param: 'thinking_budget', value: 4096 },
    { level: 'medium', param: 'thinking_budget', value: 16384 },
  ],
  supportsResponseFormatJson: true,
}
const bound = () => ({
  // As the workspace's chat profile is stored: thinking ON.
  profile: {
    provider: 'qwen',
    model: 'think-flash',
    max_tokens: null,
    thinking_enabled: true,
    reasoning_enabled: false,
    reasoning_effort: null,
    thinking_config: {},
    runtime_flags: {},
  },
  capability: thinkingCapability,
  source: 'runtime_profile_binding',
  warnings: [],
  disabled_parameters: [],
  resolution_trace: [],
})

const answer = (text = '{"slides":[]}') => ({
  text,
  stop_reason: 'final',
  usage: { input_tokens: 10, output_tokens: 5 },
})
const timeout = () =>
  Object.assign(new Error('Connection error.'), {
    name: 'APIConnectionError',
    cause: Object.assign(new Error('timed out'), { code: 'PROVIDER_TIMEOUT' }),
  })

function model(options: {
  thinking?: string
  profileKey?: string | null
  direct?: (request: OutlineCompletionRequest) => Promise<unknown>
  gateway?: (request: OutlineCompletionRequest) => Promise<unknown>
  fallbackModel?: string | null
}) {
  const direct = vi.fn(options.direct ?? (async () => answer()))
  const gateway = vi.fn(options.gateway ?? (async () => answer()))
  const port = createOutlineModel(
    {
      tenantId: TENANT,
      userId: USER,
      jobId: JOB,
      profileKey: options.profileKey ?? null,
      thinking: (options.thinking ?? 'off') as never,
    },
    {
      direct: direct as never,
      gateway: gateway as never,
      fallbackModel: async () => (options.fallbackModel === undefined ? null : options.fallbackModel),
    }
  )
  return { port, direct, gateway }
}

describe('outline model of Audio → Präsentation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.resolve.mockResolvedValue(bound())
  })

  it('uses the workspace default chat/work model with thinking OFF, on its own deadline', async () => {
    const { port, direct, gateway } = model({})
    expect(await port.describe()).toEqual({
      provider: 'qwen',
      model: 'think-flash',
      context_window: 128_000,
      profile_source: 'runtime_profile_binding',
      thinking: 'off',
      transport: 'direct',
      request_timeout_ms: AUDIO_PRESENTATION_OUTLINE_REQUEST_TIMEOUT_MS,
      fallback_model: null,
    })
    expect(AUDIO_PRESENTATION_OUTLINE_REQUEST_TIMEOUT_MS).toBe(600_000)
    await port.complete({ purpose: 'outline', system: 'S', user: 'U', json: true })
    // Resolved once, from the default model of the workspace. No provider named.
    expect(mocks.resolve).toHaveBeenCalledTimes(1)
    expect(mocks.resolve).toHaveBeenCalledWith({
      tenantId: TENANT,
      userId: USER,
      runtimeKey: 'global.default',
      sourceType: 'audio.presentation',
    })
    expect(gateway).not.toHaveBeenCalled()
    const request = direct.mock.calls[0]![0]
    expect(request).toMatchObject({
      tenantId: TENANT,
      userId: USER,
      // Every usage row of the outline is linked to the job.
      jobId: JOB,
      purpose: 'outline',
      system: 'S',
      user: 'U',
      json: true,
    })
    // The profile says thinking on; this request switches it off and leaves the rest alone.
    expect(request.profile.profile).toMatchObject({
      model: 'think-flash',
      thinking_enabled: false,
      max_tokens: null,
    })
  })

  it('applies the thinking choice of the process: model default, or a level from the capability record', async () => {
    const byDefault = model({ thinking: 'provider_default' })
    await byDefault.port.complete({ purpose: 'outline', system: 'S', user: 'U', json: true })
    expect((await byDefault.port.describe()).thinking).toBe('provider_default')
    expect(byDefault.direct.mock.calls[0]![0].profile.profile).toMatchObject({
      thinking_enabled: true,
      thinking_config: {},
    })

    const low = model({ thinking: 'low' })
    await low.port.complete({ purpose: 'outline', system: 'S', user: 'U', json: true })
    expect((await low.port.describe()).thinking).toBe('low')
    expect(low.direct.mock.calls[0]![0].profile.profile).toMatchObject({
      thinking_enabled: true,
      thinking_config: { thinking_budget: 4096 },
    })
  })

  it('applies off when the model does not offer the stored level, and says so', async () => {
    const { port, direct } = model({ thinking: 'max' })
    expect((await port.describe()).thinking).toBe('off')
    await port.complete({ purpose: 'outline', system: 'S', user: 'U', json: true })
    expect(direct.mock.calls[0]![0].profile.profile.thinking_enabled).toBe(false)

    const plain = { ...bound(), capability: { ...thinkingCapability, supportsThinking: false } }
    expect(applyOutlineThinking(plain as never, 'low').applied).toBe('not_supported')
    const alwaysOn = {
      ...bound(),
      capability: { ...thinkingCapability, supportedThinkingModes: ['enabled'], thinkingLevels: [] },
    }
    // A thinking-only route cannot be switched off: its own state is kept.
    expect(applyOutlineThinking(alwaysOn as never, 'low')).toMatchObject({ applied: 'profile' })
  })

  it('retries once on the workspace fallback model after a timeout and says which model answered', async () => {
    mocks.capability.mockImplementation(realCapability)
    const calls: string[] = []
    const { port, direct } = model({
      fallbackModel: 'deepseek-v4-flash',
      direct: async (request) => {
        calls.push(String(request.profile.profile.model))
        if (calls.length === 1) throw timeout()
        return { ...answer('{"ok":true}'), model: String(request.profile.profile.model) }
      },
    })
    expect((await port.describe()).fallback_model).toBe('deepseek-v4-flash')
    const result = await port.complete({ purpose: 'outline', system: 'S', user: 'U', json: true })
    expect(calls).toEqual(['think-flash', 'deepseek-v4-flash'])
    expect(result).toMatchObject({ text: '{"ok":true}', model: 'deepseek-v4-flash', fallback_used: true })
    expect(direct).toHaveBeenCalledTimes(2)
    // The fallback request carries the same job, and thinking stays off there too.
    expect(direct.mock.calls[1]![0]).toMatchObject({ jobId: JOB })
    expect(direct.mock.calls[1]![0].profile.profile.thinking_enabled).toBe(false)
  })

  it('fails with a plain message when the fallback fails as well, never a third request', async () => {
    mocks.capability.mockImplementation(realCapability)
    const { port, direct } = model({
      fallbackModel: 'deepseek-v4-flash',
      direct: async () => {
        throw timeout()
      },
    })
    const attempt = port.complete({ purpose: 'outline', system: 'S', user: 'U', json: true })
    await expect(attempt).rejects.toBeInstanceOf(AudioPresentationOutlineModelError)
    await expect(attempt).rejects.toMatchObject({
      code: 'OUTLINE_MODEL_TIMEOUT',
      details: {
        model: 'think-flash',
        fallback_model: 'deepseek-v4-flash',
        request_timeout_ms: 600_000,
        thinking: 'off',
      },
    })
    await expect(attempt).rejects.toThrow(
      'did not answer within 600 seconds while writing the slides, and the fallback model deepseek-v4-flash failed as well'
    )
    expect(direct).toHaveBeenCalledTimes(2)
  })

  it('says that no fallback model is set when there is none', async () => {
    const { port, direct } = model({
      direct: async () => {
        throw Object.assign(new Error('503'), { status: 503 })
      },
    })
    await expect(
      port.complete({ purpose: 'facts', system: 'S', user: 'U', json: true })
    ).rejects.toMatchObject({
      code: 'OUTLINE_MODEL_UNAVAILABLE',
      message: expect.stringContaining('no fallback model is set under Settings → AI'),
    })
    expect(direct).toHaveBeenCalledTimes(1)
  })

  it('does not ask the fallback when the budget is closed or the key is rejected', async () => {
    mocks.capability.mockImplementation(realCapability)
    for (const error of [
      new AIBudgetExceededError(),
      Object.assign(new Error('401'), { status: 401 }),
    ]) {
      const { port, direct } = model({
        fallbackModel: 'deepseek-v4-flash',
        direct: async () => {
          throw error
        },
      })
      await expect(
        port.complete({ purpose: 'outline', system: 'S', user: 'U', json: true })
      ).rejects.toBe(error)
      expect(direct).toHaveBeenCalledTimes(1)
    }
  })

  it('tells timeouts, busy providers, budget refusals and everything else apart', () => {
    expect(outlineFailureKind(timeout())).toBe('timeout')
    expect(outlineFailureKind(Object.assign(new Error('x'), { name: 'APIConnectionTimeoutError' }))).toBe(
      'timeout'
    )
    expect(outlineFailureKind(Object.assign(new Error('x'), { status: 429 }))).toBe('busy')
    expect(outlineFailureKind(Object.assign(new Error('x'), { httpStatus: 502 }))).toBe('busy')
    expect(outlineFailureKind(Object.assign(new Error('x'), { code: 'PROVIDER_CAPACITY_TIMEOUT' }))).toBe(
      'busy'
    )
    expect(outlineFailureKind(new AIBudgetExceededError())).toBe('budget')
    expect(outlineFailureKind(Object.assign(new Error('x'), { status: 401 }))).toBe('other')
    expect(outlineFailureKind(new Error('boom'))).toBe('other')
  })

  it('sends a model of another protocol through the gateway and states that it has no own deadline', async () => {
    mocks.resolve.mockResolvedValue({
      ...bound(),
      capability: { ...thinkingCapability, protocol: 'anthropic_messages' },
    })
    const { port, direct, gateway } = model({})
    expect(await port.describe()).toMatchObject({ transport: 'gateway', request_timeout_ms: null })
    await port.complete({ purpose: 'outline', system: 'S', user: 'U', json: true })
    expect(direct).not.toHaveBeenCalled()
    expect(gateway).toHaveBeenCalledTimes(1)
  })

  it('reports an unknown context window as unknown instead of guessing one', async () => {
    mocks.resolve.mockResolvedValue({
      ...bound(),
      capability: { ...thinkingCapability, contextWindow: undefined },
    })
    expect((await model({}).port.describe()).context_window).toBeNull()
  })

  it('uses the runtime profile the process setting names', async () => {
    const profile = {
      id: 'p1',
      provider: 'qwen',
      model: 'think-flash',
      is_enabled: true,
      thinking_enabled: true,
      thinking_config: {},
    }
    mocks.getProfileByKey.mockResolvedValue(profile)
    mocks.capability.mockReturnValue(thinkingCapability)
    const { port, direct } = model({ profileKey: 'default.json_small' })
    expect(await port.describe()).toMatchObject({
      model: 'think-flash',
      profile_source: 'profile:default.json_small',
    })
    await port.complete({ purpose: 'outline', system: 'S', user: 'U', json: true })
    expect(mocks.resolve).not.toHaveBeenCalled()
    expect(direct.mock.calls[0]![0].profile).toMatchObject({ profile_id: 'p1' })
  })

  it('says why a named profile cannot be used', async () => {
    mocks.getProfileByKey.mockResolvedValueOnce(null)
    expect(await outlineModelProfileProblem(TENANT, 'gone')).toContain('no runtime profile')
    mocks.getProfileByKey.mockResolvedValueOnce({ provider: 'p', model: 'm', is_enabled: false })
    expect(await outlineModelProfileProblem(TENANT, 'off')).toContain('switched off')
    mocks.getProfileByKey.mockResolvedValueOnce({ provider: 'p', model: 'm', is_enabled: true })
    mocks.capability.mockReturnValueOnce(null)
    expect(await outlineModelProfileProblem(TENANT, 'odd')).toContain('not in the model registry')

    mocks.getProfileByKey.mockResolvedValue(null)
    await expect(model({ profileKey: 'gone' }).port.describe()).rejects.toBeInstanceOf(
      AudioPresentationProfileError
    )
  })
})
