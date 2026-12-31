import { describe, expect, it } from 'vitest'
import openaiChat from '../__fixtures__/openai-chat-tool-call.json'
import { testResolvedProfile } from '../testHelpers'
import { OpenRouterChatCompletionsAdapter } from './OpenRouterChatCompletionsAdapter'

const runtimeContext = {
  tenant_id: 'tenant_1',
  user_id: 'user_1',
  runtime_key: 'canonical_agent.chat',
  lane: 'chat' as const,
  trace_id: 'trace_1',
}

describe('OpenRouterChatCompletionsAdapter', () => {
  it('pins GLM 5.2 requests to Novita FP8 and parses OpenAI-style tool calls', () => {
    const adapter = new OpenRouterChatCompletionsAdapter()
    const profile = testResolvedProfile(
      {
        provider: 'openrouter',
        protocol: 'openrouter_chat_completions',
        model: 'z-ai/glm-5.2',
        reasoning_enabled: true,
        reasoning_effort: 'high',
      },
      {
        provider: 'openrouter',
        protocol: 'openrouter_chat_completions',
        model: 'z-ai/glm-5.2',
        supportsReasoning: true,
        reasoningParamLocation: 'reasoning',
        supportedReasoningEfforts: ['high', 'xhigh'],
        requiresReasoningReplayForToolCalls: true,
      }
    )
    const tools = [
      {
        name: 'crm_contact_lookup_one',
        description: 'Read contact',
        input_schema: { type: 'object' },
        runtime_scope: 'canonical_agent',
        risk_level: 'read' as const,
        requires_policy_check: true,
        allowed_in_lanes: ['chat' as const],
      },
    ]

    const request = adapter.buildInitialRequest({
      profile,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'find contact' }] }],
      tools,
      tool_mode: 'auto',
      runtime_context: runtimeContext,
    })

    expect(request.provider).toBe('openrouter')
    expect(request.protocol).toBe('openrouter_chat_completions')
    expect(request.request).toMatchObject({
      model: 'z-ai/glm-5.2',
      provider: {
        only: ['novita'],
        quantizations: ['fp8'],
        allow_fallbacks: false,
        require_parameters: true,
      },
      reasoning: {
        enabled: true,
        effort: 'high',
        exclude: true,
      },
    })
    expect(request.sanitized_request_summary).toMatchObject({
      tool_count: 1,
      has_reasoning: true,
    })

    const parsed = adapter.parseResponse({
      profile,
      raw_response: openaiChat,
      previous_messages: [],
      runtime_context: runtimeContext,
    })
    expect(parsed.stop_reason).toBe('tool_calls')
    expect(parsed.tool_calls[0].id).toBe('call_openai_1')

    const next = adapter.buildToolResultContinuation({
      profile,
      previous_messages: [{ role: 'user', content: [{ type: 'text', text: 'find contact' }] }],
      assistant_message_with_tool_calls: parsed.assistant_message,
      tool_results: [
        {
          tool_call_id: 'call_openai_1',
          tool_name: 'crm_contact_lookup_one',
          status: 'success',
          content: '{"ok":true}',
          structured_content: { ok: true },
        },
      ],
      tools,
      runtime_context: runtimeContext,
    })

    expect(next.request).toMatchObject({
      provider: {
        only: ['novita'],
        quantizations: ['fp8'],
        allow_fallbacks: false,
        require_parameters: true,
      },
    })
  })
})
