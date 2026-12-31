import { describe, expect, it } from 'vitest'
import anthropic from '../__fixtures__/anthropic-tool-use.json'
import { testResolvedProfile } from '../testHelpers'
import { AnthropicMessagesAdapter } from './AnthropicMessagesAdapter'

describe('AnthropicMessagesAdapter', () => {
  it('serializes user images as Anthropic base64 image blocks and preserves text-only blocks', () => {
    const adapter = new AnthropicMessagesAdapter()
    const profile = testResolvedProfile(
      { provider: 'anthropic', protocol: 'anthropic_messages', model: 'claude-sonnet-4-5' },
      { provider: 'anthropic', protocol: 'anthropic_messages', model: 'claude-sonnet-4-5' }
    )
    const runtime_context = {
      tenant_id: 'tenant_1',
      runtime_key: 'test',
      lane: 'chat',
      trace_id: 'trace_1',
    }
    const image = { type: 'image' as const, media_type: 'image/webp' as const, data: 'aW1hZ2U=' }
    const withImage = adapter.buildInitialRequest({
      profile,
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'Read this label.' }, image],
        },
      ],
      tools: [],
      tool_mode: 'none',
      runtime_context,
    })

    expect(withImage.request.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Read this label.' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/webp', data: 'aW1hZ2U=' },
          },
        ],
      },
    ])
    expect(JSON.stringify(withImage.sanitized_request_summary)).not.toContain(image.data)

    const textOnly = adapter.buildInitialRequest({
      profile,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'legacy plain text' }] }],
      tools: [],
      tool_mode: 'none',
      runtime_context,
    })
    expect(textOnly.request.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'legacy plain text' }] },
    ])
  })

  it('parses tool_use blocks and builds user tool_result continuation', () => {
    const adapter = new AnthropicMessagesAdapter()
    const profile = testResolvedProfile(
      { provider: 'anthropic', protocol: 'anthropic_messages', model: 'claude-sonnet-4-5' },
      { provider: 'anthropic', protocol: 'anthropic_messages', model: 'claude-sonnet-4-5' }
    )
    const parsed = adapter.parseResponse({
      profile,
      raw_response: anthropic,
      previous_messages: [],
      runtime_context: {
        tenant_id: 'tenant_1',
        runtime_key: 'test',
        lane: 'chat',
        trace_id: 'trace_1',
      },
    })
    expect(parsed.tool_calls[0]).toMatchObject({ id: 'toolu_1', name: 'email_thread_lookup_one' })
    expect(parsed.protocol_state?.anthropic_thinking_blocks?.length).toBe(1)

    const continuation = adapter.buildToolResultContinuation({
      profile,
      previous_messages: [],
      assistant_message_with_tool_calls: parsed.assistant_message,
      tool_results: [
        {
          tool_call_id: 'toolu_1',
          tool_name: 'email_thread_lookup_one',
          status: 'success',
          content: 'ok',
        },
      ],
      tools: [],
      runtime_context: {
        tenant_id: 'tenant_1',
        runtime_key: 'test',
        lane: 'chat',
        trace_id: 'trace_1',
      },
    })
    const messages = continuation.request.messages as Array<{ role: string; content: unknown[] }>
    expect(messages[messages.length - 1].role).toBe('user')
    expect(messages[messages.length - 1].content[0]).toMatchObject({ type: 'tool_result' })
  })
})
