import { resolveRunSettings } from '../ai-employees/canonical/sources/shared/runSettings'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { getProviderModelCapability, buildChatModelSelection } from '../ai-runtime/capabilities/modelRegistry'
import {
  DeepSeekChatCompletionsAdapter,
  OpenAIChatCompletionsAdapter,
} from '../ai-runtime/adapters'
import { ProviderClientDispatcher } from '../ai-runtime/gateway'
import type { BuildProviderRequestInput, ProviderRequest } from '../ai-runtime/gateway'
import type {
  SaraAssistantMessage,
  SaraModelMessage,
  SaraUserMessage,
} from '../ai-runtime/messages'
import { testResolvedProfile } from '../ai-runtime/testHelpers'
import { aiCallTraceService } from '../ai-runtime/traces'
import {
  AIService,
  createProfiledAIService,
  type ChatMessage,
  type NativeToolDefinition,
} from './AIService'
import { runtimeProfileResolver } from '../ai-runtime/profiles'
import {
  TenantEffectiveAISettingsResolver,
  type EffectiveTenantAIRuntimeSettings,
} from './TenantEffectiveAISettingsResolver'

beforeEach(() => {
  vi.spyOn(
    TenantEffectiveAISettingsResolver.prototype,
    'resolveAIRuntimeSettings'
  ).mockResolvedValue({ fallbackModel: null } as EffectiveTenantAIRuntimeSettings)
})

vi.mock('../config/env-loader', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/env-loader')>()),
  loadEnv: () => ({ NODE_ENV: 'test' }),
}))
vi.mock('./TenantProviderTransport', () => ({
  createProtectedProviderFetch: () => vi.fn(),
}))
vi.mock('./providerEgress', () => ({
  ProviderEgressError: class extends Error {},
  providerCompletionTimeoutMs: () => 120_000,
  providerFetch: vi.fn(),
}))
vi.mock('./AIModelRuntimeResolver', () => ({
  aiModelRuntimeResolver: {},
  AIModelRuntimeConfigurationError: class extends Error {},
}))
vi.mock('../settings/semantic-memory/contracts', () => ({
  DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS: {},
}))
vi.mock('openai', () => ({ default: class OpenAITestClient {} }))
vi.mock('@anthropic-ai/sdk', () => ({ default: class AnthropicTestClient {} }))

const runtimeContext = {
  tenant_id: 'tenant_protocol_state',
  user_id: 'user_protocol_state',
  runtime_key: 'canonical_agent.chat',
  lane: 'chat',
  trace_id: '00000000-0000-0000-0000-000000000857',
}

