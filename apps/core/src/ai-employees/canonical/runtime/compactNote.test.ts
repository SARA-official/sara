import { describe, expect, it, vi } from 'vitest'
import type { NativeToolTurnInput } from '../../../ai-runtime/gateway/chatTurnGateway'
import { compactNoteInstruction, writeCompactNote } from './compactNote'

const request: NativeToolTurnInput = {
  messages: [{ role: 'user', content: 'Live message' }], systemPrompt: 'Stable rules',
  tools: [{ name: 'workspace_read', inputSchema: {}, description: 'Read' }],
  runtimeContext: { tenant_id: 'tenant', user_id: 'user', thread_id: 'thread', lane: 'chat',
    runtime_key: 'canonical_agent.chat', trace_id: 'run' },
  beforeSend: vi.fn(async () => {}), inspectMainInput: vi.fn(), onStreamDelta: vi.fn(),
  chatWire: { freezeTools: vi.fn(), persistPrefix: vi.fn() },
}
const messages = [{ role: 'user' as const, content: 'Previous note and earlier lines' },
  { role: 'assistant' as const, content: 'Most recent answer' }, ...request.messages]
const complete = { provider: 'openai' as const, stopReason: 'final', content: 'Working note', toolCalls: [] }

describe('private working note', () => {
  it('retains the selected gateway and the source check with identical tools but no live callbacks or transcript writes', async () => {
    const chatCompletionWithTools = vi.fn(async (input: NativeToolTurnInput) => {
      await input.beforeSend!()
      return complete
    })
    expect(await writeCompactNote({ chatCompletionWithTools }, { ...request, messages })).toEqual({ note: complete.content, reason: null })
    expect(chatCompletionWithTools).toHaveBeenCalledWith({
      messages: [...messages, { role: 'user', content: compactNoteInstruction }], tools: request.tools, beforeSend: request.beforeSend,
      chatWire: { freezeTools: expect.any(Function), persistPrefix: expect.any(Function) },
      systemPrompt: request.systemPrompt,
      runtimeContext: { ...request.runtimeContext, metadata: { workload: 'chat.compact_note' } },
    })
    const sent = chatCompletionWithTools.mock.calls[0]![0]
    const tools = JSON.stringify(request.tools)
    expect(await sent.chatWire!.freezeTools(tools)).toBe(tools)
    await sent.chatWire!.persistPrefix({ messagesJson: [], model: 'selected', protocol: 'chat' })
    expect(request.chatWire!.persistPrefix).not.toHaveBeenCalled()
    expect(request.chatWire!.freezeTools).not.toHaveBeenCalled()
    expect(request.beforeSend).toHaveBeenCalledOnce()
  })

  it('keeps partial text and gateway errors out of the conversation', async () => {
    for (const change of [{ stopReason: 'length' }, { stopReason: 'unknown' }, { outputLimitReached: { limitTokens: null } },
      { toolCalls: [{ id: 'tool', name: 'read', arguments: {} }] }, { content: '  ' }]) {
      const ai = { chatCompletionWithTools: async () => ({ ...complete, ...change }) }
      expect(await writeCompactNote(ai, request)).toEqual({ note: null, reason: 'content' in change ? 'empty' : 'unfinished' })
    }
    const ai = { chatCompletionWithTools: async () => { throw new Error('Private provider error') } }
    expect(await writeCompactNote(ai, request)).toEqual({ note: null, reason: 'failed' })
  })
})
