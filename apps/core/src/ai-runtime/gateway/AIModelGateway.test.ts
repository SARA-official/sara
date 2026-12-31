import { describe, expect, it, vi } from 'vitest'
import { getProviderAdapter } from '../adapters'
import { testResolvedProfile } from '../testHelpers'
import { aiCallTraceService } from '../traces'
import { AIModelGateway } from './AIModelGateway'
import type { ProviderFailoverPlan } from './ProviderClientDispatcher'
import type { ProviderRequest } from './types'
import { withStepTimings } from '../../ai-employees/canonical/runtime/stepTimings'
import { buildChatModelSelection } from '../capabilities/modelRegistry'

vi.mock('../traces', () => ({
  aiCallTraceService: {
    record: vi.fn(async () => 'trace_row_1'),
    requestSummary: () => ({}),
  },
  aiToolCallTraceService: { recordMany: vi.fn(async () => undefined) },
}))

const deepseekProfile = () =>
  testResolvedProfile(
    { provider: 'deepseek', protocol: 'deepseek_chat_completions', model: 'deepseek-v4-flash' },
    { provider: 'deepseek', protocol: 'deepseek_chat_completions', model: 'deepseek-v4-flash' }
  )

const runtimeContext = {
  tenant_id: 'tenant_1',
  user_id: 'user_1',
  runtime_key: 'global.default',
  lane: 'background',
  trace_id: '00000000-0000-0000-0000-000000000020',
}

const finalAnswer = (content: string) => ({
  id: 'chatcmpl_1',
  choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }],
})

const generateInput = {
  runtime_key: 'global.default',
  runtime_context: runtimeContext,
  resolved_profile: deepseekProfile(),
  messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'summarize' }] }],
}

describe('canonical parsed response delivery', () => {
  it('keeps the approved credential selector for an OpenAI-compatible onboarding model', async () => {
    const nativeModel = 'qwen3:0.6b'
    const { selectionModel } = buildChatModelSelection({
      credentialId: '00000000-0000-4000-8000-000000000610',
      provider: 'openai',
      protocol: 'openai_chat_completions',
      nativeModel,
    })
    const resolvedProfile = testResolvedProfile(
      { provider: 'openai', protocol: 'openai_chat_completions', model: selectionModel },
      { provider: 'openai', protocol: 'openai_chat_completions', model: selectionModel, nativeModel }
    )
    const call = vi.fn(async (_input: { providerRequest: ProviderRequest }) => finalAnswer('Welcome'))
    const gateway = new AIModelGateway({ call } as never, undefined, async () => null)

    await gateway.generate({ ...generateInput, resolved_profile: resolvedProfile })

    expect(call.mock.calls[0]?.[0].providerRequest).toMatchObject({
      selection_model: selectionModel,
      request: { model: nativeModel },
    })
  })

  it.each([false, true])('delivers before accounting, records a successful trace, and preserves delivery failure=%s', async rejects => {
    const events: string[] = []
    const deliveryError = new Error('canonical commit refused')
    const raw = finalAnswer('unchanged answer')
    const call = vi.fn(async (input: any) => {
      await input.onResponseReady(raw)
      events.push('accounting')
      return raw
    })
    const ready = vi.fn(async (_result: unknown) => {
      events.push('visible')
      if (rejects) throw deliveryError
    })
    const trace = vi.mocked(aiCallTraceService.record)
    trace.mockClear()
    const gateway = new AIModelGateway({ call } as never, undefined, async () => null)
    const pending = gateway.generate({ ...generateInput, on_response_ready: ready })
    if (rejects) await expect(pending).rejects.toBe(deliveryError)
    else expect(await pending).toEqual(ready.mock.calls[0][0])
    expect(events).toEqual(['visible', 'accounting'])
    expect(trace).toHaveBeenCalledOnce()
    expect(trace.mock.calls[0][0]).toMatchObject({ status: 'success' })
    expect(call).toHaveBeenCalledOnce()
  })
})

describe('generate streaming plumbing', () => {
  it.each([false, true])('requests the existing transport stream only with its consumer=%s', async enabled => {
    const consume = vi.fn(async () => false)
    const call = vi.fn(async (request: any) => {
      if (enabled) {
        await request.onStreamDelta({ type: 'start', attemptId: 'attempt' })
        await request.onStreamDelta({ type: 'content', text: 'answer' })
      }
      return finalAnswer('answer')
    })
    const gateway = new AIModelGateway({ call } as never, undefined, async () => null)
    await gateway.generate({ ...generateInput, stream: true, ...(enabled ? { on_stream_delta: consume } : {}) })
    expect(call).toHaveBeenCalledOnce()
    expect(call.mock.calls[0]![0].providerRequest.request.stream === true).toBe(enabled)
    if (enabled) expect(consume).toHaveBeenCalledTimes(2)
    else expect(consume).not.toHaveBeenCalled()
  })
})

