import { describe, expect, it } from 'vitest'
import deepseek from '../__fixtures__/deepseek-tool-call-with-reasoning-content.json'
import { testResolvedProfile } from '../testHelpers'
import { DeepSeekChatCompletionsAdapter } from './DeepSeekChatCompletionsAdapter'
import type { ResolvedRuntimeProfile } from '../profiles'

const runtimeContext = {
  tenant_id: 'tenant_1',
  runtime_key: 'test',
  lane: 'chat',
  trace_id: 'trace_1',
}

function buildInput(profile: ResolvedRuntimeProfile) {
  return {
    profile,
    messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'calendar' }] }],
    tools: [],
    tool_mode: 'none' as const,
    runtime_context: runtimeContext,
  }
}

/** A V4 profile as the registry declares it: top-level `thinking`, both modes. */
function v4Profile(
  overrides: Partial<ResolvedRuntimeProfile['profile']> = {},
  capabilityOverrides: Partial<ResolvedRuntimeProfile['capability']> = {}
): ResolvedRuntimeProfile {
  return testResolvedProfile(
    {
      provider: 'deepseek',
      protocol: 'deepseek_chat_completions',
      model: 'deepseek-v4-flash',
      ...overrides,
    },
    {
      provider: 'deepseek',
      protocol: 'deepseek_chat_completions',
      model: 'deepseek-v4-flash',
      supportsThinking: true,
      thinkingParamLocation: 'thinking',
      supportedThinkingModes: ['enabled', 'disabled'],
      requiresReasoningReplayForToolCalls: true,
      ...capabilityOverrides,
    }
  )
}