const tools: NativeToolDefinition[] = [
  {
    name: 'test_read',
    description: 'Read one test value.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
]

function deepSeekProfile() {
  return testResolvedProfile(
    {
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      protocol: 'deepseek_chat_completions',
      tool_mode: 'auto',
    },
    {
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      protocol: 'deepseek_chat_completions',
      supportsTools: true,
    }
  )
}

function service(fallbackModel: string | null = null, profile = deepSeekProfile()): AIService {
  return new AIService({
    apiKey: 'test-provider-key',
    tenantId: runtimeContext.tenant_id,
    provider: 'openai',
    resolvedProvider: 'deepseek',
    model: 'deepseek-v4-flash',
    runtimeOptions: {
      resolvedProfile: profile,
      fallbackModel,
    },
  })
}

function canonicalToolHistory(protocolState: Record<string, unknown>): ChatMessage[] {
  return [
    { role: 'user', content: 'Read the account.' },
    {
      role: 'assistant',
      content: JSON.stringify({
        type: 'tool_call',
        tool_use_id: 'call_protocol_state',
        tool: 'test_read',
        payload: { id: 'account_1' },
        provider_protocol_state: protocolState,
      }),
    },
    {
      role: 'user',
      content: JSON.stringify({
        type: 'tool_result',
        tool_use_id: 'call_protocol_state',
        tool: 'test_read',
        payload: { id: 'account_1' },
        result: 'account ok',
      }),
    },
    { role: 'user', content: 'Continue from that result.' },
  ]
}

function finalResponse(
  content: string,
  reasoningContent?: string,
  finishReason = 'stop'
): Record<string, unknown> {
  return {
    id: 'response_protocol_state',
    model: 'test-model',
    choices: [
      {
        finish_reason: finishReason,
        message: { role: 'assistant', content, reasoning_content: reasoningContent },
      },
    ],
    usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
  }
}

function assistantWithToolCall(messages: SaraModelMessage[]): SaraAssistantMessage {
  const assistant = messages.find(
    (message): message is SaraAssistantMessage =>
      message.role === 'assistant' && message.tool_calls?.[0]?.id === 'call_protocol_state'
  )
  if (!assistant) throw new Error('Expected canonical assistant tool-call history.')
  return assistant
}

function visibleHistory(messages: SaraModelMessage[]): unknown[] {
  return messages.map((message) => {
    if (message.role !== 'assistant') return message
    const visible: Partial<SaraAssistantMessage> = { ...message }
    delete visible.protocol_state
    return visible
  })
}

describe('AIService provider protocol-state projection', () => {
  it('retains the primary catalog selection and HTTP reason through fallback and subsequent repair', async () => {
    const selected = buildChatModelSelection({ credentialId: 'test-81d-deepseek', provider: 'deepseek',
      protocol: 'deepseek_chat_completions', nativeModel: 'deepseek-flash' }).selectionModel
    const profile = deepSeekProfile()
    profile.profile.model = selected
    profile.capability.model = selected
    profile.capability.nativeModel = 'deepseek-flash'
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(aiCallTraceService, 'record').mockResolvedValue('trace-row')
    let calls = 0
    vi.spyOn(ProviderClientDispatcher.prototype, 'call').mockImplementation(async input => {
      if (calls++ === 0) {
        await input.failover!.buildRequest()
        await input.failover!.onFailover!({ primaryModel: 'deepseek-flash', fallbackModel: 'qwen3.8-max',
          reason: 'PROVIDER_HTTP_ERROR', httpStatus: 401, primaryErrorMessage: 'invalid key' })
      }
      return finalResponse('fallback answered')
    })
    const instance = service('qwen3.8-max', profile)
    for (let i = 0; i < 2; i++) {
      const result = await instance.chatCompletionWithTools({ systemPrompt: 'You are SARA.',
        messages: [{ role: 'user', content: 'Answer this.' }], tools, runtimeContext })
      expect(result.servedRuntime?.failedOverFrom).toEqual({ model: 'DeepSeek Flash', model_id: selected,
        provider: 'deepseek', reason: 'PROVIDER_HTTP_ERROR', http_status: 401 })
    }
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('opts MAIN into real streaming and forwards fragments before the final tool result', async () => {
    vi.spyOn(aiCallTraceService, 'record').mockResolvedValue('trace-row')
    let release!: () => void
    const eof = new Promise<void>(resolve => { release = resolve })
    let observed!: () => void
    const started = new Promise<void>(resolve => { observed = resolve })
    const deltas: unknown[] = []
    const dispatch = vi.spyOn(ProviderClientDispatcher.prototype, 'call').mockImplementation(async input => {
      expect(input.providerRequest.request.stream).toBe(true)
      expect(input.providerRequest.request.stream_options).toEqual({ include_usage: true })
      await input.onStreamDelta?.({ type: 'tool_call', index: 0, id: 'writer-1', name: 'chat_message_create', arguments: '{"content":"first' })
      observed()
      await eof
      return finalResponse('final answer')
    })
    let settled = false
    const pending = service().chatCompletionWithTools({ systemPrompt: 'You are SARA.',
      messages: [{ role: 'user', content: 'Explain it.' }], tools, runtimeContext,
      onStreamDelta: async delta => { deltas.push(delta); return false } })
      .then(result => { settled = true; return result })
    await started
    expect(settled).toBe(false)
    expect(deltas).toEqual([{ type: 'tool_call', index: 0, id: 'writer-1', name: 'chat_message_create', arguments: '{"content":"first' }])
    release()
    const result = await pending
    expect(result.content).toBe('final answer')
    expect(dispatch).toHaveBeenCalledOnce()
  })

  it('keeps the pre-fix Chat wire bytes and fixed prefix for canonical history', async () => {
    vi.spyOn(aiCallTraceService, 'record').mockResolvedValue('trace-row')
    const dispatch = vi.spyOn(ProviderClientDispatcher.prototype, 'call')
      .mockResolvedValue(finalResponse('chat answered'))
    await service().chatCompletionWithTools({
      systemPrompt: 'You are SARA. Keep this Chat prefix unchanged.',
      messages: canonicalToolHistory({ provider: 'deepseek', protocol: 'deepseek_chat_completions' }),
      tools, runtimeContext,
    })
    const request = dispatch.mock.calls[0]![0].providerRequest.request as Record<string, any>
    const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
    const hashes = { wire: digest(request), prefix: digest({
      messages: request.messages.filter((message: { role: string }) => message.role === 'system'),
      tools: request.tools,
    }) }
    // Captured on unchanged 07cd1ac0c before adding Task's message-origin flag.
    expect(hashes).toEqual({
      wire: 'c14549d4c209607bb74d62d1a428053b38d71b207580751c2a66ec0fc18d8418',
      prefix: 'da0c123abd91eb4b8b39e2cf4026f006bdf97799cf175ca7ddf218eb542128c4',
    })
    expect(request.messages.map((message: { role: string }) => message.role))
      .toEqual(['system', 'user', 'assistant', 'tool', 'user'])
    expect(request.model).toBe('deepseek-v4-flash')
  })

  it.each([true, false])('replays Task global.default history natively with a supplied profile: %s', async canonical => {
    const profile = testResolvedProfile({ provider: 'tokenplan', model: 'deepseek-v4.1-flash',
      protocol: 'openai_chat_completions' }, { provider: 'tokenplan', model: 'deepseek-v4.1-flash',
      protocol: 'openai_chat_completions', supportsTools: true })
    const raw = finalResponse('', undefined, 'tool_calls') as any
    raw.choices[0].message.tool_calls = [{ id: 'next_native_call', type: 'function',
      function: { name: 'test_read', arguments: '{"id":"account_2"}' } }]
    const dispatch = vi.spyOn(ProviderClientDispatcher.prototype, 'call').mockResolvedValue(raw)
    const ai = new AIService({ apiKey: 'test-provider-key', tenantId: runtimeContext.tenant_id,
      provider: 'openai', resolvedProvider: 'tokenplan', model: profile.profile.model,
      ...(canonical ? { canonicalRunSettings: resolveRunSettings('task') } : {}),
      runtimeOptions: { resolvedProfile: profile, fallbackModel: null } })
    const context = { ...runtimeContext, runtime_key: 'global.default', lane: 'task' }
    const result = await ai.chatCompletionWithTools({ systemPrompt: 'Complete the task.', tools,
      messages: canonicalToolHistory({ provider: 'tokenplan', protocol: 'openai_chat_completions' }),
      runtimeContext: context })
    const call = dispatch.mock.calls[0]![0]
    expect(call.runtime_context).toEqual(context)
    const wire = call.providerRequest.request as Record<string, any>
    expect(wire.model).toBe('deepseek-v4.1-flash')
    expect(wire.messages.map((message: { role: string }) => message.role)).toEqual(canonical
      ? ['system', 'user', 'assistant', 'tool', 'user']
      : ['system', 'user', 'assistant', 'user', 'user'])
    if (canonical) {
      expect(wire.messages[2].tool_calls[0]).toMatchObject({ id: 'call_protocol_state',
        function: { name: 'test_read', arguments: '{"id":"account_1"}' } })
      expect(wire.messages[3]).toMatchObject({ role: 'tool', tool_call_id: 'call_protocol_state' })
      expect(JSON.parse(wire.messages[3].content)).toEqual({ type: 'tool_result',
        tool_use_id: 'call_protocol_state', tool: 'test_read', payload: { id: 'account_1' }, result: 'account ok' })
    } else expect(wire.messages[2].content).toContain('"type":"tool_call"')
    expect(result.toolCalls).toEqual([{ id: 'next_native_call', name: 'test_read', arguments: { id: 'account_2' },
      protocolState: { provider: 'tokenplan', protocol: 'openai_chat_completions' } }])
  })

  it.each(['task', 'research', 'chore'] as const)('preserves canonical %s history through the plain-model SDK parameter branch', async sourceType => {
    const capture = vi.spyOn(ProviderClientDispatcher.prototype, 'call')
      .mockResolvedValue(finalResponse('task answered'))
    const messages = canonicalToolHistory({ provider: 'tokenplan', protocol: 'openai_chat_completions' })
    const base = { apiKey: 'test-provider-key', tenantId: runtimeContext.tenant_id,
      provider: 'openai' as const, resolvedProvider: 'tokenplan', model: 'deepseek-v4.1-flash', maxTokens: 777 }
    const input = { systemPrompt: 'Complete the task.', tools, messages,
      runtimeContext: { ...runtimeContext, // Research's plain SDK workload is not canonical_agent.research (which requires a resolved profile).
        runtime_key: sourceType === 'research' ? 'evidence_research.synthesis' : resolveRunSettings(sourceType).runtimeProfileKey, lane: sourceType } }
    await new AIService(base).chatCompletionWithTools(input)
    await new AIService({ ...base, canonicalRunSettings: resolveRunSettings(sourceType) }).chatCompletionWithTools(input)
    const legacy = capture.mock.calls[0]![0].providerRequest.request as Record<string, any>
    const canonical = capture.mock.calls[1]![0].providerRequest.request as Record<string, any>
    expect(canonical.messages.map((message: { role: string }) => message.role))
      .toEqual(['system', 'user', 'assistant', 'tool', 'user'])
    expect(canonical.messages[2].tool_calls[0].id).toBe('call_protocol_state')
    expect({ ...canonical, messages: undefined }).toEqual({ ...legacy, messages: undefined })
    expect(canonical.max_tokens).toBe(777)
    expect(canonical.model).toBe(base.model)
  })

  it('does not promote JSON response content into a native Task call', async () => {
    const content = JSON.stringify({ type: 'tool_call', tool: 'test_read', payload: { id: 'not-native' } })
    const dispatch = vi.spyOn(ProviderClientDispatcher.prototype, 'call').mockResolvedValue(finalResponse(content))
    const ai = new AIService({ apiKey: 'test-provider-key', tenantId: runtimeContext.tenant_id,
      provider: 'openai', resolvedProvider: 'deepseek', model: 'deepseek-v4-flash',
      canonicalRunSettings: resolveRunSettings('task'), runtimeOptions: { resolvedProfile: deepSeekProfile(), fallbackModel: null } })
    const result = await ai.chatCompletionWithTools({ systemPrompt: 'Complete the task.', tools,
      messages: [{ role: 'user', content: 'Read the account.' }],
      runtimeContext: { ...runtimeContext, runtime_key: 'global.default', lane: 'task' } })
    expect(dispatch).toHaveBeenCalledOnce()
    expect(result.content).toBe(content)
    expect(result.toolCalls).toEqual([])
  })

  it('drops cross-turn OpenAI-owned state before a DeepSeek wire request and logs one payload-free diagnostic', async () => {
    const sentinel = 'deepseek-shaped hidden state must never reach the wire'
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const trace = vi.spyOn(aiCallTraceService, 'record').mockResolvedValue('trace-row')
    const deepSeekBuild = vi.spyOn(DeepSeekChatCompletionsAdapter.prototype, 'buildInitialRequest')
    const dispatch = vi
      .spyOn(ProviderClientDispatcher.prototype, 'call')
      .mockResolvedValue(finalResponse('primary answered'))

    const result = await service().chatCompletionWithTools({
      systemPrompt: 'You are SARA.',
      messages: canonicalToolHistory({
        provider: 'openai',
        protocol: 'openai_chat_completions',
        deepseek_reasoning_content: sentinel,
      }),
      tools,
      runtimeContext,
    })

    expect(result.content).toBe('primary answered')
    expect(dispatch).toHaveBeenCalledTimes(1)
    const providerRequest = dispatch.mock.calls[0]?.[0].providerRequest
    expect(providerRequest.provider).toBe('deepseek')
    expect(JSON.stringify(providerRequest.request)).not.toContain(sentinel)

    expect(deepSeekBuild).toHaveBeenCalledTimes(1)
    const projectedMessages = deepSeekBuild.mock.calls[0]?.[0].messages
    const projectedAssistant = assistantWithToolCall(projectedMessages)
    expect(projectedAssistant.protocol_state).toBeUndefined()
    expect(projectedAssistant.tool_calls?.[0]).toMatchObject({
      id: 'call_protocol_state',
      name: 'test_read',
      arguments_json: { id: 'account_1' },
    })
    expect(projectedMessages.map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'user',
    ])

    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      '[ai-protocol-state] incompatible provider protocol state dropped',
      {
        code: 'INCOMPATIBLE_PROVIDER_PROTOCOL_STATE_DROPPED',
        source: [{ provider: 'openai', protocol: 'openai_chat_completions', count: 1 }],
        target: { provider: 'deepseek', protocol: 'deepseek_chat_completions' },
        count: 1,
      }
    )
    expect(JSON.stringify(warn.mock.calls)).not.toContain(sentinel)
    expect(trace).toHaveBeenCalledWith(
      expect.objectContaining({
        request_summary: expect.objectContaining({
          protocol_state_projection: {
            target: { provider: 'deepseek', protocol: 'deepseek_chat_completions' },
            replayed_state_count: 0,
            dropped_state_count: 1,
            dropped_sources: [
              { provider: 'openai', protocol: 'openai_chat_completions', count: 1 },
            ],
          },
        }),
      })
    )
    expect(JSON.stringify(trace.mock.calls)).not.toContain(sentinel)
  })

  it('traces matching provider protocol state as replayed without persisting its payload', async () => {
    const sentinel = 'matching hidden state must not enter request summary'
    const trace = vi.spyOn(aiCallTraceService, 'record').mockResolvedValue('trace-row')
    vi.spyOn(ProviderClientDispatcher.prototype, 'call').mockResolvedValue(
      finalResponse('primary answered')
    )

    await service().chatCompletionWithTools({
      systemPrompt: 'You are SARA.',
      messages: canonicalToolHistory({
        provider: 'deepseek',
        protocol: 'deepseek_chat_completions',
        deepseek_reasoning_content: sentinel,
      }),
      tools,
      runtimeContext,
    })

    expect(trace).toHaveBeenCalledWith(
      expect.objectContaining({
        request_summary: expect.objectContaining({
          protocol_state_projection: {
            target: { provider: 'deepseek', protocol: 'deepseek_chat_completions' },
            replayed_state_count: 1,
            dropped_state_count: 0,
            dropped_sources: [],
          },
        }),
      })
    )
    expect(JSON.stringify(trace.mock.calls)).not.toContain(sentinel)
  })

  it('preserves matching DeepSeek state for the primary then strips it from Qwen fallback without changing visible tool history', async () => {
    const sentinel = 'opaque deepseek bytes \u0000\n\ud83d\udd12'
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const trace = vi.spyOn(aiCallTraceService, 'record').mockResolvedValue('trace-row')
    let primaryMessages: SaraModelMessage[] | undefined
    let primaryState: SaraAssistantMessage['protocol_state']
    const originalDeepSeekBuild = DeepSeekChatCompletionsAdapter.prototype.buildInitialRequest
    vi.spyOn(DeepSeekChatCompletionsAdapter.prototype, 'buildInitialRequest').mockImplementation(
      function (
        this: DeepSeekChatCompletionsAdapter,
        input: BuildProviderRequestInput
      ): ProviderRequest {
        primaryMessages = input.messages
        primaryState = assistantWithToolCall(input.messages).protocol_state
        return originalDeepSeekBuild.call(this, input)
      }
    )
    const qwenBuild = vi.spyOn(OpenAIChatCompletionsAdapter.prototype, 'buildInitialRequest')
    const dispatch = vi
      .spyOn(ProviderClientDispatcher.prototype, 'call')
      .mockImplementation(async (input) => {
        expect(input.failover?.fallbackModel).toBe('qwen3.8-max')
        await input.failover?.buildRequest()
        return finalResponse('fallback answered')
      })

    const result = await service('qwen3.8-max').chatCompletionWithTools({
      systemPrompt: 'You are SARA.',
      messages: canonicalToolHistory({
        provider: 'deepseek',
        protocol: 'deepseek_chat_completions',
        deepseek_reasoning_content: sentinel,
      }),
      tools,
      runtimeContext,
    })

    expect(result.content).toBe('fallback answered')
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(primaryMessages).toBeDefined()
    const primaryAssistant = assistantWithToolCall(primaryMessages as SaraModelMessage[])
    expect(primaryAssistant.protocol_state).toBe(primaryState)
    expect(primaryAssistant.protocol_state?.deepseek_reasoning_content).toBe(sentinel)
    expect(Buffer.from(primaryAssistant.protocol_state?.deepseek_reasoning_content || '')).toEqual(
      Buffer.from(sentinel)
    )

    expect(qwenBuild).toHaveBeenCalledTimes(1)
    const fallbackInput = qwenBuild.mock.calls[0]?.[0]
    expect(fallbackInput.profile.capability).toMatchObject({
      provider: 'qwen',
      protocol: 'openai_chat_completions',
      model: 'qwen3.8-max',
    })
    const fallbackMessages = fallbackInput.messages
    expect(fallbackMessages).not.toBe(primaryMessages)
    expect(assistantWithToolCall(fallbackMessages).protocol_state).toBeUndefined()
    expect(visibleHistory(fallbackMessages)).toEqual(
      visibleHistory(primaryMessages as SaraModelMessage[])
    )
    expect(assistantWithToolCall(fallbackMessages).tool_calls?.[0]?.id).toBe('call_protocol_state')

    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      '[ai-protocol-state] incompatible provider protocol state dropped',
      {
        code: 'INCOMPATIBLE_PROVIDER_PROTOCOL_STATE_DROPPED',
        source: [{ provider: 'deepseek', protocol: 'deepseek_chat_completions', count: 1 }],
        target: { provider: 'qwen', protocol: 'openai_chat_completions' },
        count: 1,
      }
    )
    expect(JSON.stringify(warn.mock.calls)).not.toContain(sentinel)
    expect(trace).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'qwen',
        request_summary: expect.objectContaining({
          protocol_state_projection: {
            target: { provider: 'qwen', protocol: 'openai_chat_completions' },
            replayed_state_count: 0,
            dropped_state_count: 1,
            dropped_sources: [
              { provider: 'deepseek', protocol: 'deepseek_chat_completions', count: 1 },
            ],
          },
        }),
      })
    )
    expect(JSON.stringify(trace.mock.calls)).not.toContain(sentinel)
  })

  it('returns ordered conversion warnings and traces only payload-free summaries for malformed legacy replay', async () => {
    const payloadSentinel = 'must-not-enter-the-trace-summary'
    const trace = vi.spyOn(aiCallTraceService, 'record').mockResolvedValue('trace-row')
    vi.spyOn(ProviderClientDispatcher.prototype, 'call').mockResolvedValue(
      finalResponse('answered despite warned legacy replay')
    )

    const result = await service().chatCompletionWithTools({
      systemPrompt: 'You are SARA.',
      messages: [
        { role: 'user', content: 'Read it.' },
        {
          role: 'assistant',
          content: JSON.stringify({
            type: 'tool_call',
            tool: 'test_read',
            payload: { secret: payloadSentinel },
          }),
        },
      ],
      tools,
      runtimeContext,
    })

    expect(result.content).toBe('answered despite warned legacy replay')
    expect(result.conversionWarnings).toEqual([
      'Canonical agent runtime tool call could not be replayed natively and was retained as text.',
    ])
    expect(trace).toHaveBeenCalledTimes(1)
    const recorded = trace.mock.calls[0]?.[0]
    expect(recorded).toMatchObject({
      tenant_id: runtimeContext.tenant_id,
      trace_id: runtimeContext.trace_id,
      runtime_key: runtimeContext.runtime_key,
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      protocol: 'deepseek_chat_completions',
      request_summary: {
        model: 'deepseek-v4-flash',
        provider_model_id: 'deepseek-v4-flash',
        image_inputs_attached: 0,
        image_inputs: [],
        message_conversion: {
          source_message_count: 3,
          canonical_message_count: 3,
          canonical_tool_call_count: 0,
          canonical_tool_result_count: 0,
          warning_count: 1,
          warning_summaries: [{ sequence: 1, code: 'TOOL_CALL_TEXT_DEGRADATION' }],
        },
      },
    })
    expect(JSON.stringify(recorded.request_summary)).not.toContain(payloadSentinel)
  })

  it('traces the actual fallback binding and request plus the received protocol-state carrier', async () => {
    const receivedReasoning = 'received fallback reasoning bytes \u0000\n\ud83d\udd12'
    const trace = vi.spyOn(aiCallTraceService, 'record').mockResolvedValue('trace-row')
    vi.spyOn(ProviderClientDispatcher.prototype, 'call').mockImplementation(async (input) => {
      await input.failover?.buildRequest()
      return finalResponse('fallback answered', receivedReasoning)
    })

    await service('qwen3.8-max').chatCompletionWithTools({
      systemPrompt: 'You are SARA.',
      messages: [{ role: 'user', content: 'Answer this.' }],
      tools,
      runtimeContext,
    })

    expect(trace).toHaveBeenCalledTimes(1)
    const recorded = trace.mock.calls[0]?.[0]
    expect(recorded).toMatchObject({
      provider: 'qwen',
      model: 'qwen3.8-max',
      protocol: 'openai_chat_completions',
      profile_id: null,
      binding_id: null,
      request_summary: {
        model: 'qwen3.8-max',
        provider_model_id: 'qwen3.8-max',
        image_inputs_attached: 0,
        binding_source: 'ephemeral_model_rebind',
      },
    })
    expect(recorded.protocol_state).toMatchObject({
      // Qwen uses the OpenAI-compatible adapter, but protocol-state ownership is the
      // logical binding identity. The fallback must therefore retain Qwen ownership so
      // the next Qwen tool round replays this state instead of dropping it as foreign.
      provider: 'qwen',
      protocol: 'openai_chat_completions',
    })
    expect(JSON.stringify(recorded.request_summary)).not.toContain(receivedReasoning)
  })

  it('traces a no-tool non-final answer as incomplete', async () => {
    const trace = vi.spyOn(aiCallTraceService, 'record').mockResolvedValue('trace-row')
    vi.spyOn(ProviderClientDispatcher.prototype, 'call').mockResolvedValue(
      finalResponse('', undefined, 'length')
    )

    await service().chatCompletionWithTools({
      systemPrompt: 'You are SARA.',
      messages: [{ role: 'user', content: 'Answer this.' }],
      tools,
      runtimeContext,
    })

    expect(trace).toHaveBeenCalledWith(expect.objectContaining({ status: 'incomplete' }))
  })

  it('appends ephemeral image inputs after legacy conversion without tracing image bytes', async () => {
    const diagnostic = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const messages: ChatMessage[] = [{ role: 'user', content: 'What is in this picture?' }]
    const imageInputs: SaraUserMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'An authorized image is attached for visual inspection.' },
          { type: 'image', media_type: 'image/png', data: 'aGVsbG8=' },
        ],
      },
    ]
    const deepSeekBuild = vi.spyOn(DeepSeekChatCompletionsAdapter.prototype, 'buildInitialRequest')
    const dispatch = vi
      .spyOn(ProviderClientDispatcher.prototype, 'call')
      .mockResolvedValue(finalResponse('The image is visible.'))
    const trace = vi.spyOn(aiCallTraceService, 'record').mockResolvedValue('trace-row')

    await service().chatCompletionWithTools({
      systemPrompt: 'You are SARA.',
      messages,
      imageInputs,
      tools,
      runtimeContext,
    })

    const canonicalMessages = deepSeekBuild.mock.calls[0]?.[0].messages
    expect(canonicalMessages?.at(-1)).toEqual(imageInputs[0])
    const providerRequest = dispatch.mock.calls[0]?.[0].providerRequest
    expect(JSON.stringify(providerRequest.request)).toContain('data:image/png;base64,aGVsbG8=')
    expect(messages).toEqual([{ role: 'user', content: 'What is in this picture?' }])
    expect(JSON.stringify(messages)).not.toContain('aGVsbG8=')
    expect(JSON.stringify(trace.mock.calls)).not.toContain('aGVsbG8=')
    expect(JSON.stringify(trace.mock.calls)).not.toContain('data:image/')
    expect(trace.mock.calls[0]?.[0].request_summary).toMatchObject({
      provider_model_id: 'deepseek-v4-flash',
      image_inputs_attached: 1,
      image_inputs: [{ mime: 'image/png', byte_length: 5 }],
    })
    expect(diagnostic).toHaveBeenCalledWith('[ai-provider-image-inputs]', {
      trace_id: runtimeContext.trace_id,
      provider: 'deepseek',
      provider_model_id: 'deepseek-v4-flash',
      image_inputs_attached: 1,
      image_inputs: [{ mime: 'image/png', byte_length: 5 }],
    })
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain('aGVsbG8=')
  })

  it('counts the actual adapter payload, not requested images that the adapter omitted', async () => {
    const originalBuild = DeepSeekChatCompletionsAdapter.prototype.buildInitialRequest
    vi.spyOn(DeepSeekChatCompletionsAdapter.prototype, 'buildInitialRequest').mockImplementation(
      function (this: DeepSeekChatCompletionsAdapter, input) {
        return originalBuild.call(this, { ...input, messages: [] })
      }
    )
    vi.spyOn(ProviderClientDispatcher.prototype, 'call').mockResolvedValue(
      finalResponse('No image.')
    )
    const trace = vi.spyOn(aiCallTraceService, 'record').mockResolvedValue('trace-row')

    await service().chatCompletionWithTools({
      systemPrompt: 'You are SARA.',
      messages: [],
      imageInputs: [
        { role: 'user', content: [{ type: 'image', media_type: 'image/png', data: 'aGVsbG8=' }] },
      ],
      tools,
      runtimeContext,
    })
    expect(trace.mock.calls[0]?.[0].request_summary).toMatchObject({
      image_inputs_attached: 0,
      image_inputs: [],
    })
  })

  it('refuses ephemeral image inputs outside the canonical gateway path', async () => {
    const legacyService = new AIService({
      apiKey: 'test-provider-key',
      tenantId: runtimeContext.tenant_id,
      provider: 'openai',
      model: 'gpt-4o',
    })

    await expect(
      legacyService.chatCompletionWithTools({
        systemPrompt: 'You are SARA.',
        messages: [{ role: 'user', content: 'Describe this.' }],
        imageInputs: [
          {
            role: 'user',
            content: [{ type: 'image', media_type: 'image/png', data: 'aGVsbG8=' }],
          },
        ],
        tools,
        runtimeContext: { ...runtimeContext, runtime_key: 'global.default' },
      })
    ).rejects.toThrow('Image inputs require the canonical AI model gateway path.')
  })

  it('does not create the canonical Chat trace for a non-Chat runtime key', async () => {
    const trace = vi.spyOn(aiCallTraceService, 'record').mockResolvedValue('trace-row')
    const nonChatService = service()
    vi.spyOn(ProviderClientDispatcher.prototype, 'call').mockResolvedValue(
      finalResponse('task answered')
    )

    await nonChatService.chatCompletionWithTools({
      systemPrompt: 'You are SARA.',
      messages: [{ role: 'user', content: 'Handle this task.' }],
      tools,
      runtimeContext: { ...runtimeContext, runtime_key: 'global.default' },
    })

    expect(trace).not.toHaveBeenCalled()
  })
})

