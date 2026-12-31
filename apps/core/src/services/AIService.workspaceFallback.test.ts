import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AIService } from './AIService'
import {
  TenantEffectiveAISettingsResolver,
  type EffectiveTenantAIRuntimeSettings,
} from './TenantEffectiveAISettingsResolver'
import { aiModelRuntimeResolver } from './AIModelRuntimeResolver'
import { AIModelGateway } from '../ai-runtime/gateway/AIModelGateway'
import { testResolvedProfile } from '../ai-runtime/testHelpers'
import { ProviderCallError } from '../ai-runtime/gateway/ProviderClientDispatcher'
import * as dispatcherFactory from '../ai-runtime/gateway/capturingProviderClientDispatcher'
import type {
  ProviderAttemptOutcome,
  ProviderAttemptStart,
} from '../ai-runtime/usage/providerAttempt'
import { AIBudgetExceededError } from '../ai-runtime/usage/budget'
import { providerFetch } from './providerEgress'
import {
  beginProviderPayloadCapture,
  isProviderPayloadCaptureEnabled,
} from '../ai-runtime/gateway/providerPayloadCapture'

const canonicalFactory = dispatcherFactory.createProviderClientDispatcher

vi.mock('../config/env-loader', async (original) => ({
  ...(await original<typeof import('../config/env-loader')>()),
  loadEnv: () => ({ NODE_ENV: 'test' }),
}))
vi.mock('./TenantProviderTransport', () => ({ createProtectedProviderFetch: () => vi.fn() }))
vi.mock('./AIModelRuntimeResolver', () => ({
  aiModelRuntimeResolver: { resolveCredentialForModel: vi.fn() },
  AIModelRuntimeConfigurationError: class extends Error {},
}))
vi.mock('../ai-runtime/usage/providerKeyIssue', async importOriginal => ({
  ...await importOriginal<typeof import('../ai-runtime/usage/providerKeyIssue')>(), emitProviderFailure: vi.fn(),
}))
vi.mock('./providerEgress', async (original) => ({
  ...(await original<typeof import('./providerEgress')>()),
  providerFetch: vi.fn(),
}))
vi.mock('../ai-runtime/gateway/providerPayloadCapture', () => ({
  isProviderPayloadCaptureEnabled: vi.fn(() => false),
  beginProviderPayloadCapture: vi.fn(() => ({ finish: vi.fn() })),
  captureProviderResponseCopy: vi.fn(),
  providerPayloadErrorIdentity: vi.fn(),
}))
vi.mock('../settings/semantic-memory/contracts', () => ({
  DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS: {},
}))
vi.mock('openai', () => ({ default: class {} }))
vi.mock('@anthropic-ai/sdk', () => ({ default: class {} }))

