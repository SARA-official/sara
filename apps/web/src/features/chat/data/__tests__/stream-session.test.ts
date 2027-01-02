/**
 * Only the transport function is faked. Everything else — the runtime-event derivation, the
 * redaction, the ordering — is the real implementation.
 */

import { describe, expect, it, vi } from 'vitest'

import * as chatQueries from '@/lib/chat-queries'
import type { StreamChatOptions } from '@/lib/chat-queries'

import {
  createChatStreamSession,
  type ChatStreamRequest,
  type ChatStreamTransport,
} from '../stream-session'

const REQUEST: ChatStreamRequest = {
  threadId: 'thread-1',
  message_id: 'user-message-1',
  messages: [{ role: 'user', content: 'What changed in the supplier contract?' }],
}

function createScriptedTransport() {
  const calls: StreamChatOptions[] = []
  const cancellations: number[] = []

  const transport: ChatStreamTransport = async (options) => {
    calls.push(options)
    const call = calls.length
    return () => {
      cancellations.push(call)
    }
  }

  return {
    transport,
    calls,
    cancellations,
    latest: () => calls[calls.length - 1],
  }
}

/**
 * A transport that plays a scripted request and only then settles, as the real one does.
 *
 * `createScriptedTransport` settles immediately and lets the test drive callbacks afterwards, which
 * is right for asserting state transitions. It cannot express the background handoff, because the
 * whole question there is what the session does *after* a request ends — and with an
 * immediately-settling transport there is no "after". `streamChatCompletion` returns its cleanup
 * only once the stream is over, so this fake models that: one script per attach, played inside the
 * call.
 */
function createSequencedTransport(scripts: ReadonlyArray<(options: StreamChatOptions) => void>) {
  const calls: StreamChatOptions[] = []

  const transport: ChatStreamTransport = async (options) => {
    calls.push(options)
    scripts[calls.length - 1]?.(options)
    return () => undefined
  }

  return { transport, calls }
}

/** The step the server sends when a turn outlives the request window. */
const backgroundHandoff = (options: StreamChatOptions) => {
  options.onWorkingState?.({
    thread_id: 'thread-1',
    session_id: 'session-1',
    run_id: 'run-1',
    tool_name: 'chat_background_handoff',
    label: 'Continuing in background',
    phase: 'started',
    status: 'running',
    step_index: 0,
    created_at: '2026-08-17T18:00:53.000Z',
  } as never)
  options.onDone?.()
}

const persistedReply = (content: string) => ({
  id: 'assistant-message-1',
  thread_id: 'thread-1',
  role: 'assistant',
  content,
  semantic_type: 'plain',
})

