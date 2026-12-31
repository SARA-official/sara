/**
 * Accessibility of the conversation pane.
 *
 * The axe pass covers what axe can see in jsdom. The assertions around it cover what it cannot:
 * that every control has a translated accessible name rather than a bare glyph, and that the
 * in-flight draft does not announce itself character by character.
 */

import { act, fireEvent, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { expectNoAxeViolations } from '../../../../../test/a11y/axe'
import { ConversationPane } from './ConversationPane'
import { messageView, openMessageActions, renderWithIntl, runtimeEventView, sourceView } from './__tests__/test-harness'

const props = {
  streamPhase: 'streaming' as const,
  runtimeActivity: 'live' as const,
  streamError: null,
  onRetry: null,
  onSelectMessageSources: () => undefined,
  onOpenSourcePeek: () => undefined,
  activeSourceMessageId: null,
  onCopyMessage: () => undefined,
  onForkFromMessage: () => undefined,
  onToggleMessageContext: () => undefined,
  onDeleteMessage: () => undefined,
  onUndoDeleteMessage: () => undefined,
}

describe('ConversationPane accessibility', () => {
  it('has no axe violations with turns, citations, a draft and a live timeline', async () => {
    const { container } = renderWithIntl(
      <ConversationPane
        {...props}
        messages={[
          messageView({ role: 'user', content: 'Document the machinery business.' }),
          messageView({
            role: 'assistant',
            content: 'Six years of correspondence and four lease contracts.',
            sources: [sourceView({ id: 'a', ordinal: 6 }), sourceView({ id: 'b', ordinal: 14 })],
          }),
        ]}
        streamingDraft="Reconciling the numbers"
        runtimeEvents={[
          runtimeEventView({
            sequence: 1,
            phase: 'completed',
            statusTranslationKey: 'status.completed',
          }),
          runtimeEventView({ sequence: 2, statusTranslationKey: 'status.running' }),
        ]}
      />
    )

    await expectNoAxeViolations(container)
    // A whole conversation is a larger tree than a single primitive; axe needs more than the
    // 5s default on a loaded host.
  }, 60_000)

  it('gives every icon-only control a translated accessible name', () => {
    renderWithIntl(
      <ConversationPane
        {...props}
        messages={[messageView({ sources: [sourceView({ ordinal: 6 })] })]}
        streamingDraft={null}
        runtimeEvents={[]}
      />
    )

    /* "Copy the conversation" is deliberately absent: it is an action on the whole conversation,
       so it moved to the shell's top bar, where `TopBarAction.a11y.test.tsx` names it. */
    expect(screen.getByRole('button', { name: 'Copy message' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Message actions' })).toBeInTheDocument()
    const menu = openMessageActions()
    for (const name of ['Branch', 'Hide from SARA', 'Delete', 'Details']) {
      expect(menu.getByRole('menuitem', { name })).toBeInTheDocument()
    }
    fireEvent.click(menu.getByRole('menuitem', { name: 'Details' }))
    expect(screen.getByRole('button', { name: 'Source 6' })).toBeInTheDocument()
  })

  it('does not announce the streaming draft character by character', async () => {
    vi.useFakeTimers()
    try {
      renderWithIntl(
        <ConversationPane
          {...props}
          messages={[]}
          streamingDraft="Reconciling"
          runtimeEvents={[]}
        />
      )

      /* The draft is deliberately withheld until the lead-in's hairline has left and the merge has
         run — 900ms + 980ms. `conversation-pane.test.tsx` ("buffers the in-flight draft until the
         hairline and merge handover release it") owns that timing; this file owns what the draft is
         once it is on screen, so advance to the frame the reader actually gets. */
      await act(async () => vi.advanceTimersByTime(1_880))

      const draft = screen.getByRole('group', { name: 'SARA is answering' })
      expect(draft).toHaveAttribute('aria-live', 'off')
      expect(draft).toHaveAttribute('aria-busy', 'true')
    } finally {
      vi.useRealTimers()
    }
  })
})
