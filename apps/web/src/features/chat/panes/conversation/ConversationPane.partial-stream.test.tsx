import errorMessages from '../../../../../messages/en/errors.json'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { createChatStreamSession, type ChatStreamSessionState } from '../../data/stream-session'
import type { StreamChatOptions } from '@/lib/chat-queries'
import { ConversationPane } from './ConversationPane'
import { messageView, renderWithIntl, selectMessageAction } from './__tests__/test-harness'

describe('retained partial streamed answer', () => {
  it('renders an unconfirmed connection as status outside assistant turns, retains it through understanding, and clears it for the exact final', async () => {
    let callbacks!: StreamChatOptions
    const session = createChatStreamSession({ transport: async options => { callbacks = options; return () => undefined } })
    await session.start({ threadId: 'thread-1', message_id: 'user-1', messages: [] })
    callbacks.onError?.('Socket ended', { source: 'transport' })
    const user = messageView({ id: 'user-1', threadId: 'thread-1', role: 'user', content: 'Question' })
    const understanding = messageView({ id: 'understanding-1', threadId: 'thread-1', role: 'assistant', semanticType: 'understanding', content: 'I understand the question' })
    const renderPane = (state: ChatStreamSessionState, messages: typeof user[]) => <ConversationPane
      messages={messages} streamingDraft={state.draft} streamPhase={state.phase}
      streamTurnMessageId="user-1" runtimeEvents={state.runtimeEvents} runtimeActivity="idle"
      streamError={state.error} onRetry={null} onStreamFault={onStreamFault}
      onSelectMessageSources={() => undefined}
      onOpenSourcePeek={() => undefined} activeSourceMessageId={null} />
    const onStreamFault = vi.fn()
    const told = () => onStreamFault.mock.lastCall?.[0]?.error
    const view = renderWithIntl(renderPane(session.getState(), [user]))
    const lost = { kind: 'transport', messageKey: 'errors.CHAT_CONNECTION_INTERRUPTED' }
    expect(told()).toMatchObject(lost)
    expect(view.container.querySelector('[data-sara-chat-pane="state"]')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    view.rerender(renderPane(session.getState(), [user, understanding]))
    expect(told()).toMatchObject(lost)
    const answer = { id: 'answer-1', thread_id: 'thread-1', role: 'assistant', semantic_type: 'plain', content: 'Completed answer',
      chat_turn_id: 'turn-1', chat_turn_user_message_id: 'user-1' }
    expect(session.reconcilePersistedReply({ ...answer, thread_id: 'foreign-thread' }, 'tenant-1')).toBe(false)
    expect(told()).toMatchObject(lost)
    expect(session.reconcilePersistedReply(answer, 'tenant-1')).toBe(true)
    view.rerender(renderPane(session.getState(), [user, understanding, messageView({ id: 'answer-1', threadId: 'thread-1', role: 'assistant', content: 'Completed answer' })]))
    expect(told()).toBeUndefined()
    expect(await screen.findByText('Completed answer')).toBeTruthy()
  })

  it.each(['HTTP_400', 'HTTP_401', 'HTTP_403', 'CHAT_VALIDATION_FAILED', 'CHAT_WORKER_UNAVAILABLE'] as const)(
    'tells the input the actual localized %s failure without a working_state event', async code => {
      const onStreamFault = vi.fn()
      let callbacks!: StreamChatOptions
      const session = createChatStreamSession({ transport: async options => { callbacks = options; return () => undefined } })
      await session.start({ threadId: 'thread-1', message_id: 'user-1', messages: [] })
      callbacks.onError?.('Declared diagnostic', { source: code === 'CHAT_WORKER_UNAVAILABLE' ? 'backend' : 'http', code })
      const state = session.getState()
      const { container } = renderWithIntl(<ConversationPane
        messages={[messageView({ id: 'user-1', role: 'user', content: 'Question' })]}
        streamingDraft={state.draft} streamPhase={state.phase} streamTurnMessageId="user-1"
        runtimeEvents={state.runtimeEvents} runtimeActivity="idle" streamError={state.error}
        onRetry={null} onStreamFault={onStreamFault} onSelectMessageSources={() => undefined}
        onOpenSourcePeek={() => undefined} activeSourceMessageId={null} />)
      expect(errorMessages[code]).toBeTruthy()
      expect(onStreamFault.mock.lastCall?.[0]).toMatchObject({ error: { messageKey: `errors.${code}` }, onRetry: null })
      expect(onStreamFault.mock.lastCall?.[0].error.kind).toBeUndefined()
      expect(container.querySelector('[data-sara-chat-pane="state"]')).toBeNull()
    }
  )
  it.each(['interrupted', 'cancelled'] as const)('keeps the %s draft visible and tells the input about the interruption', async phase => {
    const onStreamFault = vi.fn()
    const { container } = renderWithIntl(<ConversationPane
      messages={[messageView({ role: 'user', content: 'Question' })]}
      streamingDraft="Visible partial answer"
      streamPhase={phase}
      runtimeEvents={[]}
      runtimeActivity="idle"
      streamError={{ code: 'CHAT_STREAM_INTERRUPTED', messageKey: 'errors.CHAT_STREAM_INTERRUPTED',
        retryable: false, diagnostic: null }}
      onRetry={null}
      onStreamFault={onStreamFault}
      onSelectMessageSources={() => undefined}
      onOpenSourcePeek={() => undefined}
      activeSourceMessageId={null}
    />)
    expect(container.querySelector('[data-stream-partial="true"]')).not.toBeNull()
    await waitFor(() => expect(container.querySelector('[data-sara-chat-draft="true"]')?.textContent)
      .toContain('Visible partial answer'))
    expect(onStreamFault.mock.lastCall?.[0]).toMatchObject({ error: { messageKey: 'errors.CHAT_STREAM_INTERRUPTED' } })
    expect(container.querySelector('[data-sara-chat-pane="state"]')).toBeNull()
  })
  it('keeps the partial draft when its canonical run-failure notice reaches the message cache', async () => {
    const { container } = renderWithIntl(<ConversationPane
      messages={[
        messageView({ id: 'user-1', role: 'user', content: 'Question' }),
        messageView({ id: 'failure-1', role: 'assistant', semanticType: 'error_notice',
          messageKey: 'chat.notice.runFailed', messageParams: { reason: 'worker_failed' }, content: 'Diagnostic' }),
      ]}
      streamTurnMessageId="user-1"
      streamingDraft="Retained public prefix"
      streamPhase="interrupted"
      runtimeEvents={[]}
      runtimeActivity="idle"
      streamError={{ code: 'CHAT_STREAM_INTERRUPTED', messageKey: 'errors.CHAT_STREAM_INTERRUPTED',
        retryable: false, diagnostic: null }}
      onRetry={null}
      onSelectMessageSources={() => undefined}
      onOpenSourcePeek={() => undefined}
      activeSourceMessageId={null}
    />)
    await waitFor(() => expect(container.querySelector('[data-sara-chat-draft="true"]')?.textContent)
      .toContain('Retained public prefix'))
    expect(container.querySelector('[data-stream-partial="true"]')).not.toBeNull()
    expect(await screen.findByText('This run hit a technical error and could not finish. Ask again.')).toBeTruthy()
  })

  it('shows the streamed reasoning open, keeps its full text, and collapses it once the message is saved', async () => {
    let callbacks!: StreamChatOptions
    const session = createChatStreamSession({ transport: async options => { callbacks = options; return () => undefined } })
    await session.start({ threadId: 'thread-1', message_id: 'user-1', messages: [] })
    const scope = { tenant_id: 'tenant-1', thread_id: 'thread-1', user_message_id: 'user-1',
      chat_turn_id: 'turn-1', session_id: 'session-1', run_id: 'run-1', stream_id: 'run-1:reasoning' }
    callbacks.onReasoning?.({ ...scope, offset: 0, content: 'Prüfe ' })
    callbacks.onReasoning?.({ ...scope, offset: 6, content: 'die Zahlen.' })
    const user = messageView({ id: 'user-1', threadId: 'thread-1', role: 'user', content: 'Question' })
    const saved = messageView({ id: 'answer-1', threadId: 'thread-1', role: 'assistant', content: 'Completed answer',
      reasoningContent: 'Prüfe die Zahlen.' })
    const renderPane = (state: ChatStreamSessionState, persisted: typeof saved | null = null) => <ConversationPane
      messages={persisted ? [user, saved] : [user]}
      streamingDraft={state.draft} streamingReasoning={state.reasoningDraft}
      persistedReplyContent={persisted ? 'Completed answer' : null}
      persistedReplyMessage={persisted}
      streamPhase={state.phase} streamTurnMessageId="user-1" runtimeEvents={state.runtimeEvents}
      runtimeActivity="idle" streamError={state.error} onRetry={null}
      onSelectMessageSources={() => undefined} onOpenSourcePeek={() => undefined} activeSourceMessageId={null} />
    const view = renderWithIntl(renderPane(session.getState()))
    const trigger = await screen.findByRole('button', { name: "I'm thinking …" })
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('Prüfe die Zahlen.')).toBeTruthy()
    callbacks.onPersistedMessage?.({
      id: 'answer-1', thread_id: 'thread-1', role: 'assistant', content: 'Completed answer',
      semantic_type: 'plain', chat_turn_id: 'turn-1', chat_turn_user_message_id: 'user-1',
      message_params: {}, reasoning_content: 'Prüfe die Zahlen.',
    } as never, { tenant_id: 'tenant-1', thread_id: 'thread-1', chat_turn_id: 'turn-1',
      user_message_id: 'user-1', terminal: true })
    view.rerender(renderPane(session.getState(), saved))
    await waitFor(() => expect(
      screen.getByRole('button', { name: "I'm thinking …" }).getAttribute('aria-expanded')
    ).toBe('false'))
    expect(screen.queryByText('Prüfe die Zahlen.')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: "I'm thinking …" }))
    expect(await screen.findByText('Prüfe die Zahlen.')).toBeTruthy()
  })

  it('keeps persisted reasoning closed on reload until the message menu asks for it', async () => {
    const { container } = renderWithIntl(<ConversationPane
      messages={[
        messageView({ id: 'user-1', role: 'user', content: 'Question' }),
        messageView({ id: 'answer-1', role: 'assistant', content: 'Completed answer',
          reasoningContent: 'Prüfe die Zahlen.' }),
      ]}
      streamingDraft={null}
      streamPhase="idle"
      runtimeEvents={[]}
      runtimeActivity="idle"
      streamError={null}
      onRetry={null}
      onSelectMessageSources={() => undefined}
      onOpenSourcePeek={() => undefined}
      activeSourceMessageId={null}
    />)
    expect(await screen.findByText('Completed answer')).toBeTruthy()
    expect(screen.queryByRole('button', { name: "I'm thinking …" })).toBeNull()
    expect(container.querySelector('[data-sara-chat-thinking="true"]')).toBeNull()
    selectMessageAction('Show thoughts')
    expect(screen.getByRole('region', { name: 'Thoughts' }).textContent).toContain('Prüfe die Zahlen.')
  })

  it('renders no thinking block when the turn streamed or stored no reasoning', async () => {
    const session = createChatStreamSession({ transport: async () => () => undefined })
    await session.start({ threadId: 'thread-1', message_id: 'user-1', messages: [] })
    renderWithIntl(<ConversationPane
      messages={[
        messageView({ id: 'user-1', role: 'user', content: 'Question' }),
        messageView({ id: 'answer-1', role: 'assistant', content: 'Completed answer' }),
      ]}
      streamingDraft={session.getState().draft} streamingReasoning={session.getState().reasoningDraft}
      streamPhase={session.getState().phase} streamTurnMessageId="user-1"
      runtimeEvents={[]} runtimeActivity="idle" streamError={null} onRetry={null}
      onSelectMessageSources={() => undefined} onOpenSourcePeek={() => undefined} activeSourceMessageId={null}
    />)
    expect(await screen.findByText('Completed answer')).toBeTruthy()
    expect(screen.queryByRole('button', { name: "I'm thinking …" })).toBeNull()
  })
})
