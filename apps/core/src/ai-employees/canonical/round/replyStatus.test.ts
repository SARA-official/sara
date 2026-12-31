import { expect, it, vi } from 'vitest'

const { provider, publish } = vi.hoisted(() => ({ provider: vi.fn(), publish: vi.fn(() => true) }))
vi.mock('../runtime/serverEnvelopeNeutralization', () => ({ dispatchNeutralizedServerEnvelopes: provider }))
vi.mock('../session/memory', () => ({ captureChatMemory: () => ({}) }))
vi.mock('../../../services/chat/ChatPhaseRealtimeService', () => ({ publishChatPhaseRealtimeEvent: publish }))
const thinking = vi.hoisted(() => ({ consume: vi.fn(), endRound: vi.fn(async () => undefined), stop: vi.fn() }))
vi.mock('./thinking', () => ({ createThinkingStream: () => thinking }))
vi.mock('../promptContext', () => ({ loadCanonicalPromptPreferences: async () => ({ chat_live_thinking: null }) }))
const { createDispatch } = await import('./dispatch')

const key = { agentId: 'agent', tenantId: 'tenant', threadId: 'thread', turnId: 'turn', sessionId: 'session', actorId: 'actor', messageId: 'message' }
const active = () => ({ runId: 'run', run: {}, session: { compaction_generation: 0 }, signal: new AbortController().signal }) as never
const create = () => createDispatch({ key, userText: 'q', history: [] } as never, active(),
  { referenceStore: {} } as never, {} as never)

it('reports the start of the reply once per round and never a word of it', async () => {
  provider.mockImplementation(async (_ai, _state, _db, { onStreamDelta }) => {
    expect(onStreamDelta({ type: 'reasoning', text: 'secret thought' })).toBe(false)
    expect(publish).not.toHaveBeenCalled()
    expect(onStreamDelta({ type: 'tool_call', index: 0, name: 'chat_message_create', arguments: '{"content":"secret' })).toBe(false)
    expect(onStreamDelta({ type: 'tool_call', index: 0, arguments: ' answer"}' })).toBe(false)
    return {}
  })
  await create().ask(async () => undefined, async () => undefined)
  expect(publish).toHaveBeenCalledOnce()
  // Thinking takes its own path. No piece of the answer enters it.
  expect(thinking.consume.mock.calls).toEqual([['secret thought']])
  expect(thinking.endRound).toHaveBeenCalledOnce()
  expect(publish).toHaveBeenCalledWith({ tenantId: 'tenant', threadId: 'thread', sessionId: 'session', chatTurnId: 'turn',
    sourceMessageId: 'message', eventId: 'chat.reply.writing:run:1', toolName: 'chat_message_create', phase: 'started', status: 'running' })
  expect(JSON.stringify(publish.mock.calls)).not.toContain('secret')
})

it('stays silent while the model only reads', async () => {
  publish.mockClear()
  provider.mockImplementation(async (_ai, _state, _db, { onStreamDelta }) => {
    onStreamDelta({ type: 'content', text: ' \n' })
    onStreamDelta({ type: 'tool_call', index: 0, name: 'sara_code_mode' })
    return {}
  })
  await create().ask(async () => undefined, async () => undefined)
  expect(publish).not.toHaveBeenCalled()
})

it('writes a request again when the check beside it brought other rules, and sends only that one', async () => {
  thinking.stop.mockClear()
  const start = { key, userText: 'old rules', history: [] }, sent: string[] = []
  provider.mockReset().mockImplementation(async (_ai, _state, _db, { messages, beforeSend }) => {
    const text = messages[0].content
    await beforeSend()
    sent.push(text)
    return {}
  })
  const { ask, messages } = createDispatch(start as never, active(),
    { referenceStore: {} } as never, {} as never)
  await ask(async () => undefined, async () => { start.userText = 'new rules' })
  expect(sent).toEqual(['new rules'])
  expect(provider).toHaveBeenCalledTimes(2)
  expect(messages).toHaveLength(1)
  // The live thinking goes on. A refused check still ends it, and is not repeated.
  expect(thinking.stop).not.toHaveBeenCalled()
  await expect(ask(async () => undefined, async () => { throw new Error('refused') })).rejects.toThrow('refused')
  expect(provider).toHaveBeenCalledTimes(3)
  expect(thinking.stop).toHaveBeenCalledOnce()
})

it('sends a request that was written when a check built the same conversation again, and writes it anew for other words', async () => {
  const history = (last: string) => [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: last }]
  const start = { key, userText: 'q', history: history('answer') }
  provider.mockReset().mockImplementation(async (_ai, _state, _db, { beforeSend }) => { await beforeSend(); return {} })
  const { ask, messages } = createDispatch(start as never, active(),
    { referenceStore: {} } as never, {} as never)
  await ask(async () => undefined, async () => { start.history = history('answer') })
  expect(provider).toHaveBeenCalledTimes(1)
  await ask(async () => undefined, async () => { start.history = history('withheld') })
  expect(provider).toHaveBeenCalledTimes(3)
  expect(messages.map(row => row.content)).toEqual(['earlier', 'withheld', 'q'])
})