describe('AIService workload default context', () => {
  afterEach(() => vi.restoreAllMocks())

  it('preserves the explicit per-call context over the default for the same actor', async () => {
    const defaultContext = { ...runtimeContext, runtime_key: 'chat.utility' }
    const explicitContext = {
      ...defaultContext,
      trace_id: 'explicit-call-trace',
      metadata: { request_id: 'explicit-request' },
    }
    const call = vi
      .spyOn(ProviderClientDispatcher.prototype, 'call')
      .mockResolvedValue(finalResponse('answer'))
    const ai = new AIService({
      tenantId: runtimeContext.tenant_id,
      actorUserId: runtimeContext.user_id,
      apiKey: 'test-provider-key',
      provider: 'openai',
      resolvedProvider: 'deepseek',
      model: 'deepseek-v4-flash',
      runtimeOptions: { resolvedProfile: deepSeekProfile() },
      runtimeContext: defaultContext,
    })
    await ai.chatCompletionWithTools({
      messages: [{ role: 'user', content: 'continue' }],
      systemPrompt: 'Assist.',
      tools: [],
      runtimeContext: explicitContext,
    })
    expect(call).toHaveBeenCalledOnce()
    expect(call.mock.calls[0]?.[0].runtime_context).toBe(explicitContext)
  })

  it.each([{ tenant_id: 'another-tenant' }, { user_id: 'another-user' }])(
    'rejects a default context from another authenticated actor: %j',
    (override) => {
      expect(
        () =>
          new AIService({
            tenantId: runtimeContext.tenant_id,
            actorUserId: runtimeContext.user_id,
            apiKey: 'test-provider-key',
            model: 'deepseek-v4-flash',
            runtimeContext: { ...runtimeContext, ...override },
          })
      ).toThrow('AI workload context must match the configured tenant and actor.')
    }
  )

  it.each([
    { supplied: true, expectedModel: 'deepseek-v4-flash' },
    { supplied: false, expectedModel: 'qwen3.8-flash' },
  ])(
    'preserves explicit profile choice or binds the self-resolved title profile to workload policy: $supplied',
    async ({ supplied, expectedModel }) => {
      const profile = deepSeekProfile()
      const resolve = vi.spyOn(runtimeProfileResolver, 'resolve').mockResolvedValue(profile)
      const call = vi
        .spyOn(ProviderClientDispatcher.prototype, 'call')
        .mockResolvedValue(finalResponse('answer'))
      const ai = await createProfiledAIService(
        {
          tenantId: runtimeContext.tenant_id,
          actorUserId: runtimeContext.user_id,
          apiKey: 'test-provider-key',
          provider: 'openai',
          model: 'qwen3.8-flash',
          workload: 'chat.title',
          runtimeOptions: {
            fallbackModel: null,
            ...(supplied ? { resolvedProfile: profile } : {}),
          },
        },
        {
          profileRuntimeKey: 'global.default',
          runtimeContext: { ...runtimeContext, runtime_key: 'chat.title' },
        }
      )
      await ai.chatCompletion([{ role: 'user', content: 'title' }])
      expect(call).toHaveBeenCalledOnce()
      expect(call.mock.calls[0]?.[0].providerRequest.request.model).toBe(expectedModel)
      expect(call.mock.calls[0]?.[0].providerRequest.request.max_tokens).toBe(
        profile.profile.max_tokens
      )
      if (supplied) expect(resolve).not.toHaveBeenCalled()
      else expect(resolve).toHaveBeenCalledOnce()
    }
  )

  it('rejects changing the actor through a per-call override before dispatch', async () => {
    const call = vi.spyOn(ProviderClientDispatcher.prototype, 'call')
    const ai = new AIService({
      tenantId: runtimeContext.tenant_id,
      actorUserId: runtimeContext.user_id,
      apiKey: 'test-provider-key',
      provider: 'openai',
      model: 'deepseek-v4-flash',
      runtimeOptions: { resolvedProfile: deepSeekProfile() },
      runtimeContext,
    })
    await expect(
      ai.chatCompletionWithTools({
        messages: [],
        systemPrompt: 'Assist.',
        tools: [],
        runtimeContext: { ...runtimeContext, user_id: 'another-user' },
      })
    ).rejects.toThrow('AI workload context override must retain its tenant and actor.')
    expect(call).not.toHaveBeenCalled()
  })
})

