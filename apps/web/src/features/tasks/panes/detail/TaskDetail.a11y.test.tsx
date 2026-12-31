import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { fireEvent, screen } from '@testing-library/react'
import { useState } from 'react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

/* An accessibility pass is not the place to exercise a transport, so every read the drawer makes
   answers from the shared doubles and nothing here reaches a server. */
vi.mock('@/lib/api/tasks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/tasks')>()),
  ...(await import('./__tests__/drawer-reads')).taskTransportDoubles(),
}))

vi.mock('@/lib/api/task-boards', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/task-boards')>()),
  ...(await import('./__tests__/drawer-reads')).taskBoardsTransportDoubles(),
}))

vi.mock('@/lib/api/task-board-memberships', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/task-board-memberships')>()),
  ...(await import('./__tests__/drawer-reads')).taskBoardMembershipTransportDoubles(),
}))

import { expectNoAxeViolations } from '../../../../../test/a11y/axe'
import {
  expectAccessibleName,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../../test/a11y/helpers'
import type { TaskDetailView } from '../../model/read-model'
import { TaskDetail } from './TaskDetail'
import styles from './TaskDetail.module.css'
import { forbidDrawerNetwork } from './__tests__/drawer-reads'
import { detailView, renderWithTaskMessages } from './__tests__/render'

const source = 'src/features/tasks/panes/detail/TaskDetail.module.css'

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

beforeEach(() => {
  forbidDrawerNetwork()
})

const task: TaskDetailView = detailView({
  title: 'Renew the maintenance contract',
  description: 'The 2023 extension moved maintenance to us.',
  due_date: '2026-08-20T00:00:00.000Z',
})

/** Opens the drawer the way a board card does: from a focused control. */
function DrawerHarness() {
  const [open, setOpen] = useState(false)

  return (
    <>
      <button onClick={() => setOpen(true)} type="button">
        Open the task
      </button>
      <TaskDetail
        assigneeOptions={[{ kind: 'user', id: 'user-1', label: 'Ada Lovelace', avatarUrl: null }]}
        failure={null}
        onAssigneeChange={() => undefined}
        onClose={() => setOpen(false)}
        onBoardChange={() => undefined}
        onDelete={() => undefined}
        onDescriptionChange={() => undefined}
        onDueDateChange={() => undefined}
        onDuplicate={() => undefined}
        onNavigate={() => undefined}
        onPriorityChange={() => undefined}
        onStatusChange={() => undefined}
        onTitleChange={() => undefined}
        position={{ index: 3, total: 12, previousTaskId: 'before', nextTaskId: 'after' }}
        task={open ? task : null}
      />
    </>
  )
}

function openDrawer(): HTMLElement {
  const opener = screen.getByRole('button', { name: 'Open the task' })
  opener.focus()
  fireEvent.click(opener)
  return opener
}

/** A full axe pass outruns the 5s default under host load; the assertion itself is unchanged. */
const AXE_TIMEOUT_MS = 30_000

/**
 * The system's own floor, stated in `design-system/tokens/density.css`: "Density affects rhythm,
 * never typography, color, or the 44px interactive hit floor." A live Playwright pass measured the
 * title's edit affordance at 28px on a 390px screen, so the floor is now read out of the rules that
 * produce it. jsdom paints nothing — `expectTargetSize`'s token path proves the rule consumes the
 * token in both axes, and the browser measurement stays 4B's.
 */
const HIT_TARGET_TOKEN = '--sara-density-hit-target'

/**
 * The phone-width floor, read out of the stylesheet.
 *
 * The controls below are `sm` design-system parts whose height comes from the primitive, so there
 * is no single `.rule` a token assertion can point at — and jsdom evaluates no media query, so the
 * applied value cannot be measured either. What can be checked cheaply is that the drawer declares
 * the floor for each of them: the same shape `panes/board/TaskBoard.a11y.test.tsx` uses to hold a
 * reduced-motion contract. The rendered pixel stays 4B's Playwright pass.
 */
const PHONE_FLOOR = '@media (width < 768px), (pointer: coarse)'

function phoneFloorBlock(file: string): string {
  const css = readFileSync(resolve(process.cwd(), file), 'utf8')
  const start = css.indexOf(PHONE_FLOOR)
  if (start < 0) throw new Error(`No ${PHONE_FLOOR} block in ${file}.`)
  const open = css.indexOf('{', start)
  let depth = 0
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === '{') depth += 1
    if (css[index] === '}') {
      depth -= 1
      if (depth === 0) return css.slice(open + 1, index)
    }
  }
  throw new Error(`Unterminated ${PHONE_FLOOR} block in ${file}.`)
}

