import { describe, expect, it } from 'vitest'

import { toChatMessageContract, toChatMessageReadModel } from '@/lib/api/chat-read-model'
import { encodeChatResponseChoices } from '@sara/contracts'

import {
  nameChatAnswers,
  toChatMessageView,
  toChatMessageViews,
  toChatSourceViews,
  toChatThreadView,
} from '../chat-read-model'

const HISTORICAL_ROW = {
  id: 'message-1',
  thread_id: 'thread-1',
  role: 'assistant',
  content: 'Reading the supplier contract',
  created_at: '2026-08-12T09:00:00.000Z',
}

describe('transport mapper', () => {
  it('hides companion server carriers and carries only the page label into human turn details', () => {
    const rows = [
      { ...HISTORICAL_ROW, id: 'notice-1', role: 'system', semantic_type: 'system_notice',
        message_key: 'chat.runtime.companionContext', content: 'INVISIBLE SERVER DATA',
        message_params: { companion_context: { path: '/contacts/private-id',
          object: { type: 'contact', id: 'private-id' }, area_label: 'Kontakte', page_title: 'Testperson' } } },
      { ...HISTORICAL_ROW, id: 'question-1', role: 'user', content: 'Wer ist hier?' },
      { ...HISTORICAL_ROW, id: 'answer-1' },
    ]
    const messages = toChatMessageViews(rows)
    expect(messages.map(message => message.id)).toEqual(['question-1', 'answer-1'])
    expect(messages[0].messageParams.companion_page_label).toBe('Kontakte › Testperson')
    expect(JSON.stringify(messages)).not.toContain('private-id')
    expect(JSON.stringify(messages)).not.toContain('INVISIBLE SERVER DATA')
    expect(toChatMessageViews([rows[1], rows[2]])[0].messageParams).not.toHaveProperty('companion_page_label')
  })
  it('defaults a row that predates the semantic columns to plain', () => {
    expect(toChatMessageReadModel(HISTORICAL_ROW)).toEqual({
      id: 'message-1',
      thread_id: 'thread-1',
      role: 'assistant',
      content: 'Reading the supplier contract',
      details: null,
      semantic_type: 'plain',
      message_key: null,
      message_params: {},
      superseded_by_message_id: null,
    })
  })

  it('preserves an unrecognised semantic type so the renderer can report it', () => {
    expect(
      toChatMessageReadModel({ ...HISTORICAL_ROW, semantic_type: 'future_type' }).semantic_type
    ).toBe('future_type')
  })

  it('narrows an unrecognised semantic type when the strict contract is required', () => {
    expect(
      toChatMessageContract({ ...HISTORICAL_ROW, semantic_type: 'future_type' }).semantic_type
    ).toBe('plain')
  })

  it('keeps only contract scalars in message params', () => {
    expect(
      toChatMessageReadModel({
        ...HISTORICAL_ROW,
        message_key: 'chat.runtime.capabilityHandoff',
        message_params: { runId: 'run-1', count: 2, ok: true, empty: null, nested: {} },
      }).message_params
    ).toEqual({ runId: 'run-1', count: 2, ok: true, empty: null })
  })

  it('lifts reserved serialized choices into the typed contract without changing prose', () => {
    const choices = [
      { label: 'Als Entwurf fortfahren', value: 'Bitte als Entwurf vorbereiten.' },
      { label: 'Empfänger ändern', value: 'Bitte den Empfänger auf team@example.test ändern.' },
    ]
    const row = {
      ...HISTORICAL_ROW,
      content: 'Soll ich den Entwurf für Anna vorbereiten?',
      message_params: {
        unrelated: 'kept',
        response_choices: encodeChatResponseChoices(choices),
      },
    }

    expect(toChatMessageReadModel(row)).toMatchObject({
      content: 'Soll ich den Entwurf für Anna vorbereiten?',
      response_choices: choices,
      message_params: { unrelated: 'kept' },
    })
    expect(toChatMessageView(row)).toMatchObject({ responseChoices: choices })
  })

  it('ignores malformed serialized choices rather than exposing untyped message params', () => {
    const readModel = toChatMessageReadModel({
      ...HISTORICAL_ROW,
      message_params: { response_choices: '[{"label":"Missing value"}]' },
    })

    expect(readModel).not.toHaveProperty('response_choices')
    expect(readModel.message_params).toEqual({})
  })

  it('does not expose assistant choice metadata on a non-assistant row', () => {
    const readModel = toChatMessageReadModel({
      ...HISTORICAL_ROW,
      role: 'user',
      message_params: {
        response_choices: encodeChatResponseChoices([{ label: 'Continue', value: 'Continue.' }]),
      },
    })

    expect(readModel).not.toHaveProperty('response_choices')
    expect(readModel.message_params).toEqual({})
  })

  it('survives a malformed row without throwing', () => {
    expect(toChatMessageReadModel({} as Record<string, unknown>)).toMatchObject({
      id: '',
      role: 'assistant',
      content: null,
      semantic_type: 'plain',
    })
  })
})