it('preserves the canonical visible reply recovery message and validates before exposing recovered tools', async () => {
  vi.spyOn(aiCallTraceService, 'record').mockResolvedValue('trace-row')
  const prefix = 'Bereits sichtbar'
  const message = { role: 'user' as const, content: JSON.stringify({ type: 'server_visible_reply_continuation', visible_reply_prefix: prefix }) }
  const prepare = vi.fn(async () => ({ prefix, message })), validate = vi.fn(async () => undefined)
  const wire = { messagesJson: [], freezeTools: vi.fn(async (value: string) => value), persistPrefix: vi.fn(async () => undefined) }
  const raw = { ...finalResponse(''), choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
    tool_calls: [{ id: 'recovery-call', type: 'function', function: { name: 'chat_message_create',
      arguments: JSON.stringify({ content: prefix + ' und fertig.' }) } }] } }] }
  vi.spyOn(ProviderClientDispatcher.prototype, 'call').mockImplementation(async input => {
    const prepared = await input.visibleReplyRecovery!.prepare()
    expect(prepared.providerRequest.chatWire).toBe(wire)
    expect((prepared.providerRequest.request.messages as Array<{content: string}>).at(-1)?.content).toBe(message.content)
    await input.visibleReplyRecovery!.validate(raw)
    expect(validate).toHaveBeenCalledWith([expect.objectContaining({ name: 'chat_message_create',
      arguments: { content: prefix + ' und fertig.' } })], false)
    return raw
  })
  const out = await service().chatCompletionWithTools({ messages: [{ role: 'user', content: 'Frage' }],
    systemPrompt: 'Answer.', runtimeContext, chatWire: wire,
    tools: [{ name: 'chat_message_create', description: 'Reply', inputSchema: { type: 'object',
      properties: { content: { type: 'string' } }, required: ['content'] } }],
    onStreamDelta: () => false, visibleReplyRecovery: { prepare, beforeAttempt: async () => undefined, validate } })
  expect(prepare).toHaveBeenCalledOnce()
  expect(out.toolCalls).toEqual([expect.objectContaining({ id: 'recovery-call', arguments: { content: prefix + ' und fertig.' } })])
})