describe('DeepSeekChatCompletionsAdapter', () => {
  it.each([false, true])('translates json_schema to JSON mode (existing system: %s)', (hasSystem) => {
    const adapter = new DeepSeekChatCompletionsAdapter()
    const schema = {
      type: 'object',
      properties: { effect: { type: 'string', enum: ['read', 'write'] } },
      required: ['effect'],
      additionalProperties: false,
    }
    const input = {
      ...buildInput(v4Profile()),
      messages: [
        ...(hasSystem ? [{ role: 'system' as const, content: [{ type: 'text' as const, text: 'Classify the operation.' }] }] : []),
        ...buildInput(v4Profile()).messages,
      ],
      response_format: { type: 'json_schema', json_schema: { name: 'effect', strict: true, schema } },
    }
    const original = JSON.stringify(input)
    const request = adapter.buildInitialRequest(input).request

    expect(request.response_format).toEqual({ type: 'json_object' })
    expect(request.messages).toEqual([
      {
        role: 'system',
        content: `${hasSystem ? 'Classify the operation.\n\n' : ''}Respond with one JSON object that matches this JSON schema: ${JSON.stringify(schema)}`,
      },
      { role: 'user', content: 'calendar' },
    ])
    expect(JSON.stringify(input)).toBe(original)
  })

  it('preserves an existing json_object response format and messages', () => {
    const adapter = new DeepSeekChatCompletionsAdapter()
    const input = buildInput(v4Profile())
    const request = adapter.buildInitialRequest({ ...input, response_format: { type: 'json_object' } }).request

    expect(request.response_format).toEqual({ type: 'json_object' })
    expect(request.messages).toEqual(adapter.buildInitialRequest(input).request.messages)
  })

  it('sends the native wire id, not the chat-model selection token', () => {
    const adapter = new DeepSeekChatCompletionsAdapter()
    const token = 'chat-model:v1:deepseek:deepseek_chat_completions:P5ZYk3yO7dFPKlgSWyCpC7QK7fLMzDHTbS6m-F3OJqw:ZGVlcHNlZWstdjQtZmxhc2g'
    const profile = v4Profile({ model: token }, { model: token, nativeModel: 'deepseek-flash' })
    expect(adapter.buildInitialRequest(buildInput(profile)).request.model).toBe('deepseek-flash')
  })

  it('opts into streamed usage only for an explicit streaming request', () => {
    const adapter = new DeepSeekChatCompletionsAdapter()
    const input = buildInput(v4Profile())
    const baseline = adapter.buildInitialRequest(input).request
    expect(baseline).not.toHaveProperty('stream')
    expect(baseline).not.toHaveProperty('stream_options')
    expect(adapter.buildInitialRequest({ ...input, stream: false }).request).toEqual(baseline)
    expect(adapter.buildInitialRequest({ ...input, stream: true }).request)
      .toEqual({ ...baseline, stream: true, stream_options: { include_usage: true } })
  })

  it('omits disabled sampling params when thinking and preserves reasoning_content', () => {
    const adapter = new DeepSeekChatCompletionsAdapter()
    const profile = v4Profile(
      {
        thinking_enabled: true,
        reasoning_enabled: true,
        reasoning_effort: 'high',
        temperature: 0.7,
        top_p: 0.9,
      },
      { supportsReasoning: true, disabledParamsWhenThinking: ['temperature', 'top_p'] }
    )
    const request = adapter.buildInitialRequest(buildInput(profile))

    expect(request.provider).toBe('deepseek')
    expect(request.request.temperature).toBeUndefined()
    expect(request.request.top_p).toBeUndefined()
    expect(request.request.reasoning_effort).toBe('high')

    const parsed = adapter.parseResponse({
      profile,
      raw_response: deepseek,
      previous_messages: [],
      runtime_context: runtimeContext,
    })
    expect(parsed.protocol_state?.deepseek_reasoning_content).toBe(
      'internal reasoning content placeholder'
    )
    expect(parsed.tool_calls[0].id).toBe('call_deepseek_1')
  })

  // DeepSeek's Thinking Mode guide shows `extra_body={"thinking": …}` because
  // the Python OpenAI SDK has no keyword for the parameter. The SDK merges
  // `extra_body` into the top level of the body, so the endpoint is sent a
  // top-level `thinking`. SARA posts this object directly, so a nested key would
  // be an unknown field the provider drops — with the switch inside it.
  it('sends thinking at the top level, never wrapped in extra_body', () => {
    const adapter = new DeepSeekChatCompletionsAdapter()
    const request = adapter.buildInitialRequest(buildInput(v4Profile({ thinking_enabled: true })))

    expect(request.request).toMatchObject({
      model: 'deepseek-v4-flash',
      thinking: { type: 'enabled' },
    })
    expect(request.request).not.toHaveProperty('extra_body')
    expect(request.sanitized_request_summary).toMatchObject({ has_thinking: true })
  })

  // V4 thinks by default, at effort `high`. Omitting the parameter is therefore
  // not "thinking off", it is "thinking on" — the switch only moves if the off
  // position is stated.
  it('sends thinking disabled rather than omitting it when the switch is off', () => {
    const adapter = new DeepSeekChatCompletionsAdapter()
    const request = adapter.buildInitialRequest(buildInput(v4Profile({ thinking_enabled: false })))

    expect(request.request).toMatchObject({ thinking: { type: 'disabled' } })
    expect(request.sanitized_request_summary).toMatchObject({ has_thinking: false })
  })

  // `deepseek-reasoner` is the thinking route itself and declares only the
  // enabled mode, so it is never sent a disabled it cannot honour.
  it('sends no thinking parameter for a model that declares no disabled mode', () => {
    const adapter = new DeepSeekChatCompletionsAdapter()
    const request = adapter.buildInitialRequest(
      buildInput(
        v4Profile(
          { model: 'deepseek-reasoner', thinking_enabled: false },
          { model: 'deepseek-reasoner', supportedThinkingModes: ['enabled'] }
        )
      )
    )

    expect(request.request).not.toHaveProperty('thinking')
  })

  // `deepseek-chat` declares no thinking location at all. A profile with the
  // switch left on must not have a parameter invented for it.
  it('sends no thinking parameter for a model that declares no location', () => {
    const adapter = new DeepSeekChatCompletionsAdapter()
    const request = adapter.buildInitialRequest(
      buildInput(
        v4Profile(
          { model: 'deepseek-chat', thinking_enabled: true },
          {
            model: 'deepseek-chat',
            supportsThinking: false,
            thinkingParamLocation: 'none',
            supportedThinkingModes: [],
          }
        )
      )
    )

    expect(request.request).not.toHaveProperty('thinking')
    expect(request.sanitized_request_summary).toMatchObject({ has_thinking: false })
  })

  it('carries the thinking parameter into tool-result continuations', () => {
    const adapter = new DeepSeekChatCompletionsAdapter()
    const request = adapter.buildToolResultContinuation({
      profile: v4Profile({ thinking_enabled: true }),
      previous_messages: [{ role: 'user', content: [{ type: 'text', text: 'find contact' }] }],
      assistant_message_with_tool_calls: {
        role: 'assistant',
        content: [],
        protocol_state: {
          provider: 'deepseek',
          protocol: 'deepseek_chat_completions',
          deepseek_reasoning_content: 'internal reasoning content placeholder',
        },
      },
      tool_results: [],
      tools: [],
      runtime_context: runtimeContext,
    })

    expect(request.provider).toBe('deepseek')
    expect(request.request).toMatchObject({ thinking: { type: 'enabled' } })
    expect(request.request).not.toHaveProperty('extra_body')
  })

  // `thinking_config` is the panel's raw-JSON escape hatch and holds the
  // thinking object itself, as it does for z.ai. A profile still carrying the
  // `{ thinking: … }` nesting from the `extra_body` era is unwrapped, not sent
  // one level too deep.
  it('takes the thinking object from thinking_config, unwrapping the legacy nesting', () => {
    const adapter = new DeepSeekChatCompletionsAdapter()

    const flat = adapter.buildInitialRequest(
      buildInput(
        v4Profile({ thinking_enabled: true, thinking_config: { type: 'enabled', extra: 1 } })
      )
    )
    expect(flat.request).toMatchObject({ thinking: { type: 'enabled', extra: 1 } })

    const nested = adapter.buildInitialRequest(
      buildInput(
        v4Profile({ thinking_enabled: true, thinking_config: { thinking: { type: 'enabled' } } })
      )
    )
    expect(nested.request).toMatchObject({ thinking: { type: 'enabled' } })
  })

  it('never carries a foreign thinking_budget inside the thinking object', () => {
    const adapter = new DeepSeekChatCompletionsAdapter()
    const request = adapter.buildInitialRequest(
      buildInput(v4Profile({ thinking_enabled: true, thinking_config: { thinking_budget: 4096 } }))
    )
    expect(request.request.thinking).toEqual({ type: 'enabled' })
  })

  it('sends user images as OpenAI-compatible data URLs and leaves text-only requests unchanged', () => {
    const adapter = new DeepSeekChatCompletionsAdapter()
    const profile = v4Profile()
    const image = { type: 'image' as const, media_type: 'image/png' as const, data: 'aW1hZ2U=' }
    const withImage = adapter.buildInitialRequest({
      ...buildInput(profile),
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'Read the URL shown here.' }, image],
        },
      ],
    })

    expect(withImage.request.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Read the URL shown here.' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2U=' } },
        ],
      },
    ])
    expect(JSON.stringify(withImage.sanitized_request_summary)).not.toContain(image.data)

    const textOnly = adapter.buildInitialRequest(buildInput(profile))
    expect(textOnly.request.messages).toEqual([{ role: 'user', content: 'calendar' }])
  })
})