describe('feature read model', () => {
  it('maps one message and keeps stored content untouched', () => {
    const view = toChatMessageView({
      ...HISTORICAL_ROW,
      semantic_type: 'system_notice',
      message_key: 'chat.states.empty',
      message_params: { count: 0 },
      superseded_by_message_id: 'message-2',
    })

    expect(view).toMatchObject({
      id: 'message-1',
      threadId: 'thread-1',
      role: 'assistant',
      content: 'Reading the supplier contract',
      semanticType: 'system_notice',
      messageKey: 'chat.states.empty',
      messageParams: { count: 0 },
      supersededByMessageId: 'message-2',
      isSuperseded: false,
      createdAt: '2026-08-12T09:00:00.000Z',
      runtimeEvents: [],
    })
  })

  it('keeps Core-derived traces disjoint on their owning assistant messages', () => {
    const views = toChatMessageViews([
      {
        ...HISTORICAL_ROW,
        id: 'assistant-a',
        runtime_trace: {
          log: [
            {
              run_id: 'run-a',
              step_index: 2,
              tool_name: 'search_emails',
              phase: 'completed',
              status_key: 'completed',
              state: 'complete',
              liveness: 'terminal',
              presentation_scope: 'primary',
              occurred_at: '2026-08-12T09:00:01.000Z',
            },
          ],
        },
      },
      {
        ...HISTORICAL_ROW,
        id: 'assistant-b',
        runtime_trace: {
          log: [
            {
              run_id: 'run-b',
              step_index: 7,
              tool_name: 'search_contacts',
              phase: 'running',
              status_key: 'running',
              state: 'running',
              liveness: 'healthy',
              presentation_scope: 'primary',
              occurred_at: '2026-08-12T09:01:01.000Z',
            },
          ],
        },
      },
    ])

    expect(views[0].runtimeEvents).toEqual([
      expect.objectContaining({ sequence: 2, toolName: 'search_emails', phase: 'completed' }),
    ])
    expect(views[1].runtimeEvents).toEqual([
      expect.objectContaining({ sequence: 7, toolName: 'search_contacts', phase: 'running' }),
    ])
  })

  it('fails closed for empty, malformed, and non-assistant traces', () => {
    expect(
      toChatMessageView({ ...HISTORICAL_ROW, runtime_trace: { log: [] } }).runtimeEvents
    ).toEqual([])
    expect(
      toChatMessageView({ ...HISTORICAL_ROW, runtime_trace: { log: 'not-an-array' } }).runtimeEvents
    ).toEqual([])
    expect(
      toChatMessageView({
        ...HISTORICAL_ROW,
        role: 'user',
        runtime_trace: { log: [{ phase: 'completed' }] },
      }).runtimeEvents
    ).toEqual([])
  })

  it('keeps malformed trace entries in the collapsed diagnostic boundary', () => {
    const events = toChatMessageView({
      ...HISTORICAL_ROW,
      runtime_trace: { log: [null, {}, 'bad'] },
    }).runtimeEvents

    expect(events).toEqual([
      expect.objectContaining({ presentationScope: 'debug', namesStep: false }),
    ])
  })

  it('resolves the supersede chain while mapping a thread', () => {
    const views = toChatMessageViews([
      { ...HISTORICAL_ROW, id: 'a', superseded_by_message_id: 'b' },
      { ...HISTORICAL_ROW, id: 'b' },
    ])

    expect(views.map((view) => [view.id, view.isSuperseded])).toEqual([
      ['a', true],
      ['b', false],
    ])
  })

  it('numbers sources in backend order and leaves their text in the source language', () => {
    const sources = toChatSourceViews([
      { title: 'Rahmenvertrag 2024', url: 'https://example.test/a', purpose: 'source' },
      { title: 'Dossier', purpose: 'result', description: 'Zitat aus dem Vertrag' },
      { title: 'Unreachable', purpose: 'unsupported_value' },
    ])

    expect(sources.map((source) => [source.ordinal, source.title, source.purpose])).toEqual([
      [1, 'Rahmenvertrag 2024', 'source'],
      [2, 'Dossier', 'result'],
      [3, 'Unreachable', 'source'],
    ])
    expect(sources[1].excerpt).toBe('Zitat aus dem Vertrag')
  })

  it('shows a server-issued citation number and otherwise keeps positional numbering', () => {
    const numbers = (role: string, sources: unknown[]) =>
      toChatMessageViews([{ ...HISTORICAL_ROW, role, sources }])[0]!.sources.map((source) => source.ordinal)
    const card = (citation_number?: unknown) => ({ title: 'Record', citation_number })

    expect(numbers('assistant', [card(57), card(58)])).toEqual([57, 58])
    expect(numbers('assistant', [card(57), card()])).toEqual([57, 2])
    expect(numbers('assistant', [card(), card()])).toEqual([1, 2])
    expect(numbers('assistant', [card('57'), card(0), card(1.5)])).toEqual([1, 2, 3])
    expect(numbers('assistant', [card(5), card(5)])).toEqual([1, 2])
    expect(numbers('assistant', [card(2), card()])).toEqual([1, 2])
    expect(numbers('user', [card(57), card(58)])).toEqual([1, 2])
  })

  it('maps a thread row', () => {
    expect(
      toChatThreadView({
        id: 'thread-1',
        title: 'Supplier review',
        is_archived: false,
        updated_at: '2026-08-12T10:00:00.000Z',
        message_count: 7,
      })
    ).toEqual({
      id: 'thread-1',
      title: 'Supplier review',
      isArchived: false,
      updatedAt: '2026-08-12T10:00:00.000Z',
      messageCount: 7,
    })
  })
})