describe('AIModelGateway failover', () => {
  it('keeps the original catalog selection for retry after a wire-model 401 and Qwen fallback', async () => {
    const selected = buildChatModelSelection({ credentialId: 'test-81d-deepseek', provider: 'deepseek',
      protocol: 'deepseek_chat_completions', nativeModel: 'deepseek-flash' }).selectionModel
    const primary = testResolvedProfile({ model: selected }, { model: 'deepseek-flash', nativeModel: 'deepseek-flash' })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const gateway = new AIModelGateway({ call: async (input: { failover?: ProviderFailoverPlan }) => {
        await input.failover!.buildRequest()
        await input.failover!.onFailover!({ primaryModel: 'deepseek-flash', fallbackModel: 'qwen3.8-max',
          reason: 'PROVIDER_HTTP_ERROR', httpStatus: 401, primaryErrorMessage: 'invalid key' })
        return finalAnswer('fallback answered')
      } } as never, undefined, async () => 'qwen3.8-max')
      const result = await gateway.generate({ ...generateInput, resolved_profile: primary })
      expect(result.servedRuntime?.failedOverFrom).toEqual({ model: 'DeepSeek Flash', model_id: selected,
        provider: 'deepseek', reason: 'PROVIDER_HTTP_ERROR', http_status: 401 })
      expect(result.servedRuntime?.provider).toBe('qwen')
    } finally { warn.mockRestore() }
  })
  it('marks MAIN entry before delegating its existing tool loop without labeling its lifecycle pre-provider', async () => {
    const values: Record<string, number> = {}
    const gateway = new AIModelGateway({ call: vi.fn(async () => {
      expect(values['turn.gateway.main.entry_offset_ms']).toBeGreaterThanOrEqual(0)
      expect(values).not.toHaveProperty('turn.gateway.main.preprovider_ms')
      return finalAnswer('MAIN answer')
    }) } as never, undefined, async () => null)
    const result = await withStepTimings(values, () => gateway.runToolLoop({ ...generateInput,
      runtime_key: 'canonical_agent.chat', tools: [], max_tool_rounds: 1 }))
    expect(result.final_text).toBe('MAIN answer')
  })

  it('records utility setup separately from dispatcher and post-provider trace persistence', async () => {
    const values: Record<string, number> = {}
    const gateway = new AIModelGateway({ call: vi.fn(async () => {
      expect(values['turn.gateway.utility.entry_offset_ms']).toBeGreaterThanOrEqual(0)
      expect(values['turn.gateway.utility.protocol_ready_offset_ms']).toBeGreaterThanOrEqual(
        values['turn.gateway.utility.entry_offset_ms'])
      expect(values['turn.gateway.utility.fallback_resolve_ms']).toBeGreaterThanOrEqual(0)
      expect(values).not.toHaveProperty('turn.gateway.utility.dispatch_total_ms')
      expect(values).not.toHaveProperty('turn.gateway.utility.trace_record_ms')
      return finalAnswer('unchanged answer')
    }) } as never, undefined, async () => null)
    const result = await withStepTimings(values, () => gateway.generate({ ...generateInput,
      workload: 'chat.utility', runtime_key: undefined }))
    expect(result.final_text).toBe('unchanged answer')
    expect(values['turn.gateway.utility.dispatch_total_ms']).toBeGreaterThanOrEqual(0)
    expect(values['turn.gateway.utility.trace_record_ms']).toBeGreaterThanOrEqual(0)
    // A supplied profile has no resolver await; absence does not invent measured work.
    expect(values).not.toHaveProperty('turn.gateway.utility.profile_resolve_ms')
  })

  it.each([
    { provider: 'deepseek', model: 'deepseek-v4-flash', toolMode: 'auto', supportsToolChoice: true, choice: 'auto' },
    { provider: 'deepseek', model: 'deepseek-v4-flash', toolMode: 'required', supportsToolChoice: true, choice: 'required' },
    { provider: 'deepseek', model: 'deepseek-v4-flash', toolMode: 'provider_default', supportsToolChoice: true, choice: undefined },
    { provider: 'deepseek', model: 'deepseek-v4-flash', toolMode: 'auto', supportsToolChoice: false, choice: undefined },
    { provider: 'qwen', model: 'qwen3.8-flash', toolMode: 'required', supportsToolChoice: true,
      choice: { type: 'function', function: { name: 'read' } } },
  ] as const)('keeps frozen Chat wire and MAIN native choice ($provider/$toolMode/$supportsToolChoice) in a one-shot utility', async ({ provider, model, toolMode, supportsToolChoice, choice }) => {
    let sentRequest: ProviderRequest | undefined
    const dispatcher = { async call(input: { providerRequest: ProviderRequest }) {
      sentRequest = input.providerRequest
      return finalAnswer('{"kind":"social","text":"Thanks!","research_requested":false,"comparison_requested":false}')
    } }
    const tools = [{ type: 'function', function: { name: 'read', description: 'read', parameters: { type: 'object' } } }]
    const profile = testResolvedProfile({ provider, model,
      protocol: provider === 'qwen' ? 'openai_chat_completions' : 'deepseek_chat_completions',
      tool_mode: toolMode, max_tokens: 600 }, {
      provider, model, protocol: provider === 'qwen' ? 'openai_chat_completions' : 'deepseek_chat_completions',
      supportsToolChoice,
    })
    const canonicalTools = [{ name: 'read', description: 'read', input_schema: { type: 'object' },
      runtime_scope: 'canonical_agent', risk_level: 'read' as const, requires_policy_check: true, allowed_in_lanes: ['chat'] }]
    const adapter = getProviderAdapter({ provider: profile.capability.provider, protocol: profile.capability.protocol })
    const utilityInput = { ...generateInput, resolved_profile: profile, tools: canonicalTools,
      response_format: { type: 'json_object' }, fallback_model: null }
    const wire = { toolsJson: JSON.stringify(tools), messagesJson: [],
      model, protocol: profile.capability.protocol,
      freezeTools: vi.fn(), persistPrefix: vi.fn() }
    const gateway = new AIModelGateway(dispatcher as never, undefined, async () => null)
    // The only inherited parameter must be tool_choice; all remaining utility bytes stay put.
    const baseline = adapter.buildInitialRequest({ profile, messages: utilityInput.messages,
      tools: canonicalTools, tool_mode: 'none', response_format: utilityInput.response_format,
      runtime_context: runtimeContext }).request
    const result = await gateway.generate({ ...utilityInput, chatWire: wire })
    expect(sentRequest?.chatWire).toBe(wire)
    expect(sentRequest?.request.tools).toEqual(tools)
    expect(sentRequest?.request.model).toBe(wire.model)
    expect(sentRequest?.protocol).toBe(wire.protocol)
    expect(sentRequest?.request.tool_choice).toEqual(choice)
    expect(Object.hasOwn(sentRequest!.request, 'tool_choice')).toBe(choice !== undefined)
    expect(sentRequest!.request).toEqual({ ...baseline, tools,
      ...(choice === undefined ? {} : { tool_choice: choice }) })
    expect(sentRequest!.request.max_tokens).toBe(600)
    expect(sentRequest!.request).not.toHaveProperty('parallel_tool_calls')
    expect(sentRequest?.request.response_format).toEqual({ type: 'json_object' })
    expect(JSON.parse(result.final_text).text).toBe('Thanks!')
    wire.messagesJson.push({ segments: ['{"role":"user","content":"frozen"}'], images: [] } as never)
    const wrongProfile = { ...profile, profile: { ...profile.profile }, capability: { ...profile.capability } }
    wrongProfile.profile.model = 'another-model'
    wrongProfile.capability.model = 'another-model'
    await expect(gateway.generate({ ...generateInput, resolved_profile: wrongProfile,
      chatWire: wire, fallback_model: null })).rejects.toThrow('CHAT_UTILITY_FROZEN_BINDING_CHANGED')
    await gateway.generate(utilityInput)
    expect(sentRequest?.request.tool_choice).toBeUndefined()
    expect(sentRequest?.request).not.toHaveProperty('tools')
  })

  it('projects cross-turn state against the selected primary binding before the request', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let sentRequest: ProviderRequest | undefined
    try {
      const dispatcher = {
        async call(input: { providerRequest: ProviderRequest }) {
          sentRequest = input.providerRequest
          return finalAnswer('primary answered')
        },
      }
      const gateway = new AIModelGateway(dispatcher as never, undefined, async () => null)

      await gateway.generate({
        ...generateInput,
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'inspect' }] },
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'calling the tool' }],
            tool_calls: [
              {
                id: 'local_call_1',
                provider_call_id: 'provider_call_1',
                name: 'test_read',
                arguments_json: { id: '1' },
              },
            ],
            protocol_state: {
              provider: 'openai',
              protocol: 'openai_chat_completions',
              // Deliberately shaped so DeepSeek's serializer would send the sentinel if the
              // request-boundary projection were bypassed despite the OpenAI source identity.
              deepseek_reasoning_content: 'never log or send this',
            },
          },
          {
            role: 'tool',
            tool_call_id: 'provider_call_1',
            tool_name: 'test_read',
            content: 'visible tool result',
          },
          { role: 'user', content: [{ type: 'text', text: 'continue' }] },
        ],
      })

      const sentMessages = sentRequest?.request.messages as Array<Record<string, unknown>>
      expect(sentMessages.map((message) => message.role)).toEqual([
        'user',
        'assistant',
        'tool',
        'user',
      ])
      expect(sentMessages[1]).toMatchObject({
        role: 'assistant',
        content: 'calling the tool',
        tool_calls: [
          {
            id: 'provider_call_1',
            function: { name: 'test_read', arguments: '{"id":"1"}' },
          },
        ],
      })
      expect(sentMessages[2]).toMatchObject({
        role: 'tool',
        tool_call_id: 'provider_call_1',
        content: 'visible tool result',
      })
      expect(JSON.stringify(sentMessages)).not.toContain('never log or send this')

      const protocolWarnings = warn.mock.calls.filter(
        ([message]) =>
          message === '[ai-protocol-state] incompatible provider protocol state dropped'
      )
      expect(protocolWarnings).toHaveLength(1)
      expect(protocolWarnings[0]?.[1]).toEqual({
        code: 'INCOMPATIBLE_PROVIDER_PROTOCOL_STATE_DROPPED',
        source: [{ provider: 'openai', protocol: 'openai_chat_completions', count: 1 }],
        target: { provider: 'deepseek', protocol: 'deepseek_chat_completions' },
        count: 1,
      })
      expect(JSON.stringify(protocolWarnings)).not.toContain('never log or send this')
    } finally {
      warn.mockRestore()
    }
  })

  it('gives every gateway workload the workspace auxiliary fallback without the caller asking', async () => {
    const plans: Array<ProviderFailoverPlan | undefined> = []
    const dispatcher = {
      async call(input: { failover?: ProviderFailoverPlan }) {
        plans.push(input.failover)
        return finalAnswer('primary answered')
      },
    }
    const gateway = new AIModelGateway(dispatcher as never, undefined, async () => 'qwen3.8-max')

    const result = await gateway.generate(generateInput)

    expect(plans[0]?.fallbackModel).toBe('qwen3.8-max')
    expect(result.model).toBe('deepseek-v4-flash')
  })

  it('lets an explicit caller fallback win over the workspace setting', async () => {
    const plans: Array<ProviderFailoverPlan | undefined> = []
    const dispatcher = {
      async call(input: { failover?: ProviderFailoverPlan }) {
        plans.push(input.failover)
        return finalAnswer('primary answered')
      },
    }
    const gateway = new AIModelGateway(dispatcher as never, undefined, async () => 'qwen3.8-max')

    await gateway.generate({ ...generateInput, fallback_model: 'deepseek-v4-pro' })

    expect(plans[0]?.fallbackModel).toBe('deepseek-v4-pro')
  })

  it.each([
    { reason: 'PROVIDER_HTTP_ERROR', httpStatus: 401 },
    { reason: 'PROVIDER_HTTP_ERROR', httpStatus: 402 },
    { reason: 'PROVIDER_HTTP_ERROR', httpStatus: 503 },
    { reason: 'PROVIDER_STREAM_INTERRUPTED', httpStatus: null },
    { reason: 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING', httpStatus: null },
  ])('retains the failover reason/status and primary model ID: $reason/$httpStatus', async ({ reason, httpStatus }) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const dispatcher = {
        async call(input: { failover?: ProviderFailoverPlan }) {
          await input.failover?.buildRequest()
          await input.failover?.onFailover?.({ primaryModel: 'deepseek-v4-flash',
            fallbackModel: 'qwen3.8-max', reason, httpStatus, primaryErrorMessage: reason })
          return finalAnswer('fallback answered')
        },
      }
      const gateway = new AIModelGateway(dispatcher as never, undefined, async () => 'qwen3.8-max')
      const result = await gateway.generate(generateInput)
      expect(result.servedRuntime?.failedOverFrom).toEqual({
        model: 'DeepSeek V4 Flash', model_id: 'deepseek-v4-flash', provider: 'deepseek', reason, http_status: httpStatus,
      })
    } finally { warn.mockRestore() }
  })

  it('records and returns the model that answered after a failover', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(aiCallTraceService.record).mockClear()
    try {
      const dispatcher = {
        async call(input: { failover?: ProviderFailoverPlan }) {
          await input.failover?.buildRequest()
          await input.failover?.onFailover?.({
            primaryModel: 'deepseek-v4-flash',
            fallbackModel: 'qwen3.8-max',
            reason: 'PROVIDER_TIMEOUT', httpStatus: null,
            primaryErrorMessage: 'PROVIDER_TIMEOUT nothing came back',
          })
          return finalAnswer('fallback answered')
        },
      }
      const gateway = new AIModelGateway(dispatcher as never, undefined, async () => 'qwen3.8-max')

      const result = await gateway.generate(generateInput)

      expect(result.final_text).toBe('fallback answered')
      // The attempt row is the durable record; this is the caller-visible half of the same
      // honesty. Reporting deepseek here would be exactly the silent swap that is ruled out.
      expect(result.model).toBe('qwen3.8-max')
      expect(result.provider).toBe('qwen')
      expect(result.warnings.join(' ')).toContain('fallback model "qwen3.8-max"')
      expect(vi.mocked(aiCallTraceService.record).mock.calls[0]?.[0]).toMatchObject({
        provider: 'qwen',
        model: 'qwen3.8-max',
      })
      // One structured operator line, because a background workload has no chat surface.
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })

  it('reprojects matching primary state for the actual fallback provider exactly once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let primaryRequest: ProviderRequest | undefined
    let fallbackRequest: ProviderRequest | undefined
    try {
      const dispatcher = {
        async call(input: { providerRequest: ProviderRequest; failover?: ProviderFailoverPlan }) {
          primaryRequest = input.providerRequest
          fallbackRequest = await input.failover?.buildRequest()
          await input.failover?.onFailover?.({
            primaryModel: 'deepseek-v4-flash',
            fallbackModel: 'qwen3.8-max',
            reason: 'PROVIDER_TIMEOUT', httpStatus: null,
            primaryErrorMessage: 'PROVIDER_TIMEOUT nothing came back',
          })
          return finalAnswer('fallback answered')
        },
      }
      const gateway = new AIModelGateway(dispatcher as never, undefined, async () => 'qwen3.8-max')
      const onSerializedRequest = vi.fn(async () => undefined)

      await gateway.generate({
        ...generateInput,
        onSerializedRequest,
        messages: [
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'visible prior answer' }],
            protocol_state: {
              provider: 'deepseek',
              protocol: 'deepseek_chat_completions',
              deepseek_reasoning_content: 'opaque deepseek reasoning',
            },
          },
          { role: 'user', content: [{ type: 'text', text: 'continue' }] },
        ],
      })

      const primaryMessages = primaryRequest?.request.messages as Array<Record<string, unknown>>
      const fallbackMessages = fallbackRequest?.request.messages as Array<Record<string, unknown>>
      expect(primaryRequest?.onSerializedRequest).toBe(onSerializedRequest)
      expect(fallbackRequest?.onSerializedRequest).toBe(onSerializedRequest)
      expect(primaryMessages[0]).toMatchObject({
        role: 'assistant',
        content: 'visible prior answer',
        reasoning_content: 'opaque deepseek reasoning',
      })
      expect(fallbackMessages[0]).toEqual({
        role: 'assistant',
        content: 'visible prior answer',
      })
      expect(fallbackMessages[1]).toEqual({ role: 'user', content: 'continue' })

      const protocolWarnings = warn.mock.calls.filter(
        ([message]) =>
          message === '[ai-protocol-state] incompatible provider protocol state dropped'
      )
      expect(protocolWarnings).toHaveLength(1)
      expect(protocolWarnings[0]?.[1]).toEqual({
        code: 'INCOMPATIBLE_PROVIDER_PROTOCOL_STATE_DROPPED',
        source: [{ provider: 'deepseek', protocol: 'deepseek_chat_completions', count: 1 }],
        target: { provider: 'qwen', protocol: 'openai_chat_completions' },
        count: 1,
      })
      expect(JSON.stringify(protocolWarnings)).not.toContain('opaque deepseek reasoning')
    } finally {
      warn.mockRestore()
    }
  })

  it('carries no plan when the workspace configured no auxiliary fallback', async () => {
    const plans: Array<ProviderFailoverPlan | undefined> = []
    const dispatcher = {
      async call(input: { failover?: ProviderFailoverPlan }) {
        plans.push(input.failover)
        return finalAnswer('answer')
      },
    }
    const gateway = new AIModelGateway(dispatcher as never, undefined, async () => null)

    await gateway.generate(generateInput)

    expect(plans).toEqual([undefined])
  })
})

