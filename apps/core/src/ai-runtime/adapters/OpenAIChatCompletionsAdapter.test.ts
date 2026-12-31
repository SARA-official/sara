import { describe, expect, it } from 'vitest'
import openaiChat from '../__fixtures__/openai-chat-tool-call.json'
import { testResolvedProfile } from '../testHelpers'
import { OpenAIChatCompletionsAdapter, projectDeepSeekChatCachePrefix } from './OpenAIChatCompletionsAdapter'
import { getProviderAdapter } from './index'
import type { ResolvedRuntimeProfile } from '../profiles'
import { getProviderModelCapability } from '../capabilities'

const runtimeContext = {
  tenant_id: 'tenant_1',
  runtime_key: 'canonical_agent.chat',
  lane: 'chat',
  trace_id: 'trace_1',
}

function buildInput(profile: ResolvedRuntimeProfile) {
  return {
    profile,
    messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hello' }] }],
    tools: [],
    tool_mode: 'none' as const,
    runtime_context: runtimeContext,
  }
}

/** A Qwen profile as the registry declares it: OpenAI protocol, enable_thinking. */
function qwenProfile(
  overrides: Partial<ResolvedRuntimeProfile['profile']> = {},
  capabilityOverrides: Partial<ResolvedRuntimeProfile['capability']> = {}
): ResolvedRuntimeProfile {
  return testResolvedProfile(
    { provider: 'qwen', protocol: 'openai_chat_completions', model: 'qwen3.8-max', ...overrides },
    {
      provider: 'qwen',
      protocol: 'openai_chat_completions',
      model: 'qwen3.8-max',
      supportsThinking: true,
      thinkingParamLocation: 'enable_thinking',
      requiresReasoningReplayForToolCalls: true,
      ...capabilityOverrides,
    }
  )
}

