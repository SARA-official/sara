import { describe, expect, it } from 'vitest'
import { describeProviderRequestShape } from './providerRequestShape'

const tools = [{ type: 'function', function: { name: 'workspace_read' } }]

function assistantCalls(...ids: string[]) {
  return {
    role: 'assistant',
    content: null,
    tool_calls: ids.map((id) => ({
      id,
      type: 'function',
      function: { name: 'workspace_read', arguments: '{}' },
    })),
  }
}

function toolResult(id: string) {
  return { role: 'tool', tool_call_id: id, content: '{"items":[]}' }
}

describe('provider request shape self-check', () => {
  it('passes the two-round parallel tool transcript the chat loop actually sends', () => {
    // Mirrors the shape of the failing run measured on 2026-09-01 (run c2cbbc6b): two rounds of
    // three parallel workspace_read calls. This is the control -- it must report nothing, so a
    // violation on a real payload means a real defect rather than an over-strict checker.
    const request = {
      model: 'deepseek-v4-flash',
      tools,
      messages: [
        { role: 'system', content: 'system prompt' },
        { role: 'user', content: 'Fuellen wir dein Wissen ueber Nora.' },
        assistantCalls('call_00_a', 'call_01_a', 'call_02_a'),
        toolResult('call_00_a'),
        toolResult('call_01_a'),
        toolResult('call_02_a'),
        assistantCalls('call_00_b', 'call_01_b', 'call_02_b'),
        toolResult('call_00_b'),
        toolResult('call_01_b'),
        toolResult('call_02_b'),
      ],
    }
    expect(describeProviderRequestShape(request)).toEqual([])
  })

  it('names a tool message whose assistant tool_calls anchor was dropped', () => {
    const request = {
      tools,
      messages: [{ role: 'user', content: 'hi' }, toolResult('call_00_a')],
    }
    expect(describeProviderRequestShape(request)).toContain(
      'TOOL_MESSAGE_WITHOUT_ASSISTANT_TOOL_CALLS'
    )
  })

  it('names a tool block interrupted by a diagnostic message', () => {
    // The runtime can push a [SYSTEM DIAGNOSTIC] user message between the assistant tool call and
    // its results; that separation is invalid for chat-completions providers.
    const request = {
      tools,
      messages: [
        assistantCalls('call_00_a'),
        { role: 'user', content: '[SYSTEM DIAGNOSTIC]: ...' },
        toolResult('call_00_a'),
      ],
    }
    const violations = describeProviderRequestShape(request)
    expect(violations).toContain('ASSISTANT_TOOL_CALL_WITHOUT_RESULT')
    expect(violations).toContain('TOOL_MESSAGE_WITHOUT_ASSISTANT_TOOL_CALLS')
  })

  it('names an unanswered tool call and a duplicate id', () => {
    expect(
      describeProviderRequestShape({
        tools,
        messages: [assistantCalls('call_00_a', 'call_01_a'), toolResult('call_00_a')],
      })
    ).toContain('ASSISTANT_TOOL_CALL_WITHOUT_RESULT')

    expect(
      describeProviderRequestShape({
        tools,
        messages: [
          assistantCalls('dup'),
          toolResult('dup'),
          assistantCalls('dup'),
          toolResult('dup'),
        ],
      })
    ).toContain('DUPLICATE_TOOL_CALL_ID')
  })

  it('names tool history left in the transcript after the tool surface went empty', () => {
    const request = {
      messages: [assistantCalls('call_00_a'), toolResult('call_00_a')],
    }
    expect(describeProviderRequestShape(request)).toContain('TOOL_CALLS_PRESENT_WITHOUT_TOOLS')
  })

  it('names a non-string tool content and an empty assistant turn', () => {
    const request = {
      tools,
      messages: [
        assistantCalls('call_00_a'),
        { role: 'tool', tool_call_id: 'call_00_a', content: { items: [] } },
        { role: 'assistant', content: null },
      ],
    }
    const violations = describeProviderRequestShape(request)
    expect(violations).toContain('TOOL_MESSAGE_CONTENT_NOT_STRING')
    expect(violations).toContain('ASSISTANT_EMPTY_WITHOUT_TOOL_CALLS')
  })

  it('reports an empty tools array, which chat-completions servers reject', () => {
    expect(
      describeProviderRequestShape({ tools: [], messages: [{ role: 'user', content: 'hi' }] })
    ).toContain('EMPTY_TOOLS_ARRAY')
  })

  it('returns nothing for payloads it does not model, rather than false violations', () => {
    expect(describeProviderRequestShape(null)).toEqual([])
    expect(describeProviderRequestShape({ model: 'claude', system: 'x' })).toEqual([])
    expect(describeProviderRequestShape({ input: [] })).toEqual([])
  })

  it('emits only vocabulary codes, never request or user content', () => {
    const violations = describeProviderRequestShape({
      messages: [
        { role: 'user', content: 'private prompt with sk-secret' },
        toolResult('call_00_a'),
      ],
    })
    expect(violations.length).toBeGreaterThan(0)
    expect(JSON.stringify(violations)).not.toMatch(/secret|private|call_00_a/i)
    for (const code of violations) expect(code).toMatch(/^[A-Z_]+$/)
  })
})
