import { describe, expect, it } from 'vitest'
import zai from '../__fixtures__/zai-tool-call.json'
import { testResolvedProfile } from '../testHelpers'
import { ZaiChatCompletionsAdapter } from './ZaiChatCompletionsAdapter'

describe('ZaiChatCompletionsAdapter', () => {
  it('uses dedicated z.ai adapter path for OpenAI-compatible tool_calls', () => {
    const adapter = new ZaiChatCompletionsAdapter()
    const profile = testResolvedProfile(
      { provider: 'zai', protocol: 'zai_chat_completions', model: 'glm-4.5' },
      { provider: 'zai', protocol: 'zai_chat_completions', model: 'glm-4.5' }
    )
    const parsed = adapter.parseResponse({
      profile,
      raw_response: zai,
      previous_messages: [],
      runtime_context: {
        tenant_id: 'tenant_1',
        runtime_key: 'test',
        lane: 'chat',
        trace_id: 'trace_1',
      },
    })
    expect(parsed.tool_calls[0]).toMatchObject({
      id: 'call_zai_1',
      name: 'known_item_bundle_read',
    })
    expect(parsed.protocol_state?.provider).toBe('zai')
  })

  // Finding F57: the adapter used to copy the profile flags onto the wire without asking the
  // registry, and the registry declares glm-4.5 with no thinking and no reasoning parameter.
  it('sends no thinking or reasoning parameter for a model that declares none', () => {
    const adapter = new ZaiChatCompletionsAdapter()
    const profile = testResolvedProfile(
      {
        provider: 'zai',
        protocol: 'zai_chat_completions',
        model: 'glm-4.5',
        thinking_enabled: true,
        thinking_config: { type: 'enabled' },
        reasoning_enabled: true,
        reasoning_effort: 'high',
      },
      { provider: 'zai', protocol: 'zai_chat_completions', model: 'glm-4.5' }
    )
    const runtime_context = {
      tenant_id: 'tenant_1',
      runtime_key: 'test',
      lane: 'chat' as const,
      trace_id: 'trace_1',
    }
    const initial = adapter.buildInitialRequest({
      profile,
      messages: [],
      tools: [],
      tool_mode: 'auto',
      runtime_context,
    })
    expect(initial.request).not.toHaveProperty('thinking')
    expect(initial.request).not.toHaveProperty('reasoning_effort')
    expect(initial.sanitized_request_summary).toMatchObject({ has_thinking: false })
  })

  it('still sends them for a model that declares the parameters', () => {
    const adapter = new ZaiChatCompletionsAdapter()
    const profile = testResolvedProfile(
      {
        provider: 'zai',
        protocol: 'zai_chat_completions',
        model: 'glm-test',
        thinking_enabled: true,
        reasoning_enabled: true,
        reasoning_effort: 'high',
      },
      {
        provider: 'zai',
        protocol: 'zai_chat_completions',
        model: 'glm-test',
        supportsThinking: true,
        thinkingParamLocation: 'thinking',
        supportsReasoning: true,
        reasoningParamLocation: 'reasoning_effort',
      }
    )
    const initial = adapter.buildInitialRequest({
      profile,
      messages: [],
      tools: [],
      tool_mode: 'auto',
      runtime_context: {
        tenant_id: 'tenant_1',
        runtime_key: 'test',
        lane: 'chat',
        trace_id: 'trace_1',
      },
    })
    expect(initial.request).toMatchObject({
      thinking: { type: 'enabled' },
      reasoning_effort: 'high',
    })
  })
})
