import { describe, expect, it } from 'vitest'
import anthropicToolUse from '../__fixtures__/anthropic-tool-use.json'
import deepSeekToolCall from '../__fixtures__/deepseek-tool-call-with-reasoning-content.json'
import openAIChatToolCall from '../__fixtures__/openai-chat-tool-call.json'
import openAIResponsesFunctionCall from '../__fixtures__/openai-responses-function-call.json'
import zaiToolCall from '../__fixtures__/zai-tool-call.json'
import { testResolvedProfile } from '../testHelpers'
import type { AIProviderAdapter } from '../gateway'
import type { ResolvedRuntimeProfile } from '../profiles'
import type { SaraToolDefinition, SaraToolExecutionResult } from '../tools'
import { AnthropicMessagesAdapter } from './AnthropicMessagesAdapter'
import { DeepSeekChatCompletionsAdapter } from './DeepSeekChatCompletionsAdapter'
import { OpenAIChatCompletionsAdapter } from './OpenAIChatCompletionsAdapter'
import { OpenRouterChatCompletionsAdapter } from './OpenRouterChatCompletionsAdapter'
import { OpenAIResponsesAdapter } from './OpenAIResponsesAdapter'
import { ZaiChatCompletionsAdapter } from './ZaiChatCompletionsAdapter'

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function tool(name: string): SaraToolDefinition {
  return {
    name,
    description: `Smoke-test read tool ${name}`,
    input_schema: {
      type: 'object',
      properties: {
        contact_id: { type: 'string' },
        query: { type: 'string' },
        thread_id: { type: 'string' },
        intent: { type: 'string' },
        object_ref_ids: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: true,
    },
    runtime_scope: 'smoke',
    risk_level: 'read',
    requires_policy_check: true,
    allowed_in_lanes: ['chat'],
  }
}

function toolResult(id: string, name: string): SaraToolExecutionResult {
  return {
    tool_call_id: id,
    tool_name: name,
    status: 'success',
    content: JSON.stringify({ ok: true, source: 'smoke' }),
    structured_content: { ok: true, source: 'smoke' },
  }
}

const runtimeContext = {
  tenant_id: 'tenant_1',
  user_id: 'user_1',
  runtime_key: 'canonical_agent.chat',
  lane: 'chat',
  trace_id: '00000000-0000-0000-0000-000000000123',
}

const messages = [
  { role: 'system' as const, content: [{ type: 'text' as const, text: 'You are SARA.' }] },
  { role: 'user' as const, content: [{ type: 'text' as const, text: 'Use the tool.' }] },
]

type SmokeCase = {
  label: string
  adapter: AIProviderAdapter
  profile: ResolvedRuntimeProfile
  rawResponse: unknown
  expected: {
    id: string
    name: string
    args: Record<string, unknown>
  }
  continuation:
    | 'openai-chat'
    | 'openrouter-chat'
    | 'openai-responses'
    | 'deepseek-chat'
    | 'anthropic-messages'
    | 'zai-chat'
}

const smokeCases: SmokeCase[] = [
  {
    label: 'OpenAI Chat Completions',
    adapter: new OpenAIChatCompletionsAdapter(),
    profile: testResolvedProfile(
      { provider: 'openai', protocol: 'openai_chat_completions', model: 'gpt-4.1' },
      { provider: 'openai', protocol: 'openai_chat_completions', model: 'gpt-4.1' }
    ),
    rawResponse: openAIChatToolCall,
    expected: {
      id: 'call_openai_1',
      name: 'crm_contact_lookup_one',
      args: { contact_id: 'contact_1' },
    },
    continuation: 'openai-chat',
  },
  {
    label: 'OpenRouter Chat Completions',
    adapter: new OpenRouterChatCompletionsAdapter(),
    profile: testResolvedProfile(
      {
        provider: 'openrouter',
        protocol: 'openrouter_chat_completions',
        model: 'z-ai/glm-5.2',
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
    ),
    rawResponse: openAIChatToolCall,
    expected: {
      id: 'call_openai_1',
      name: 'crm_contact_lookup_one',
      args: { contact_id: 'contact_1' },
    },
    continuation: 'openrouter-chat',
  },
  {
    label: 'OpenAI Responses',
    adapter: new OpenAIResponsesAdapter(),
    profile: testResolvedProfile(
      {
        provider: 'openai',
        protocol: 'openai_responses',
        model: 'gpt-5.1',
        reasoning_enabled: true,
        reasoning_effort: 'medium',
      },
      {
        provider: 'openai',
        protocol: 'openai_responses',
        model: 'gpt-5.1',
        supportsReasoning: true,
        reasoningParamLocation: 'reasoning',
        supportedReasoningEfforts: ['medium'],
      }
    ),
    rawResponse: openAIResponsesFunctionCall,
    expected: {
      id: 'call_response_1',
      name: 'web_search',
      args: { query: 'SARA' },
    },
    continuation: 'openai-responses',
  },
  {
    label: 'DeepSeek Chat Completions',
    adapter: new DeepSeekChatCompletionsAdapter(),
    profile: testResolvedProfile(
      {
        provider: 'deepseek',
        protocol: 'deepseek_chat_completions',
        model: 'deepseek-v4-flash',
        thinking_enabled: true,
        thinking_config: { thinking: { type: 'enabled' } },
        reasoning_enabled: true,
        reasoning_effort: 'high',
      },
      {
        provider: 'deepseek',
        protocol: 'deepseek_chat_completions',
        model: 'deepseek-v4-flash',
        supportsThinking: true,
        thinkingParamLocation: 'thinking',
        supportedThinkingModes: ['enabled'],
        supportsReasoning: true,
        reasoningParamLocation: 'reasoning_effort',
        supportedReasoningEfforts: ['high'],
        requiresReasoningReplayForToolCalls: true,
        disabledParamsWhenThinking: [
          'temperature',
          'top_p',
          'presence_penalty',
          'frequency_penalty',
        ],
      }
    ),
    rawResponse: deepSeekToolCall,
    expected: {
      id: 'call_deepseek_1',
      name: 'calendar_event_lookup_many',
      args: { intent: 'overview' },
    },
    continuation: 'deepseek-chat',
  },
  {
    label: 'Anthropic Messages',
    adapter: new AnthropicMessagesAdapter(),
    profile: testResolvedProfile(
      {
        provider: 'anthropic',
        protocol: 'anthropic_messages',
        model: 'claude-sonnet-4-5',
        thinking_enabled: true,
        thinking_config: { type: 'enabled', budget_tokens: 1024 },
      },
      {
        provider: 'anthropic',
        protocol: 'anthropic_messages',
        model: 'claude-sonnet-4-5',
        supportsThinking: true,
        thinkingParamLocation: 'thinking',
        supportedThinkingModes: ['enabled'],
        requiresReasoningReplayForToolCalls: true,
      }
    ),
    rawResponse: anthropicToolUse,
    expected: {
      id: 'toolu_1',
      name: 'email_thread_lookup_one',
      args: { thread_id: 'thread_1' },
    },
    continuation: 'anthropic-messages',
  },
  {
    label: 'z.ai Chat Completions',
    adapter: new ZaiChatCompletionsAdapter(),
    profile: testResolvedProfile(
      { provider: 'zai', protocol: 'zai_chat_completions', model: 'glm-4.5' },
      { provider: 'zai', protocol: 'zai_chat_completions', model: 'glm-4.5' }
    ),
    rawResponse: zaiToolCall,
    expected: {
      id: 'call_zai_1',
      name: 'known_item_bundle_read',
      args: { object_ref_ids: ['ref_1'] },
    },
    continuation: 'zai-chat',
  },
]

describe('provider tool conversion smoke', () => {
  it.each(smokeCases)(
    'round-trips canonical tool calls and results for $label',
    ({ adapter, profile, rawResponse, expected, continuation }) => {
      const tools = [tool(expected.name)]
      const initial = adapter.buildInitialRequest({
        profile,
        messages,
        tools,
        tool_mode: profile.profile.tool_mode,
        runtime_context: runtimeContext,
      })

      expect(initial.provider).toBe(profile.capability.provider)
      expect(initial.protocol).toBe(profile.capability.protocol)

      if (continuation === 'openai-responses') {
        const providerTools = array(initial.request.tools)
        expect(record(providerTools[0])).toMatchObject({ type: 'function', name: expected.name })
      } else if (continuation === 'anthropic-messages') {
        const providerTools = array(initial.request.tools)
        expect(record(providerTools[0])).toMatchObject({ name: expected.name })
      } else {
        const providerTools = array(initial.request.tools)
        expect(record(record(providerTools[0]).function)).toMatchObject({ name: expected.name })
      }

      const parsed = adapter.parseResponse({
        profile,
        raw_response: rawResponse,
        previous_messages: messages,
        runtime_context: runtimeContext,
      })

      expect(parsed.stop_reason).toBe('tool_calls')
      expect(parsed.tool_calls).toHaveLength(1)
      expect(parsed.tool_calls[0]).toMatchObject({
        id: expected.id,
        name: expected.name,
        arguments_json: expected.args,
      })

      const next = adapter.buildToolResultContinuation({
        profile,
        previous_messages: messages,
        assistant_message_with_tool_calls: parsed.assistant_message,
        tool_results: [toolResult(expected.id, expected.name)],
        tools,
        runtime_context: runtimeContext,
      })

      if (
        continuation === 'openai-chat' ||
        continuation === 'openrouter-chat' ||
        continuation === 'deepseek-chat' ||
        continuation === 'zai-chat'
      ) {
        const continuationMessages = array(next.request.messages).map(record)
        expect(continuationMessages).toContainEqual(
          expect.objectContaining({
            role: 'tool',
            tool_call_id: expected.id,
          })
        )
        expect(array(next.request.tools)).toHaveLength(1)
      }

      if (continuation === 'deepseek-chat') {
        const assistantMessage = array(next.request.messages)
          .map(record)
          .find((message) => {
            return message.role === 'assistant' && Array.isArray(message.tool_calls)
          })
        expect(assistantMessage).toMatchObject({
          reasoning_content: 'internal reasoning content placeholder',
        })
        expect(next.request).not.toHaveProperty('temperature')
        // DeepSeek reads a top-level `thinking`; `extra_body` is a Python SDK
        // wrapper the SDK merges away and never reaches the endpoint.
        expect(next.request).toMatchObject({ thinking: { type: 'enabled' } })
        expect(next.request).not.toHaveProperty('extra_body')
      }

      if (continuation === 'openai-responses') {
        expect(next.request).toMatchObject({ previous_response_id: 'resp_123' })
        expect(array(next.request.input)[0]).toMatchObject({
          type: 'function_call_output',
          call_id: expected.id,
        })
      }

      if (continuation === 'anthropic-messages') {
        const continuationMessages = array(next.request.messages).map(record)
        const assistantMessage = continuationMessages.find(
          (message) => message.role === 'assistant'
        )
        const assistantContent = array(assistantMessage?.content)
        expect(assistantContent[0]).toMatchObject({ type: 'thinking' })
        expect(assistantContent).toContainEqual(
          expect.objectContaining({
            type: 'tool_use',
            id: expected.id,
            name: expected.name,
          })
        )
        const lastMessage = continuationMessages[continuationMessages.length - 1]
        expect(lastMessage.role).toBe('user')
        expect(array(lastMessage.content)[0]).toMatchObject({
          type: 'tool_result',
          tool_use_id: expected.id,
        })
        expect(array(next.request.tools)).toHaveLength(1)
      }
    }
  )
})