describe('OpenAIChatCompletionsAdapter', () => {
  it('opts into streamed usage only for an explicit streaming request', () => {
    const adapter = new OpenAIChatCompletionsAdapter()
    const input = buildInput(qwenProfile())
    const baseline = adapter.buildInitialRequest(input).request
    expect(baseline).not.toHaveProperty('stream')
    expect(baseline).not.toHaveProperty('stream_options')
    expect(adapter.buildInitialRequest({ ...input, stream: false }).request).toEqual(baseline)
    expect(adapter.buildInitialRequest({ ...input, stream: true }).request)
      .toEqual({ ...baseline, stream: true, stream_options: { include_usage: true } })
  })

  it('keeps DeepSeek policies stable before native schemas while preserving every context and transcript byte', () => {
    const adapter = new OpenAIChatCompletionsAdapter()
    const capability = getProviderModelCapability({ provider: 'tokenplan', model: 'deepseek-v4.1-flash' })!
    const profile = testResolvedProfile({ provider: 'tokenplan', model: capability.model }, capability)
    const build = (date: string, facts: string) => {
      const suffix = '\n# Current turn context\n<current_datetime>' + date + '</current_datetime>\n<surface>chat</surface>' +
        '\n\n[NATIVE TOOL SCHEMA DELIVERY; runtime-generated]\nNever invent arguments.' +
        '\n{"loaded_tool_names":["read_fixture"]}\n\n[VERIFIED FACTS BUNDLE]\n' + facts
      const input = { ...buildInput(profile), messages: [
        { role: 'system' as const, content: [{ type: 'text' as const, text: 'POLICY' + suffix }] },
        ...buildInput(profile).messages,
      ] }
      const before = JSON.stringify(input)
      const request = adapter.buildInitialRequest(input).request
      expect(JSON.stringify(input)).toBe(before)
      const messages = request.messages as any[]
      expect(messages[0].content).toContain('POLICY')
      expect(messages.at(-1).content).toContain(suffix)
      expect(messages[0].content).not.toContain(date)
      expect(messages[1]).toMatchObject({ role: 'user', content: 'hello' })
      expect(messages.at(-1).content).toContain(date)
      expect(messages.at(-1).content).toContain(facts)
      expect(messages.at(-1).content).toContain('"loaded_tool_names"')
      const projected = JSON.stringify(messages)
      projectDeepSeekChatCachePrefix(messages)
      expect(JSON.stringify(messages)).toBe(projected)
      return messages[0].content
    }
    expect(build('2026-10-18T11:57:19Z', 'FIRST')).toBe(build('2026-10-18T11:58:19Z', 'SECOND'))
    const untouched = [{ role: 'system', content: 'ordinary system text' }, { role: 'user', content: 'question' }]
    const before = JSON.stringify(untouched)
    projectDeepSeekChatCachePrefix(untouched)
    expect(JSON.stringify(untouched)).toBe(before)
  })

  it('sends parallel calls only for capable tool turns without changing schemas or tool choice', () => {
    const adapter = new OpenAIChatCompletionsAdapter()
    const capability = getProviderModelCapability({ provider: 'qwen', model: 'qwen3.8-flash' })!
    const profile = qwenProfile({ model: capability.model }, capability)
    const tool = {
      name: 'read_fixture',
      description: 'Read a fictional fixture',
      input_schema: {
        type: 'object',
        properties: { key: { type: 'string' } },
        required: ['key'],
        additionalProperties: false,
      },
      runtime_scope: 'canonical_agent' as const,
      risk_level: 'read' as const,
      requires_policy_check: true,
      allowed_in_lanes: ['chat'],
    }
    const input = { ...buildInput(profile), tools: [tool], tool_mode: 'auto' as const }
    const request = adapter.buildInitialRequest(input).request
    expect(request).toMatchObject({ parallel_tool_calls: true, enable_thinking: false })
    expect(request).not.toHaveProperty('tool_choice')
    expect(request.tools).toEqual([
      {
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.input_schema },
      },
    ])

    for (const model of ['qwen3.8-max', 'qwen3.7-plus']) {
      const unsupported = getProviderModelCapability({ provider: 'qwen', model })!
      const disabled = adapter.buildInitialRequest({
        ...input,
        profile: qwenProfile({ model }, unsupported),
      }).request
      expect(disabled).not.toHaveProperty('parallel_tool_calls')
      expect(disabled.tools).toEqual(request.tools)
      expect(disabled).not.toHaveProperty('tool_choice')
    }
    expect(adapter.buildInitialRequest({ ...input, tools: [] }).request).not.toHaveProperty(
      'parallel_tool_calls'
    )
    const none = adapter.buildInitialRequest({ ...input, tool_mode: 'none' }).request
    expect(none).not.toHaveProperty('parallel_tool_calls')
    expect(none).not.toHaveProperty('tools')
    expect(adapter.buildInitialRequest({ ...input, tool_mode: 'required' }).request).toMatchObject({
      parallel_tool_calls: true,
    })
  })

  it('builds chat completion request and parses native tool calls', () => {
    const adapter = new OpenAIChatCompletionsAdapter()
    const profile = testResolvedProfile(
      { provider: 'openai', protocol: 'openai_chat_completions', model: 'gpt-4.1' },
      { provider: 'openai', protocol: 'openai_chat_completions', model: 'gpt-4.1' }
    )
    const request = adapter.buildInitialRequest({
      profile,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'find contact' }] }],
      tools: [
        {
          name: 'crm_contact_lookup_one',
          description: 'Read contact',
          input_schema: { type: 'object' },
          runtime_scope: 'canonical_agent',
          risk_level: 'read',
          requires_policy_check: true,
          allowed_in_lanes: ['chat'],
        },
      ],
      tool_mode: 'auto',
      runtime_context: {
        tenant_id: 'tenant_1',
        runtime_key: 'canonical_agent.chat',
        lane: 'chat',
        trace_id: 'trace_1',
      },
    })
    expect(request.request).toMatchObject({ model: 'gpt-4.1' })
    expect(request.provider).toBe('openai')
    expect(request.sanitized_request_summary).toMatchObject({ tool_count: 1 })

    const parsed = adapter.parseResponse({
      profile,
      raw_response: openaiChat,
      previous_messages: [],
      runtime_context: {
        tenant_id: 'tenant_1',
        runtime_key: 'canonical_agent.chat',
        lane: 'chat',
        trace_id: 'trace_1',
      },
    })
    expect(parsed.stop_reason).toBe('tool_calls')
    expect(parsed.tool_calls[0].id).toBe('call_openai_1')
  })

  // This adapter is shared: OpenAI's own chat models and Alibaba's
  // compatible-mode Qwen models both dispatch here. A model that declares no
  // reasoning parameter location must not have one invented for it, or every
  // OpenAI request would carry a foreign provider's parameter.
  it('sends no reasoning parameters for a model that declares none', () => {
    const adapter = new OpenAIChatCompletionsAdapter()
    const request = adapter.buildInitialRequest(
      buildInput(
        testResolvedProfile(
          {
            provider: 'openai',
            protocol: 'openai_chat_completions',
            model: 'gpt-4.1',
            thinking_enabled: true,
            reasoning_enabled: true,
            reasoning_effort: 'high',
          },
          { provider: 'openai', protocol: 'openai_chat_completions', model: 'gpt-4.1' }
        )
      )
    )

    expect(request.request).not.toHaveProperty('enable_thinking')
    expect(request.request).not.toHaveProperty('reasoning_effort')
    expect(request.request).not.toHaveProperty('preserve_thinking')
    expect(request.sanitized_request_summary).toMatchObject({ has_thinking: false })
  })

  it('sends the thinking budget only for a model that declares one, and only when set', () => {
    const adapter = new OpenAIChatCompletionsAdapter()
    const budget = { param: 'thinking_budget' as const, min: 0, max: 262144 }
    const withBudget = adapter.buildInitialRequest(
      buildInput(
        qwenProfile(
          { thinking_enabled: true, thinking_config: { thinking_budget: 4096 } },
          { thinkingBudget: budget }
        )
      )
    )
    expect(withBudget.request).toMatchObject({ enable_thinking: true, thinking_budget: 4096 })
    expect(withBudget.request).not.toHaveProperty('reasoning_effort')
    expect(withBudget.sanitized_request_summary).toMatchObject({ thinking_budget: 4096 })

    const empty = adapter.buildInitialRequest(
      buildInput(qwenProfile({ thinking_enabled: true }, { thinkingBudget: budget }))
    )
    expect(empty.request).not.toHaveProperty('thinking_budget')

    const switchedOff = adapter.buildInitialRequest(
      buildInput(
        qwenProfile(
          { thinking_enabled: false, thinking_config: { thinking_budget: 4096 } },
          { thinkingBudget: budget }
        )
      )
    )
    expect(switchedOff.request).toMatchObject({ enable_thinking: false })
    expect(switchedOff.request).not.toHaveProperty('thinking_budget')

    const undeclared = adapter.buildInitialRequest(
      buildInput(
        qwenProfile({ thinking_enabled: true, thinking_config: { thinking_budget: 4096 } })
      )
    )
    expect(undeclared.request).not.toHaveProperty('thinking_budget')
  })

  it('sends enable_thinking for a model that declares that location', () => {
    const adapter = new OpenAIChatCompletionsAdapter()
    const request = adapter.buildInitialRequest(
      buildInput(
        qwenProfile({ model: 'qwen3.8-flash', thinking_enabled: true }, { model: 'qwen3.8-flash' })
      )
    )

    expect(request.provider).toBe('qwen')
    expect(request.request).toMatchObject({ model: 'qwen3.8-flash', enable_thinking: true })
    // Alibaba's parameter lives at the top level of the JSON body. `extra_body`
    // is a Python SDK wrapper the SDK merges away, and SARA posts this object
    // directly, so a nested key would never reach the endpoint.
    expect(request.request).not.toHaveProperty('extra_body')
    expect(request.sanitized_request_summary).toMatchObject({
      has_thinking: true,
      preserve_thinking: true,
      replayed_reasoning_message_count: 0,
    })
  })

  it('parses Qwen reasoning_content into provider-scoped protocol state', () => {
    const adapter = new OpenAIChatCompletionsAdapter()
    const profile = qwenProfile({ thinking_enabled: true })
    const parsed = adapter.parseResponse({
      profile,
      raw_response: {
        id: 'qwen-response-1',
        model: 'qwen3.8-max',
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: 'I will inspect that.',
              reasoning_content: 'opaque qwen thinking must remain out of diagnostics',
              tool_calls: [
                {
                  id: 'call_qwen_1',
                  type: 'function',
                  function: { name: 'test_read', arguments: '{}' },
                },
              ],
            },
          },
        ],
        usage: {
          prompt_tokens: 12,
          completion_tokens: 9,
          total_tokens: 21,
          completion_tokens_details: { reasoning_tokens: 5 },
        },
      },
      previous_messages: [],
      runtime_context: runtimeContext,
    })

    expect(parsed.protocol_state).toEqual({
      provider: 'qwen',
      protocol: 'openai_chat_completions',
      qwen_reasoning_content: 'opaque qwen thinking must remain out of diagnostics',
    })
    expect(parsed.raw_response_summary).toMatchObject({ has_reasoning_content: true })
    expect(JSON.stringify(parsed.raw_response_summary)).not.toContain('opaque qwen thinking')
    expect(parsed.usage).toMatchObject({ input_tokens: 12, reasoning_tokens: 5 })
  })

  it('does not replay Qwen reasoning state to an OpenAI logical binding', () => {
    const adapter = new OpenAIChatCompletionsAdapter()
    const profile = testResolvedProfile(
      {
        provider: 'openai',
        protocol: 'openai_chat_completions',
        model: 'gpt-4.1',
        thinking_enabled: true,
      },
      {
        provider: 'openai',
        protocol: 'openai_chat_completions',
        model: 'gpt-4.1',
        supportsThinking: true,
        thinkingParamLocation: 'enable_thinking',
      }
    )
    const request = adapter.buildInitialRequest({
      ...buildInput(profile),
      messages: [
        {
          role: 'assistant',
          content: [],
          protocol_state: {
            provider: 'qwen',
            protocol: 'openai_chat_completions',
            qwen_reasoning_content: 'must never cross the logical provider boundary',
          },
        },
      ],
    })

    expect(request.request.messages).toEqual([{ role: 'assistant', content: null }])
    expect(JSON.stringify(request.request)).not.toContain('must never cross the logical provider')
  })

  // These are hybrid models that think by default. Omitting the flag is not
  // "off", it is "on" — so the switch being off has to be stated explicitly.
  it('sends enable_thinking false rather than omitting it when thinking is off', () => {
    const adapter = new OpenAIChatCompletionsAdapter()
    const request = adapter.buildInitialRequest(
      buildInput(qwenProfile({ thinking_enabled: false }))
    )

    expect(request.request).toHaveProperty('enable_thinking', false)
    expect(request.request).toHaveProperty('preserve_thinking', false)
  })

  it('repeats the thinking flag on tool-result continuations', () => {
    const adapter = new OpenAIChatCompletionsAdapter()
    const profile = qwenProfile({ thinking_enabled: true })
    const request = adapter.buildToolResultContinuation({
      profile,
      previous_messages: [{ role: 'user', content: [{ type: 'text', text: 'find contact' }] }],
      assistant_message_with_tool_calls: {
        role: 'assistant',
        content: [],
        protocol_state: {
          provider: 'qwen',
          protocol: 'openai_chat_completions',
          qwen_reasoning_content: 'reasoning for this continuation',
        },
      },
      tool_results: [],
      tools: [],
      runtime_context: runtimeContext,
    })

    expect(request.provider).toBe('qwen')
    expect(request.request).toHaveProperty('enable_thinking', true)
  })

  it('fails visibly instead of sending a Thinking continuation without Qwen reasoning', () => {
    const adapter = new OpenAIChatCompletionsAdapter()
    const profile = qwenProfile({ thinking_enabled: true })

    expect(() =>
      adapter.buildToolResultContinuation({
        profile,
        previous_messages: [{ role: 'user', content: [{ type: 'text', text: 'find contact' }] }],
        assistant_message_with_tool_calls: { role: 'assistant', content: [] },
        tool_results: [],
        tools: [],
        runtime_context: runtimeContext,
      })
    ).toThrow('Qwen Thinking tool continuation requires replaying assistant reasoning_content')
  })

  it('replays Qwen reasoning_content unchanged and opts into billed preserved thinking', () => {
    const adapter = new OpenAIChatCompletionsAdapter()
    const profile = qwenProfile({ thinking_enabled: true })
    const reasoning = 'opaque qwen reasoning bytes must be sent only to Qwen'
    const request = adapter.buildToolResultContinuation({
      profile,
      previous_messages: [{ role: 'user', content: [{ type: 'text', text: 'find contact' }] }],
      assistant_message_with_tool_calls: {
        role: 'assistant',
        content: [],
        tool_calls: [
          {
            id: 'call_qwen_1',
            provider_call_id: 'call_qwen_1',
            name: 'test_read',
            arguments_json: {},
          },
        ],
        protocol_state: {
          provider: 'qwen',
          protocol: 'openai_chat_completions',
          qwen_reasoning_content: reasoning,
        },
      },
      tool_results: [],
      tools: [],
      runtime_context: runtimeContext,
    })

    expect(request.request).toMatchObject({ enable_thinking: true, preserve_thinking: true })
    expect((request.request.messages as Array<Record<string, unknown>>)[1]).toMatchObject({
      role: 'assistant',
      reasoning_content: reasoning,
    })
    expect(request.sanitized_request_summary).toMatchObject({
      has_thinking: true,
      preserve_thinking: true,
      replayed_reasoning_message_count: 1,
    })
    expect(JSON.stringify(request.sanitized_request_summary)).not.toContain(reasoning)
  })

  // reasoning_effort is undeclared for every Qwen tier today. The adapter still
  // has to honour the location field, or declaring it later would add a switch
  // to the settings panel whose value this adapter drops without a word.
  it('sends reasoning_effort when the capability declares that location', () => {
    const adapter = new OpenAIChatCompletionsAdapter()
    const request = adapter.buildInitialRequest(
      buildInput(
        qwenProfile(
          { reasoning_enabled: true, reasoning_effort: 'xhigh' },
          { supportsReasoning: true, reasoningParamLocation: 'reasoning_effort' }
        )
      )
    )

    expect(request.request).toHaveProperty('reasoning_effort', 'xhigh')
    expect(request.sanitized_request_summary).toMatchObject({ has_reasoning_effort: true })
  })
})