describe('AIModelGateway native intent scope and protocol', () => {
  it('dispatches mail index judgments only through their own native typesafe workload',async()=>{
    const resolved=testResolvedProfile({provider:'typesafe',protocol:'typesafe_systemone',model:'jev-latest'},
      {provider:'typesafe',protocol:'typesafe_systemone',model:'jev-latest'})
    const call=vi.fn(async(_input:{providerRequest:ProviderRequest})=>({model:'jev-1.14.0',answers:{mail_0:{type:'choice',choice:'signal',confidence:0.9}}}))
    const result=await new AIModelGateway({call} as never).evaluateNativeIntent({workload:'email.index_classification',resolved_profile:resolved,
      runtime_context:{...runtimeContext,runtime_key:'email.index_classification'},state:{mails:[]},
      questions:{mail_0:{type:'choice',instructions:'Classify this mail',criteria:{signal:'Signal',noise:'Noise'}}}})
    expect(result).toMatchObject({status:'completed',provider:'typesafe',model:'jev-1.14.0'})
    expect(call).toHaveBeenCalledWith(expect.objectContaining({runtime_context:expect.objectContaining({runtime_key:'email.index_classification'}),
      providerRequest:expect.objectContaining({provider:'typesafe',protocol:'typesafe_systemone'})}))
    expect(call.mock.calls[0][0]).not.toHaveProperty('failover')
  })
  it('uses the dedicated Heute native key and editable profile instructions without chat fallback',async()=>{
    const resolved=testResolvedProfile({provider:'typesafe',protocol:'typesafe_systemone',model:'jev-latest',runtime_flags:{judgment_instructions:{related:'Configured relationship judgment'}}},{provider:'typesafe',protocol:'typesafe_systemone',model:'jev-latest'})
    const call=vi.fn(async(_input:{providerRequest:ProviderRequest})=>({model:'jev-latest',answers:{related:{type:'noul',noul:0.91}}}))
    const result=await new AIModelGateway({call} as never).evaluateNativeIntent({workload:'lagebild.hint_judgment',resolved_profile:resolved,
      runtime_context:{...runtimeContext,runtime_key:'lagebild.hint_judgment',metadata:{job_id:'stored-judgment-job'}},
      state:{subject:'Appointment question'},questions:{related:{type:'noul',instructions:'Default'}}})
    expect(result.status).toBe('completed')
    expect(call).toHaveBeenCalledWith(expect.objectContaining({runtime_context:expect.objectContaining({runtime_key:'lagebild.hint_judgment',metadata:expect.objectContaining({job_id:'stored-judgment-job',workload:'lagebild.hint_judgment'})}),providerRequest:expect.objectContaining({request:expect.objectContaining({questions:{related:{type:'noul',instructions:'Configured relationship judgment'}}})})}))
    expect(call.mock.calls[0][0]).not.toHaveProperty('failover')
    await expect(new AIModelGateway({call} as never).evaluateNativeIntent({workload:'lagebild.hint_judgment',runtime_context:{...runtimeContext,runtime_key:'canonical_agent.chat'},state:{},questions:{related:{type:'noul',instructions:'Default'}}})).rejects.toMatchObject({code:'AI_WORKLOAD_RUNTIME_KEY_MISMATCH'})
  })
  it('retains trusted session/source matching and never uses judgment content as binding authority', async () => {
    const { runtimeProfileResolver } = await import('../profiles')
    const resolved = testResolvedProfile({ provider: 'typesafe', protocol: 'typesafe_systemone', model: 'jev-latest' }, { provider: 'typesafe', protocol: 'typesafe_systemone', model: 'jev-latest' })
    const resolution = vi.spyOn(runtimeProfileResolver, 'resolveOptional').mockResolvedValue(resolved)
    const notifier = await import('../../services/ProviderKeyIssueNotifier')
    const notice = vi.spyOn(notifier, 'notifyMissingJudgmentModel').mockRejectedValue(new Error('no notice'))
    const call = vi.fn(async (_input: { providerRequest: ProviderRequest }) => ({ model: 'jev-1.13.0', answers: { target: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 25, output_tokens: 7 } }))
    try {
      const result = await new AIModelGateway({ call } as never).evaluateNativeIntent({ state: { session_id: 'untrusted-content', source_entity_id: 'not-authority' }, questions: { target: { type: 'noul', instructions: 'Same target?' } }, runtime_context: { ...runtimeContext, runtime_key: 'canonical_agent.tool_intent_normalizer', metadata: { session_id: 'actual-session', source_entity_type: 'chat_thread', source_entity_id: 'actual-thread' } } })
      expect(resolution).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'actual-session', state: { source_entity_type: 'chat_thread', source_entity_id: 'actual-thread' } }))
      expect(result).toMatchObject({ status: 'completed', model: 'jev-1.13.0', usage: { input_tokens: 25, output_tokens: 7 } })
      expect(result).not.toHaveProperty('final_text')
      expect(call.mock.calls[0][0]).not.toHaveProperty('failover')
      resolution.mockResolvedValueOnce({ profile: null, source: 'no_binding', binding_id: null, warnings: [], resolution_trace: [] })
      expect(await new AIModelGateway({ call } as never).evaluateNativeIntent({ state: 'state', questions: { target: { type: 'noul', instructions: 'Same target?' } }, runtime_context: { ...runtimeContext, runtime_key: 'canonical_agent.tool_intent_normalizer' } })).toMatchObject({ status: 'unavailable', reason: 'disabled' })
      expect(call).toHaveBeenCalledTimes(1)
      // A gap is reported, and a failed report changes nothing for the caller. A chosen OFF is not a gap.
      expect(notice).toHaveBeenCalledWith(expect.objectContaining({ tenantId: runtimeContext.tenant_id, entryId: 'chat.tool_intent_normalizer' }))
      resolution.mockResolvedValueOnce({ profile: null, source: 'runtime_profile_binding', binding_id: 'off', warnings: [], resolution_trace: [] })
      await new AIModelGateway({ call } as never).evaluateNativeIntent({ state: 'state', questions: { target: { type: 'noul', instructions: 'Same target?' } }, runtime_context: { ...runtimeContext, runtime_key: 'canonical_agent.tool_intent_normalizer' } })
      expect(notice).toHaveBeenCalledTimes(1)
    } finally { resolution.mockRestore(); notice.mockRestore() }
  })
})