describe('chat stream session', () => {
  it('keeps an empty MAIN connection loss separate from the reply through understanding and exact final reconciliation', async () => {
    const scripted = createScriptedTransport()
    const onPersistedRow = vi.fn()
    const session = createChatStreamSession({ transport: scripted.transport })
    await session.start({ ...REQUEST, onPersistedRow })
    const event = { tenant_id: 'tenant-1', thread_id: REQUEST.threadId, user_message_id: REQUEST.message_id!, chat_turn_id: 'turn-1' }
    scripted.latest().onError?.('Connection ended', { source: 'transport' })
    expect(session.getState()).toMatchObject({ phase: 'interrupted', draft: '', partialDraft: false,
      error: { kind: 'transport', code: 'CHAT_CONNECTION_INTERRUPTED', retryable: false } })
    expect(scripted.latest().onReplyDelta?.({ ...event, tenant_id: 'foreign-tenant', session_id: 'foreign-session',
      run_id: 'foreign-run', stream_id: 'foreign-stream', offset: 0, content: 'Unbound late text' } as never)).toBe(false)
    expect(session.getState().draft).toBe('')
    scripted.latest().onError?.('Still unconfirmed', { source: 'transport' })
    expect(session.getState().error?.kind).toBe('transport')
    const understanding = { ...persistedReply('I understand the request'), id: 'understanding-1',
      semantic_type: 'understanding', chat_turn_id: 'turn-1', chat_turn_user_message_id: REQUEST.message_id }
    scripted.latest().onPersistedMessage?.(understanding as never, { ...event, terminal: false } as never)
    expect(onPersistedRow).toHaveBeenCalledOnce()
    expect(session.getState().error?.kind).toBe('transport')
    expect(session.getState().draft).toBe('')
    expect(session.getState().persistedMessage).toBeNull()
    const final = { ...persistedReply('The exact completed answer'), chat_turn_id: 'turn-1', chat_turn_user_message_id: REQUEST.message_id }
    for (const foreign of [{ ...final, thread_id: 'foreign-thread' }, { ...final, chat_turn_user_message_id: 'foreign-user-message' }]) {
      expect(session.reconcilePersistedReply(foreign, 'tenant-1')).toBe(false)
    }
    expect(session.reconcilePersistedReply(final, 'foreign-tenant')).toBe(false)
    expect(session.getState().error?.kind).toBe('transport')
    expect(session.reconcilePersistedReply(final, 'tenant-1')).toBe(true)
    expect(session.getState()).toMatchObject({ phase: 'completed', error: null, persistedMessage: final })
    expect(scripted.latest().onReplyDelta?.({ ...event, tenant_id: 'foreign-tenant', session_id: 'foreign-session',
      run_id: 'foreign-run', stream_id: 'foreign-stream', offset: 0, content: 'Late unbound text' } as never)).toBe(false)
    expect(session.getState().draft).toBe('')
    expect(scripted.calls).toHaveLength(1)
  })

  it.each([
    { source: 'http', httpStatus: 401, code: 'HTTP_401' },
    { source: 'http', httpStatus: 403, code: 'HTTP_403' },
    { source: 'http', httpStatus: 400, code: 'CHAT_VALIDATION_FAILED' },
    { source: 'backend', code: 'CHAT_WORKER_UNAVAILABLE' },
  ] as const)('retains the actionable $code failure before MAIN text without a working_state event', async context => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })
    await session.start(REQUEST)
    scripted.latest().onError?.('Declared failure', context)
    expect(session.getState().error).toMatchObject({ code: context.code, messageKey: `errors.${context.code}` })
    expect(session.getState().error?.kind).toBeUndefined()
    expect(session.getState().phase).toBe('interrupted')
  })

  it('clears a stale worker failure when the exact answer arrives through refetch', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })
    await session.start(REQUEST)
    scripted.latest().onError?.('Worker unavailable')
    expect(session.getState().error).not.toBeNull()
    const answer = { ...persistedReply('The answer'), chat_turn_id: 'turn-1',
      chat_turn_user_message_id: REQUEST.message_id }
    expect(session.reconcilePersistedReply(answer, 'tenant-1')).toBe(true)
    expect(session.getState()).toMatchObject({ phase: 'completed', error: null,
      persistedMessage: answer, draft: '', partialDraft: false })
    scripted.latest().onError?.('Late transport failure')
    expect(session.getState().error).toBeNull()
    expect(await session.resume()).toBe('refused_completed')
  })

  it.each([
    { thread_id: 'other-thread' }, { chat_turn_user_message_id: 'other-user-message' },
    { role: 'user' }, { semantic_type: 'understanding' }, { semantic_type: 'error_notice' },
    { semantic_type: 'background_handoff' }, { chat_turn_id: '' },
    { superseded_by_message_id: 'replacement' }, { id: 'pending-answer' },
  ])('retains a failure when refetch does not contain its exact final answer: %j', async (change) => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })
    await session.start(REQUEST)
    scripted.latest().onError?.('Refused')
    const failure = session.getState().error
    expect(session.reconcilePersistedReply({ ...persistedReply('Other'), chat_turn_id: 'turn-1',
      chat_turn_user_message_id: REQUEST.message_id, ...change }, 'tenant-1')).toBe(false)
    expect(session.getState().error).toBe(failure)
  })

  it('keeps an accepted queued request free of errors when only the request ends', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })
    await session.start(REQUEST)
    scripted.latest().onDone?.()
    expect(session.getState().error).toBeNull()
    const answer = { ...persistedReply('Recovered'), chat_turn_id: 'turn-1',
      chat_turn_user_message_id: REQUEST.message_id }
    expect(session.reconcilePersistedReply(answer, 'tenant-1')).toBe(true)
    expect(session.getState().persistedMessage).toEqual(answer)
  })

  it('binds the accepted user message id when the turn_accepted event was missed', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })
    await session.start({ ...REQUEST, message_id: undefined, message_request_key: 'submit-1' })
    expect(session.getState().turnMessageId).toBeNull()
    expect(session.bindAcceptedMessageId('00000000-0000-4000-8000-000000000010')).toBe(true)
    expect(session.getState().turnMessageId).toBe('00000000-0000-4000-8000-000000000010')
    expect(session.bindAcceptedMessageId('00000000-0000-4000-8000-000000000011')).toBe(false)
    const first = scripted.latest()
    const reply = { ...persistedReply('Bound reply'), chat_turn_id: 'turn-1',
      chat_turn_user_message_id: '00000000-0000-4000-8000-000000000010' }
    first.onPersistedMessage?.(reply as never, {
      tenant_id: 'tenant-1', thread_id: REQUEST.threadId, user_message_id: '00000000-0000-4000-8000-000000000010',
      chat_turn_id: 'turn-1', terminal: true,
    } as never)
    expect(session.getState()).toMatchObject({ phase: 'completed', persistedMessage: reply })
  })

  it('rejects refetch reconciliation across the accepted tenant', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })
    const userId = '00000000-0000-4000-8000-000000000010'
    await session.start({ ...REQUEST, message_id: undefined, message_request_key: 'submit-1' })
    scripted.latest().onTurnAccepted?.({ tenant_id: 'tenant-1', thread_id: REQUEST.threadId,
      chat_turn_id: 'turn-1', user_message_id: userId, message_request_key: 'submit-1' })
    scripted.latest().onError?.('Worker unavailable')
    const answer = { ...persistedReply('Answer'), chat_turn_id: 'turn-1',
      chat_turn_user_message_id: userId }
    expect(session.reconcilePersistedReply(answer, 'other-tenant')).toBe(false)
    expect(session.getState().error).not.toBeNull()
    expect(session.reconcilePersistedReply(answer, 'tenant-1')).toBe(true)
    expect(session.getState().error).toBeNull()
  })

  it('binds an early stream only to its exact accepted submit key and resumes by message id', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })
    const userId = '00000000-0000-4000-8000-000000000010'
    const accepted = { tenant_id: 'tenant-1', thread_id: 'thread-1', chat_turn_id: 'turn-1',
      user_message_id: userId, message_request_key: 'same-submit-key' }
    const guard = vi.fn(event => event.tenant_id === 'tenant-1')
    await session.start({ ...REQUEST, message_id: undefined, message_request_key: 'same-submit-key', onTurnAccepted: guard })
    const first = scripted.latest()
    expect(first.onTurnAccepted?.({ ...accepted, message_request_key: 'other-key' })).toBe(false)
    expect(first.onTurnAccepted?.({ ...accepted, thread_id: 'other-thread' })).toBe(false)
    expect(first.onTurnAccepted?.({ ...accepted, tenant_id: 'other-tenant' })).toBe(false)
    expect(session.getState().turnMessageId).toBeNull()
    expect(first.onTurnAccepted?.(accepted)).toBe(true)
    expect(session.getState().turnMessageId).toBe(userId)
    first.onError?.('connection interrupted')
    await session.resume()
    expect(scripted.latest().message_id).toBe(userId)
    expect(scripted.latest().message_request_key).toBeUndefined()
    expect(scripted.latest().resume_active_run).toBe(true)
  })

  it('aborts an early stream while transport is still in flight and rejects late acceptance', async () => {
    let entered!: (options: StreamChatOptions) => void
    const started = new Promise<StreamChatOptions>(resolve => { entered = resolve })
    const session = createChatStreamSession({ transport: async options => {
      entered(options)
      await new Promise<void>(resolve => options.abortSignal!.addEventListener('abort', () => resolve(), { once: true }))
      return () => undefined
    } })
    const task = session.start({ ...REQUEST, message_id: undefined, message_request_key: 'pending-submit-key' })
    const options = await started
    session.cancel()
    expect(options.abortSignal!.aborted).toBe(true)
    expect(options.onTurnAccepted?.({ tenant_id: 'tenant-1', thread_id: 'thread-1', chat_turn_id: 'turn-1',
      user_message_id: '00000000-0000-4000-8000-000000000010', message_request_key: 'pending-submit-key' })).toBe(false)
    await task
    expect(session.getState()).toMatchObject({ phase: 'cancelled', turnMessageId: null })
  })

  it('accumulates deltas into the draft while a turn is in flight', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })

    await session.start(REQUEST)
    expect(session.getState()).toMatchObject({
      phase: 'starting',
      threadId: 'thread-1',
      turnMessageId: 'user-message-1',
      ownsTurn: true,
    })

    scripted.latest().onContent('The supplier ')
    scripted.latest().onContent('raised prices.')

    expect(session.getState()).toMatchObject({
      phase: 'streaming',
      draft: 'The supplier raised prices.',
    })
  })

  it('refuses a second start while a turn is in flight', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })

    expect(await session.start(REQUEST)).toBe(true)
    expect(await session.start(REQUEST)).toBe(false)
    expect(scripted.calls).toHaveLength(1)
  })

  it('reconnects mid-message without duplicating text or losing the tail', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })

    await session.start(REQUEST)
    scripted.latest().onContent('The supplier ')
    scripted.latest().onContent('raised')

    // The transport reconnected with X-Chat-Stream-Resume and the server delivered the complete
    // reply instead of replaying deltas.
    scripted
      .latest()
      .onPersistedMessage?.(persistedReply('The supplier raised prices by 4 percent.') as never)

    const state = session.getState()
    expect(state.phase).toBe('completed')
    expect(state.draft).toBe('')
    expect(state.persistedMessage).toMatchObject({
      content: 'The supplier raised prices by 4 percent.',
    })
  })

  it('does not re-stream a run that already completed', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })

    await session.start(REQUEST)
    scripted.latest().onPersistedMessage?.(persistedReply('Done.') as never)

    expect(await session.resume()).toBe('refused_completed')
    expect(scripted.calls).toHaveLength(1)
  })

  it('ignores content that arrives after the turn finished', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })

    await session.start(REQUEST)
    scripted.latest().onPersistedMessage?.(persistedReply('Done.') as never)
    scripted.latest().onContent('late replay of the same answer')

    expect(session.getState().draft).toBe('')
    expect(session.getState().phase).toBe('completed')
  })

  it('reports an interruption as CHAT_STREAM_INTERRUPTED when the backend named no code', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })

    await session.start(REQUEST)
    scripted.latest().onContent('partial ')
    scripted.latest().onError?.('provider socket closed')

    expect(session.getState()).toMatchObject({
      phase: 'interrupted',
      draft: 'partial ',
      error: {
        code: 'CHAT_STREAM_INTERRUPTED',
        messageKey: 'errors.CHAT_STREAM_INTERRUPTED',
        retryable: false,
        diagnostic: 'provider socket closed',
      },
    })
  })

  it('takes the error code and retryability from the backend runtime event', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })

    await session.start(REQUEST)
    scripted.latest().onWorkingState?.({
      phase: 'errored',
      status_key: 'failed',
      state: 'worker_unavailable',
      error_code: 'CHAT_WORKER_UNAVAILABLE',
      retryable: true,
      step_index: 1,
    } as never)
    scripted.latest().onError?.('AI employee worker unavailable')

    expect(session.getState().error).toMatchObject({
      code: 'CHAT_WORKER_UNAVAILABLE',
      messageKey: 'errors.CHAT_WORKER_UNAVAILABLE',
      retryable: true,
    })
    expect(session.getState().error?.kind).toBeUndefined()
  })

  it('says that it reconnects from the second try on, and until the stream stands again', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })
    const reconnecting = () => session.getState().reconnecting

    await session.start(REQUEST)
    scripted.latest().onReconnect?.()
    expect(reconnecting()).toBe(false)
    scripted.latest().onReconnect?.()
    expect(reconnecting()).toBe(true)
    scripted.latest().onConnected?.()
    expect(reconnecting()).toBe(false)

    scripted.latest().onError?.('Load failed', { source: 'transport' })
    expect(session.getState()).toMatchObject({ phase: 'interrupted', reconnecting: false, error: { kind: 'transport' } })
    await session.resume('user-message-1')
    expect(session.getState()).toMatchObject({ phase: 'resuming', reconnecting: true, error: null })
    scripted.latest().onPersistedMessage?.(persistedReply('Here it is.') as never)
    expect(session.getState()).toMatchObject({ phase: 'completed', reconnecting: false })
  })

  it('resumes an interrupted turn with the same request and keeps the draft', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })

    await session.start(REQUEST)
    scripted.latest().onContent('partial ')
    scripted.latest().onError?.('socket closed')

    expect(await session.resume()).toBe('resumed')
    expect(scripted.calls).toHaveLength(2)
    expect(scripted.latest().threadId).toBe('thread-1')
    expect(scripted.latest().message_id).toBe('user-message-1')
    expect(session.getState()).toMatchObject({
      phase: 'resuming',
      draft: 'partial ',
      resumeCount: 1,
      error: null,
    })

    scripted.latest().onPersistedMessage?.(persistedReply('partial and the rest.') as never)
    expect(session.getState()).toMatchObject({
      phase: 'completed',
      draft: '',
      persistedMessage: { content: 'partial and the rest.' },
    })
  })

  it('refuses to resume a turn that was never interrupted', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })

    expect(await session.resume()).toBe('refused_no_request')

    await session.start(REQUEST)
    expect(await session.resume()).toBe('refused_not_interrupted')
    expect(scripted.calls).toHaveLength(1)
  })

  it('keeps a turn interrupted when done follows the error', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })

    await session.start(REQUEST)
    scripted.latest().onError?.('stream failed')
    scripted.latest().onDone?.()

    expect(session.getState().phase).toBe('interrupted')
  })

  it('does not un-finish a turn whose reply is already persisted', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })

    await session.start(REQUEST)
    scripted.latest().onPersistedMessage?.(persistedReply('Done.') as never)
    scripted.latest().onError?.('late transport error')

    expect(session.getState().phase).toBe('completed')
    expect(session.getState().error).toBeNull()
  })

  it('completes on done when the server streamed a reply without persisting one', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })

    await session.start(REQUEST)
    scripted.latest().onContent('Fast path answer.')
    scripted.latest().onDone?.()

    expect(session.getState()).toMatchObject({ phase: 'completed', draft: 'Fast path answer.' })
  })

  it('cancels through the transport and drops later deltas', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })

    await session.start(REQUEST)
    scripted.latest().onContent('half ')
    session.cancel()
    scripted.latest().onContent('more')

    expect(scripted.cancellations).toEqual([1])
    expect(session.getState()).toMatchObject({ phase: 'cancelled', draft: 'half ' })
  })

  it('orders runtime events by their own sequence, not by arrival', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })

    await session.start(REQUEST)
    scripted.latest().onWorkingState?.({ step_index: 2, state: 'searching' } as never)
    scripted.latest().onWorkingState?.({ step_index: 0, state: 'admitted' } as never)
    scripted.latest().onWorkingState?.({ step_index: 1, state: 'planning' } as never)

    expect(session.getState().runtimeEvents.map((event) => event.state)).toEqual([
      'admitted',
      'planning',
      'searching',
    ])
  })

  it('publishes every state change to subscribers and stops on unsubscribe', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })
    const listener = vi.fn()

    const unsubscribe = session.subscribe(listener)
    await session.start(REQUEST)
    scripted.latest().onContent('a')
    const seen = listener.mock.calls.length
    unsubscribe()
    scripted.latest().onContent('b')

    expect(seen).toBeGreaterThanOrEqual(2)
    expect(listener.mock.calls.length).toBe(seen)
  })

  /* ------------------------------------------------------------------------------------------ */
  /* Background handoff                                                                           */
  /* ------------------------------------------------------------------------------------------ */

  it('re-attaches after a background handoff and delivers the reply the worker persisted', async () => {
    const sequenced = createSequencedTransport([
      backgroundHandoff,
      (options) => {
        // The re-attach rejoins the run and the server hands over the finished reply.
        options.onPersistedMessage?.(persistedReply('Deine letzten 3 Rechnungen: …') as never)
        options.onDone?.()
      },
    ])
    const session = createChatStreamSession({
      transport: sequenced.transport,
      delay: async () => undefined,
    })

    await session.start(REQUEST)

    expect(sequenced.calls).toHaveLength(2)
    expect(session.getState()).toMatchObject({
      phase: 'completed',
      backgroundReattachCount: 1,
      persistedMessage: { content: 'Deine letzten 3 Rechnungen: …' },
    })
  })

  it('never calls a backgrounded turn completed while its reply is still outstanding', async () => {
    /* The defect in one assertion: `done` arrived, no reply had, and the turn read as finished — so
       nothing ever re-read the thread and the persisted answer stayed invisible. */
    const sequenced = createSequencedTransport([backgroundHandoff])
    const session = createChatStreamSession({
      transport: sequenced.transport,
      delay: async () => undefined,
    })

    await session.start(REQUEST)

    expect(session.getState().phase).not.toBe('completed')
    expect(session.getState().persistedMessage).toBeNull()
  })

  it('re-attaches under the resume header, so it can never become a second run', async () => {
    const sequenced = createSequencedTransport([
      backgroundHandoff,
      (options) => {
        options.onPersistedMessage?.(persistedReply('Done.') as never)
      },
    ])
    const session = createChatStreamSession({
      transport: sequenced.transport,
      delay: async () => undefined,
    })

    await session.start(REQUEST)

    // The turn's own request opens the run; only the re-attach asks to rejoin one.
    expect(sequenced.calls[0].resume_active_run).toBeUndefined()
    expect(sequenced.calls[1]).toMatchObject({
      resume_active_run: true,
      threadId: 'thread-1',
      message_id: 'user-message-1',
    })
  })

  it('keeps re-attaching while the run keeps handing off, then gives up interrupted', async () => {
    const sequenced = createSequencedTransport(Array.from({ length: 40 }, () => backgroundHandoff))
    const session = createChatStreamSession({
      transport: sequenced.transport,
      delay: async () => undefined,
    })

    await session.start(REQUEST)

    // Bounded: 1 opening request + 20 re-attaches, and never a silent completion.
    expect(sequenced.calls).toHaveLength(21)
    expect(session.getState()).toMatchObject({
      phase: 'interrupted',
      backgroundReattachCount: 20,
      error: { code: 'CHAT_STREAM_INTERRUPTED' },
    })
    // Interrupted rather than completed is what leaves the reader a way back to the answer.
    expect(await session.resume()).toBe('resumed')
  })

  it('stops re-attaching when the reader cancels the turn', async () => {
    const sequenced = createSequencedTransport([
      (options) => {
        backgroundHandoff(options)
        session.cancel()
      },
    ])
    const session = createChatStreamSession({
      transport: sequenced.transport,
      delay: async () => undefined,
    })

    await session.start(REQUEST)

    expect(sequenced.calls).toHaveLength(1)
    expect(session.getState().phase).toBe('cancelled')
  })

  it('completes normally when a turn never went to the background', async () => {
    const sequenced = createSequencedTransport([
      (options) => {
        options.onWorkingState?.({ tool_name: 'chat_turn_admission', step_index: 0 } as never)
        options.onPersistedMessage?.(persistedReply('Answered inside the window.') as never)
        options.onDone?.()
      },
    ])
    const session = createChatStreamSession({
      transport: sequenced.transport,
      delay: async () => undefined,
    })

    await session.start(REQUEST)

    expect(sequenced.calls).toHaveLength(1)
    expect(session.getState()).toMatchObject({ phase: 'completed', backgroundReattachCount: 0 })
  })

  it('resumes an interrupted turn under the resume header', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })

    await session.start(REQUEST)
    scripted.latest().onError?.('socket closed')
    await session.resume()

    expect(scripted.calls[0].resume_active_run).toBeUndefined()
    expect(scripted.calls[1].resume_active_run).toBe(true)
  })

  it('records that this session owns the turn, which a second tab never does', async () => {
    const scripted = createScriptedTransport()
    const owner = createChatStreamSession({ transport: scripted.transport })
    const observer = createChatStreamSession({ transport: scripted.transport })

    await owner.start(REQUEST)

    expect(owner.getState().ownsTurn).toBe(true)
    // A tab that did not send the turn never starts a session, so it never opens a second run.
    expect(observer.getState()).toMatchObject({ phase: 'idle', ownsTurn: false })
    expect(scripted.calls).toHaveLength(1)
  })
})


