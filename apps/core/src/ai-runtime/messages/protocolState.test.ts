import { getProviderModelCapability } from '../capabilities/modelRegistry'
import { describe, expect, it } from 'vitest'
import { validateCanonicalMessages } from './messageValidation'
import {
  projectProviderProtocolStateForTarget,
  validateProviderProtocolState,
  validateToolResultPairing,
} from './protocolState'
import { testResolvedProfile } from '../testHelpers'

describe('canonical message and protocol validation', () => {
  it('rejects orphan, missing, and duplicate tool results', () => {
    expect(
      validateCanonicalMessages([
        {
          role: 'tool',
          tool_call_id: 'orphan',
          tool_name: 'x',
          content: 'result',
        },
      ]).errors.map((error) => error.code)
    ).toContain('ORPHAN_TOOL_RESULT')

    const missing = validateToolResultPairing({
      tool_calls: [{ id: 'call_1', name: 'x', arguments_json: {} }],
      tool_result_ids: [],
    })
    expect(missing.errors.map((error) => error.code)).toContain('MISSING_TOOL_RESULT')

    const duplicate = validateToolResultPairing({
      tool_calls: [
        { id: 'call_1', name: 'x', arguments_json: {} },
        { id: 'call_1', name: 'y', arguments_json: {} },
      ],
      tool_result_ids: ['call_1'],
    })
    expect(duplicate.errors.map((error) => error.code)).toContain('DUPLICATE_TOOL_CALL_ID')
  })

  it('accepts adjacent OpenAI-style parallel tool calls and results', () => {
    const result = validateCanonicalMessages([
      { role: 'system', content: [{ type: 'text', text: 'system' }] },
      { role: 'user', content: [{ type: 'text', text: 'inspect resources' }] },
      {
        role: 'assistant',
        content: [],
        tool_calls: [
          {
            id: 'local_1',
            provider_call_id: 'call_1',
            name: 'describe_resource',
            arguments_json: {},
          },
          {
            id: 'local_2',
            provider_call_id: 'call_2',
            name: 'describe_resource',
            arguments_json: {},
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', tool_name: 'describe_resource', content: 'ok' },
      { role: 'tool', tool_call_id: 'call_2', tool_name: 'describe_resource', content: 'ok' },
      { role: 'assistant', content: [{ type: 'text', text: 'next' }] },
    ])

    expect(result.errors).toEqual([])
  })

  it('rejects tool results separated from their assistant tool call', () => {
    const result = validateCanonicalMessages([
      { role: 'user', content: [{ type: 'text', text: 'inspect resources' }] },
      {
        role: 'assistant',
        content: [],
        tool_calls: [{ id: 'call_1', name: 'describe_resource', arguments_json: {} }],
      },
      { role: 'user', content: [{ type: 'text', text: 'diagnostic inserted too early' }] },
      { role: 'tool', tool_call_id: 'call_1', tool_name: 'describe_resource', content: 'ok' },
    ])

    expect(result.errors.map((error) => error.code)).toContain('MISSING_ADJACENT_TOOL_RESULT')
    expect(result.errors.map((error) => error.code)).toContain('NON_ADJACENT_TOOL_RESULT')
  })

  it('rejects tool results that use local ids when provider ids differ', () => {
    const result = validateCanonicalMessages([
      {
        role: 'assistant',
        content: [],
        tool_calls: [
          {
            id: 'local_call_1',
            provider_call_id: 'provider_call_1',
            name: 'describe_resource',
            arguments_json: {},
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'local_call_1',
        tool_name: 'describe_resource',
        content: 'ok',
      },
    ])

    expect(result.errors.map((error) => error.code)).toContain('ORPHAN_TOOL_RESULT')
    expect(result.errors.map((error) => error.code)).toContain(
      'TOOL_RESULT_NOT_FOR_PRECEDING_ASSISTANT'
    )
  })

  it('blocks DeepSeek thinking continuation when reasoning_content is missing', () => {
    const profile = testResolvedProfile(
      { thinking_enabled: true },
      {
        provider: 'deepseek',
        protocol: 'deepseek_chat_completions',
        supportsThinking: true,
        requiresReasoningReplayForToolCalls: true,
      }
    )
    const result = validateProviderProtocolState({
      profile,
      messages: [],
      assistant_message_with_tool_calls: {
        role: 'assistant',
        content: [],
        tool_calls: [{ id: 'call_1', name: 'x', arguments_json: {} }],
        protocol_state: { provider: 'deepseek', protocol: 'deepseek_chat_completions' },
      },
      next_action: 'tool_continuation',
    })

    expect(result.ok).toBe(false)
    expect(result.errors.map((error) => error.code)).toContain('MISSING_DEEPSEEK_REASONING_CONTENT')
  })

  it.each(['qwen3.8-max', 'tokenplan/qwen3.8-max', 'tokenplan/qwen3.7-plus', 'tokenplan/qwen3.8-flash'])('requires Qwen reasoning_content for Thinking tool continuations: %s', (model) => {
    const provider = model.startsWith('tokenplan/') ? 'tokenplan' : 'qwen'
    const profile = testResolvedProfile(
      { provider, model, thinking_enabled: true },
      getProviderModelCapability({ provider, model })!
    )
    const assistant = {
      role: 'assistant' as const,
      content: [],
      tool_calls: [{ id: 'call_1', name: 'x', arguments_json: {} }],
      protocol_state: {
        provider,
        protocol: 'openai_chat_completions',
      },
    }

    const missing = validateProviderProtocolState({
      profile,
      messages: [],
      assistant_message_with_tool_calls: assistant,
      next_action: 'tool_continuation',
    })
    expect(missing.ok).toBe(false)
    expect(missing.errors.map((error) => error.code)).toContain('MISSING_QWEN_REASONING_CONTENT')

    const present = validateProviderProtocolState({
      profile,
      messages: [],
      assistant_message_with_tool_calls: {
        ...assistant,
        protocol_state: {
          ...assistant.protocol_state,
          qwen_reasoning_content: 'opaque qwen reasoning',
        },
      },
      next_action: 'tool_continuation',
    })
    expect(present.ok).toBe(true)
  })

  it('preserves matching protocol state and the complete message array byte-for-byte', () => {
    const messages = [
      {
        role: 'assistant' as const,
        content: [{ type: 'text' as const, text: 'visible answer' }],
        tool_calls: [
          {
            id: 'local_call_1',
            provider_call_id: 'provider_call_1',
            name: 'test_read',
            arguments_json: { id: '1' },
          },
        ],
        protocol_state: {
          provider: 'deepseek',
          protocol: 'deepseek_chat_completions',
          deepseek_reasoning_content: 'opaque reasoning bytes',
        },
      },
    ]
    const state = messages[0].protocol_state

    const result = projectProviderProtocolStateForTarget({
      messages,
      target: { provider: 'deepseek', protocol: 'deepseek_chat_completions' },
    })

    expect(result).toEqual({ messages, diagnostic: null })
    expect(result.messages).toBe(messages)
    expect(result.messages[0]).toBe(messages[0])
    expect(
      result.messages[0].role === 'assistant' ? result.messages[0].protocol_state : undefined
    ).toBe(state)
  })

  it('uses the selected Qwen binding as provider identity despite the shared adapter protocol', () => {
    const qwenState = {
      provider: 'qwen',
      protocol: 'openai_chat_completions',
      raw_provider_state: { future_qwen_reasoning: 'opaque bytes' },
    }
    const qwenMessages = [
      {
        role: 'assistant' as const,
        content: [],
        protocol_state: qwenState,
      },
    ]

    const matching = projectProviderProtocolStateForTarget({
      messages: qwenMessages,
      target: { provider: 'qwen', protocol: 'openai_chat_completions' },
    })

    expect(matching.messages).toBe(qwenMessages)
    expect(
      matching.messages[0].role === 'assistant' ? matching.messages[0].protocol_state : undefined
    ).toBe(qwenState)

    const openAIStateOnTheSameProtocol = [
      {
        role: 'assistant' as const,
        content: [],
        protocol_state: {
          provider: 'openai',
          protocol: 'openai_chat_completions',
          raw_provider_state: { hidden: 'not for Qwen' },
        },
      },
    ]
    const mismatched = projectProviderProtocolStateForTarget({
      messages: openAIStateOnTheSameProtocol,
      target: { provider: 'qwen', protocol: 'openai_chat_completions' },
    })

    expect(mismatched.messages[0]).not.toHaveProperty('protocol_state')
    expect(mismatched.diagnostic).toMatchObject({
      source: [{ provider: 'openai', protocol: 'openai_chat_completions', count: 1 }],
      target: { provider: 'qwen', protocol: 'openai_chat_completions' },
      count: 1,
    })
  })

  it.each([
    {
      name: 'provider',
      target: { provider: 'openai', protocol: 'deepseek_chat_completions' },
    },
    {
      name: 'protocol',
      target: { provider: 'deepseek', protocol: 'openai_chat_completions' },
    },
  ])('drops only protocol state when the $name differs', ({ target }) => {
    const content = [{ type: 'text' as const, text: 'visible answer' }]
    const toolCalls = [
      {
        id: 'local_call_1',
        provider_call_id: 'provider_call_1',
        name: 'test_read',
        arguments_json: { id: '1' },
      },
    ]
    const messages = [
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'inspect' }] },
      {
        role: 'assistant' as const,
        content,
        tool_calls: toolCalls,
        protocol_state: {
          provider: 'deepseek',
          protocol: 'deepseek_chat_completions',
          deepseek_reasoning_content: 'must never enter the diagnostic',
          raw_provider_state: { signed: 'opaque-provider-payload' },
        },
      },
      {
        role: 'tool' as const,
        tool_call_id: 'provider_call_1',
        tool_name: 'test_read',
        content: 'tool result',
      },
    ]

    const result = projectProviderProtocolStateForTarget({ messages, target })

    expect(result.messages).toHaveLength(messages.length)
    expect(result.messages[0]).toBe(messages[0])
    expect(result.messages[2]).toBe(messages[2])
    expect(result.messages[1]).toEqual({
      role: 'assistant',
      content,
      tool_calls: toolCalls,
    })
    expect(result.messages[1]).not.toHaveProperty('protocol_state')
    expect(result.messages[1].content).toBe(content)
    expect(result.messages[1].role === 'assistant' && result.messages[1].tool_calls).toBe(toolCalls)
    expect(result.diagnostic).toEqual({
      code: 'INCOMPATIBLE_PROVIDER_PROTOCOL_STATE_DROPPED',
      source: [{ provider: 'deepseek', protocol: 'deepseek_chat_completions', count: 1 }],
      target,
      count: 1,
    })
    expect(JSON.stringify(result.diagnostic)).not.toContain('must never enter the diagnostic')
    expect(JSON.stringify(result.diagnostic)).not.toContain('opaque-provider-payload')
  })

  it('coalesces all incompatible states into one identity-and-count diagnostic', () => {
    const messages = [
      {
        role: 'assistant' as const,
        content: [],
        protocol_state: {
          provider: 'deepseek',
          protocol: 'deepseek_chat_completions',
          deepseek_reasoning_content: 'first secret',
        },
      },
      {
        role: 'assistant' as const,
        content: [],
        protocol_state: {
          provider: 'deepseek',
          protocol: 'deepseek_chat_completions',
          deepseek_reasoning_content: 'second secret',
        },
      },
      {
        role: 'assistant' as const,
        content: [],
        protocol_state: {
          provider: 'anthropic',
          protocol: 'anthropic_messages',
          anthropic_thinking_blocks: [{ thinking: 'third secret' }],
        },
      },
    ]

    const result = projectProviderProtocolStateForTarget({
      messages,
      target: { provider: 'openai', protocol: 'openai_responses' },
    })

    expect(result.messages.every((message) => !('protocol_state' in message))).toBe(true)
    expect(result.diagnostic).toEqual({
      code: 'INCOMPATIBLE_PROVIDER_PROTOCOL_STATE_DROPPED',
      source: [
        { provider: 'deepseek', protocol: 'deepseek_chat_completions', count: 2 },
        { provider: 'anthropic', protocol: 'anthropic_messages', count: 1 },
      ],
      target: { provider: 'openai', protocol: 'openai_responses' },
      count: 3,
    })
    expect(JSON.stringify(result.diagnostic)).not.toContain('secret')
  })
})