describe('native Jev decision delivery before accounting tail', () => {
  it('does not dispatch after an aborted native profile lookup eventually completes', async () => {
    const { runtimeProfileResolver } = await import('../profiles')
    const abort = new AbortController()
    const resolved = testResolvedProfile({provider:'typesafe',protocol:'typesafe_systemone',model:'jev-latest'}, {provider:'typesafe',protocol:'typesafe_systemone',model:'jev-latest'})
    let finishProfile!: (profile: typeof resolved) => void
    const resolution = vi.spyOn(runtimeProfileResolver, 'resolveOptional').mockImplementationOnce(() =>
      new Promise<typeof resolved>(resolve => { finishProfile = resolve }))
    const call = vi.fn()
    const cancellation = new Error('routing deadline')
    try {
      const pending = new AIModelGateway({call} as never).evaluateNativeIntent({
        runtime_context: {...runtimeContext, runtime_key: 'canonical_agent.tool_intent_normalizer'},
        state: {}, questions: {target: {type: 'noul', instructions: 'Compare'}}, signal: abort.signal,
      })
      abort.abort(cancellation)
      finishProfile(resolved)
      await expect(pending).rejects.toBe(cancellation)
      expect(call).not.toHaveBeenCalled()
    } finally { resolution.mockRestore() }
  })

  it('forwards the native caller cancellation and refuses a late native judgment callback', async () => {
    const abort = new AbortController()
    const resolved = testResolvedProfile({provider:'typesafe',protocol:'typesafe_systemone',model:'jev-latest'}, {provider:'typesafe',protocol:'typesafe_systemone',model:'jev-latest'})
    const cancellation = Object.assign(new Error('native routing deadline'), { name: 'ProviderCancelledError' })
    const raw = { model: 'jev-latest', answers: { target: { type: 'noul', noul: 0.91 } } }
    const ready = vi.fn(async () => {})
    const call = vi.fn(async (input: any) => {
      expect(input.signal).toBe(abort.signal)
      abort.abort(cancellation)
      await input.onResponseReady(raw)
      return raw
    })
    await expect(new AIModelGateway({call} as never).evaluateNativeIntent({ resolved_profile: resolved,
      runtime_context: {...runtimeContext, runtime_key: 'canonical_agent.tool_intent_normalizer'},
      state: {}, questions: {target: {type: 'noul', instructions: 'Compare'}}, signal: abort.signal,
      on_judgment_ready: ready,
    })).rejects.toBe(cancellation)
    expect(ready).not.toHaveBeenCalled()
  })

  it('delivers the validated native judgment once before settlement while still awaiting cleanup', async () => {
    const events: string[] = []
    const check = vi.fn(async () => { events.push('checked') })
    const transportStarted = vi.fn()
    const resolved = testResolvedProfile({provider:'typesafe',protocol:'typesafe_systemone',model:'jev-latest'}, {provider:'typesafe',protocol:'typesafe_systemone',model:'jev-latest'})
    const raw = {model:'jev-latest',answers:{target:{type:'noul',noul:0.91}}}
    const call = vi.fn(async (input: any) => {
      expect(input.onTransportStarted).toBe(transportStarted)
      expect(input.beforeSend).toBe(check)
      await input.beforeSend()
      input.onTransportStarted()
      await input.onResponseReady(raw)
      events.push('settle')
      return raw
    })
    const ready = vi.fn(async result => { expect(result.answers.target.noul).toBe(0.91); events.push('decision') })
    const result = await new AIModelGateway({call} as never).evaluateNativeIntent({resolved_profile:resolved,
      runtime_context:{...runtimeContext,runtime_key:'canonical_agent.tool_intent_normalizer'},
      state:{},questions:{target:{type:'noul',instructions:'Compare'}},on_judgment_ready:ready,before_send:check,on_transport_started:transportStarted})
    expect(result.status).toBe('completed')
    expect(ready).toHaveBeenCalledOnce()
    expect(transportStarted).toHaveBeenCalledOnce()
    expect(events).toEqual(['checked','decision','settle'])
  })
})