describe('the stored state of the turn', () => {
  const TURN = '00000000-0000-4000-8000-00000000c001'
  const QUESTION = '00000000-0000-4000-8000-00000000b001'
  const ANSWER = '00000000-0000-4000-8000-00000000b002'
  /** Open and without a word, like a socket the phone froze: it settles only when it is closed. */
  const silent = () => {
    const calls: StreamChatOptions[] = []
    const transport = (options: StreamChatOptions) => {
      calls.push(options)
      return new Promise<() => void>((resolve) => {
        options.abortSignal?.addEventListener('abort', () => resolve(() => undefined), { once: true })
      })
    }
    return { calls, transport }
  }
  const state = (status: 'running' | 'completed' | 'failed' | 'cancelled', final: string | null = null) =>
    ({ user_message_id: QUESTION, status, final_message_id: final })
  const row = (semantic_type: string) => ({
    id: ANSWER, thread_id: REQUEST.threadId, role: 'assistant', content: 'Done.', semantic_type,
    chat_turn_id: TURN, chat_turn_user_message_id: QUESTION,
  })
  function begin() {
    const line = silent()
    const session = createChatStreamSession({ transport: line.transport, delay: async () => undefined })
    const settled = session.start({ ...REQUEST, message_id: QUESTION })
    return { line, session, settled }
  }

  it('ends the wait before the answer is read, closes the silent stream and takes the answer', async () => {
    const { line, session, settled } = begin()
    expect(session.settleStoredTurn(state('running'))).toBeNull()
    expect(session.getState()).toMatchObject({ phase: 'starting', answerStored: false })
    expect(session.settleStoredTurn({ ...state('completed', ANSWER), user_message_id: 'another-turn' })).toBeNull()
    expect(session.getState().answerStored).toBe(false)

    expect(session.settleStoredTurn(state('completed', ANSWER))).toBe(ANSWER)
    expect(session.getState().answerStored).toBe(true)
    expect(line.calls[0]!.abortSignal?.aborted).toBe(true)
    await settled
    expect(line.calls).toHaveLength(1)

    expect(session.reconcilePersistedReply(row('plain'), 'tenant-a')).toBe(true)
    expect(session.getState()).toMatchObject({ phase: 'completed', answerStored: false, persistedMessage: { id: ANSWER } })
  })

  it('takes the stored notice of a failed turn as its end, but no other row that is not an answer', async () => {
    const { session, settled } = begin()
    expect(session.reconcilePersistedReply(row('error_notice'), 'tenant-a')).toBe(false)
    expect(session.settleStoredTurn(state('failed', ANSWER))).toBe(ANSWER)
    expect(session.reconcilePersistedReply(row('error_notice'), 'tenant-a')).toBe(true)
    expect(session.getState().phase).toBe('completed')
    await settled
  })

  it('says stopped or failed when nothing was stored to read, and does not join the turn again', async () => {
    const stopped = begin()
    // Its final row may be the notice of the stop, not an answer to wait for.
    expect(stopped.session.settleStoredTurn(state('cancelled', ANSWER))).toBeNull()
    expect(stopped.session.getState().phase).toBe('cancelled')
    await stopped.settled

    const failed = begin()
    expect(failed.session.settleStoredTurn(state('failed'))).toBeNull()
    expect(failed.session.getState()).toMatchObject({ phase: 'interrupted', error: { code: 'CHAT_STREAM_INTERRUPTED' } })
    await failed.settled

    const unreadable = begin()
    unreadable.session.settleStoredTurn(state('completed', ANSWER))
    unreadable.session.endStoredTurn(ANSWER)
    expect(unreadable.session.getState()).toMatchObject({ phase: 'completed', answerStored: false })
    expect(await failed.session.resume(QUESTION)).toBe('refused_terminal_failure')
    expect(failed.line.calls).toHaveLength(1)
  })
})