describe('opted-in output-limit replay before delivery', () => {
  afterEach(() => vi.restoreAllMocks())

  it('replays the same adapter input once at the documented maximum and releases only the complete stream', async () => {
    vi.spyOn(aiCallTraceService, 'record').mockResolvedValue('trace-row')
    const ai = service()
    ;(ai as any).runtimeOptions.resolvedProfile.profile.max_tokens = 32
    const profileBefore = JSON.stringify((ai as any).runtimeOptions.resolvedProfile)
    const requests: any[] = []
    const seen: unknown[] = []
    const beforeRetry = vi.fn(async () => undefined)
    const dispatch = vi.spyOn(ProviderClientDispatcher.prototype, 'call').mockImplementation(async input => {
      requests.push(structuredClone(input.providerRequest.request))
      await input.onStreamDelta?.({ kind: 'text', text: requests.length === 1 ? 'cut' : 'complete' } as any)
      return finalResponse(requests.length === 1 ? 'cut' : 'complete', undefined, requests.length === 1 ? 'length' : 'stop')
    })
    const input = { messages: [{ role: 'user' as const, content: 'TEST authorized evidence' }],
      systemPrompt: 'Answer.', runtimeContext, tools, recoverOutputLimit: true,
      beforeOutputLimitRetry: beforeRetry, onStreamDelta: (delta: unknown) => { seen.push(delta) } }
    const result = await ai.chatCompletionWithTools(input)
    expect(result.content).toBe('complete')
    expect(result.outputLimitRetry).toEqual({ limitTokens: 393216 })
    expect(dispatch).toHaveBeenCalledTimes(2)
    expect(requests.map(request => request.max_tokens)).toEqual([32, 393216])
    expect(requests[1].messages).toEqual(requests[0].messages)
    expect(requests[1].tools).toEqual(requests[0].tools)
    expect(beforeRetry).toHaveBeenCalledOnce()
    expect(seen).toEqual([{ kind: 'text', text: 'complete' }])
    expect(JSON.stringify((ai as any).runtimeOptions.resolvedProfile)).toBe(profileBefore)
    expect(input.messages).toEqual([{ role: 'user', content: 'TEST authorized evidence' }])
  })

  it('retries the actually served fallback at its own maximum without resurrecting the primary', async () => {
    vi.spyOn(aiCallTraceService, 'record').mockResolvedValue('trace-row')
    let calls = 0
    const dispatch = vi.spyOn(ProviderClientDispatcher.prototype, 'call').mockImplementation(async input => {
      calls += 1
      if (calls === 1) {
        expect(input.providerRequest.request.model).toBe('deepseek-v4-flash')
        expect((await input.failover!.buildRequest()).request.model).toBe('qwen3.8-flash')
        return finalResponse('cut fallback', undefined, 'length')
      }
      expect(input.providerRequest.request.model).toBe('qwen3.8-flash')
      expect(input.providerRequest.request.max_tokens).toBe(131072)
      expect(input.failover).toBeUndefined()
      return finalResponse('whole fallback')
    })
    const out = await service('qwen3.8-flash').chatCompletionWithTools({ systemPrompt: 'Answer.',
      messages: [{ role: 'user', content: 'TEST evidence' }], tools, runtimeContext, recoverOutputLimit: true })
    expect(out.content).toBe('whole fallback')
    expect(out.outputLimitRetry).toEqual({ limitTokens: 131072 })
    expect(dispatch).toHaveBeenCalledTimes(2)
  })

  it('overrides only the second SDK request and preserves its configured limit afterward', async () => {
    const ai = new AIService({ tenantId: runtimeContext.tenant_id, apiKey: 'unit', provider: 'openai',
      resolvedProvider: 'qwen', model: 'qwen3.8-flash', maxTokens: 400 })
    const create = vi.fn().mockResolvedValueOnce(finalResponse('cut', undefined, 'length'))
      .mockResolvedValueOnce(finalResponse('whole'))
    ;(ai as any).openaiClient = { chat: { completions: { create } } }
    const input = { messages: [{ role: 'user' as const, content: 'TEST input' }], systemPrompt: 'Answer.', tools: [], recoverOutputLimit: true }
    expect((await ai.chatCompletionWithTools(input)).content).toBe('whole')
    expect(create.mock.calls.map(([request]) => request.max_tokens)).toEqual([400, 131072])
    expect(create.mock.calls[1][0].messages).toEqual(create.mock.calls[0][0].messages)
    create.mockResolvedValue(finalResponse('next'))
    await ai.chatCompletionWithTools({ ...input, recoverOutputLimit: false })
    expect(create.mock.calls[2][0].max_tokens).toBe(400)
  })

  it('does not return cut native tool arguments when the maximum attempt is also cut', async () => {
    vi.spyOn(aiCallTraceService, 'record').mockResolvedValue('trace-row')
    const raw = { ...finalResponse('cut private text', undefined, 'length'), choices: [{ finish_reason: 'length',
      message: { role: 'assistant', content: 'cut private text', tool_calls: [{ id: 'cut-call', type: 'function',
        function: { name: 'test_read', arguments: '{\"id\":' } }] } }] }
    const dispatch = vi.spyOn(ProviderClientDispatcher.prototype, 'call').mockResolvedValue(raw)
    const seen = vi.fn()
    await expect(service().chatCompletionWithTools({ messages: [{ role: 'user', content: 'TEST input' }],
      systemPrompt: 'Answer.', tools, runtimeContext, recoverOutputLimit: true, onStreamDelta: seen }))
      .rejects.toMatchObject({ code: 'CHAT_OUTPUT_LIMIT_EXHAUSTED' })
    expect(dispatch).toHaveBeenCalledTimes(2)
    expect(seen).not.toHaveBeenCalled()
  })
})