it('10.72 persists one compose group and purpose on the canonical trace without arbitrary runtime metadata', async () => {
  const group = '00000000-0000-4000-8000-000000000072'
  const trace = vi.mocked(aiCallTraceService.record)
  trace.mockClear()
  vi.spyOn(aiCallTraceService, 'requestSummary').mockImplementationOnce(request => request.sanitized_request_summary)
  const call = vi.fn(async () => finalAnswer('mail'))
  const gateway = new AIModelGateway({ call } as never, undefined, async () => null)
  await gateway.generate({ ...generateInput, runtime_key: 'mail.compose', runtime_context: {
    ...runtimeContext, runtime_key: 'mail.compose', trace_id: group,
    metadata: { call_purpose: 'writing', compose_trace_id: group, prompt_id: 'mail.compose.2026-11-03.v1-options', private_text: 'keep this private' },
  } })
  expect(call).toHaveBeenCalledOnce()
  expect(trace).toHaveBeenCalledOnce()
  expect(trace.mock.calls[0][0].request_summary).toMatchObject({ call_purpose: 'writing', compose_trace_id: group,
    prompt_id: 'mail.compose.2026-11-03.v1-options' })
  expect(JSON.stringify(trace.mock.calls[0][0])).not.toContain('keep this private')
})

describe('runtime thinking adjustment trace', () => {
  it('records the execution adjustment in the run trace and result', async () => {
    const profile = deepseekProfile()
    const warning = { code: 'THINKING_LEVEL_ADJUSTED', field: 'reasoning_effort',
      message: 'Stored thinking effort "medium" is unavailable; this run uses "low". The stored choice is unchanged.' }
    profile.warnings = [warning]
    const trace = vi.mocked(aiCallTraceService.record)
    trace.mockClear()
    const gateway = new AIModelGateway({ call: vi.fn(async () => finalAnswer('answer')) } as never,
      undefined, async () => null)
    const result = await gateway.generate({ ...generateInput, resolved_profile: profile })
    expect(result.warnings).toContain(warning.message)
    expect(trace).toHaveBeenCalledWith(expect.objectContaining({
      request_summary: expect.objectContaining({ thinking_adjustments: [warning] }),
    }))
  })
})