describe('Token Plan native wire controls', () => {
  it('uses the exact native id and documented switches without forwarding selection aliases or paid-provider controls', () => {
    const adapter = getProviderAdapter({provider:'tokenplan',protocol:'openai_chat_completions'})
    expect(adapter).toBeInstanceOf(OpenAIChatCompletionsAdapter)
    for (const native of ['qwen3.7-max','qwen3.7-plus','qwen3.6-flash','glm-5.2','deepseek-v4-pro','deepseek-v4-flash-0731','qwen3.8-max','qwen3.8-flash','deepseek-v4.1-flash','glm-5.3','auto']) {
      const capability = getProviderModelCapability({provider:'tokenplan',model:`tokenplan/${native}`})!
      const profile = testResolvedProfile({provider:'tokenplan',model:capability.model,protocol:'openai_chat_completions',thinking_enabled:native==='glm-5.3'},capability)
      const result = adapter.buildInitialRequest(buildInput(profile))
      expect(result.provider).toBe('tokenplan')
      expect(result.request.model).toBe(native)
      expect(result.request).not.toHaveProperty('thinking')
      expect(result.request).not.toHaveProperty('stream')
      if (native.startsWith('glm')) expect(result.request.tool_stream).toBe(true)
      if (native==='glm-5.3'||native==='auto') expect(result.request).not.toHaveProperty('enable_thinking')
      else expect(result.request.enable_thinking).toBe(false)
    }
  })
  it('preserves opaque received subscription reasoning with matched native calls and continuation', () => {
    const adapter = new OpenAIChatCompletionsAdapter()
    const capability = getProviderModelCapability({provider:'tokenplan',model:'tokenplan/deepseek-v4-pro'})!
    const profile = testResolvedProfile({provider:'tokenplan',model:capability.model,protocol:'openai_chat_completions',thinking_enabled:true},capability)
    const parsed = adapter.parseResponse({profile,previous_messages:[],runtime_context:runtimeContext,raw_response:{choices:[{finish_reason:'tool_calls',message:{content:'',reasoning_content:'Opaque protocol bytes.',tool_calls:[{id:'call-1',type:'function',function:{name:'read_fixture',arguments:'{}'}}]}}]}})
    expect(parsed.assistant_message.protocol_state).toMatchObject({provider:'tokenplan',qwen_reasoning_content:'Opaque protocol bytes.'})
    const next = adapter.buildToolResultContinuation({profile,previous_messages:[],assistant_message_with_tool_calls:parsed.assistant_message,tool_results:[],tools:[],runtime_context:runtimeContext})
    expect((next.request.messages as any[])[0].reasoning_content).toBe('Opaque protocol bytes.')
    expect(next.request.model).toBe('deepseek-v4-pro')
  })
})
