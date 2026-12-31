import { beforeEach, describe, expect, it, vi } from 'vitest'
import { chatFocusSchema, normalizeChatFocus, conversationFocus } from '../../../services/chat/ChatTurnFocus'
import { chatMessageCreateExecutionSchema, exposedToolSchemas } from '../tools/schemas'
import { enrichChatMessageCreatePayload } from '../runtime/tool-execution/payloadEnrichment'
import { createDispatch } from './dispatch'

const provider = vi.hoisted(() => vi.fn())
vi.mock('../runtime/serverEnvelopeNeutralization', () => ({ dispatchNeutralizedServerEnvelopes: provider }))
vi.mock('../session/memory', () => ({ captureChatMemory: () => ({}) }))

const id = '3de90da0-6c66-46c9-8087-ed16859d11e2'
const focus = {
  subject: 'Changes', latest_report_or_proposal: null, question: null, options: [], status: 'done',
  sources: Array.from({ length: 11 }, (_, i) => ({ ref: 'Report ' + i, as_of: i ? '2026-12-22' : null })),
}
const content = 'An intact answer. '.repeat(129) + 'Final sentence.'
const reply = { content, sources: focus.sources.map(({ ref }) => ({ ref })), focus }

describe('one source spelling on the wire, durable conversation focus', () => {
  beforeEach(() => { provider.mockReset() })

  it('preserves the full answer, every source, order and data date', () => {
    const payload = exposedToolSchemas.chat_message_create.parse(reply)
    const result = chatMessageCreateExecutionSchema.parse(enrichChatMessageCreatePayload({
      payload, hiddenFields: { thread_id: id }, pendingUserMessageIds: [id],
      agentSessionId: id, agentSessionRunId: id, chatTurnId: id,
    }))
    expect(result.content).toBe(content)
    expect(result.sources).toEqual(reply.sources)
    expect(result.focus?.sources).toEqual(focus.sources.map(({ ref, as_of }) => ({ reference: ref, as_of })))
    expect(normalizeChatFocus(result.focus)).toEqual(result.focus)
  })

  it.each(['ref', 'reference'])('retains the historical focus and scope with %s', key => {
    const message = { thread_id: 'thread', chat_turn_id: 'turn', content: '', created_at: new Date() }
    const saved = { ...focus, user_id: 'user', thread_id: 'thread', turn_id: 'turn', branch: 'main',
      task: 'Compare', request_id: 'q', answer_id: 'a', sources: [{ [key]: 'December report', as_of: '2026-12-22', old_label: 'archive' }] }
    const messages = [
      { ...message, id: 'q', role: 'user' },
      { ...message, id: 'a', role: 'assistant', focus_request_id: 'q', message_params: { focus: saved } },
    ]
    expect(conversationFocus(messages, 'user', 'thread', 'main')?.markdown)
      .toContain('Source: December report · data as of 2026-12-22')
    expect(conversationFocus(messages, 'other', 'thread', 'main')).toBeUndefined()
  })

  it('does not reintroduce a malformed or misbound focus via transcript fallback', () => {
    const message = { thread_id: 'thread', chat_turn_id: 'turn', content: 'Do not expose', created_at: new Date() }
    for (const saved of [{ ...focus, user_id: 'other' }, { ...focus, task: 'Compare', sources: [{}] }]) {
      const messages = [
        { ...message, id: 'q', role: 'user' },
        { ...message, id: 'a', role: 'assistant', focus_request_id: 'q', message_params: { focus: saved } },
      ]
      expect(conversationFocus(messages, 'user', 'thread', 'main')).toBeUndefined()
    }
  })

  it.each([{ ref: 'A', reference: 'B', as_of: null }, { as_of: null }, { ref: 123, as_of: null }])(
    'does not invent a reference or choose between conflicting sources', source => {
      expect(chatFocusSchema.safeParse(normalizeChatFocus({ ...focus, sources: [source] })).success).toBe(false)
    })

  it('rejects conflicting top-level source aliases before admission and at the writer', () => {
    for (const [source, valid] of [
      [{ ref: 'A', reference: 'B' }, false], [{ ref: 'A', reference: 'A' }, true],
      [{ ref: 'A' }, true], [{ reference: 'A' }, true], ['A', true],
    ] as const) {
      const proposed = { content, sources: [source] }
      expect(exposedToolSchemas.chat_message_create.safeParse(proposed).success).toBe(valid)
      expect(chatMessageCreateExecutionSchema.safeParse({ ...proposed, thread_id: id,
        agent_session_id: id, agent_session_run_id: id }).success).toBe(valid)
    }
  })

  it('never exposes a draft before a late invalid field or an incomplete generation', async () => {
    const onText = vi.fn()
    const active = { signal: new AbortController().signal, onText }
    const { ask } = createDispatch({ key: {} } as never, active as never, {} as never, {} as never)
    provider.mockImplementation(async (_ai, _state, _db, { onStreamDelta }) => {
      await onStreamDelta({ type: 'start', attemptId: 'attempt' })
      await onStreamDelta({ type: 'tool_call', name: 'chat_message_create', id, index: 0,
        arguments: JSON.stringify({ content }).slice(0, -1) })
      return { toolCalls: [], stopReason: 'length' }
    })
    await expect(ask(vi.fn())).rejects.toThrow('CHAT_INCOMPLETE_MODEL_OUTPUT')
    expect(onText).not.toHaveBeenCalled()
  })
})
