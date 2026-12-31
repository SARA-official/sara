import { describe, expect, it } from 'vitest'
import { testResolvedProfile } from '../testHelpers'
import { PROVIDER_OUTPUT_TRUNCATED, PROVIDER_OUTPUT_TRUNCATED_MESSAGE } from '../tools'
import type { AIProviderAdapter } from '../gateway/AIProviderAdapter'
import { AnthropicMessagesAdapter } from './AnthropicMessagesAdapter'
import { DeepSeekChatCompletionsAdapter } from './DeepSeekChatCompletionsAdapter'
import { OpenAIChatCompletionsAdapter } from './OpenAIChatCompletionsAdapter'
import { OpenAIResponsesAdapter } from './OpenAIResponsesAdapter'
import { OpenRouterChatCompletionsAdapter } from './OpenRouterChatCompletionsAdapter'
import { ZaiChatCompletionsAdapter } from './ZaiChatCompletionsAdapter'
import { resolveStopReason } from './shared'

// Issue 2078: two DeepSeek attempts ended finish_reason=length at max_output_tokens 4096 while
// writing chat_message_create; the call was dispatched with empty arguments.

const runtimeContext = {
  tenant_id: 'tenant_1',
  runtime_key: 'test',
  lane: 'chat',
  trace_id: 'trace_1',
}

function chatCompletion(finishReason: string, args: unknown) {
  return {
    id: 'chatcmpl_1',
    model: 'model_1',
    choices: [
      {
        finish_reason: finishReason,
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: {
                name: 'chat_message_create',
                ...(args === undefined ? {} : { arguments: args }),
              },
            },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 100, completion_tokens: 4096, total_tokens: 4196 },
  }
}

type Case = {
  name: string
  adapter: AIProviderAdapter
  profile: ReturnType<typeof testResolvedProfile>
  truncated: unknown
  complete: unknown
}

const openAIStyle = (
  name: string,
  adapter: AIProviderAdapter,
  profile: ReturnType<typeof testResolvedProfile>
): Case => ({
  name,
  adapter,
  profile,
  truncated: chatCompletion('length', '{"content":"A long answer that was cu'),
  complete: chatCompletion('tool_calls', '{"content":"Done."}'),
})

const cases: Case[] = [
  openAIStyle(
    'OpenAI chat completions',
    new OpenAIChatCompletionsAdapter(),
    testResolvedProfile({ provider: 'openai', protocol: 'openai_chat_completions', model: 'm' })
  ),
  openAIStyle(
    'DeepSeek',
    new DeepSeekChatCompletionsAdapter(),
    testResolvedProfile({
      provider: 'deepseek',
      protocol: 'deepseek_chat_completions',
      model: 'deepseek-v4-flash',
    })
  ),
  openAIStyle(
    'OpenRouter',
    new OpenRouterChatCompletionsAdapter(),
    testResolvedProfile({
      provider: 'openrouter',
      protocol: 'openrouter_chat_completions',
      model: 'z-ai/glm-5.2',
    })
  ),
  openAIStyle(
    'Z.ai',
    new ZaiChatCompletionsAdapter(),
    testResolvedProfile({ provider: 'zai', protocol: 'zai_chat_completions', model: 'glm-4.5' })
  ),
  {
    name: 'Anthropic messages',
    adapter: new AnthropicMessagesAdapter(),
    profile: testResolvedProfile({
      provider: 'anthropic',
      protocol: 'anthropic_messages',
      model: 'm',
    }),
    truncated: {
      id: 'msg_1',
      model: 'm',
      stop_reason: 'max_tokens',
      content: [
        { type: 'tool_use', id: 'call_1', name: 'chat_message_create', input: { content: 'A lo' } },
      ],
      usage: { input_tokens: 100, output_tokens: 4096 },
    },
    complete: {
      id: 'msg_1',
      model: 'm',
      stop_reason: 'tool_use',
      content: [
        { type: 'tool_use', id: 'call_1', name: 'chat_message_create', input: { content: 'Done.' } },
      ],
      usage: { input_tokens: 100, output_tokens: 12 },
    },
  },
  {
    name: 'OpenAI responses',
    adapter: new OpenAIResponsesAdapter(),
    profile: testResolvedProfile({ provider: 'openai', protocol: 'openai_responses', model: 'm' }),
    truncated: {
      id: 'resp_1',
      model: 'm',
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output: [
        {
          type: 'function_call',
          call_id: 'call_1',
          name: 'chat_message_create',
          arguments: '{"content":"A long answer that was cu',
        },
      ],
    },
    complete: {
      id: 'resp_1',
      model: 'm',
      status: 'completed',
      output: [
        {
          type: 'function_call',
          call_id: 'call_1',
          name: 'chat_message_create',
          arguments: '{"content":"Done."}',
        },
      ],
    },
  },
]

describe('provider output truncated while writing tool calls (issue 2078)', () => {
  for (const testCase of cases) {
    it(`${testCase.name}: reports length and tags every tool call`, () => {
      const parsed = testCase.adapter.parseResponse({
        profile: testCase.profile,
        raw_response: testCase.truncated,
        previous_messages: [],
        runtime_context: runtimeContext,
      })

      expect(parsed.stop_reason).toBe('length')
      expect(parsed.tool_calls).toHaveLength(1)
      expect(parsed.tool_calls[0].validation_error).toEqual({
        code: PROVIDER_OUTPUT_TRUNCATED,
        message: PROVIDER_OUTPUT_TRUNCATED_MESSAGE,
      })
      // The cut argument text is not kept and the payload is inert.
      expect(parsed.tool_calls[0].arguments_json).toEqual({})
      expect(parsed.tool_calls[0].raw_arguments_text).toBeUndefined()
      expect(parsed.raw_response_summary).toMatchObject({
        output_truncated: true,
        truncated_tool_call_count: 1,
      })
    })

    it(`${testCase.name}: leaves a complete tool call unchanged`, () => {
      const parsed = testCase.adapter.parseResponse({
        profile: testCase.profile,
        raw_response: testCase.complete,
        previous_messages: [],
        runtime_context: runtimeContext,
      })

      expect(parsed.stop_reason).toBe('tool_calls')
      expect(parsed.tool_calls[0].validation_error).toBeUndefined()
      expect(parsed.tool_calls[0].arguments_json).toEqual({ content: 'Done.' })
      expect(parsed.raw_response_summary).toMatchObject({
        output_truncated: false,
        truncated_tool_call_count: 0,
      })
    })
  }

  it('tags a truncated call whose arguments are absent instead of returning a silent {}', () => {
    const parsed = new DeepSeekChatCompletionsAdapter().parseResponse({
      profile: cases[1].profile,
      raw_response: chatCompletion('length', undefined),
      previous_messages: [],
      runtime_context: runtimeContext,
    })

    expect(parsed.stop_reason).toBe('length')
    expect(parsed.tool_calls[0].validation_error?.code).toBe(PROVIDER_OUTPUT_TRUNCATED)
  })

  it('lets only length outrank the presence of tool calls', () => {
    expect(resolveStopReason('length', 2)).toBe('length')
    expect(resolveStopReason('length', 0)).toBe('length')
    expect(resolveStopReason('final', 2)).toBe('tool_calls')
    expect(resolveStopReason('unknown', 1)).toBe('tool_calls')
    expect(resolveStopReason('content_filter', 0)).toBe('content_filter')
    expect(resolveStopReason('final', 0)).toBe('final')
  })
})
