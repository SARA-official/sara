/**
 * The pane as a whole: which turns are live, how citations are numbered, how the draft gives way to
 * the persisted message, and how a destructive action behaves.
 */

import { StrictMode } from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SARA_PORTRAIT_SRC } from '../../../model/portrait'
import { applySupersedeChain, liveMessages, type ChatMessageView } from '../../../model/read-model'
import { ConversationPane } from '../ConversationPane'
import { STREAMING_WORD_STAGGER_MS } from '../StreamingDraft'
import { messageView, openMessageActions, renderWithIntl, runtimeEventView, selectMessageAction, sourceView } from './test-harness'

const baseProps = {
  streamingDraft: null,
  streamPhase: 'idle' as const,
  runtimeEvents: [],
  runtimeActivity: 'idle' as const,
  streamError: null,
  onRetry: null,
  onSelectMessageSources: () => undefined,
  onOpenSourcePeek: () => undefined,
  activeSourceMessageId: null,
}

const ANNOUNCING_SELECTOR =
  '[aria-live="polite"],[aria-live="assertive"],[role="status"],[role="alert"],[role="log"]'

/** Everything the surface would speak on its own, in document order. */
function announcedTexts(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll(ANNOUNCING_SELECTOR)).map((node) =>
    (node.textContent ?? '').trim()
  )
}

/** The nearest ancestor that would make its subtree speak, or null. */
function announcingAncestorRole(node: Element | null): string | null {
  for (let current = node?.parentElement ?? null; current; current = current.parentElement) {
    if (current.matches(ANNOUNCING_SELECTOR)) {
      return current.getAttribute('aria-live') ?? current.getAttribute('role')
    }
  }
  return null
}

