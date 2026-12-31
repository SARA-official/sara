/**
 * Accessibility of the six-kind state notice.
 *
 * The axe pass covers what axe can see in jsdom. The assertions around it cover what it cannot:
 * that a loading state announces itself instead of leaving a silent spinner, that the way out of a
 * filter is a real button of a real size, that the trace id sits behind a focusable disclosure, and
 * that a denial stays audible as its own state rather than as an empty board.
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
import { TasksStateNotice } from './TasksStateNotice'
import styles from '@/design-system/patterns/StateNotice/StateNotice.module.css'
import { TASKS_STATE_KINDS } from './contract'
import { renderWithTaskMessages } from './__tests__/render'

const source = 'src/design-system/patterns/StateNotice/StateNotice.module.css'

/** A full axe pass outruns the 5s default under host load; the assertion itself is unchanged. */
const AXE_TIMEOUT_MS = 30_000

describe('TasksStateNotice accessibility', () => {
  it(
    'announces what loads politely rather than leaving a silent spinner',
    async () => {
      renderWithTaskMessages(<TasksStateNotice kind="loading" />)

      const status = screen.getByRole('status')
      expect(status).toHaveAttribute('aria-live', 'polite')
      expect(status).toHaveAttribute('aria-busy', 'true')
      expect(status).toHaveTextContent('Loading tasks')

      await expectNoAxeViolations(document.body)
    },
    AXE_TIMEOUT_MS
  )

  it(
    'gives the filter reset a real 44px button',
    async () => {
      renderWithTaskMessages(
        <TasksStateNotice
          action={{ labelKey: 'tasks.actions.clearFilters', onAction: () => undefined }}
          kind="filteredEmpty"
        />
      )

      const action = screen.getByRole('button', { name: 'Clear filters' })
      expect(action.tagName).toBe('BUTTON')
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

      await expectNoAxeViolations(document.body)
    },
    AXE_TIMEOUT_MS
  )

  it(
    'keeps the trace id behind a focusable disclosure of its own size',
    async () => {
      renderWithTaskMessages(
        <TasksStateNotice
          kind="error"
          messageKey="errors.TASK_LIST_FAILED"
          traceId="trace-8f21c4"
        />
      )

      const alert = screen.getByRole('alert')
      expect(alert).toHaveTextContent('The task list did not come back')

      const summary = screen.getByText('Support detail')
      expectKeyboardOperable(summary)
      expectTargetSize(summary, {
        min: 24,
        token: '--sara-control-height-xs',
        source: { file: source, selector: '.supportSummary', appliedClass: styles.supportSummary },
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
    'has no violations in any of the six kinds, in either language',
    async () => {
      for (const locale of ['en', 'de'] as const) {
        for (const kind of TASKS_STATE_KINDS) {
          const { unmount } = renderWithTaskMessages(<TasksStateNotice kind={kind} />, { locale })
          await expectNoAxeViolations(document.body)
          unmount()
        }
      }
    },
    AXE_TIMEOUT_MS * 2
  )

  it(
    'keeps a denial and a filter that matches nothing audible as their own states',
    async () => {
      const forbidden = renderWithTaskMessages(<TasksStateNotice kind="forbidden" />)
      const forbiddenText = screen.getByRole('status').textContent
      forbidden.unmount()

      const filtered = renderWithTaskMessages(<TasksStateNotice kind="filteredEmpty" />)
      const filteredText = screen.getByRole('status').textContent
      filtered.unmount()

      renderWithTaskMessages(<TasksStateNotice kind="empty" />)
      const emptyText = screen.getByRole('status').textContent

      expect(new Set([forbiddenText, filteredText, emptyText]).size).toBe(3)

      await expectNoAxeViolations(document.body)
    },
    AXE_TIMEOUT_MS
  )
})