describe('4.20 required tools preserve selected thinking', () => {
  afterEach(() => vi.restoreAllMocks())
  it.each([
    ['tokenplan','deepseek-v4-flash-0731'], ['tokenplan','qwen3.8-flash'],
    ['tokenplan','qwen3.8-max'], ['tokenplan','glm-5.2'], ['tokenplan','glm-5.3'],
    ['deepseek','deepseek-v4-flash'], ['qwen','qwen3.8-flash'],
  ])('keeps Thinking ON for %s/%s and logs unsupported forced choice', async (provider, model) => {
    const capability=getProviderModelCapability({provider,model})!
    expect(capability).toBeDefined()
    const profile=testResolvedProfile({provider,model:capability.model,protocol:capability.protocol,
      thinking_enabled:true,temperature:null},capability)
    const info=vi.spyOn(console,'info').mockImplementation(()=>{})
    vi.spyOn(aiCallTraceService,'record').mockResolvedValue('trace-row')
    let sent:ProviderRequest|undefined
    vi.spyOn(ProviderClientDispatcher.prototype,'call').mockImplementation(async input=>{sent=input.providerRequest;return finalResponse('offline response')})
    const ai=new AIService({apiKey:'test-key',tenantId:runtimeContext.tenant_id,provider:'openai',resolvedProvider:provider,
      model:capability.model,runtimeOptions:{resolvedProfile:profile,fallbackModel:null}})
    await ai.chatCompletionWithTools({messages:[{role:'user',content:'TEST artifact closing reply'}],runtimeContext,
      tools:[{name:'chat_message_create',description:'TEST reply',inputSchema:{type:'object',properties:{content:{type:'string'}}}}],
      requiredToolName:'chat_message_create'})
    expect(sent?.request.tool_choice).toBeUndefined()
    expect((sent?.request.tools as Array<{function:{name:string}}>).map(tool=>tool.function.name)).toEqual(['chat_message_create'])
    if(capability.thinkingParamLocation==='enable_thinking') expect(sent?.request.enable_thinking).toBe(true)
    else if(capability.thinkingParamLocation==='thinking') expect(sent?.request.thinking).toEqual({type:'enabled'})
    // GLM 5.3 is thinking-only: omission is its documented enabled mode, never an OFF parameter.
    else expect(sent?.request.enable_thinking).not.toBe(false)
    expect(profile.profile.thinking_enabled).toBe(true)
    expect(info).toHaveBeenCalledWith('[ai-tool-choice] forced choice omitted; thinking preserved',expect.objectContaining({required_tool:'chat_message_create'}))
  })
  it('retains both reasoning and required choice where the provider capability supports both', async () => {
    const profile=testResolvedProfile({provider:'openai',model:'test-supported-thinking',protocol:'openai_chat_completions',
      thinking_enabled:true,reasoning_enabled:true,reasoning_effort:'high'},
      {provider:'openai',model:'test-supported-thinking',protocol:'openai_chat_completions',supportsThinking:true,
        thinkingParamLocation:'enable_thinking',supportsReasoning:true,reasoningParamLocation:'reasoning_effort',
        supportsToolChoice:true,preservesNativeToolTranscript:true})
    vi.spyOn(aiCallTraceService,'record').mockResolvedValue('trace-row')
    let sent:ProviderRequest|undefined
    vi.spyOn(ProviderClientDispatcher.prototype,'call').mockImplementation(async input=>{sent=input.providerRequest;return finalResponse('done')})
    await service(null,profile).chatCompletionWithTools({messages:[{role:'user',content:'TEST contract'}],runtimeContext,tools,requiredToolName:'test_read'})
    expect(sent?.request).toMatchObject({enable_thinking:true,reasoning_effort:'high',tool_choice:'required'})
  })
  it('keeps a required singleton on the wire without rewriting the frozen conversation tool catalog', async () => {
    const capability=getProviderModelCapability({provider:'tokenplan',model:'deepseek-v4-flash-0731'})!
    const profile=testResolvedProfile({provider:'tokenplan',model:capability.model,protocol:capability.protocol,thinking_enabled:true},capability)
    const definitions=[...tools,{name:'chat_message_create',description:'TEST reply',inputSchema:{type:'object'}}]
    const toolsJson=JSON.stringify(definitions.map(tool=>({type:'function',function:{name:tool.name,description:tool.description,parameters:tool.inputSchema}})))
    const wire={messagesJson:[],toolsJson,freezeTools:vi.fn(async(value:string)=>value),persistPrefix:vi.fn(async()=>undefined)}
    vi.spyOn(aiCallTraceService,'record').mockResolvedValue('trace-row')
    let sent:ProviderRequest|undefined
    vi.spyOn(ProviderClientDispatcher.prototype,'call').mockImplementation(async input=>{sent=input.providerRequest;return finalResponse('done')})
    await service(null,profile).chatCompletionWithTools({messages:[{role:'user',content:'TEST closing'}],runtimeContext,
      tools:definitions,requiredToolName:'chat_message_create',chatWire:wire})
    expect((sent?.request.tools as Array<{function:{name:string}}>).map(tool=>tool.function.name)).toEqual(['chat_message_create'])
    expect(JSON.parse(sent!.chatWire!.toolsJson!).map((tool:{function:{name:string}})=>tool.function.name)).toEqual(['chat_message_create'])
    expect(wire.toolsJson).toBe(toolsJson)
    expect(wire.freezeTools).not.toHaveBeenCalled()
  })
})


