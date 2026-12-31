import { describe, expect, it } from 'vitest'

import {
  DUPLICATE_VISIBLE_CHAT_REPLY_TOOL_RESULT,
  enrichChatMessageCreatePayload,
  enrichWorkspaceEvidenceReportPayload,
  readPendingUserMessageIds,
  resolveDuplicateVisibleChatReplyRefusal,
} from './payloadEnrichment'

describe('resolveDuplicateVisibleChatReplyRefusal', () => {
  const base = {
    sourceType: 'chat' as const,
    toolName: 'chat_message_create',
    chatMessagesCreated: 0,
    isFirstVisibleReplyInDispatchGroup: true,
  }

  it('allows the first visible reply of a wakeup', () => {
    expect(resolveDuplicateVisibleChatReplyRefusal(base)).toBeNull()
  })

  it('refuses a reply once one was already written this wakeup', () => {
    expect(resolveDuplicateVisibleChatReplyRefusal({ ...base, chatMessagesCreated: 1 })).toBe(
      DUPLICATE_VISIBLE_CHAT_REPLY_TOOL_RESULT
    )
  })

  it('refuses a second chat_message_create inside the same batch', () => {
    expect(
      resolveDuplicateVisibleChatReplyRefusal({
        ...base,
        isFirstVisibleReplyInDispatchGroup: false,
      })
    ).toBe(DUPLICATE_VISIBLE_CHAT_REPLY_TOOL_RESULT)
  })

  it('never refuses a tool that is not the visible chat reply', () => {
    expect(
      resolveDuplicateVisibleChatReplyRefusal({
        ...base,
        toolName: 'crm_contact_search_text',
        chatMessagesCreated: 3,
        isFirstVisibleReplyInDispatchGroup: false,
      })
    ).toBeNull()
  })

  it('never refuses outside the chat source, where there is no visible reply to duplicate', () => {
    for (const sourceType of ['task', 'chore', 'research'] as const) {
      expect(
        resolveDuplicateVisibleChatReplyRefusal({
          ...base,
          sourceType,
          chatMessagesCreated: 2,
          isFirstVisibleReplyInDispatchGroup: false,
        })
      ).toBeNull()
    }
  })
})

