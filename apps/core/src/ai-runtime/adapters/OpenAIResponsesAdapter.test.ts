import { describe, expect, it } from 'vitest'
import openaiResponses from '../__fixtures__/openai-responses-function-call.json'
import { testResolvedProfile } from '../testHelpers'
import { OpenAIResponsesAdapter } from './OpenAIResponsesAdapter'

describe('OpenAIResponsesAdapter', () => {
  it('serializes user images as input_image data URLs and preserves text-only input strings', () => {
    const adapter = new OpenAIResponsesAdapter()
    const profile = testResolvedProfile(
      { provider: 'openai', protocol: 'openai_responses', model: 'gpt-5.1' },
      { provider: 'openai', protocol: 'openai_responses', model: 'gpt-5.1' }
    )
    const runtime_context = {
      tenant_id: 'tenant_1',
      runtime_key: 'test',
      lane: 'chat',
      trace_id: 'trace_1',
    }
    const image = { type: 'image' as const, media_type: 'image/jpeg' as const, data: 'aW1hZ2U=' }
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

    expect(withImage.request.input).toEqual([
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'Read this label.' },
          { type: 'input_image', image_url: 'data:image/jpeg;base64,aW1hZ2U=' },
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
    expect(textOnly.request.input).toEqual([{ role: 'user', content: 'legacy plain text' }])
  })

  it('parses function_call items and preserves response id', () => {
    const adapter = new OpenAIResponsesAdapter()
    const profile = testResolvedProfile(
      { provider: 'openai', protocol: 'openai_responses', model: 'gpt-5.1' },
      { provider: 'openai', protocol: 'openai_responses', model: 'gpt-5.1' }
    )
    const parsed = adapter.parseResponse({
      profile,
      raw_response: openaiResponses,
      previous_messages: [],
      runtime_context: {
        tenant_id: 'tenant_1',
        runtime_key: 'test',
        lane: 'chat',
        trace_id: 'trace_1',
      },
    })
    expect(parsed.tool_calls[0]).toMatchObject({ id: 'call_response_1', name: 'web_search' })
    expect(parsed.protocol_state?.openai_response_id).toBe('resp_123')

    const continuation = adapter.buildToolResultContinuation({
      profile,
      previous_messages: [],
      assistant_message_with_tool_calls: parsed.assistant_message,
      tool_results: [
        {
          tool_call_id: 'call_response_1',
          tool_name: 'web_search',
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
    expect(continuation.request).toMatchObject({ previous_response_id: 'resp_123' })
  })
})
