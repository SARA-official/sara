import { describe, expect, it } from 'vitest'

import type { ChatMessageView } from '../../model/read-model'
import { CHAT_CLIENT_ROUTE, toStreamHistory, toStreamRequest } from '../send-request'

function messageView(overrides: Partial<ChatMessageView> = {}): ChatMessageView {
  return {
    id: 'message-1',
    threadId: 'thread-1',
    role: 'assistant',
    content: 'Die Kündigungsfrist beträgt drei Monate.',
    semanticType: 'plain',
    messageKey: null,
    messageParams: {},
    supersededByMessageId: null,
    isSuperseded: false,
    createdAt: '2026-08-12T09:00:00.000Z',
    sources: [],
    ...overrides,
  }
}

describe('the history a turn carries', () => {
  it('projects a transcript with a SYSTEM wake at index2 into valid public roles without changing its provenance', () => {
    const user = Object.freeze(
      messageView({ id: 'old-user', role: 'user', content: '  Earlier human text  ' })
    )
    const assistant = Object.freeze(
      messageView({
        id: 'old-assistant',
        role: 'assistant',
        content: '[PROACTIVE WAKE-UP — SYSTEM GENERATED] quoted by the assistant',
      })
    )
    const wake = Object.freeze(
      messageView({
        id: 'wake-carrier',
        role: 'system',
        semanticType: 'system_notice',
        messageKey: 'chat.runtime.proactiveWake',
        messageParams: { proactive_wake_id: 'wake-1' },
        content: '[PROACTIVE WAKE-UP — SYSTEM GENERATED]\n{"wake_id":"wake-1"}',
      })
    )
    const history = Object.freeze([user, assistant, wake])
    const snapshot = JSON.stringify(history)
    const request = toStreamRequest({
      threadId: 'fixed-thread',
      messageId: 'new-human',
      history,
      text: 'New human request',
      enginePresetKey: null,
    })
    expect(request.messages).toEqual([
      { role: 'user', content: user.content },
      { role: 'assistant', content: assistant.content },
      { role: 'user', content: 'New human request' },
    ])
    expect(
      request.messages.every((message) => message.role === 'user' || message.role === 'assistant')
    ).toBe(true)
    expect(request.message_id).toBe('new-human')
    expect(history[2]).toBe(wake)
    expect(wake.role).toBe('system')
    expect(wake.messageParams).toEqual({ proactive_wake_id: 'wake-1' })
    expect(JSON.stringify(history)).toBe(snapshot)
  })

  it('sends the conversation in order, with the new turn last', () => {
    const history = [
      messageView({ id: 'a', role: 'user', content: 'Was steht im Vertrag?' }),
      messageView({ id: 'b', role: 'assistant' }),
    ]

    expect(toStreamHistory(history, 'Und die Frist?')).toEqual([
      { role: 'user', content: 'Was steht im Vertrag?' },
      { role: 'assistant', content: 'Die Kündigungsfrist beträgt drei Monate.' },
      { role: 'user', content: 'Und die Frist?' },
    ])
  })

  it('leaves out a row that has no body of its own', () => {
    /* A key-addressed notice is assembled in the reader's language at render time, so sending it
       would put one locale's chrome into the model's history. */
    const history = [
      messageView({
        id: 'notice',
        content: null,
        messageKey: 'chat.runtime.capabilityHandoff',
        semanticType: 'capability_handoff',
      }),
      messageView({ id: 'blank', content: '   ' }),
    ]

    expect(toStreamHistory(history, 'Weiter')).toEqual([{ role: 'user', content: 'Weiter' }])
  })
})

describe('the stream request', () => {
  const base = {
    threadId: 'thread-1',
    messageId: 'message-sent',
    history: [] as ChatMessageView[],
    text: 'Eine Frage',
  }

  it('keys the turn to the persisted user message and names the surface', () => {
    expect(toStreamRequest({ ...base, enginePresetKey: null })).toEqual({
      threadId: 'thread-1',
      message_id: 'message-sent',
      messages: [{ role: 'user', content: 'Eine Frage' }],
      context_type: 'none',
      context_id: null,
      client_route: CHAT_CLIENT_ROUTE,
    })
  })

  it('carries a chosen preset and omits the field when none is chosen', () => {
    expect(toStreamRequest({ ...base, enginePresetKey: 'deep' })).toMatchObject({
      engine_preset: 'deep',
    })
    expect(toStreamRequest({ ...base, enginePresetKey: null })).not.toHaveProperty('engine_preset')
  })

  it('sends no mode, so the transport applies the workspace default', () => {
    expect(toStreamRequest({ ...base, enginePresetKey: null })).not.toHaveProperty('mode')
  })
})

describe('submit-time stream correlation', () => {
  it('can carry the existing submit key before a message id exists', () => {
    const request = toStreamRequest({
      threadId: 'thread-1',
      messageRequestKey: 'same-submit-key',
      history: [],
      text: 'Hello',
      enginePresetKey: null,
    })
    expect(request.message_request_key).toBe('same-submit-key')
    expect(request).not.toHaveProperty('message_id')
  })
})
