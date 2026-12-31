import { describe, expect, it } from 'vitest'
import { ToolResultBuilder } from './ToolResultBuilder'

describe('ToolResultBuilder', () => {
  const builder = new ToolResultBuilder()
  const results = [
    {
      tool_call_id: 'call_1',
      tool_name: 'web_search',
      status: 'success' as const,
      content: 'ok',
    },
    {
      tool_call_id: 'call_2',
      tool_name: 'crm_contact_lookup_one',
      status: 'error' as const,
      content: 'bad',
      error: { code: 'NOT_FOUND', message: 'Missing' },
    },
  ]

  it('builds provider-native tool result shapes', () => {
    expect(builder.toOpenAIChatToolMessages(results)[0]).toMatchObject({
      role: 'tool',
      tool_call_id: 'call_1',
      content: 'ok',
    })
    expect(builder.toOpenAIResponsesFunctionOutputs(results)[0]).toMatchObject({
      type: 'function_call_output',
      call_id: 'call_1',
      output: 'ok',
    })
    expect(builder.toAnthropicToolResultBlocks(results)[1]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'call_2',
      is_error: true,
    })
  })
})