describe('enrichChatMessageCreatePayload', () => {
  const base = {
    payload: { content: 'hello' } as Record<string, unknown>,
    hiddenFields: { thread_id: 'thread-1' } as Record<string, unknown>,
    pendingUserMessageIds: ['msg-1', 'msg-2'],
    agentSessionId: 'session-1',
    agentSessionRunId: 'run-1',
  }

  it('injects the server-owned session, run and thread fields', () => {
    expect(enrichChatMessageCreatePayload(base)).toMatchObject({
      content: 'hello',
      thread_id: 'thread-1',
      agent_session_id: 'session-1',
      agent_session_run_id: 'run-1',
    })
  })

  it('fills an empty reasoning_content from the thinking collected in the stream', () => {
    expect(
      enrichChatMessageCreatePayload({ ...base, reasoningText: 'Collected thinking' }).reasoning_content
    ).toBe('Collected thinking')
    for (const empty of [null, '', undefined]) {
      expect(
        enrichChatMessageCreatePayload({
          ...base,
          payload: { ...base.payload, reasoning_content: empty },
          reasoningText: 'Collected thinking',
        }).reasoning_content
      ).toBe('Collected thinking')
    }
  })

  it('keeps a model-set reasoning_content untouched', () => {
    expect(
      enrichChatMessageCreatePayload({
        ...base,
        payload: { ...base.payload, reasoning_content: 'Model reasoning' },
        reasoningText: 'Collected thinking',
      }).reasoning_content
    ).toBe('Model reasoning')
  })

  it('writes null when neither the model nor the stream produced thinking', () => {
    expect(enrichChatMessageCreatePayload(base).reasoning_content).toBeNull()
  })

  it('injects the pending user messages as the reply target', () => {
    expect(enrichChatMessageCreatePayload(base).reply_to_user_message_ids).toEqual([
      'msg-1',
      'msg-2',
    ])
    expect(
      enrichChatMessageCreatePayload({
        ...base,
        payload: { ...base.payload, reply_to_user_message_ids: [] },
      }).reply_to_user_message_ids
    ).toEqual(['msg-1', 'msg-2'])
  })

  /**
   * The defect this pair pins. `reply_to_user_message_ids` used to be `modelSupplied ?? pending`,
   * so a non-empty model-supplied array won outright — and measured against the shared database
   * on 2026-08-31, 31 of the 45 distinct ids the model supplied since 2026-08-01 were not chat
   * messages at all. That value reaches `chat_threads.last_processed_user_message_id` and the
   * `agent_session_pending_event` drain, so it could point a thread at a message that does not
   * exist and mark a genuine unanswered user message processed.
   */
  it('discards a model-supplied reply target: the server value wins (invariant I8)', () => {
    expect(
      enrichChatMessageCreatePayload({
        ...base,
        payload: { ...base.payload, reply_to_user_message_ids: ['msg-9'] },
      }).reply_to_user_message_ids
    ).toEqual(['msg-1', 'msg-2'])
  })

  it('injects chat_turn_id unconditionally, as an explicit null when the wakeup has no turn', () => {
    expect(enrichChatMessageCreatePayload(base).chat_turn_id).toBeNull()
    expect(enrichChatMessageCreatePayload({ ...base, chatTurnId: null }).chat_turn_id).toBeNull()
    expect(enrichChatMessageCreatePayload({ ...base, chatTurnId: 'turn-1' })).toMatchObject({
      chat_turn_id: 'turn-1',
    })
  })

  /**
   * The null-turn path was the reachable half of the same defect: injection used to be
   * `...(chatTurnId ? { chat_turn_id } : {})`, so on a wakeup without a turn — 22 of 207 chat runs
   * over 11 days — the model's copied value survived and flipped `executePlan`'s
   * `usesCanonicalTurnFinalizer` branch onto a turn the runtime is not running.
   */
  it('discards a model-supplied chat_turn_id on a wakeup that has no turn', () => {
    expect(
      enrichChatMessageCreatePayload({
        ...base,
        payload: { ...base.payload, chat_turn_id: 'turn-the-model-copied' },
        chatTurnId: null,
      }).chat_turn_id
    ).toBeNull()
  })

  it('discards a model-supplied chat_turn_id that differs from the running turn', () => {
    expect(
      enrichChatMessageCreatePayload({
        ...base,
        payload: { ...base.payload, chat_turn_id: 'turn-the-model-copied' },
        chatTurnId: 'turn-1',
      }).chat_turn_id
    ).toBe('turn-1')
  })

  it('discards a model-supplied session and run attribution', () => {
    expect(
      enrichChatMessageCreatePayload({
        ...base,
        payload: {
          ...base.payload,
          agent_session_id: 'model-chosen-session',
          agent_session_run_id: 'model-chosen-run',
        },
      })
    ).toMatchObject({ agent_session_id: 'session-1', agent_session_run_id: 'run-1' })
  })

  it('lets the server hidden fields win over a model-supplied value (invariant I8)', () => {
    expect(
      enrichChatMessageCreatePayload({
        ...base,
        payload: { ...base.payload, thread_id: 'model-chosen-thread' },
      }).thread_id
    ).toBe('thread-1')
  })
})

describe('enrichWorkspaceEvidenceReportPayload', () => {
  const base = {
    payload: { title: 'report' } as Record<string, unknown>,
    agentSessionId: 'session-1',
    agentSessionRunId: 'run-1',
  }

  it('copies only the three string hidden fields it owns', () => {
    expect(
      enrichWorkspaceEvidenceReportPayload({
        ...base,
        hiddenFields: {
          thread_id: 'thread-1',
          task_id: 'task-1',
          expected_task_updated_at: '2026-08-19T00:00:00.000Z',
          unrelated: 'ignored',
        },
      })
    ).toEqual({
      title: 'report',
      thread_id: 'thread-1',
      task_id: 'task-1',
      expected_task_updated_at: '2026-08-19T00:00:00.000Z',
      agent_session_id: 'session-1',
      agent_session_run_id: 'run-1',
    })
  })

  it('omits hidden fields that are absent or not strings', () => {
    expect(
      enrichWorkspaceEvidenceReportPayload({
        ...base,
        hiddenFields: { thread_id: 42, task_id: null },
      })
    ).toEqual({
      title: 'report',
      agent_session_id: 'session-1',
      agent_session_run_id: 'run-1',
    })
  })
})

describe('readPendingUserMessageIds', () => {
  it('reads the ids when present', () => {
    expect(readPendingUserMessageIds({ pending_user_message_ids: ['a', 'b'] })).toEqual(['a', 'b'])
  })

  it('returns an empty list for a missing or non-array value', () => {
    expect(readPendingUserMessageIds({})).toEqual([])
    expect(readPendingUserMessageIds(null)).toEqual([])
    expect(readPendingUserMessageIds({ pending_user_message_ids: 'nope' })).toEqual([])
  })
})