describe('scoped public reply delta replay', () => {
  const scope = { tenant_id: 'tenant-1', thread_id: 'thread-1', user_message_id: 'user-message-1',
    chat_turn_id: 'turn-1', session_id: 'session-1', run_id: 'run-1', stream_id: 'reply-tool-1' }

  const thought = { ...scope, stream_id: 'run-1:reasoning' }

  it.each(['reasoning', 'reply'])('accepts interleaved Unicode streams starting with %s before persistence', async first => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })
    await session.start(REQUEST)
    const callbacks = scripted.latest()
    const reason = () => callbacks.onReasoning?.({ ...thought, offset: 0, content: '計🙂' })
    const reply = () => callbacks.onReplyDelta?.({ ...scope, offset: 0, content: 'Ä🙂' })
    if (first === 'reasoning') {
      expect(reason()).toBe(true)
      expect(session.getState().draft).toBe('')
      expect(reply()).toBe(true)
    } else {
      expect(reply()).toBe(true)
      expect(reason()).toBe(true)
    }
    expect(session.getState()).toMatchObject({ draft: 'Ä🙂', reasoningDraft: '計🙂', persistedMessage: null })
    expect(callbacks.onReasoning?.({ ...thought, offset: 3, content: 'gap' })).toBe(false)
    expect(callbacks.onReasoning?.({ ...thought, offset: 1, content: 'conflict' })).toBe(false)
    expect(callbacks.onReplyDelta?.({ ...thought, offset: 2, content: 'wrong' })).toBe(false)
    expect(callbacks.onReasoning?.({ ...scope, offset: 2, content: 'wrong' })).toBe(false)
    callbacks.onError?.('Disconnected')
    await session.resume()
    const resumed = scripted.latest()
    expect(resumed.onReasoning?.({ ...thought, offset: 0, content: '計🙂' })).toBe(true)
    expect(resumed.onReplyDelta?.({ ...scope, offset: 1, content: '🙂é' })).toBe(true)
    expect(resumed.onReasoning?.({ ...thought, offset: 1, content: '🙂算' })).toBe(true)
    expect(session.getState()).toMatchObject({ draft: 'Ä🙂é', reasoningDraft: '計🙂算' })
    const final = { ...persistedReply('Ä🙂e\u0301  \n'), chat_turn_id: scope.chat_turn_id,
      chat_turn_user_message_id: scope.user_message_id }
    resumed.onPersistedMessage?.(final as never, { ...scope, terminal: true })
    expect(session.getState()).toMatchObject({ phase: 'completed', draft: '', persistedMessage: final })
  })

  it('reports no client timing for a reopened turn and still checks its tenant', async () => {
    const report = vi.spyOn(chatQueries, 'postChatTurnClientTiming').mockResolvedValue(undefined)
    try {
      const scripted = createScriptedTransport()
      const session = createChatStreamSession({ transport: scripted.transport,
        getTimingOwner: () => ({ tenantId: scope.tenant_id, actorId: 'actor' }) })
      await session.start({ ...REQUEST, messages: [], resume_active_run: true })
      const callbacks = scripted.latest()
      const delta = { ...scope, offset: 0, content: 'Answer' }
      expect(callbacks.onReplyDelta?.({ ...delta, tenant_id: 'other' })).toBe(false)
      expect(callbacks.onReplyDelta?.(delta)).toBe(true)
      session.markFirstTextRendered()
      callbacks.onPersistedMessage?.({ ...persistedReply('Answer'), chat_turn_id: scope.chat_turn_id,
        chat_turn_user_message_id: scope.user_message_id } as never, { ...scope, terminal: true })
      expect(session.getState().phase).toBe('completed')
      expect(report).not.toHaveBeenCalled()
    } finally { report.mockRestore() }
  })

  it('counts rejected channel events and never times a thought as an answer', async () => {
    const owner = { tenantId: scope.tenant_id, actorId: 'actor' }
    const report = vi.spyOn(chatQueries, 'postChatTurnClientTiming').mockResolvedValue(undefined)
    try {
      const scripted = createScriptedTransport()
      const session = createChatStreamSession({ transport: scripted.transport, getTimingOwner: () => owner })
      await session.start(REQUEST)
      const callbacks = scripted.latest()
      callbacks.onReasoning?.({ ...thought, offset: 0, content: 'Thinking' })
      session.markFirstTextRendered()
      callbacks.onRejectedDelta?.('reasoning_delta')
      callbacks.onReplyDelta?.({ ...scope, run_id: 'other', offset: 0, content: 'wrong' })
      session.cancel()
      expect(report).toHaveBeenCalledWith(scope.chat_turn_id, expect.objectContaining({
        first_accepted_channel: 'reasoning_delta', first_text_source: null,
        first_text_received_ms: null, first_text_rendered_ms: null,
        rejected_reply_deltas: 1, rejected_reasoning_deltas: 1,
      }), owner)

      await session.start(REQUEST)
      scripted.latest().onReasoning?.({ ...thought, offset: 0, content: 'Thinking' })
      scripted.latest().onReplyDelta?.({ ...scope, offset: 0, content: 'Answer' })
      session.markFirstTextRendered()
      session.cancel()
      expect(report).toHaveBeenLastCalledWith(scope.chat_turn_id, expect.objectContaining({
        first_accepted_channel: 'reasoning_delta', first_text_source: 'reply_delta',
        first_text_received_ms: expect.any(Number), first_text_rendered_ms: expect.any(Number),
        rejected_reply_deltas: 0, rejected_reasoning_deltas: 0,
      }), owner)
    } finally {
      report.mockRestore()
    }
  })

  it('waits for a hidden tab to become visible before reporting first-text timing', async () => {
    const report = vi.spyOn(chatQueries, 'postChatTurnClientTiming').mockResolvedValue(undefined)
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    try {
      const owner = { tenantId: scope.tenant_id, actorId: 'actor' }
      const scripted = createScriptedTransport()
      const session = createChatStreamSession({ transport: scripted.transport, getTimingOwner: () => owner })
      await session.start(REQUEST)
      const callbacks = scripted.latest()
      callbacks.onTurnAccepted?.({ tenant_id: scope.tenant_id, thread_id: REQUEST.threadId,
        chat_turn_id: scope.chat_turn_id, user_message_id: REQUEST.message_id!, message_request_key: 'synthetic-key' })
      callbacks.onReplyDelta?.({ ...scope, offset: 0, content: 'Answer' })
      const final = { ...persistedReply('Answer'), chat_turn_id: scope.chat_turn_id,
        chat_turn_user_message_id: scope.user_message_id }
      callbacks.onPersistedMessage?.(final as never, { ...scope, terminal: true })
      expect(session.getState().phase).toBe('completed')
      expect(report).not.toHaveBeenCalled()
      hidden.mockReturnValue(false)
      document.dispatchEvent(new Event('visibilitychange'))
      await new Promise(resolve => setTimeout(resolve, 150))
      expect(report).toHaveBeenCalledTimes(1)
      expect(report).toHaveBeenCalledWith(scope.chat_turn_id,
        expect.objectContaining({ first_text_received_ms: expect.any(Number) }), owner)
    } finally {
      report.mockRestore()
      hidden.mockRestore()
    }
  })

  it('rejects foreign first replies and only replaces the matching answer', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })
    await session.start(REQUEST)
    const callbacks = scripted.latest()
    callbacks.onReasoning?.({ ...thought, offset: 0, content: 'Thinking' })
    for (const key of ['tenant_id', 'thread_id', 'user_message_id', 'chat_turn_id', 'session_id', 'run_id']) {
      expect(callbacks.onReplyDelta?.({ ...scope, [key]: 'other', offset: 0, content: 'wrong' })).toBe(false)
    }
    expect(callbacks.onReplyDelta?.({ ...scope, offset: 0, content: 'Answer' })).toBe(true)
    const replace = (stream_id: string) => callbacks.onWorkingState?.({
      ...scope, stream_id, progress_key: 'chat.reply.replacement', phase: 'started',
      tool_name: 'chat_message_create', step_index: 0, label: 'Revision', created_at: '2026-10-25T00:00:00Z',
    } as never)
    replace(thought.stream_id)
    expect(session.getState().draft).toBe('Answer')
    replace(scope.stream_id)
    expect(session.getState()).toMatchObject({ draft: '', reasoningDraft: 'Thinking' })
    expect(callbacks.onReplyDelta?.({ ...scope, offset: 0, content: 'late' })).toBe(false)
    session.cancel()
    expect(callbacks.onReasoning?.({ ...thought, offset: 8, content: 'late' })).toBe(false)
  })

  it('delta done reattaches the same turn until its exact persisted reply arrives', async () => {
    const final = { ...persistedReply('Exact final, not the prefix'), chat_turn_id: scope.chat_turn_id,
      chat_turn_user_message_id: scope.user_message_id }
    const sequenced = createSequencedTransport([
      options => { options.onReplyDelta?.({ ...scope, offset: 0, content: 'Prefix' }); options.onDone?.() },
      options => { options.onPersistedMessage?.(final as never, { ...scope, terminal: true }); options.onDone?.() },
    ])
    const phases: string[] = []
    const session = createChatStreamSession({ transport: sequenced.transport, delay: async () => undefined })
    session.subscribe(state => phases.push(state.phase))
    await session.start(REQUEST)
    expect(sequenced.calls).toHaveLength(2)
    expect(sequenced.calls[1]).toMatchObject({ resume_active_run: true, message_id: REQUEST.message_id })
    expect(phases).toContain('resuming')
    expect(phases).not.toContain('interrupted')
    expect(session.getState()).toMatchObject({ phase: 'completed', draft: '', persistedMessage: final })
  })

  it('delta done accepts a persisted message that follows done on the same attach', async () => {
    const final = { ...persistedReply('Final🙂'), chat_turn_id: scope.chat_turn_id,
      chat_turn_user_message_id: scope.user_message_id }
    const sequenced = createSequencedTransport([options => {
      options.onReplyDelta?.({ ...scope, offset: 0, content: 'Prefix' })
      options.onDone?.()
      options.onPersistedMessage?.(final as never, { ...scope, terminal: true })
    }])
    const session = createChatStreamSession({ transport: sequenced.transport, delay: async () => undefined })
    await session.start(REQUEST)
    expect(sequenced.calls).toHaveLength(1)
    expect(session.getState()).toMatchObject({ phase: 'completed', draft: '', persistedMessage: final })
  })
  it('deduplicates Unicode offsets and reconnect replay, rejects foreign scopes, and replaces draft with the exact final row', async () => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })
    await session.start(REQUEST)
    const first = scripted.latest()
    first.onReplyDelta?.({ ...scope, offset: 0, content: 'A🙂' })
    for (const patch of [{ tenant_id: 'other' }, { thread_id: 'other' }, { run_id: 'other' },
      { user_message_id: 'other' }, { chat_turn_id: 'other' }, { stream_id: 'other' }]) {
      expect(first.onReplyDelta?.({ ...scope, ...patch, offset: 2, content: 'WRONG' })).toBe(false)
    }
    first.onError?.('transport ended')
    await session.resume()
    const resumed = scripted.latest()
    resumed.onReplyDelta?.({ ...scope, offset: 0, content: 'A🙂' })
    resumed.onReplyDelta?.({ ...scope, offset: 2, content: 'B' })
    expect(session.getState().draft).toBe('A🙂B')
    const final = { ...persistedReply('Exact final answer'), chat_turn_id: 'turn-1',
      chat_turn_user_message_id: 'user-message-1' }
    resumed.onPersistedMessage?.(final as never, { ...scope, terminal: true })
    expect(session.getState()).toMatchObject({ phase: 'completed', draft: '', partialDraft: false,
      persistedMessage: { content: 'Exact final answer' } })
    resumed.onReplyDelta?.({ ...scope, offset: 3, content: 'late' })
    expect(session.getState().draft).toBe('')
  })

  it.each(['gap', 'provider', 'cancel', 'done'] as const)('retains and marks partial text on %s without claiming completion', async mode => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })
    await session.start(REQUEST)
    const callbacks = scripted.latest()
    callbacks.onReplyDelta?.({ ...scope, offset: 0, content: 'Visible partial' })
    if (mode === 'gap') callbacks.onReplyDelta?.({ ...scope, offset: 99, content: 'lost predecessor' })
    if (mode === 'provider') callbacks.onWorkingState?.({ ...scope, offset: 15, stream_partial: true,
      tool_name: 'chat_message_create', phase: 'errored', status: 'error', label: 'Interrupted',
      step_index: 0, created_at: '2026-10-25T00:00:00Z' })
    if (mode === 'cancel') session.cancel()
    if (mode === 'done') callbacks.onDone?.()
    expect(session.getState()).toMatchObject({ phase: mode === 'cancel' ? 'cancelled' : 'interrupted',
      draft: 'Visible partial', partialDraft: true, error: { messageKey: 'errors.CHAT_STREAM_INTERRUPTED' } })
    callbacks.onReplyDelta?.({ ...scope, offset: 15, content: 'late' })
    expect(session.getState().draft).toBe('Visible partial')
  })
})