describe('ConversationPane', () => {
  it('does not wait under an answered question in the moment before the new one has its row', () => {
    const answered = [
      messageView({ id: 'asked', role: 'user', content: 'What is open?' }),
      messageView({ id: 'answer', role: 'assistant', content: 'Three offers.' }),
    ]
    const { container, rerender } = renderWithIntl(
      <ConversationPane {...baseProps} messages={answered} streamPhase="starting" isSending />
    )
    const row = (id: string) => container.querySelector(`[data-sara-chat-message="${id}"]`)!
    const isBelow = (id: string) => Boolean(
      row(id).compareDocumentPosition(container.querySelector('[data-sara-chat-lead-in]')!) &
        Node.DOCUMENT_POSITION_FOLLOWING)
    expect(isBelow('answer')).toBe(true)

    rerender(
      <ConversationPane
        {...baseProps}
        messages={[...answered, messageView({ id: 'pending-1', role: 'user', content: 'And the cost?' })]}
        streamPhase="starting"
        isSending
      />
    )
    expect(isBelow('pending-1')).toBe(true)
  })

  it('labels the jump control when an unanswered assistant choice is below the reader', () => {
    const body = document.body
    body.setAttribute('data-sara-scroll-owner', 'split-primary')
    Object.defineProperties(body, {
      scrollTop: { configurable: true, value: 0, writable: true },
      scrollHeight: { configurable: true, value: 1200 },
      clientHeight: { configurable: true, value: 600 },
    })
    try {
      renderWithIntl(
        <ConversationPane
          {...baseProps}
          messages={[
            messageView({
              id: 'pending-question',
              role: 'assistant',
              content: 'Should I continue?',
              responseChoices: [{ label: 'Continue', value: 'Continue.' }],
            }),
          ]}
        />
      )

      // Opened at its end, then the reader scrolls up.
      body.scrollTop = 0
      fireEvent.scroll(body)

      expect(screen.getByRole('button', { name: 'Question waiting' })).toHaveTextContent(
        'Question waiting'
      )
    } finally {
      body.removeAttribute('data-sara-scroll-owner')
      Reflect.deleteProperty(body, 'scrollTop')
      Reflect.deleteProperty(body, 'scrollHeight')
      Reflect.deleteProperty(body, 'clientHeight')
    }
  })

  it('shows a message that waits for its turn, and gives it back', () => {
    const onWithdrawQueuedDraft = vi.fn()
    renderWithIntl(
      <ConversationPane
        {...baseProps}
        messages={[messageView({ id: 'question', role: 'user', content: 'First question' })]}
        queuedDrafts={[{ key: 'k1', text: 'And *what* does it cost?', fileCount: 0 }]}
        onWithdrawQueuedDraft={onWithdrawQueuedDraft}
      />
    )
    const waiting = document.querySelector('[data-chat-queued]') as HTMLElement
    // The reader's words stay as they were typed.
    expect(waiting).toHaveTextContent('And *what* does it cost?')
    expect(waiting).toHaveTextContent('Queued, comes after this answer')
    fireEvent.click(within(waiting).getByRole('button', { name: 'Withdraw' }))
    expect(onWithdrawQueuedDraft).toHaveBeenCalledWith('k1')
  })

  it('takes Stop into the status line only while SARA works and has not answered yet', () => {
    const onStopPlace = vi.fn()
    const props = {
      ...baseProps,
      messages: [messageView({ id: 'question', role: 'user', content: 'First question' })],
      streamTurnMessageId: 'question',
      onStopPlace,
    }
    const { unmount } = renderWithIntl(<ConversationPane {...props} streamPhase="streaming" />)
    expect(onStopPlace).toHaveBeenLastCalledWith(true)
    unmount()
    expect(onStopPlace).toHaveBeenLastCalledWith(false)
    renderWithIntl(<ConversationPane {...props} streamPhase="streaming" streamingDraft="The answer" />)
    expect(onStopPlace).toHaveBeenLastCalledWith(false)
  })

  it('submits the newest unanswered assistant choice and disables it after a user responds', async () => {
    const user = userEvent.setup()
    const onSubmitResponseChoice = vi.fn()
    const choices = [
      { label: 'Prepare a draft', value: 'Please prepare this as a draft.' },
      { label: 'Change recipient', value: 'Change the recipient to team@example.test.' },
    ]
    const question = messageView({
      id: 'choice-question',
      role: 'assistant',
      content: 'Should I prepare a draft for Anna?',
      responseChoices: choices,
    })

    const { rerender } = renderWithIntl(
      <ConversationPane
        {...baseProps}
        messages={[question]}
        onSubmitResponseChoice={onSubmitResponseChoice}
      />
    )

    expect(screen.getByText('Should I prepare a draft for Anna?')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Prepare a draft' }))
    expect(onSubmitResponseChoice).toHaveBeenCalledWith('Please prepare this as a draft.')

    rerender(
      <ConversationPane
        {...baseProps}
        messages={[
          question,
          messageView({ id: 'new-user-response', role: 'user', content: 'Change it manually.' }),
        ]}
        onSubmitResponseChoice={onSubmitResponseChoice}
      />
    )

    expect(screen.getByRole('button', { name: 'Prepare a draft' })).toBeDisabled()
  })

  it('renders the superseding message and not the message it replaced', () => {
    const superseded = messageView({
      id: 'first',
      content: 'The number is 41,320 EUR.',
      supersededByMessageId: 'second',
    })
    const superseder = messageView({ id: 'second', content: 'Corrected: 41,320 EUR net.' })
    const resolved = applySupersedeChain([superseded, superseder])

    expect(resolved[0].isSuperseded).toBe(true)
    expect(liveMessages(resolved)).toHaveLength(1)

    renderWithIntl(<ConversationPane {...baseProps} messages={resolved} />)

    expect(screen.getByText('Corrected: 41,320 EUR net.')).toBeInTheDocument()
    expect(screen.queryByText('The number is 41,320 EUR.')).toBeNull()
  })

  it('renders source ids as #14 in citation order and opens the peek on click', async () => {
    const user = userEvent.setup()
    const onOpenSourcePeek = vi.fn()
    const message = messageView({
      content: 'Two sources sit behind this.',
      sources: [
        sourceView({ id: 'b', ordinal: 14, title: 'Verlängerung 2023' }),
        sourceView({ id: 'a', ordinal: 6, title: 'Rahmenvertrag 2019' }),
      ],
    })

    renderWithIntl(
      <ConversationPane {...baseProps} messages={[message]} onOpenSourcePeek={onOpenSourcePeek} />
    )

    selectMessageAction('Details')
    const citations = screen.getAllByRole('button', { name: /^Source / })
    expect(citations.map((button) => button.textContent)).toEqual(['#6', '#14'])

    await user.click(citations[1])
    expect(onOpenSourcePeek).toHaveBeenCalledWith(expect.objectContaining({ ordinal: 14 }))
  })

  it('never writes an inline citation marker into the prose', () => {
    renderWithIntl(
      <ConversationPane
        {...baseProps}
        messages={[
          messageView({
            content: 'The rate stayed at 184 EUR.',
            sources: [sourceView({ ordinal: 12 })],
          }),
        ]}
      />
    )

    expect(screen.getByText('The rate stayed at 184 EUR.')).toBeInTheDocument()
    expect(screen.queryByText(/\[S\d+\]/u)).toBeNull()
  })
  it('renders a persisted user-role artifact as SARA and groups it with the assistant answer', () => {
    const { container } = renderWithIntl(
      <ConversationPane
        {...baseProps}
        messages={[
          messageView({
            id: 'artifact-turn',
            role: 'user',
            semanticType: 'artifact_revision',
            content: 'Chart ready.',
          }),
          messageView({
            id: 'artifact-answer',
            role: 'assistant',
            content: 'Here is the result.',
          }),
          messageView({ id: 'later-user-turn', role: 'user', content: 'Thanks.' }),
        ]}
      />
    )

    const artifact = container.querySelector('[data-sara-chat-message="artifact-turn"]')
    expect(artifact).toHaveAttribute('data-role', 'user')
    expect(artifact).toHaveAttribute('data-author-kind', 'sara-assistant')
    expect(artifact).toHaveAttribute('data-artifact-group-first', 'true')
    expect(container.querySelector('[data-sara-chat-message="artifact-answer"]')).toHaveAttribute(
      'data-artifact-group-continuation',
      'true'
    )
    expect(
      container.querySelector('[data-sara-chat-message="later-user-turn"]')
    ).not.toHaveAttribute('data-artifact-group-continuation')
  })

  it('keeps a system artifact without an avatar and preserves the following SARA avatar', () => {
    const { container } = renderWithIntl(
      <ConversationPane
        {...baseProps}
        messages={[
          messageView({
            id: 'system-artifact',
            role: 'system',
            semanticType: 'artifact_revision',
            content: 'System artifact.',
          }),
          messageView({
            id: 'system-artifact-answer',
            role: 'assistant',
            content: 'Here is the result.',
          }),
        ]}
      />
    )

    const artifact = container.querySelector('[data-sara-chat-message="system-artifact"]')
    expect(artifact).toHaveAttribute('data-author-kind', 'system')
    expect(artifact).toHaveAttribute('data-artifact-turn', 'true')
    expect(artifact?.querySelector('img')).toBeNull()
    expect(artifact).not.toHaveAttribute('data-artifact-group-first')
    const answer = container.querySelector('[data-sara-chat-message="system-artifact-answer"]')
    expect(answer).toHaveAttribute('data-has-avatar', 'true')
    expect(answer).not.toHaveAttribute('data-artifact-group-continuation')
    const column = artifact?.querySelector('[data-sara-chat-message-column="true"]')
    expect(column?.querySelector('time')).not.toBeNull()
  })

  it('keeps the visual group contiguous when an in-flow terminal row is projected elsewhere', () => {
    const userTurn = messageView({
      id: 'artifact-error-user',
      role: 'user',
      content: 'Show a chart.',
    })
    const { container } = renderWithIntl(
      <ConversationPane
        {...baseProps}
        messages={[
          userTurn,
          messageView({
            id: 'artifact-before-terminal',
            role: 'user',
            semanticType: 'artifact_revision',
            content: 'Chart ready.',
          }),
          messageView({
            id: 'terminal-between-artifact-and-answer',
            role: 'system',
            semanticType: 'runtime_status',
            messageKey: 'chat.runtime.terminalStatus',
            messageParams: { runId: 'chart-run', statusKey: 'failed' },
          }),
          messageView({
            id: 'answer-after-terminal',
            role: 'assistant',
            content: 'Here is the chart.',
          }),
        ]}
        streamPhase="interrupted"
        streamError={{
          code: 'CHAT_UNAVAILABLE',
          messageKey: 'errors.CHAT_UNAVAILABLE',
          retryable: false,
          diagnostic: 'redacted',
        }}
        streamTurnMessageId={userTurn.id}
      />
    )

    expect(
      container.querySelector('[data-sara-chat-message="artifact-before-terminal"]')
    ).toHaveAttribute('data-artifact-group-first', 'true')
    expect(
      container.querySelector('[data-sara-chat-message="answer-after-terminal"]')
    ).toHaveAttribute('data-artifact-group-continuation', 'true')
  })

  it('wears the canonical still portrait on an agent turn and never on a user turn', async () => {
    /* Radix decides an avatar image is renderable by loading it through `new window.Image()`, and
       jsdom never finishes that load. The stub is transport only: it collects the constructed
       images so the test can say "this one loaded", which is the state the product reaches in a
       browser. */
    const images: EventTarget[] = []
    class StubImage extends EventTarget {
      src = ''

      constructor() {
        super()
        images.push(this)
      }
    }
    vi.stubGlobal('Image', StubImage)

    const { container } = renderWithIntl(
      <ConversationPane
        {...baseProps}
        messages={[
          messageView({ id: 'agent-turn', role: 'assistant', content: 'The margin fell.' }),
          messageView({ id: 'user-turn', role: 'user', content: 'Why did it fall?' }),
        ]}
      />
    )

    /* One image for one avatar: the user turn carries no source, so Radix constructs nothing for
       it and the primitive's own fallback stands. */
    await waitFor(() => expect(images).toHaveLength(1))
    act(() => images[0].dispatchEvent(new Event('load')))

    await waitFor(() =>
      expect(container.querySelectorAll(`img[src="${SARA_PORTRAIT_SRC}"]`)).toHaveLength(1)
    )
    /* Decorative: the turn label is what says who spoke, so the image itself is nameless. */
    expect(container.querySelector(`img[src="${SARA_PORTRAIT_SRC}"]`)).toHaveAttribute('alt', '')

    vi.unstubAllGlobals()
  })

  it('shows the sources trigger with a countable label and marks the active turn', () => {
    const message = messageView({
      id: 'turn-with-sources',
      sources: [sourceView({ id: 'a', ordinal: 1 }), sourceView({ id: 'b', ordinal: 2 })],
    })

    renderWithIntl(
      <ConversationPane
        {...baseProps}
        messages={[message]}
        activeSourceMessageId="turn-with-sources"
      />
    )

    selectMessageAction('Details')
    const trigger = screen.getByRole('button', { name: '2 sources' })
    expect(trigger).toHaveAttribute('aria-pressed', 'true')
  })

  it('buffers the in-flight draft until the hairline and merge handover release it', async () => {
    vi.useFakeTimers()
    try {
      const { container } = renderWithIntl(
        <ConversationPane
          {...baseProps}
          messages={[]}
          streamingDraft="The margin fell because"
          streamPhase="streaming"
        />
      )

      await act(async () => vi.advanceTimersByTime(899))
      expect(container.querySelector('[data-sara-chat-draft]')).toBeNull()
      expect(container.querySelector('[data-sara-chat-merge-line]')).not.toBeNull()
      expect(container.querySelector('[data-sara-chat-lead-in]')).toHaveAttribute(
        'data-release-phase',
        'hairlineOut'
      )

      await act(async () => vi.advanceTimersByTime(1))
      expect(container.querySelector('[data-sara-chat-lead-in]')).toHaveAttribute(
        'data-merge-active',
        'true'
      )
      expect(container.querySelector('[data-sara-chat-hairline]')).toBeNull()
      expect(container.querySelector('[data-sara-chat-merge-line]')).not.toBeNull()

      await act(async () => vi.advanceTimersByTime(980))
      expect(container.querySelector('[data-sara-chat-draft]')).toHaveTextContent(
        'The margin fell because'
      )
      expect(screen.getByRole('group', { name: 'SARA is answering' })).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('never hands the growing draft to a live region while it streams', async () => {
    vi.useFakeTimers()
    try {
      /* Distinctive placeholders: a token must not be a word the status copy already uses. */
      const arrivals = ['Alpha', ' Bravo', ' Charlie', ' Delta']
      const userTurn = messageView({ id: 'token-by-token-user', role: 'user' })
      const paneFor = (content: string) => (
        <ConversationPane
          {...baseProps}
          messages={[userTurn]}
          streamingDraft={content}
          streamPhase="streaming"
          streamTurnMessageId={userTurn.id}
        />
      )

      const { container, rerender } = renderWithIntl(paneFor(arrivals[0]))
      await act(async () => vi.advanceTimersByTime(1_880))

      const draft = container.querySelector('[data-sara-chat-draft]')
      expect(draft).not.toBeNull()

      /* What a screen reader is *told* is the content of the regions that speak on change. Take
         that reading once, then let the answer arrive token by token: the spoken set must not move,
         and no arriving token may turn up inside it. A draft that satisfies the group selector
         while narrating itself word by word would fail here and only here. */
      const spoken = announcedTexts(container)

      let content = arrivals[0]
      for (const arrival of arrivals.slice(1)) {
        content += arrival
        rerender(paneFor(content))
        await act(async () => vi.advanceTimersByTime(STREAMING_WORD_STAGGER_MS))

        const current = container.querySelector('[data-sara-chat-draft]')
        expect(current).toBe(draft)
        expect(current).toHaveTextContent(content)
        expect(current).toHaveAttribute('aria-live', 'off')
        expect(current).toHaveAttribute('aria-busy', 'true')
        /* `aria-live="off"` only holds if nothing above it opts the subtree back in. */
        expect(announcingAncestorRole(current)).toBeNull()
        expect(announcedTexts(container)).toEqual(spoken)
        for (const text of announcedTexts(container)) {
          expect(text).not.toContain(arrival.trim())
        }
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('renders the compact cascade instead of a second live work list', () => {
    const { container } = renderWithIntl(
      <ConversationPane
        {...baseProps}
        messages={[messageView({ id: 'user-cascade', role: 'user' })]}
        streamPhase="streaming"
        runtimeEvents={[
          runtimeEventView({
            sequence: 1,
            phase: 'running',
            statusTranslationKey: 'status.running',
          }),
        ]}
        runtimeActivity="live"
      />
    )

    expect(container.querySelector('[data-sara-chat-lead-in]')).not.toBeNull()
    expect(container.querySelector('[data-sara-chat-timeline]')).toBeNull()
  })

  it('preserves the live cascade DOM across optimistic user-message reconciliation', () => {
    const pendingTurn = messageView({
      id: 'pending-client-turn',
      role: 'user',
      content: 'Keep the active response stable.',
    })
    const persistedTurn = messageView({
      id: 'persisted-server-turn',
      role: 'user',
      content: pendingTurn.content,
    })
    const { container, rerender } = renderWithIntl(
      <ConversationPane {...baseProps} messages={[pendingTurn]} isSending />
    )
    const leadInBeforePersistence = container.querySelector('[data-sara-chat-lead-in]')

    expect(leadInBeforePersistence).not.toBeNull()

    /* The real mutation appends the saved row before it removes `pending-*`. The cascade changes
       position in this render, but its stable direct-child key must keep the same mounted subtree. */
    rerender(
      <ConversationPane
        {...baseProps}
        messages={[pendingTurn, persistedTurn]}
        streamPhase="starting"
        streamTurnMessageId={persistedTurn.id}
      />
    )
    expect(container.querySelector('[data-sara-chat-lead-in]')).toBe(leadInBeforePersistence)

    rerender(
      <ConversationPane
        {...baseProps}
        messages={[persistedTurn]}
        streamPhase="starting"
        streamTurnMessageId={persistedTurn.id}
      />
    )
    expect(container.querySelector('[data-sara-chat-lead-in]')).toBe(leadInBeforePersistence)
  })

  it('waits for no answer that failed: the row goes, what has arrived stays, and a second try brings it back', async () => {
    const userTurn = messageView({ id: 'retry-user', role: 'user' })
    const failed = {
      code: 'CHAT_STREAM_INTERRUPTED' as const, messageKey: 'errors.CHAT_STREAM_INTERRUPTED', retryable: true, diagnostic: null,
    }
    const pane = (phase: 'streaming' | 'interrupted' | 'resuming', draft: string | null = null) => (
      <ConversationPane {...baseProps} messages={[userTurn]} streamTurnMessageId={userTurn.id} streamPhase={phase}
        streamingDraft={draft} streamError={phase === 'interrupted' ? failed : null} isWorking />
    )
    const { container, rerender } = renderWithIntl(pane('streaming'))
    const leadIn = () => container.querySelector('[data-sara-chat-lead-in]')
    const ring = () => container.querySelector('[data-chat-jump="works"]')
    expect(leadIn()).not.toBeNull()
    expect(ring()).not.toBeNull()
    rerender(pane('interrupted'))
    expect(leadIn()).toBeNull()
    expect(ring()).toBeNull()
    rerender(pane('resuming'))
    expect(leadIn()).not.toBeNull()

    rerender(pane('interrupted', 'Visible partial answer'))
    await waitFor(() => expect(leadIn()).toHaveTextContent('Visible partial answer'))
    expect(container.querySelector('[data-chat-wait-stage]')).toBeNull()
  })

  it('keeps one stable SARA owner when the persisted reply row arrives', async () => {
    vi.useFakeTimers()
    const userTurn = messageView({
      id: 'terminal-handover-user',
      role: 'user',
      content: 'When did the last email arrive?',
    })
    const persistedReply = messageView({
      id: 'terminal-handover-reply',
      role: 'assistant',
      content: 'The last email arrived on Friday at 15:33.',
    })
    try {
      const { container, rerender } = renderWithIntl(
        <ConversationPane
          {...baseProps}
          messages={[userTurn]}
          streamPhase="completed"
          streamTurnMessageId={userTurn.id}
          hasPersistedReply
        />
      )
      const leadIn = container.querySelector('[data-sara-chat-lead-in]')

      /* The transport already owns the authoritative reply, but the invalidated message query has
         not returned its row yet. SARA must hold the handover instead of leaving an empty hole. */
      expect(leadIn).not.toBeNull()
      expect(
        container.querySelector('[data-sara-chat-message="terminal-handover-reply"]')
      ).toBeNull()

      rerender(
        <ConversationPane
          {...baseProps}
          messages={[userTurn, persistedReply]}
          streamPhase="completed"
          streamTurnMessageId={userTurn.id}
          hasPersistedReply
        />
      )

      expect(container.querySelector('[data-sara-chat-lead-in]')).toBe(leadIn)
      expect(
        container.querySelector('[data-sara-chat-message="terminal-handover-reply"]')
      ).toBeNull()

      await act(async () => vi.advanceTimersByTime(1_880))
      expect(container.querySelector('[data-sara-chat-draft]')).toHaveTextContent(
        'The last email arrived on Friday at 15:33.'
      )
      expect(container.querySelector('[data-sara-chat-draft]')).toHaveAttribute('aria-busy', 'true')

      await act(async () => vi.advanceTimersByTime(2_000))
      await act(async () => vi.advanceTimersByTime(0))
      expect(container.querySelector('[data-sara-chat-lead-in]')).toBeNull()
      expect(
        container.querySelector('[data-sara-chat-message="terminal-handover-reply"]')
      ).not.toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps releasing when stream content arrives before the canonical query row', async () => {
    vi.useFakeTimers()
    try {
      const userTurn = messageView({ id: 'background-user', role: 'user' })
      const answer = 'The background worker finished this answer.'
      const reply = messageView({
        id: 'background-reply',
        role: 'assistant',
        content: answer,
      })
      const { container, rerender } = renderWithIntl(
        <ConversationPane
          {...baseProps}
          messages={[userTurn]}
          persistedReplyContent={answer}
          streamPhase="completed"
          streamTurnMessageId={userTurn.id}
          hasPersistedReply
        />
      )

      const leadIn = container.querySelector('[data-sara-chat-lead-in]')
      expect(leadIn).toHaveAttribute('data-release-phase', 'hairlineOut')

      rerender(
        <ConversationPane
          {...baseProps}
          messages={[userTurn, reply]}
          persistedReplyContent={answer}
          streamPhase="completed"
          streamTurnMessageId={userTurn.id}
          hasPersistedReply
        />
      )

      expect(container.querySelector('[data-sara-chat-lead-in]')).toBe(leadIn)
      await act(async () => vi.advanceTimersByTime(1_880))
      expect(container.querySelector('[data-sara-chat-draft]')).toHaveTextContent(answer)

      await act(async () => vi.advanceTimersByTime(2_000))
      await act(async () => vi.advanceTimersByTime(0))
      expect(container.querySelector('[data-sara-chat-lead-in]')).toBeNull()
      expect(container.querySelector('[data-sara-chat-message="background-reply"]')).not.toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('hands the settled draft atomically to the one canonical persisted row', async () => {
    vi.useFakeTimers()
    try {
      const userTurn = messageView({
        id: 'release-user',
        role: 'user',
        content: 'When did the last email arrive?',
      })
      const answer = 'The last email arrived on **Friday** at 15:33.'
      const persistedReply = messageView({
        id: 'release-reply',
        role: 'assistant',
        content: answer,
      })
      const { container, rerender } = renderWithIntl(
        <ConversationPane
          {...baseProps}
          messages={[userTurn]}
          streamingDraft={answer}
          streamPhase="streaming"
          streamTurnMessageId={userTurn.id}
        />
      )

      const cascade = container.querySelector('[data-sara-chat-lead-in]')
      expect(cascade).toHaveAttribute('data-writing', 'true')
      expect(container.querySelector('[data-sara-chat-draft]')).toBeNull()
      expect(container.querySelector('[data-sara-chat-message="release-reply"]')).toBeNull()

      await act(async () => {
        vi.advanceTimersByTime(1_880)
      })

      expect(container.querySelector('[data-sara-chat-lead-in]')).toBe(cascade)
      expect(container.querySelector('[data-sara-chat-draft]')).toHaveTextContent(
        'The last email arrived on Friday at 15:33.'
      )
      expect(container.querySelector('[data-sara-chat-message="release-reply"]')).toBeNull()

      rerender(
        <ConversationPane
          {...baseProps}
          messages={[userTurn, persistedReply]}
          persistedReplyContent={answer}
          streamPhase="completed"
          streamTurnMessageId={userTurn.id}
          hasPersistedReply
        />
      )

      await act(async () => vi.advanceTimersByTime(2_000))
      await act(async () => vi.advanceTimersByTime(0))
      expect(container.querySelector('[data-sara-chat-lead-in]')).toBeNull()
      expect(container.querySelectorAll('[data-sara-chat-draft]')).toHaveLength(0)
      expect(container.querySelectorAll('[data-sara-chat-message="release-reply"]')).toHaveLength(1)
      expect(container.querySelector('[data-sara-chat-answer-announcement]')).toHaveTextContent(
        answer
      )
      expect(
        container.querySelector('[data-sara-chat-message="release-reply"] strong')
      ).toHaveTextContent('Friday')
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps release timers alive through the StrictMode effect rehearsal', async () => {
    vi.useFakeTimers()
    try {
      const userTurn = messageView({ id: 'strict-user', role: 'user' })
      const { container } = renderWithIntl(
        <StrictMode>
          <ConversationPane
            {...baseProps}
            messages={[userTurn]}
            streamingDraft="Strict mode keeps this release alive."
            streamPhase="streaming"
            streamTurnMessageId={userTurn.id}
          />
        </StrictMode>
      )

      await act(async () => vi.advanceTimersByTime(1_880))

      expect(container.querySelector('[data-sara-chat-draft]')).toHaveTextContent(
        'Strict mode keeps this release alive.'
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it('strips inline Markdown markers from the transient draft display', async () => {
    vi.useFakeTimers()
    try {
      const { container } = renderWithIntl(
        <ConversationPane
          {...baseProps}
          messages={[messageView({ id: 'markdown-user', role: 'user' })]}
          streamingDraft="**Friday** brought `code`, __details__ and *emphasis*."
          streamPhase="streaming"
        />
      )

      await act(async () => vi.advanceTimersByTime(1_880))
      const draft = container.querySelector('[data-sara-chat-draft]')
      expect(draft).toHaveTextContent('Friday brought code, details and emphasis.')
      expect(draft?.textContent).not.toMatch(/[*`]/u)
      expect(draft?.textContent).not.toContain('__')
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves literal underscores, multiplication and an incomplete link while streaming', async () => {
    vi.useFakeTimers()
    try {
      const literal = 'gross_margin is 2*3 and [OpenAI]('
      const { container } = renderWithIntl(
        <ConversationPane
          {...baseProps}
          messages={[messageView({ id: 'literal-markdown-user', role: 'user' })]}
          streamingDraft={literal}
          streamPhase="streaming"
        />
      )

      await act(async () => vi.advanceTimersByTime(1_880))
      expect(container.querySelector('[data-sara-chat-draft]')).toHaveTextContent(literal)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps one global word cadence when later stream chunks arrive early', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-30T10:00:00.000Z'))
    try {
      const userTurn = messageView({ id: 'cadence-user', role: 'user' })
      const { container, rerender } = renderWithIntl(
        <ConversationPane
          {...baseProps}
          messages={[userTurn]}
          streamingDraft="One two"
          streamPhase="streaming"
          streamTurnMessageId={userTurn.id}
        />
      )

      await act(async () => vi.advanceTimersByTime(1_880))
      const firstWords = container.querySelectorAll('[data-word-ordinal]')
      expect(firstWords[0]).toHaveStyle({ animationDelay: '0ms' })
      expect(firstWords[1]).toHaveStyle({ animationDelay: '70ms' })
      const secondWord = firstWords[1]

      await act(async () => vi.advanceTimersByTime(50))
      rerender(
        <ConversationPane
          {...baseProps}
          messages={[userTurn]}
          streamingDraft="One two three"
          streamPhase="streaming"
          streamTurnMessageId={userTurn.id}
        />
      )

      const thirdWord = container.querySelector('[data-word-ordinal="2"]')
      expect(container.querySelector('[data-word-ordinal="1"]')).toBe(secondWord)
      expect(secondWord).toHaveStyle({ animationDelay: '70ms' })
      expect(thirdWord).toHaveStyle({ animationDelay: '90ms' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits for a late final word to finish before the canonical handover', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-30T10:00:00.000Z'))
    try {
      const userTurn = messageView({ id: 'late-word-user', role: 'user' })
      const persistedReply = messageView({
        id: 'late-word-reply',
        role: 'assistant',
        content: 'One two three',
      })
      const { container, rerender } = renderWithIntl(
        <ConversationPane
          {...baseProps}
          messages={[userTurn]}
          streamingDraft="One two"
          streamPhase="streaming"
          streamTurnMessageId={userTurn.id}
        />
      )

      await act(async () => vi.advanceTimersByTime(5_000))
      rerender(
        <ConversationPane
          {...baseProps}
          messages={[userTurn, persistedReply]}
          persistedReplyContent="One two three"
          streamPhase="completed"
          streamTurnMessageId={userTurn.id}
          hasPersistedReply
        />
      )

      expect(container.querySelector('[data-word-ordinal="2"]')).toHaveStyle({
        animationDelay: '0ms',
      })
      await act(async () => vi.advanceTimersByTime(619))
      expect(container.querySelector('[data-sara-chat-lead-in]')).not.toBeNull()

      await act(async () => vi.advanceTimersByTime(1))
      await act(async () => vi.advanceTimersByTime(0))
      expect(container.querySelector('[data-sara-chat-lead-in]')).toBeNull()
      expect(container.querySelector('[data-sara-chat-message="late-word-reply"]')).not.toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits to reveal structural Markdown through the canonical renderer', async () => {
    vi.useFakeTimers()
    try {
      const userTurn = messageView({ id: 'structured-user', role: 'user' })
      const answer = '# Result\n\n- First item\n- Second item'
      const persistedReply = messageView({
        id: 'structured-reply',
        role: 'assistant',
        content: answer,
      })
      const { container, rerender } = renderWithIntl(
        <ConversationPane
          {...baseProps}
          messages={[userTurn]}
          streamingDraft={answer}
          streamPhase="streaming"
          streamTurnMessageId={userTurn.id}
        />
      )

      await act(async () => vi.advanceTimersByTime(10_000))
      expect(container.querySelector('[data-sara-chat-draft]')).toBeNull()
      expect(container.querySelector('[data-sara-chat-lead-in]')).toHaveAttribute(
        'data-release-phase',
        'waiting'
      )

      rerender(
        <ConversationPane
          {...baseProps}
          messages={[userTurn, persistedReply]}
          persistedReplyContent={answer}
          streamPhase="completed"
          streamTurnMessageId={userTurn.id}
          hasPersistedReply
        />
      )
      await act(async () => vi.advanceTimersByTime(2_500))
      await act(async () => vi.advanceTimersByTime(0))

      const canonical = container.querySelector('[data-sara-chat-message="structured-reply"]')
      expect(container.querySelector('[data-sara-chat-lead-in]')).toBeNull()
      expect(canonical?.querySelector('h1')).toHaveTextContent('Result')
      expect(canonical?.querySelectorAll('li')).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('hands reduced-motion structural content directly to one fading canonical owner', async () => {
    vi.useFakeTimers()
    document.documentElement.dataset.reducedMotion = 'always'
    try {
      const userTurn = messageView({ id: 'reduced-structured-user', role: 'user' })
      const answer = '# Result\n\n- One stable owner'
      const persistedReply = messageView({
        id: 'reduced-structured-reply',
        role: 'assistant',
        content: answer,
      })
      const { container, rerender } = renderWithIntl(
        <ConversationPane
          {...baseProps}
          messages={[userTurn]}
          streamingDraft={answer}
          streamPhase="streaming"
          streamTurnMessageId={userTurn.id}
        />
      )

      rerender(
        <ConversationPane
          {...baseProps}
          messages={[userTurn, persistedReply]}
          persistedReplyContent={answer}
          streamPhase="completed"
          streamTurnMessageId={userTurn.id}
          hasPersistedReply
        />
      )
      await act(async () => vi.advanceTimersByTime(200))

      expect(container.querySelector('[data-sara-chat-lead-in]')).toBeNull()
      expect(
        container.querySelector('[data-sara-chat-message="reduced-structured-reply"]')
      ).toHaveAttribute('data-cascade-reveal', 'true')

      const otherTurn = messageView({ id: 'other-thread-user', role: 'user' })
      rerender(<ConversationPane {...baseProps} messages={[otherTurn]} />)
      rerender(<ConversationPane {...baseProps} messages={[userTurn, persistedReply]} />)

      expect(
        container.querySelector('[data-sara-chat-message="reduced-structured-reply"]')
      ).not.toHaveAttribute('data-cascade-reveal')
    } finally {
      delete document.documentElement.dataset.reducedMotion
      vi.useRealTimers()
    }
  })

  it('catches up directly to the canonical answer after the tab missed the release deadline', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-30T10:00:00.000Z'))
    const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    let visibilityState: DocumentVisibilityState = 'visible'
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibilityState,
    })

    try {
      const userTurn = messageView({ id: 'tab-user', role: 'user' })
      const answer = 'The completed answer stays stable.'
      const persistedReply = messageView({ id: 'tab-reply', role: 'assistant', content: answer })
      const { container } = renderWithIntl(
        <ConversationPane
          {...baseProps}
          messages={[userTurn, persistedReply]}
          streamingDraft={answer}
          persistedReplyContent={answer}
          streamPhase="completed"
          streamTurnMessageId={userTurn.id}
          hasPersistedReply
        />
      )

      visibilityState = 'hidden'
      fireEvent(document, new Event('visibilitychange'))
      act(() => vi.advanceTimersByTime(2_500))
      expect(container.querySelector('[data-sara-chat-lead-in]')).not.toBeNull()
      visibilityState = 'visible'
      fireEvent(document, new Event('visibilitychange'))

      expect(container.querySelector('[data-sara-chat-lead-in]')).toBeNull()
      expect(container.querySelectorAll('[data-sara-chat-message="tab-reply"]')).toHaveLength(1)
      expect(container.querySelector('[data-sara-chat-message="tab-reply"]')).not.toHaveAttribute(
        'data-cascade-reveal'
      )
    } finally {
      if (visibilityDescriptor) {
        Object.defineProperty(document, 'visibilityState', visibilityDescriptor)
      }
      vi.useRealTimers()
    }
  })

  it('keeps an already visible draft when a later chunk introduces block Markdown', async () => {
    vi.useFakeTimers()
    try {
      const userTurn = messageView({ id: 'late-structure-user', role: 'user' })
      const { container, rerender } = renderWithIntl(
        <ConversationPane
          {...baseProps}
          messages={[userTurn]}
          streamingDraft="Introduction"
          streamPhase="streaming"
          streamTurnMessageId={userTurn.id}
        />
      )

      await act(async () => vi.advanceTimersByTime(1_880))
      const draft = container.querySelector('[data-sara-chat-draft]')
      expect(draft).toHaveTextContent('Introduction')

      rerender(
        <ConversationPane
          {...baseProps}
          messages={[userTurn]}
          streamingDraft={'Introduction\n\n* First point'}
          streamPhase="streaming"
          streamTurnMessageId={userTurn.id}
        />
      )

      expect(container.querySelector('[data-sara-chat-draft]')).toBe(draft)
      expect(draft).toHaveTextContent('Introduction First point')
    } finally {
      vi.useRealTimers()
    }
  })

  it('renders only messages after a historical reload', () => {
    const historicalEvent = runtimeEventView({
      sequence: 4,
      phase: 'completed',
      statusKey: 'completed',
      statusTranslationKey: 'status.completed',
      liveness: 'terminal',
      toolName: 'search_emails',
      occurredAt: '2026-08-12T17:27:01.000Z',
    })
    const { container } = renderWithIntl(
      <ConversationPane
        {...baseProps}
        messages={[
          messageView({ id: 'user-historical', role: 'user', content: 'Find the latest email.' }),
          messageView({
            id: 'assistant-historical',
            role: 'assistant',
            content: 'I found it.',
            runtimeEvents: [historicalEvent],
          }),
        ]}
      />
    )

    expect(container.querySelectorAll('[data-sara-chat-timeline]')).toHaveLength(0)
    expect(container.querySelector('details[data-sara-chat-debug="true"]')).toBeNull()
    const ordered = Array.from(
      container.querySelectorAll('[data-sara-chat-message], [data-sara-chat-timeline]')
    ).map((element) =>
      element.hasAttribute('data-sara-chat-timeline')
        ? 'timeline'
        : element.getAttribute('data-sara-chat-message')
    )
    expect(ordered).toEqual(['user-historical', 'assistant-historical'])
  })

  it('leaves no second trace block after the correlated persisted reply arrives', () => {
    const liveEvent = runtimeEventView({
      sequence: 3,
      phase: 'completed',
      statusKey: 'completed',
      statusTranslationKey: 'status.completed',
      liveness: 'terminal',
      toolName: 'search_contacts',
      occurredAt: '2026-08-12T17:28:01.000Z',
    })
    const persistedEvent = runtimeEventView({
      sequence: 3,
      phase: 'completed',
      statusKey: 'completed',
      statusTranslationKey: 'status.completed',
      liveness: 'terminal',
      toolName: 'search_contacts',
      occurredAt: '2026-08-12T17:28:01.183Z',
    })
    const { container } = renderWithIntl(
      <ConversationPane
        {...baseProps}
        messages={[
          messageView({ id: 'user-live', role: 'user', content: 'Find the contact.' }),
          messageView({
            id: 'assistant-live',
            role: 'assistant',
            content: 'I found the contact.',
            runtimeEvents: [persistedEvent],
          }),
        ]}
        runtimeEvents={[liveEvent]}
        runtimeActivity="terminal"
        streamTurnMessageId="user-live"
        hasPersistedReply
      />
    )

    expect(container.querySelectorAll('[data-sara-chat-timeline]')).toHaveLength(0)
    const ordered = Array.from(
      container.querySelectorAll(
        '[data-sara-chat-message], [data-sara-chat-timeline], [data-sara-chat-lead-in]'
      )
    ).map((element) =>
      element.hasAttribute('data-sara-chat-timeline')
        ? 'timeline'
        : element.hasAttribute('data-sara-chat-lead-in')
          ? 'cascade'
          : element.getAttribute('data-sara-chat-message')
    )
    expect(ordered).toEqual(['user-live', 'assistant-live'])
  })

  it('does not revive an earlier historical timeline beside the current live cascade', () => {
    const repeatedShape = runtimeEventView({
      sequence: 2,
      phase: 'completed',
      statusKey: 'completed',
      statusTranslationKey: 'status.completed',
      liveness: 'terminal',
      toolName: 'search_contacts',
      occurredAt: '2026-08-12T17:30:01.000Z',
    })
    const { container } = renderWithIntl(
      <ConversationPane
        {...baseProps}
        messages={[
          messageView({ id: 'user-previous', role: 'user', content: 'Find the first contact.' }),
          messageView({
            id: 'assistant-previous',
            role: 'assistant',
            content: 'I found the first contact.',
            runtimeEvents: [repeatedShape],
          }),
          messageView({ id: 'user-current', role: 'user', content: 'Find another contact.' }),
        ]}
        runtimeEvents={[repeatedShape]}
        runtimeActivity="terminal"
        streamPhase="streaming"
        streamTurnMessageId="user-current"
      />
    )

    expect(container.querySelectorAll('[data-sara-chat-timeline]')).toHaveLength(0)
    expect(container.querySelectorAll('[data-sara-chat-lead-in]')).toHaveLength(1)
  })

  it('hands the fault of the running answer to the input and draws no box, until its stored row says it', async () => {
    vi.useFakeTimers()
    const sentence = 'Chat is unavailable right now. The draft is kept.'
    const userTurn = messageView({ id: 'user-current-turn', role: 'user', content: 'Finish the current run.' })
    const stored = messageView({
      id: 'stored-failure', role: 'system', semanticType: 'error_notice', messageKey: 'errors.CHAT_UNAVAILABLE',
    })
    const streamError = {
      code: 'CHAT_UNAVAILABLE' as const,
      messageKey: 'errors.CHAT_UNAVAILABLE',
      retryable: false,
      diagnostic: 'redacted transport detail',
    }
    const onStreamFault = vi.fn()
    const onRetry = vi.fn()
    const pane = (messages: ChatMessageView[], error: typeof streamError) => (
      <ConversationPane {...baseProps} messages={messages} streamPhase="interrupted" streamError={error}
        streamTurnMessageId={userTurn.id} onRetry={onRetry} onStreamFault={onStreamFault} />
    )
    try {
      const { container, rerender } = renderWithIntl(pane([userTurn], streamError))
      expect(onStreamFault).toHaveBeenLastCalledWith({ error: streamError, onRetry: null })
      expect(screen.queryByText(sentence)).toBeNull()
      expect(container.querySelector('[data-sara-chat-pane="state"]')).toBeNull()

      const retryable = { ...streamError, retryable: true }
      rerender(pane([userTurn], retryable))
      expect(onStreamFault).toHaveBeenLastCalledWith({ error: retryable, onRetry })

      rerender(pane([userTurn, stored], streamError))
      await act(async () => vi.advanceTimersByTime(200))
      expect(onStreamFault).toHaveBeenLastCalledWith(null)
      expect(container.querySelectorAll('[data-sara-chat-message="stored-failure"]')).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('leaves the line in the input standing when the stored failure is only a short notice', async () => {
    const onStreamFault = vi.fn()
    const userTurn = messageView({ id: 'kept-user', role: 'user' })
    // A runtime status is a toast. A failed run is a line of its own and takes the input's error over.
    const stored = messageView({
      id: 'kept-failure', role: 'system', semanticType: 'runtime_status', messageKey: 'chat.runtime.terminalStatus',
      messageParams: { statusKey: 'failed' },
    })
    const streamError = {
      code: 'CHAT_UNAVAILABLE' as const, messageKey: 'errors.CHAT_UNAVAILABLE', retryable: false, diagnostic: null,
    }
    const pane = (messages: ChatMessageView[]) => (
      <ConversationPane {...baseProps} messages={messages} streamPhase="interrupted" streamError={streamError}
        streamTurnMessageId={userTurn.id} onStreamFault={onStreamFault} />
    )
    const { rerender } = renderWithIntl(pane([userTurn]))
    rerender(pane([userTurn, stored]))
    await act(async () => undefined)
    expect(onStreamFault).toHaveBeenLastCalledWith({ error: streamError, onRetry: null })
  })

  it('shows the stored row of a failure at once and without its reveal when the page was hidden', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const userTurn = messageView({ id: 'hidden-error-user', role: 'user' })
    const stored = messageView({
      id: 'hidden-stored-failure', role: 'system', semanticType: 'error_notice', messageKey: 'errors.CHAT_UNAVAILABLE',
    })
    const streamError = {
      code: 'CHAT_UNAVAILABLE' as const, messageKey: 'errors.CHAT_UNAVAILABLE', retryable: false, diagnostic: null,
    }
    const pane = (messages: ChatMessageView[]) => (
      <ConversationPane {...baseProps} messages={messages} streamPhase="interrupted" streamError={streamError}
        streamTurnMessageId={userTurn.id} />
    )
    try {
      const { container, rerender } = renderWithIntl(pane([userTurn]))
      rerender(pane([userTurn, stored]))
      await act(async () => undefined)
      const row = container.querySelector('[data-sara-chat-message="hidden-stored-failure"]')
      expect(row).not.toBeNull()
      expect(row).not.toHaveAttribute('data-terminal-reveal')
    } finally {
      visibility.mockRestore()
    }
  })

  it('names a provider timeout and gives no research-scope advice when no tool ran', () => {
    renderWithIntl(
      <ConversationPane
        {...baseProps}
        messages={[
          messageView({
            role: 'assistant',
            semanticType: 'error_notice',
            messageKey: 'chat.notice.runFailed',
            messageParams: { reason: 'worker_failed' },
            runtimeEvents: [
              runtimeEventView({
                phase: 'errored',
                presentationScope: 'debug',
                errorCode: 'PROVIDER_TIMEOUT',
              }),
            ],
          }),
        ]}
      />
    )

    expect(
      screen.getByText('The AI provider did not answer within the time limit. Ask again.')
    ).toBeVisible()
    expect(screen.queryByText(/name the people, dates, or documents/i)).toBeNull()
  })

  it('offers scope advice only after a primary tool actually failed', () => {
    renderWithIntl(
      <ConversationPane
        {...baseProps}
        messages={[
          messageView({
            role: 'assistant',
            semanticType: 'error_notice',
            messageKey: 'chat.notice.runFailed',
            messageParams: { reason: 'worker_failed' },
            runtimeEvents: [
              runtimeEventView({
                phase: 'errored',
                presentationScope: 'primary',
                toolName: 'search_emails',
                errorCode: 'TOOL_ERROR',
              }),
            ],
          }),
        ]}
      />
    )

    expect(
      screen.getByText(
        'A tool failed while this run was working. Ask again. If the same tool keeps failing, name the people, dates, or documents it should use.'
      )
    ).toBeVisible()
  })

  it('deduplicates persisted terminal rows by semantic run identity into one system notice', () => {
    const { container } = renderWithIntl(
      <ConversationPane
        {...baseProps}
        messages={[
          messageView({
            id: 'assistant-run-error',
            role: 'assistant',
            semanticType: 'error_notice',
            messageKey: 'chat.notice.runFailed',
            messageParams: { reason: 'worker_failed', runId: 'run-terminal-1' },
          }),
          messageView({
            id: 'system-run-terminal',
            role: 'system',
            semanticType: 'runtime_status',
            messageKey: 'chat.runtime.terminalStatus',
            messageParams: { statusKey: 'blocked', runId: 'run-terminal-1' },
          }),
        ]}
      />
    )

    // The runtime status is never an inline block; the run's other terminal row is folded into it.
    expect(container.querySelectorAll('[data-sara-chat-message]')).toHaveLength(0)
    expect(screen.queryByText('This run ended before an answer was ready.')).toBeNull()
    expect(
      screen.queryByText('This run hit a technical error and could not finish. Ask again.')
    ).toBeNull()
    expect(container.querySelector('[data-testid="turn-avatar"]')).toBeNull()
  })

  it('anchors the cascade under the user turn that started it, not after the reply', () => {
    const { container } = renderWithIntl(
      <ConversationPane
        {...baseProps}
        messages={[
          messageView({ id: 'user-1', role: 'user', content: 'Where did the margin go?' }),
          messageView({ id: 'assistant-1', role: 'assistant', content: 'It shifted in Q3.' }),
        ]}
        runtimeEvents={[
          runtimeEventView({
            sequence: 1,
            phase: 'completed',
            statusTranslationKey: 'status.completed',
          }),
        ]}
        runtimeActivity="live"
        streamPhase="streaming"
      />
    )

    const ordered = Array.from(
      container.querySelectorAll('[data-sara-chat-message], [data-sara-chat-lead-in]')
    )
    const order = ordered.map((el) =>
      el.hasAttribute('data-sara-chat-lead-in') ? 'cascade' : el.getAttribute('data-role')
    )

    expect(order).toEqual(['user', 'cascade', 'assistant'])
  })

  describe('destructive actions', () => {
    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('deletes without a confirm dialogue and offers a six-second undo in the surface', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      const onDeleteMessage = vi.fn()
      const onUndoDeleteMessage = vi.fn()

      renderWithIntl(
        <ConversationPane
          {...baseProps}
          messages={[messageView({ id: 'doomed', content: 'A message to remove.' })]}
          onDeleteMessage={onDeleteMessage}
          onUndoDeleteMessage={onUndoDeleteMessage}
        />
      )

      selectMessageAction('Delete')

      expect(onDeleteMessage).toHaveBeenCalledWith('doomed')
      expect(screen.queryByRole('alertdialog')).toBeNull()
      expect(screen.getByText('Message deleted')).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'Undo' }))
      expect(onUndoDeleteMessage).toHaveBeenCalledWith('doomed')
      expect(screen.queryByText('Message deleted')).toBeNull()
    })

    it('withdraws the undo once the window has passed', async () => {

      renderWithIntl(
        <ConversationPane
          {...baseProps}
          messages={[messageView({ id: 'doomed' })]}
          onDeleteMessage={() => undefined}
          onUndoDeleteMessage={() => undefined}
        />
      )

      selectMessageAction('Delete')
      expect(screen.getByText('Message deleted')).toBeInTheDocument()

      vi.advanceTimersByTime(6_100)
      await waitFor(() => expect(screen.queryByText('Message deleted')).toBeNull())
    })
  })

  it('hides an action the caller did not wire', () => {
    renderWithIntl(<ConversationPane {...baseProps} messages={[messageView()]} />)

    expect(screen.queryByRole('button', { name: 'Message actions' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Copy message' })).toBeNull()
  })
})


describe('canonical message composition', () => {
  it.each([
    ['lean', 'Hallo', 'Hallo Fabian🙂'],
    ['full', '**Überblick**\n\n- Eins\n- Zwei\n\n| Name | Wert |\n| --- | --- |\n| A | B |',
      '**Vollständig**\n\n- Eins\n- Zwei\n\n| Name | Wert |\n| --- | --- |\n| A | B |'],
  ])('%s stream and persisted SSE row share Markdown, menu and metadata without a query reload',
    (_kind, draft, content) => {
      const own = messageView({ id: 'own-current', role: 'user', content: 'Meine Frage' })
      const answer = messageView({ id: 'exact-final', role: 'assistant', content,
        threadId: own.threadId, chatTurnUserMessageId: own.id,
        sources: [sourceView({ id: 'source-one', ordinal: 1 })] })
      const actions = { onCopyMessage: vi.fn(), onForkFromMessage: vi.fn(),
        onToggleMessageContext: vi.fn(), onDeleteMessage: vi.fn() }
      const { container, rerender } = renderWithIntl(<ConversationPane {...baseProps} {...actions}
        messages={[own]} streamTurnMessageId={own.id} streamPhase="streaming" streamingDraft={draft} />)
      const transient = container.querySelector('[data-sara-chat-message="stream-answer"]')!
      expect(transient).not.toBeNull()
      expect(within(transient as HTMLElement).queryByRole('button', { name: 'Message actions' })).toBeNull()
      if (_kind === 'full') {
        expect(transient.querySelector('table')).not.toBeNull()
        expect(transient.querySelector('strong')).not.toBeNull()
        expect(transient.querySelectorAll('ul li')).toHaveLength(2)
      }
      // The query still has ONLY the user row. The authoritative SSE row must render immediately.
      rerender(<ConversationPane {...baseProps} {...actions} messages={[own]}
        streamTurnMessageId={own.id} streamPhase="completed" streamingDraft={draft}
        hasPersistedReply persistedReplyMessage={answer} persistedReplyContent={content} />)
      const check = () => {
        const row = container.querySelector('[data-sara-chat-message="exact-final"]') as HTMLElement
        expect(row).not.toBeNull()
        expect(row.textContent).toContain(_kind === 'lean' ? 'Hallo Fabian🙂' : 'Vollständig')
        expect(within(row).getByRole('button', { name: 'Copy message' })).toBeInTheDocument()
        const menu = openMessageActions(within(row))
        for (const label of ['Branch', 'Hide from SARA', 'Delete', 'Details']) {
          expect(menu.getByRole('menuitem', { name: label })).toBeInTheDocument()
        }
        fireEvent.keyDown(menu.getByRole('menuitem', { name: 'Branch' }), { key: 'Escape' })
        expect(row.querySelector('time')).not.toBeNull()
        expect(container.querySelector('[data-sara-chat-draft]')).toBeNull()
        expect(screen.getByText('Meine Frage')).toBeInTheDocument()
        if (_kind === 'full') { expect(row.querySelector('table')).not.toBeNull(); expect(row.querySelector('strong')).not.toBeNull() }
      }
      check()
      rerender(<ConversationPane {...baseProps} {...actions} messages={[own,answer]} />)
      check()
    })
})


describe('context actions on a just-committed SSE answer', () => {
  it('reflects query context changes without replacing the stable SSE body or duplicating the turn', () => {
    const own = messageView({ id: 'context-owner', role: 'user', content: 'Meine Frage' })
    const answer = messageView({ id: 'context-answer', role: 'assistant', content: 'Stabile Antwort',
      threadId: own.threadId, chatTurnUserMessageId: own.id,
      messageParams: { aiContextEnabled: true } })
    const props = { ...baseProps, streamTurnMessageId: own.id, streamPhase: 'completed' as const,
      hasPersistedReply: true, persistedReplyMessage: answer, persistedReplyContent: answer.content,
      onToggleMessageContext: vi.fn() }
    const { container, rerender } = renderWithIntl(
      <ConversationPane {...props} messages={[own, answer]} />
    )
    const row = () => container.querySelector('[data-sara-chat-message="context-answer"]') as HTMLElement
    expect(row()).toHaveAttribute('data-in-context', 'true')
    const excluded = { ...answer, messageParams: { ...answer.messageParams, aiContextEnabled: false } }
    rerender(<ConversationPane {...props} messages={[own, excluded]} />)
    expect(row()).toHaveAttribute('data-in-context', 'false')
    expect(row()).toHaveAttribute('data-collapsed', 'true')
    const excludedMenu = openMessageActions(within(row()))
    const includeAction = excludedMenu.getByRole('menuitem', { name: 'Show to SARA again' })
    expect(includeAction).toHaveAttribute('data-target-state', 'included')
    fireEvent.keyDown(includeAction, { key: 'Escape' })
    const expand = within(row()).getByRole('button', { name: 'Expand message' })
    expect(expand).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(expand)
    expect(row()).toHaveAttribute('data-collapsed', 'false')
    expect(row()).toHaveTextContent('Stabile Antwort')
    expect(container.querySelectorAll('[data-sara-chat-message="context-answer"]')).toHaveLength(1)
    rerender(<ConversationPane {...props} messages={[own, answer]} />)
    expect(row()).toHaveAttribute('data-in-context', 'true')
    const includeMenu = openMessageActions(within(row()))
    expect(includeMenu.getByRole('menuitem', { name: 'Hide from SARA' }))
      .toHaveAttribute('data-target-state', 'excluded')
  })
})

describe('the waiting hint of a turn an open stream has taken over', () => {
  const waitingTurn = (userMessageId: string) => [
    { id: 'wait-row', user_message_id: userMessageId, created_at: '2026-12-11T15:30:00.000Z' },
  ]
  const NOW_MS = Date.parse('2026-12-11T15:31:00.000Z')

  it('is gone once the stream reports a runtime event, before any answer text', async () => {
    vi.useFakeTimers()
    try {
      const own = messageView({ id: 'waiting-owner', role: 'user', content: 'Meine Frage' })
      renderWithIntl(
        <ConversationPane
          {...baseProps}
          messages={[own]}
          streamPhase="streaming"
          streamTurnMessageId={own.id}
          runtimeEvents={[runtimeEventView()]}
          waitingTurns={waitingTurn(own.id)}
          nowMs={NOW_MS}
        />
      )
      await act(async () => vi.advanceTimersByTime(5_000))
      expect(screen.queryByText('Your message is waiting for SARA.')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('still comes from the thread query without an open stream, as after a reload', async () => {
    vi.useFakeTimers()
    try {
      const own = messageView({ id: 'waiting-owner', role: 'user', content: 'Meine Frage' })
      renderWithIntl(
        <ConversationPane
          {...baseProps}
          messages={[own]}
          streamTurnMessageId={null}
          runtimeEvents={[]}
          waitingTurns={waitingTurn(own.id)}
          nowMs={NOW_MS}
        />
      )
      await act(async () => vi.advanceTimersByTime(5_000))
      expect(screen.getByText('Your message is waiting for SARA.')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })
})