describe('explicit native Jev outage replacement', () => {
  const primary = () => testResolvedProfile(
    {provider:'typesafe',protocol:'typesafe_systemone',model:'jev-1.13.0'},
    {provider:'typesafe',protocol:'typesafe_systemone',model:'jev-1.13.0'})
  const questions = {target:{type:'noul' as const,instructions:'Assess exactly this target'}}
  const state = {source:'untrusted evidence'}
  const context = {...runtimeContext,runtime_key:'canonical_agent.tool_intent_normalizer'}
  it.each([null,'jev-1.13.0','deepseek-v4-flash','unknown-model'])('does not plan a replacement for %s',async model=>{
    const call=vi.fn(async(input:any)=>{
      expect(input).not.toHaveProperty('failover')
      return {model:'jev-1.13.0',answers:{target:{type:'noul',noul:0.8}}}
    })
    const result=await new AIModelGateway({call} as never,undefined,async()=>null,async()=>model)
      .evaluateNativeIntent({resolved_profile:primary(),runtime_context:context,state,questions})
    expect(result).not.toHaveProperty('replacement')
  })
  it('keeps native state/questions exact and labels the callback and recorded result',async()=>{
    const ready=vi.fn(async()=>{})
    const call=vi.fn(async(input:any)=>{
      const alternate=await input.failover.buildRequest()
      expect(alternate).toMatchObject({provider:'typesafe',protocol:'typesafe_systemone',request:{model:'jev-1.14.0',state,questions}})
      await input.failover.onFailover({primaryModel:'jev-1.13.0',fallbackModel:'jev-1.14.0',reason:'PROVIDER_HTTP_ERROR',httpStatus:503,primaryErrorMessage:'never stored'})
      const raw={model:'jev-1.14.0',answers:{target:{type:'noul',noul:0.8}}}
      await input.onResponseReady(raw)
      return raw
    })
    const result=await new AIModelGateway({call} as never,undefined,async()=>null,async()=> 'jev-1.14.0')
      .evaluateNativeIntent({resolved_profile:primary(),runtime_context:context,state,questions,on_judgment_ready:ready})
    expect(result).toMatchObject({model:'jev-1.14.0',replacement:{primary_model:'jev-1.13.0',selected_model:'jev-1.14.0',reason:'PROVIDER_HTTP_ERROR',http_status:503}})
    expect(ready).toHaveBeenCalledWith(expect.objectContaining({replacement:result.status==='completed'?result.replacement:undefined}))
    expect(aiCallTraceService.record).toHaveBeenLastCalledWith(expect.objectContaining({model:'jev-1.14.0',response_summary:expect.objectContaining({replacement:expect.objectContaining({selected_model:'jev-1.14.0'})})}))
    expect(JSON.stringify(result)).not.toContain('never stored')
  })
})