it.each(['chat.notice.runFailed', 'chat.notice.providerFailed'])(
  'keeps interrupted public text when recovery persists %s instead of an answer', async messageKey => {
    const scripted = createScriptedTransport()
    const session = createChatStreamSession({ transport: scripted.transport })
    const onPersistedRow = vi.fn()
    await session.start({ ...REQUEST, onPersistedRow })
    const callbacks = scripted.latest()
    const scope = { tenant_id: 'tenant-1', thread_id: 'thread-1', user_message_id: 'user-message-1',
      chat_turn_id: 'turn-1', session_id: 'session-1', run_id: 'run-1', stream_id: 'reply-tool-1' }
    callbacks.onReplyDelta?.({ ...scope, offset: 0, content: 'Visible public prefix' })
    callbacks.onWorkingState?.({ ...scope, offset: 21, stream_partial: true,
      tool_name: 'chat_message_create', phase: 'errored', status: 'error', label: 'Interrupted',
      step_index: 0, created_at: '2026-10-25T00:00:00Z' })
    callbacks.onPersistedMessage?.({ ...persistedReply('Private diagnostic, not the streamed answer'),
      semantic_type: 'error_notice', message_key: messageKey, chat_turn_id: 'turn-1',
      chat_turn_user_message_id: 'user-message-1' } as never, { ...scope, terminal: true })
    callbacks.onDone?.()
    expect(onPersistedRow).toHaveBeenCalledOnce()
    expect(session.getState()).toMatchObject({ phase: 'interrupted', draft: 'Visible public prefix',
      partialDraft: true, persistedMessage: null, error: { messageKey: 'errors.CHAT_STREAM_INTERRUPTED' } })
    expect(session.getState().runtimeEvents.some(event => event.phase === 'completed')).toBe(false)
    callbacks.onPersistedMessage?.({ ...persistedReply('Exact validated complete answer'),
      chat_turn_id: 'turn-1', chat_turn_user_message_id: 'user-message-1' } as never, { ...scope, terminal: true })
    expect(session.getState()).toMatchObject({ phase: 'completed', draft: '', partialDraft: false,
      persistedMessage: { content: 'Exact validated complete answer' } })
  }
)

