import { describe, expect, it, vi } from 'vitest'
import type { NativeToolTurnInput } from '../../../ai-runtime/gateway/chatTurnGateway'
import { compactNoteInstruction, noteWouldTimeOut, writeCompactNote } from './compactNote'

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

it('remembers a note that ran out of time and asks again only another model or for a smaller request', async () => {
  const chatCompletionWithTools = vi.fn(async () => { throw Object.assign(new Error('deadline'), { code: 'PROVIDER_TIMEOUT' }) })
  expect(await writeCompactNote({ chatCompletionWithTools }, request)).toEqual({ note: null, reason: 'failed', timedOut: true })
  const earlier = { model: 'local', size: 10_000 }
  expect([noteWouldTimeOut(earlier, 'local', 10_000), noteWouldTimeOut(earlier, 'local', 12_000)]).toEqual([true, true])
  expect([noteWouldTimeOut(earlier, 'local', 9_999), noteWouldTimeOut(earlier, 'other', 12_000), noteWouldTimeOut(undefined, 'local', 1)])
    .toEqual([false, false, false])
})

it('ends with the stop when the turn is stopped while the note is written, and hands the signal to the call', async () => {
  const stop = new AbortController()
  const chatCompletionWithTools = vi.fn(async (input: NativeToolTurnInput) => {
    expect(input.signal).toBe(stop.signal)
    stop.abort(new Error('RUN_STOPPED'))
    throw new Error('aborted')
  })
  await expect(writeCompactNote({ chatCompletionWithTools }, request, undefined, stop.signal)).rejects.toThrow('RUN_STOPPED')
})