describe('TaskDetail phone-width hit floor', () => {
  it('declares the hit-target token for every control the primitives size at 32px or less', () => {
    const drawer = phoneFloorBlock(source)
    // Status, priority, assignee and the due date all share `.control`.
    expect(drawer).toMatch(/\.control\s*\{[^}]*min-block-size:\s*var\(--sara-density-hit-target\)/)
    // The header More menu's items — the two per-task commands a thumb reaches for at 390px.
    expect(drawer).toMatch(/\.menuItem\s*\{[^}]*min-block-size:\s*var\(--sara-density-hit-target\)/)

    const composer = phoneFloorBlock('src/features/tasks/panes/detail/TaskComments.module.css')
    for (const selector of ['replyButton']) {
      expect(composer).toMatch(
        new RegExp(
          `\\.${selector}\\s*\\{[^}]*min-block-size:\\s*var\\(--sara-density-hit-target\\)`
        )
      )
    }
  })
})

describe('TaskDetail accessibility', () => {
  it(
    'is a named modal dialog whose controls are named, sized and focus-visible',
    async () => {
      renderWithTaskMessages(<DrawerHarness />)
      openDrawer()

      const dialog = screen.getByRole('dialog')
      expectAccessibleName(dialog)
      expect(dialog).toHaveAttribute('aria-modal', 'true')

      for (const name of ['Close', 'Previous task', 'Next task']) {
        const control = screen.getByRole('button', { name })
        expectAccessibleName(control)
        expectTargetSize(control, {
          min: 44,
          token: HIT_TARGET_TOKEN,
          source: { file: source, selector: '.iconButton', appliedClass: styles.iconButton },
        })
      }

      expectVisibleFocus(screen.getByRole('button', { name: 'Close' }), {
        widthToken: '--sara-border-width-focus',
        colorToken: '--sara-color-border-focus',
        source: {
          file: source,
          selector: '.iconButton:focus-visible',
          appliedClass: styles.iconButton,
        },
      })

      /* The heading is the drawer's primary edit affordance and its widest miss: at rest it was
         the title's 28px line box and nothing more. Both of its states carry the floor, so the
         target does not shrink the moment the reader asks for the field. */
      const titleButton = screen.getByRole('button', { name: 'Renew the maintenance contract' })
      expectTargetSize(titleButton, {
        min: 44,
        token: HIT_TARGET_TOKEN,
        source: { file: source, selector: '.titleButton', appliedClass: styles.titleButton },
      })
      fireEvent.click(titleButton)
      expectTargetSize(screen.getByRole('textbox', { name: 'Edit the task title' }), {
        min: 44,
        token: HIT_TARGET_TOKEN,
        source: { file: source, selector: '.titleField', appliedClass: styles.titleField },
      })
      fireEvent.keyDown(screen.getByRole('textbox', { name: 'Edit the task title' }), {
        key: 'Escape',
      })

      // Every editable property is a named control, not a labelled-by-position field.
      for (const name of ['Status', 'Priority', 'Assignee']) {
        expectAccessibleName(screen.getByRole('combobox', { name }))
      }
      expectAccessibleName(screen.getByLabelText('Due'))

      await expectNoAxeViolations(document.body)
    },
    AXE_TIMEOUT_MS
  )

  it('keeps Tab inside the drawer', () => {
    renderWithTaskMessages(<DrawerHarness />)
    openDrawer()

    const dialog = screen.getByRole('dialog')
    /* The same set the drawer's own trap walks: the description is a textarea, so a selector that
       stopped at buttons and inputs would name a "last" element the trap does not agree with, and
       a disabled control is not in that set at all. The composer's Send button sits last in the
       drawer and stays disabled until something is typed, so focusing it is a no-op the trap never
       performs. */
    const focusable = Array.from(
      dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), textarea:not([disabled])'
      )
    )
    const first = focusable[0]!
    const last = focusable[focusable.length - 1]!

    last.focus()
    fireEvent.keyDown(dialog, { key: 'Tab' })
    expect(first).toHaveFocus()

    first.focus()
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true })
    expect(last).toHaveFocus()
  })

  it('closes on Escape and returns focus to the control that opened it', () => {
    renderWithTaskMessages(<DrawerHarness />)
    const opener = openDrawer()

    expect(screen.getByRole('dialog')).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
  })

  it(
    'reads the same drawer in German without a missing key',
    async () => {
      renderWithTaskMessages(<DrawerHarness />, { locale: 'de' })
      openDrawer()

      expect(screen.getByRole('dialog')).toHaveTextContent('Fällig')
      await expectNoAxeViolations(document.body)
    },
    AXE_TIMEOUT_MS
  )
})