it('passes the preview hint through without changing the reply or completing the turn', async () => {
  const { transport, latest } = createScriptedTransport()
  const session = createChatStreamSession({ transport })
  const onArtifactPreviewReady = vi.fn()
  await session.start({ ...REQUEST, onArtifactPreviewReady })
  latest().onContent('Still writing')
  const before = session.getState()
  latest().onArtifactPreviewReady?.({ thread_id: 'thread-1', session_id: 'render-session',
    run_id: 'render-run', artifact_ref: 'art-document', revision_ref: 'revision', operation_ref: 'operation' })
  expect(onArtifactPreviewReady).toHaveBeenCalledOnce()
  expect(session.getState()).toEqual(before)
})

it('replaces open reads on preflight and keeps the finished steps', async () => {
  const scripted = createScriptedTransport()
  const session = createChatStreamSession({ transport: scripted.transport })
  await session.start(REQUEST)
  const emit = (number: string, phase = 'started') => scripted.latest().onWorkingState?.({
    presentation_scope: 'primary', tool_name: number ? 'workspace_read' : 'chat_context_sources',
    step_index: 0, phase, params: number ? { read_number: number } : { preflight: 'true' },
  } as never)
  emit('1'); emit('2'); emit('3'); emit('3', 'completed')
  scripted.latest().onConnected?.()
  emit(''); emit('2')
  expect(session.getState().runtimeEvents.filter(event => event.params.read_number)
    .map(event => [event.params.read_number, event.phase])).toEqual([['3', 'completed'], ['2', 'started']])
})