describe('4.20 non-chat workload policy preserves the prior SDK wire mode',()=>{
  afterEach(()=>vi.restoreAllMocks())
  it.each([
    ['deepseek','deepseek-v4-flash','disabled','thinking'],
    ['qwen','qwen3.8-flash','disabled','enable_thinking'],
    ['tokenplan','deepseek-v4-flash-0731','provider_default',null],
  ] as const)('preserves %s non-chat thinking independently of the Chat choice',async(resolvedProvider,model,providerThinkingMode,key)=>{
    vi.spyOn(aiCallTraceService,'record').mockResolvedValue('trace-row')
    let sent:ProviderRequest|undefined
    vi.spyOn(ProviderClientDispatcher.prototype,'call').mockImplementation(async input=>{sent=input.providerRequest;return finalResponse('TEST backend result')})
    const ai=new AIService({apiKey:'test-key',tenantId:runtimeContext.tenant_id,actorUserId:runtimeContext.user_id,
      provider:'openai',resolvedProvider,model,providerThinkingMode})
    await ai.chatCompletionWithTools({messages:[{role:'user',content:'TEST workload'}],tools,requiredToolName:'test_read',
      runtimeContext:{...runtimeContext,runtime_key:'knowledge.generation'}})
    if(key==='thinking')expect(sent?.request.thinking).toEqual({type:'disabled'})
    else if(key==='enable_thinking')expect(sent?.request.enable_thinking).toBe(false)
    else {
      expect(sent?.request).not.toHaveProperty('thinking')
      expect(sent?.request).not.toHaveProperty('enable_thinking')
    }
  })
})