const tenantId = '10000000-0000-4000-8000-000000000001'
const userId = '20000000-0000-4000-8000-000000000002'
const credentialId = '30000000-0000-4000-8000-000000000003'
const tool = {
  name: 'classify_mail_intent',
  description: 'Classify',
  inputSchema: { type: 'object', properties: {} },
}
const response = () =>
  new Response(
    JSON.stringify({
      choices: [{ message: { content: 'fallback answer' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    })
  )

function setup(
  options: { failure?: number | 'timeout'; budgetDenied?: boolean; model?: string } = {}
) {
  const model = options.model ?? 'deepseek-v4-flash'
  const provider = model.startsWith('deepseek')
    ? 'deepseek'
    : model.startsWith('claude')
      ? 'anthropic'
      : 'openai'
  const settings = vi
    .spyOn(TenantEffectiveAISettingsResolver.prototype, 'resolveAIRuntimeSettings')
    .mockResolvedValue({ fallbackModel: 'qwen3.8-flash' } as EffectiveTenantAIRuntimeSettings)
  const resolve = vi
    .mocked(aiModelRuntimeResolver.resolveCredentialForModel)
    .mockImplementation(async (input) => ({
      source: 'operation_override',
      tenant_id: tenantId,
      user_id: userId,
      model: input.model,
      provider: input.model.startsWith('claude') ? 'anthropic' : 'openai',
      provider_name: input.model.startsWith('qwen') ? 'qwen' : provider,
      credentialId,
      apiKey: 'test-key',
      baseURL: 'https://provider.example/v1/',
      maxTokens: null,
      ignored_models: [],
    }))
  const starts: ProviderAttemptStart[] = []
  const outcomes: ProviderAttemptOutcome[] = []
  const fetchProvider = vi.fn(async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body))
    if (request.model !== 'qwen3.8-flash' && options.failure) {
      if (options.failure === 'timeout')
        throw new ProviderCallError('PROVIDER_TIMEOUT', 'timed out')
      return new Response('{"error":{"code":"unavailable"}}', { status: options.failure })
    }
    return response()
  })
  const budget = {
    reserve: vi.fn(async () => {
      if (options.budgetDenied) throw new AIBudgetExceededError()
      return {
        configured: false,
        mode: 'observe/warn' as const,
        enforcementActive: false,
        wouldBlock: false,
        quality: 'unconfigured' as const,
        reservations: [],
      }
    }),
    settleActual: vi.fn(async () => []),
    retainUnknownLiability: vi.fn(async () => []),
    releaseNotDelivered: vi.fn(async () => []),
    expireStale: vi.fn(async () => 0),
  }
  vi.mocked(providerFetch).mockImplementation(fetchProvider)
  vi.spyOn(dispatcherFactory, 'createProviderClientDispatcher').mockImplementation(
    (dependencies = {}) =>
      canonicalFactory({
        ...dependencies,
        ledger: {
          start: async (input) => {
            starts.push(input)
            return { attemptId: input.attemptId, duplicate: false }
          },
          finish: async (input) => {
            outcomes.push(input)
            return { duplicate: false }
          },
        },
        budget,
        budgetRequired: () => false,
        newAttemptId: randomUUID,
        egressPolicyResolver: { resolveForTenant: async () => null },
        fetchProvider,
        capacityAdmission: {
          acquire: async () => ({
            admitted: true,
            bypassed: false,
            waitMs: 0,
            release: async () => {},
          }),
        },
      })
  )
  const config = {
    tenantId,
    actorUserId: userId,
    model,
    provider: provider === 'anthropic' ? ('anthropic' as const) : ('openai' as const),
    resolvedProvider: provider,
    credentialId,
    apiKey: 'test-key',
    baseURL: 'https://provider.example/v1',
    runtimeKey: 'email_triage.step_b',
    workload: 'email.triage',
    logicalRequestId: 'lane-e:unit-call',
    lane: 'email.gate.lane_e',
    maxTokens: 500,
  }
  return { config, starts, outcomes, fetchProvider, budget, settings, resolve }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.mocked(isProviderPayloadCaptureEnabled).mockReturnValue(false)
})