describe('SDK compatibility', () => {
  it('keeps SDK primary admission native and preserves full payload, fallback caps and raw SDK usage', async () => {
    const selection = buildChatModelSelection({ credentialId: 'deepseek-credential', provider: 'deepseek',
      protocol: 'deepseek_chat_completions', nativeModel: 'deepseek-flash' }).selectionModel
    const raw = { id: 'sdk-response', choices: [{ finish_reason: 'length', message: { content: '{}' } }],
      usage: { prompt_tokens: 23, completion_tokens: 7, prompt_cache_hit_tokens: 12 } }
    const request = { model: 'qwen3.8-plus', max_tokens: 1777, temperature: 0.23,
      response_format: { type: 'json_object' }, messages: [{ role: 'system', content: 'complete source' },
        { role: 'user', content: 'all source text' }], enable_thinking: false }
    const call = vi.fn(async (input: any) => {
      expect(input.providerRequest.request).toBe(request)
      expect(input.providerRequest.selection_model).toBeUndefined()
      const fallback = await input.failover.buildRequest()
      expect(fallback.provider).toBe('deepseek')
      expect(fallback.request).toMatchObject({ model: 'deepseek-flash', max_tokens: 1777,
        temperature: 0.23, response_format: request.response_format, messages: request.messages })
      expect(fallback.request.enable_thinking).toBeUndefined()
      expect(input.runtime_context.metadata).toMatchObject({ workload: 'knowledge.generation',
        logical_request_id: 'logical-sdk-request' })
      return raw
    })
    const gateway = new AIModelGateway({ call } as never, undefined, async () => selection)
    expect(await gateway.generateSdkCompletion({ request, provider: 'qwen', protocol: 'openai_chat_completions',
      credentialId: 'primary-credential', runtimeContext: { ...runtimeContext,
        metadata: { workload: 'knowledge.generation', logical_request_id: 'logical-sdk-request' } } })).toBe(raw)
    expect(call).toHaveBeenCalledOnce()
  })

  it('delegates SDK generation before transport accounting and retains cancellation', async () => {
    const { createProtectedProviderFetch } = await import('../../services/TenantProviderTransport')
    const raw = { choices: [], usage: { prompt_cache_hit_tokens: 12 } }
    const bridge = vi.spyOn(AIModelGateway.prototype, 'generateSdkCompletion').mockResolvedValue(raw)
    const { ProviderAttemptAccounting } = await import('../usage/ProviderAttemptAccounting')
    const execute = vi.spyOn(ProviderAttemptAccounting.prototype, 'execute').mockRejectedValue(new Error('must not double-account'))
    const fetchProvider = vi.fn(async () => { throw new Error('must use dispatcher') })
    const controller = new AbortController()
    try {
      const request = { model: 'qwen3.8-plus', max_tokens: 44,
        messages: [{ role: 'user', content: 'whole prompt' }] }
      const fetch = createProtectedProviderFetch({ tenantId: 'tenant_1', timeoutMs: 15000,
        accounting: { actorUserId: 'user_1', credentialId: 'credential_1', provider: 'qwen',
          workload: 'knowledge.generation', logicalRequestId: 'logical-sdk-request' },
        policyResolver: { resolveForTenant: vi.fn(async () => null) }, fetchProvider })
      const response = await fetch('https://example.test/v1/chat/completions', {
        method: 'POST', body: JSON.stringify(request), signal: controller.signal })
      expect(await response.json()).toEqual(raw)
      expect(bridge).toHaveBeenCalledOnce()
      expect(bridge.mock.calls[0][0]).toMatchObject({ request, credentialId: 'credential_1',
        runtimeContext: { tenant_id: 'tenant_1', user_id: 'user_1',
          metadata: { logical_request_id: 'logical-sdk-request' } } })
      expect(execute).not.toHaveBeenCalled()
      expect(fetchProvider).not.toHaveBeenCalled()
      controller.abort()
      expect(bridge.mock.calls[0][0].signal?.aborted).toBe(true)
    } finally { bridge.mockRestore(); execute.mockRestore() }
  })
  it('preserves an explicit caller accounting owner and its stable attempt identity', async () => {
    const { createProtectedProviderFetch } = await import('../../services/TenantProviderTransport')
    const bridge = vi.spyOn(AIModelGateway.prototype, 'generateSdkCompletion')
    const response = new Response('{}', { headers: { 'content-type': 'application/json' } })
    const execute = vi.fn(async () => response)
    try {
      const fetch = createProtectedProviderFetch({ tenantId: 'tenant_1',
        accounting: { actorUserId: 'user_1', credentialId: 'credential_1', provider: 'qwen' },
        policyResolver: { resolveForTenant: vi.fn(async () => null) },
        accountingBoundary: { execute: execute as never } })
      expect(await fetch('https://example.test/v1/chat/completions', { method: 'POST',
        body: JSON.stringify({ model: 'qwen3.8-plus', messages: [{ role: 'user', content: 'whole prompt' }] }) })).toBe(response)
      expect(execute).toHaveBeenCalledOnce()
      expect(bridge).not.toHaveBeenCalled()
    } finally { bridge.mockRestore() }
  })

})
