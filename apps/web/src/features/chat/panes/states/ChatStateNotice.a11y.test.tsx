/**
 * Accessibility of the shared state notice.
 *
 * The axe pass covers what axe can see in jsdom. The assertions around it cover what it cannot:
 * that a loading state announces itself politely instead of leaving a silent spinner, that the one
 * error action is a real button rather than a clickable line, and that the trace id sits behind a
 * focusable disclosure rather than in the sentence.
 */

import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import buttonStyles from '@/design-system/primitives/Button/Button.module.css'

import { expectNoAxeViolations } from '../../../../../test/a11y/axe'
import {
  expectAccessibleName,
  expectKeyboardOperable,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../../test/a11y/helpers'
import { CHAT_STATE_KINDS, ChatStateNotice } from './ChatStateNotice'
import styles from './ChatStateNotice.module.css'
import { renderWithChatMessages } from './__tests__/render'

const source = 'src/features/chat/panes/states/ChatStateNotice.module.css'

/** A full axe pass outruns the 5s default under host load; the assertion itself is unchanged. */
const AXE_TIMEOUT_MS = 30_000

describe('ChatStateNotice accessibility', () => {
  it(
    'announces what loads politely rather than leaving a silent spinner',
    async () => {
      renderWithChatMessages(
        <ChatStateNotice isSlow kind="loading" messageKey="chat.states.loadingConversation" />
      )

      const status = screen.getByRole('status')
      expect(status).toHaveAttribute('aria-live', 'polite')
      expect(status).toHaveAttribute('aria-busy', 'true')
      expect(status).toHaveTextContent('Loading this conversation')
      expect(status).toHaveTextContent('Still loading — this is slower than it should be.')

      await expectNoAxeViolations(document.body)
    },
    AXE_TIMEOUT_MS
  )

  it(
    'gives the error its one action as a real 44px button and the trace id a focusable disclosure',
    async () => {
      renderWithChatMessages(
        <ChatStateNotice
          action={{ labelKey: 'chat.actions.retry', onAction: () => undefined }}
          kind="error"
          messageKey="errors.CHAT_STREAM_FAILED"
          traceId="trace-8f21c4"
        />
      )

      const alert = screen.getByRole('alert')
      expect(alert).toHaveTextContent('The answer stopped before it was finished')

      const action = screen.getByRole('button', { name: 'Try again' })
      expect(action.tagName).toBe('BUTTON')
      expect(action).toHaveAttribute('type', 'button')
      expectAccessibleName(action)
      expectKeyboardOperable(action)
      // The action is the design-system Button; its own perimeter is proven in its a11y test, so
      // only the target-size floor it consumes is re-asserted here at the point of use.
      expectTargetSize(action, {
        token: '--sara-density-hit-target',
        source: {
          file: 'src/design-system/primitives/Button/Button.module.css',
          selector: '.sizeMd',
          appliedClass: buttonStyles.sizeMd,
        },
      })

      const summary = screen.getByText('Support detail')
      expectKeyboardOperable(summary)
      expectTargetSize(summary, {
        min: 24,
        token: '--sara-control-height-xs',
        source: {
          file: source,
          selector: '.supportSummary',
          appliedClass: styles.supportSummary,
        },
      })
      expectVisibleFocus(summary, {
        widthToken: '--sara-border-width-focus',
        colorToken: '--sara-color-border-focus',
        source: {
          file: source,
          selector: '.supportSummary:focus-visible',
          appliedClass: styles.supportSummary,
        },
      })

      await expectNoAxeViolations(document.body)
    },
    AXE_TIMEOUT_MS
  )

  it(
    'has no violations in any of the seven kinds',
    async () => {
      for (const kind of CHAT_STATE_KINDS) {
        const { unmount } = renderWithChatMessages(
          <ChatStateNotice kind={kind} messageKey="chat.states.stalled" />
        )
        await expectNoAxeViolations(document.body)
        unmount()
      }
    },
    AXE_TIMEOUT_MS * 2
  )

  it(
    'keeps a permission denial audible as its own state rather than as an empty list',
    async () => {
      const forbidden = renderWithChatMessages(
        <ChatStateNotice kind="forbidden" messageKey="chat.states.forbidden" />
      )
      const forbiddenText = screen.getByRole('status').textContent
      forbidden.unmount()

      renderWithChatMessages(<ChatStateNotice kind="empty" messageKey="chat.states.empty" />)
      expect(screen.getByRole('status').textContent).not.toBe(forbiddenText)

      await expectNoAxeViolations(document.body)
    },
    AXE_TIMEOUT_MS
  )
})