describe('Proactive wake run association', () => {
  it('keeps the server association on a system carrier, without pretending it is its authored run', () => {
    const view = toChatMessageView({ ...HISTORICAL_ROW, role: 'system', semantic_type: 'system_notice', proactive_wake_run_id: 'wake-run' })
    expect(view.proactiveWakeRunId).toBe('wake-run')
    expect(view.agentSessionRunId).toBeNull()
  })
  it('adds no field to ordinary historical messages', () => {
    expect(toChatMessageView(HISTORICAL_ROW)).not.toHaveProperty('proactiveWakeRunId')
  })
})

describe('an answer of another chat as a source', () => {
  it('is named by that chat and the time of the answer, in the words of the reader', () => {
    const message = toChatMessageView({ id: 'm', thread_id: 't', role: 'assistant', content: 'See [1].', sources: [
      { entity_type: 'chat_message', entity_id: 'chat_message:a', title: 'Planning', url: '/chat?conversation=other&message=a',
        as_of: '2026-12-30T02:01:00.000Z', tool: 'workspace_read', citation_number: 1 },
      { entity_type: 'note', entity_id: 'note:b', title: 'Note', as_of: '2026-12-30T02:01:00.000Z' },
    ] })
    const named = nameChatAnswers(message, (chat, at) => `Answer in ${chat}, ${at}`)
    expect(named.sources.map((source) => source.title)).toEqual(['Answer in Planning, 2026-12-30T02:01:00.000Z', 'Note'])
    const plain = { ...message, sources: message.sources.slice(1) }
    expect(nameChatAnswers(plain, () => 'x')).toBe(plain)
  })
})
