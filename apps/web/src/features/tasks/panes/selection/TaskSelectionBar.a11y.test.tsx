/**
 * Accessibility of the selection bar.
 *
 * The axe pass covers what axe can see in jsdom. The assertions around it cover what it cannot:
 * that the bar is a named region rather than an anonymous floating strip, that the scope sentence
 * is in the accessible text and not only in the pixels, that the destructive control opens a real
 * alert dialogue with a name, and that a partial outcome is announced rather than drawn.
 */

import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import buttonStyles from '@/design-system/primitives/Button/Button.module.css'

import { expectNoAxeViolations } from '../../../../../test/a11y/axe'
import {
  expectAccessibleName,
  expectKeyboardOperable,
  expectTargetSize,
} from '../../../../../test/a11y/helpers'
import { TaskSelectionBar } from './TaskSelectionBar'
import type { TaskSelectionBarProps } from './contract'
import { bulkOutcome, renderWithTaskMessages } from './__tests__/render'

beforeAll(() => {
  HTMLElement.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal(
    'ResizeObserver',
    class ResizeObserverMock {
      disconnect() {}
      observe() {}
      unobserve() {}
    }
  )
})

const TASK_A = '00000000-0000-4000-8000-00000000000a'
const TASK_B = '00000000-0000-4000-8000-00000000000b'

/** A full axe pass outruns the 5s default under host load; the assertion itself is unchanged. */
const AXE_TIMEOUT_MS = 30_000

function barProps(overrides: Partial<TaskSelectionBarProps> = {}): TaskSelectionBarProps {
  return {
    selectedCount: 12,
    scopeMessageKey: 'tasks.selection.scopeLoaded',
    scopeMessageParams: { count: 50 },
    maxSelectable: 200,
    onClear: () => undefined,
    onSetStatus: () => undefined,
    onSetPriority: () => undefined,
    onAssign: () => undefined,
    onMoveToBoard: () => undefined,
    onDelete: () => undefined,
    boardOptions: [{ id: 'board-1', label: 'Operations' }],
    assigneeOptions: [{ kind: 'user', id: 'user-1', label: 'Ada Lovelace', avatarUrl: null }],
    busy: false,
    outcome: null,
    onDismissOutcome: () => undefined,
    ...overrides,
  }
}

describe('TaskSelectionBar accessibility', () => {
  it(
    'is a named region whose every command is a named control',
    async () => {
      renderWithTaskMessages(<TaskSelectionBar {...barProps()} />)

      const region = screen.getByRole('region', { name: 'Selection actions' })
      expectAccessibleName(region)
      // The scope is part of what a screen reader reads out, not a visual caption.
      expect(region).toHaveTextContent('Applies to the 50 loaded tasks')

      for (const name of ['Set status', 'Set priority', 'Assign', 'Move to board']) {
        expectAccessibleName(screen.getByRole('combobox', { name }))
      }

      const destructive = screen.getByRole('button', { name: 'Delete' })
      expectAccessibleName(destructive)
      // The design-system Button owns its own perimeter; only the floor it consumes at this point
      // of use is re-asserted here. `sm` is the dense in-bar rung: 32px, above the 24px floor.
      expectTargetSize(destructive, {
        min: 24,
        token: '--sara-control-height-sm',
        source: {
          file: 'src/design-system/primitives/Button/Button.module.css',
          selector: '.sizeSm',
          appliedClass: buttonStyles.sizeSm,
        },
      })

      await expectNoAxeViolations(document.body)
    },
    AXE_TIMEOUT_MS
  )

  it(
    'opens the delete confirmation as a named alert dialogue',
    async () => {
      const user = userEvent.setup()
      renderWithTaskMessages(<TaskSelectionBar {...barProps()} />)

      await user.click(screen.getByRole('button', { name: 'Delete' }))

      const dialog = await screen.findByRole('alertdialog')
      expectAccessibleName(dialog)
      expectAccessibleName(within(dialog).getByRole('button', { name: 'Delete them' }))
      expectAccessibleName(within(dialog).getByRole('button', { name: 'Keep them' }))

      await expectNoAxeViolations(document.body)
    },
    AXE_TIMEOUT_MS
  )

  it(
    'announces a partial outcome and offers its retry as a keyboard-operable button',
    async () => {
      renderWithTaskMessages(
        <TaskSelectionBar
          {...barProps({
            onRetryFailures: () => undefined,
            failureTitles: { [TASK_B]: 'Renew the maintenance contract' },
            outcome: bulkOutcome({
              results: [
                { id: TASK_A, ok: true },
                { id: TASK_B, ok: false, error: { code: 'TASK_CONFLICT', retryable: true } },
              ],
              summary: { requested: 2, succeeded: 1, failed: 1 },
            }),
          })}
        />
      )

      const outcome = screen.getByRole('status')
      expect(outcome).toHaveAttribute('aria-live', 'polite')
      expect(outcome).toHaveTextContent('Renew the maintenance contract')

      const retry = screen.getByRole('button', { name: 'Try the failed tasks again' })
      expectKeyboardOperable(retry)

      await expectNoAxeViolations(document.body)
    },
    AXE_TIMEOUT_MS
  )

  it(
    'has no violations with everything failed, or in German',
    async () => {
      const failed = renderWithTaskMessages(
        <TaskSelectionBar
          {...barProps({
            outcome: bulkOutcome({
              results: [
                { id: TASK_A, ok: false, error: { code: 'TASK_NOT_FOUND', retryable: false } },
              ],
              summary: { requested: 1, succeeded: 0, failed: 1 },
            }),
          })}
        />
      )
      expect(screen.getByRole('alert')).toBeInTheDocument()
      await expectNoAxeViolations(document.body)
      failed.unmount()

      renderWithTaskMessages(<TaskSelectionBar {...barProps()} />, { locale: 'de' })
      await expectNoAxeViolations(document.body)
    },
    AXE_TIMEOUT_MS
  )
})