it('does not turn a read failure into the reason for a later transport interruption', async () => {
  const scripted = createScriptedTransport()
  const session = createChatStreamSession({ transport: scripted.transport })
  await session.start(REQUEST)
  scripted.latest().onWorkingState?.({ tool_name: 'workspace_read', phase: 'errored',
    error_code: 'CHAT_STEP_FAILED', params: { read_number: '1' } } as never)
  scripted.latest().onError?.('Disconnected', { source: 'transport' })
  expect(session.getState().error).toMatchObject({ kind: 'transport', code: 'CHAT_CONNECTION_INTERRUPTED' })
  expect(session.getState().runtimeEvents[0]?.phase).toBe('errored')
})

it('replaces running reads on a background reattach without any preflight', async () => {
  const read = (stream: StreamChatOptions, number: string) => stream.onWorkingState?.({
    tool_name: 'workspace_read', presentation_scope: 'primary', phase: 'started',
    params: { read_number: number }, step_index: 0,
  } as never)
  const scripted = createSequencedTransport([
    stream => {
      read(stream, '1')
      read(stream, '2')
      backgroundHandoff(stream)
    },
    stream => {
      stream.onConnected?.()
      read(stream, '2')
    },
  ])
  const session = createChatStreamSession({ transport: scripted.transport, delay: async () => undefined })
  await session.start({ ...REQUEST, messages: [], resume_active_run: true })
  expect(scripted.calls).toHaveLength(2)
  expect(session.getState().runtimeEvents.flatMap(event => event.params.read_number ? [event.params.read_number] : []))
    .toEqual(['2'])
})