describe('AIService workspace fallback through the canonical dispatcher', () => {
  it.each([402, 429, 503, 'timeout'] as const)(
    'answers after primary %s with accounted Qwen fallback',
    async (failure) => {
      const proof = setup({ failure })
      const answer = await new AIService(proof.config).chatCompletionWithTools({
        messages: [{ role: 'user', content: 'mail excerpt' }],
        systemPrompt: 'Classify mail.',
        tools: [tool],
        requiredToolName: tool.name,
      })
      expect(answer.content).toBe('fallback answer')
      expect(proof.settings).toHaveBeenCalledWith(tenantId)
      const primaryCount = failure === 503 || failure === 'timeout' ? 2 : 1
      expect(proof.starts).toHaveLength(primaryCount + 1)
      expect(proof.fetchProvider).toHaveBeenCalledTimes(primaryCount + 1)
      for (const start of proof.starts)
        expect(start).toMatchObject({
          tenantId,
          actorUserId: userId,
          actorKind: 'user',
          workload: 'email.triage',
          logicalRequestId: 'lane-e:unit-call',
        })
      expect(proof.starts[0]).toMatchObject({
        provider: 'deepseek',
        resolvedModel: 'deepseek-v4-flash',
      })
      expect(proof.starts.at(-1)).toMatchObject({
        provider: 'qwen',
        resolvedProvider: 'qwen',
        resolvedModel: 'qwen3.8-flash',
        parentAttemptId: proof.starts.at(-2)?.attemptId,
        retryNumber: primaryCount,
      })
      expect(proof.budget.reserve).toHaveBeenCalledTimes(primaryCount + 1)
      expect(proof.outcomes.at(-1)?.terminalStatus).toBe('succeeded')
      expect(new Set(proof.starts.map((item) => item.idempotencyKey)).size).toBe(primaryCount + 1)
    }
  )

  it('preserves an unknown compatible primary request and still uses the configured fallback', async () => {
    const proof = setup({ model: 'future-custom-model', failure: 402 })
    await new AIService(proof.config).chatCompletionWithTools({
      messages: [{ role: 'user', content: 'input' }],
      systemPrompt: 'System.',
      tools: [tool],
      requiredToolName: tool.name,
    })
    expect(JSON.parse(String(proof.fetchProvider.mock.calls[0]?.[1].body))).toEqual({
      model: 'future-custom-model',
      max_tokens: 500,
      messages: [
        { role: 'system', content: 'System.' },
        { role: 'user', content: 'input' },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.inputSchema,
          },
        },
      ],
      tool_choice: { type: 'function', function: { name: tool.name } },
    })
    expect(proof.starts.map((start) => start.resolvedModel)).toEqual([
      'future-custom-model',
      'qwen3.8-flash',
    ])
  })

  it('keeps a budget refusal terminal before any provider egress', async () => {
    const proof = setup({ budgetDenied: true })
    await expect(
      new AIService(proof.config).chatCompletion([{ role: 'user', content: 'input' }])
    ).rejects.toBeInstanceOf(AIBudgetExceededError)
    expect(proof.starts).toHaveLength(1)
    expect(proof.resolve).toHaveBeenCalledOnce()
    expect(proof.fetchProvider).not.toHaveBeenCalled()
  })

  it.each([{ tenant_id: 'another-tenant' }, { user_id: 'another-user' }])(
    'rejects context override %j before settings or egress',
    async (override) => {
      const proof = setup()
      await expect(
        new AIService(proof.config).chatCompletionWithTools({
          messages: [],
          systemPrompt: '',
          tools: [],
          runtimeContext: {
            tenant_id: tenantId,
            user_id: userId,
            runtime_key: 'email_triage.step_b',
            lane: 'email',
            trace_id: 'unit',
            ...override,
          },
        })
      ).rejects.toThrow('retain its tenant and actor')
      expect(proof.settings).not.toHaveBeenCalled()
      expect(proof.resolve).not.toHaveBeenCalled()
    }
  )

  it.each([
    { credentialId: 'other-key' },
    { baseURL: 'https://other.example/v1' },
    { resolvedProvider: 'openrouter' },
  ])('refuses conflicting primary binding without fallback: %j', async (override) => {
    const proof = setup()
    await expect(
      new AIService({ ...proof.config, ...override }).chatCompletion([
        { role: 'user', content: 'input' },
      ])
    ).rejects.toMatchObject({ code: 'AI_WORKLOAD_CREDENTIAL_BINDING_MISMATCH' })
    expect(proof.resolve).toHaveBeenCalledOnce()
    expect(proof.starts).toHaveLength(0)
    expect(proof.fetchProvider).not.toHaveBeenCalled()
  })

  it.each([null, 'gpt-5'])(
    'uses workspace fallback over caller override %s',
    async (fallbackModel) => {
      const proof = setup({ failure: 402 })
      const result = await new AIService({
        ...proof.config,
        runtimeOptions: { fallbackModel },
      }).chatCompletion([{ role: 'user', content: 'input' }])
      expect(result.content).toBe('fallback answer')
      expect(proof.settings).toHaveBeenCalledWith(tenantId)
      expect(proof.starts.map((start) => start.resolvedModel)).toEqual([
        'deepseek-v4-flash',
        'qwen3.8-flash',
      ])
    }
  )

  it('retains an explicit disabled fallback when the workspace has none configured', async () => {
    const proof = setup({ failure: 402 })
    proof.settings.mockResolvedValue({ fallbackModel: null } as EffectiveTenantAIRuntimeSettings)
    await expect(
      new AIService({ ...proof.config, runtimeOptions: { fallbackModel: null } }).chatCompletion([
        { role: 'user', content: 'input' },
      ])
    ).rejects.toMatchObject({ httpStatus: 402 })
    expect(proof.fetchProvider).toHaveBeenCalledOnce()
  })

  it('does not invent workspace authority for a contextless legacy service', async () => {
    const proof = setup()
    const ai = new AIService({ ...proof.config, tenantId: '', actorUserId: undefined })
    Reflect.set(ai, 'openaiClient', {
      chat: {
        completions: {
          create: vi.fn().mockResolvedValue({ choices: [{ message: { content: 'legacy' } }] }),
        },
      },
    })
    expect((await ai.chatCompletion([{ role: 'user', content: 'input' }])).content).toBe('legacy')
    expect(proof.settings).not.toHaveBeenCalled()
    expect(proof.resolve).not.toHaveBeenCalled()
  })

  it('refuses native TypeSafe generation without any primary or fallback egress', async () => {
    const proof = setup()
    await expect(
      new AIService({
        ...proof.config,
        model: 'jev-latest',
        resolvedProvider: 'typesafe',
      }).chatCompletion([{ role: 'user', content: 'input' }])
    ).rejects.toMatchObject({ code: 'AI_NATIVE_JUDGMENT_ONLY' })
    expect(proof.resolve).not.toHaveBeenCalled()
    expect(proof.fetchProvider).not.toHaveBeenCalled()
  })
  it('captures each actual provider per attempt without mixing overlapping logical calls', async () => {
    const proof = setup({ failure: 402 })
    vi.mocked(isProviderPayloadCaptureEnabled).mockReturnValue(true)
    await Promise.all(
      ['call-A', 'call-B'].map((logicalRequestId) =>
        new AIService({ ...proof.config, logicalRequestId }).chatCompletion([
          { role: 'user', content: 'input' },
        ])
      )
    )
    const captures = vi.mocked(beginProviderPayloadCapture).mock.calls.map(([identity]) => identity)
    expect(captures).toHaveLength(4)
    for (const logicalRequestId of ['call-A', 'call-B']) {
      const attempts = captures.filter((capture) => capture.logicalRequestId === logicalRequestId)
      expect(attempts.map((attempt) => attempt.provider)).toEqual(['deepseek', 'qwen'])
      expect(attempts.map((attempt) => attempt.requestedModel)).toEqual([
        'deepseek-v4-flash',
        'deepseek-v4-flash',
      ])
      expect(attempts.map((attempt) => attempt.resolvedModel)).toEqual([
        'deepseek-v4-flash',
        'qwen3.8-flash',
      ])
      const ledger = proof.starts.filter((start) => start.logicalRequestId === logicalRequestId)
      expect(attempts.map((attempt) => attempt.attemptId)).toEqual(
        ledger.map((start) => start.attemptId)
      )
      expect(ledger.map((start) => start.resolvedProvider)).toEqual(['deepseek', 'qwen'])
    }
  })
  it('preserves a supplied text system prompt and provider-default thinking on the primary', async () => {
    const proof = setup({ failure: 402 })
    const messages = [
      { role: 'system' as const, content: 'Caller system.' },
      { role: 'user' as const, content: 'Input.' },
    ]
    expect((await new AIService(proof.config).chatCompletion(messages)).content).toBe(
      'fallback answer'
    )
    expect(JSON.parse(String(proof.fetchProvider.mock.calls[0]?.[1].body))).toEqual({
      model: 'deepseek-v4-flash',
      messages,
      max_tokens: 500,
    })
  })

  it('preserves legacy Anthropic primary admission and parses a cross-protocol Qwen fallback', async () => {
    const proof = setup({ model: 'claude-custom-compatible', failure: 402 })
    const answer = await new AIService(proof.config).chatCompletionWithTools({
      messages: [
        { role: 'system', content: 'Ignored legacy system.' },
        { role: 'user', content: 'Input.' },
      ],
      systemPrompt: 'Caller system.',
      tools: [tool],
      requiredToolName: tool.name,
    })
    expect(answer.content).toBe('fallback answer')
    expect(JSON.parse(String(proof.fetchProvider.mock.calls[0]?.[1].body))).toEqual({
      model: 'claude-custom-compatible',
      system: 'Caller system.',
      max_tokens: 500,
      messages: [{ role: 'user', content: 'Input.' }],
      tools: [{ name: tool.name, description: tool.description, input_schema: tool.inputSchema }],
      tool_choice: { type: 'tool', name: tool.name },
    })
    expect(proof.starts.map((start) => start.provider)).toEqual(['anthropic', 'qwen'])
  })

  it('keeps a connection test truthful to the selected primary without workspace fallback', async () => {
    const proof = setup()
    const ai = new AIService(proof.config)
    const primary = vi.fn().mockRejectedValue(new Error('Selected provider unavailable'))
    Reflect.set(ai, 'openaiClient', { chat: { completions: { create: primary } } })
    expect(await ai.testConnection()).toBe(false)
    expect(primary).toHaveBeenCalledOnce()
    expect(proof.settings).not.toHaveBeenCalled()
    expect(proof.resolve).not.toHaveBeenCalled()
    expect(proof.fetchProvider).not.toHaveBeenCalled()
  })
  it('keeps adapter gates on an explicit saved profile carrying a spoofed plain-binding flag', async () => {
    const proof = setup({ model: 'claude-custom-compatible' })
    const profile = testResolvedProfile(
      {
        provider: 'anthropic',
        model: proof.config.model,
        protocol: 'anthropic_messages',
        runtime_flags: { workload_model_binding: true },
      },
      { provider: 'anthropic', model: proof.config.model, protocol: 'anthropic_messages' }
    )
    await expect(
      new AIService({
        ...proof.config,
        runtimeOptions: { resolvedProfile: profile },
      }).chatCompletion([{ role: 'user', content: 'Input.' }])
    ).rejects.toThrow('Anthropic Messages adapter is disabled')
    expect(proof.resolve).not.toHaveBeenCalled()
    expect(proof.fetchProvider).not.toHaveBeenCalled()
  })
  it.each(['generate', 'tools'] as const)(
    'applies the same workspace policy and actor guard to the %s runtime-profile facade',
    async (method) => {
      const proof = setup()
      const generate = vi.spyOn(AIModelGateway.prototype, 'generate').mockResolvedValue({} as never)
      const tools = vi.spyOn(AIModelGateway.prototype, 'runToolLoop').mockResolvedValue({} as never)
      const ai = new AIService(proof.config)
      const profile = testResolvedProfile({ model: 'qwen3.8-flash' })
      const request = {
        runtimeKey: 'caller.runtime',
        runtimeContext: {
          tenant_id: tenantId,
          user_id: userId,
          runtime_key: 'caller.context',
          lane: 'task',
          trace_id: 'caller-trace',
        },
        messages: [],
        runtimeOptions: { resolvedProfile: profile, fallbackModel: null },
      }
      if (method === 'generate') await ai.generateWithRuntimeProfile(request)
      else await ai.toolLoopWithRuntimeProfile({ ...request, tools: [] })
      const called = method === 'generate' ? generate : tools
      expect(called).toHaveBeenCalledWith(
        expect.objectContaining({
          runtime_key: 'caller.runtime',
          runtime_context: request.runtimeContext,
          resolved_profile: profile,
          fallback_model: 'qwen3.8-flash',
        })
      )
      proof.settings.mockClear()
      const denied = {
        ...request,
        runtimeContext: { ...request.runtimeContext, user_id: 'different-user' },
      }
      await expect(
        method === 'generate'
          ? ai.generateWithRuntimeProfile(denied)
          : ai.toolLoopWithRuntimeProfile({ ...denied, tools: [] })
      ).rejects.toThrow('retain its tenant and actor')
      expect(proof.settings).not.toHaveBeenCalled()
      expect(called).toHaveBeenCalledOnce()
    }
  )
})
