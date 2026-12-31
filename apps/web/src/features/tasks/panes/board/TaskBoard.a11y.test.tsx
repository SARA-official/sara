/**
 * The board's accessibility proof, and the one test the whole OD-2 decision rests on.
 *
 * Native HTML5 drag cannot be operated from a keyboard — there is no key that begins a `dragstart`.
 * G4 4.8 therefore treats a route with drag and no alternative as *not done*, and asks for four
 * things rather than one: the alternative exists (4.8a), it is discoverable rather than a hidden
 * shortcut (4.8b), its vocabulary is printed in the interface (4.8c), and a completed move is
 * announced (4.8d). Each of the four has a test below, and `a complete move, keyboard only` walks
 * the whole path with nothing but keys: focus a card, open its menu, choose a lane, and read the
 * sentence the board prints afterwards.
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { beforeAll, describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../../test/a11y/axe'
import {
  expectAccessibleName,
  expectKeyboardOperable,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../../test/a11y/helpers'
import cardStyles from './TaskCard.module.css'
import columnStyles from './TaskBoardColumn.module.css'
import {
  cardBodyOf,
  column,
  installMenuEnvironment,
  renderBoard,
  taskItem,
} from './__tests__/fixtures'

const CARD_CSS = 'src/features/tasks/panes/board/TaskCard.module.css'
const COLUMN_CSS = 'src/features/tasks/panes/board/TaskBoardColumn.module.css'
const BOARD_CSS = 'src/features/tasks/panes/board/TaskBoard.module.css'

/** jsdom evaluates no media query, so the reduced-motion contract is read from the source. */
function styleSheet(file: string): string {
  return readFileSync(resolve(process.cwd(), file), 'utf8')
}

function ruleBody(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`)
  if (start < 0) throw new Error(`No ${selector} rule in the stylesheet.`)
  const open = css.indexOf('{', start)
  const close = css.indexOf('}', open)
  return css.slice(open + 1, close)
}

beforeAll(() => {
  installMenuEnvironment()
})

function boardWithOneCard(overrides = {}) {
  const item = taskItem({ status: 'todo', title: 'Draft the offer' })
  const rendered = renderBoard({
    columns: [
      column('backlog', []),
      column('todo', [item], 1),
      column('in_progress', []),
      column('review', []),
      column('done', []),
    ],
    ...overrides,
  })
  return { ...rendered, item }
}

describe('board accessibility', () => {
  it('names every control on a card and keeps each hit target', async () => {
    const { container, item } = boardWithOneCard()

    const body = cardBodyOf(container, item.id)
    expectAccessibleName(body)
    expectKeyboardOperable(body)
    expectTargetSize(body, {
      token: '--sara-density-hit-target',
      source: { file: CARD_CSS, selector: '.body', appliedClass: cardStyles.body },
    })
    expectVisibleFocus(body, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: {
        file: CARD_CSS,
        selector: '.body:focus-visible',
        appliedClass: cardStyles.body,
      },
    })

    const move = screen.getByRole('button', { name: 'Move Draft the offer' })
    expectAccessibleName(move)
    expectKeyboardOperable(move)
    expectTargetSize(move, {
      token: '--sara-density-hit-target',
      source: {
        file: CARD_CSS,
        selector: '.moveTrigger::after',
        appliedClass: cardStyles.moveTrigger,
      },
    })
    expectVisibleFocus(move, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: {
        file: CARD_CSS,
        selector: '.moveTrigger:focus-visible',
        appliedClass: cardStyles.moveTrigger,
      },
    })

    const select = screen.getByRole('checkbox', { name: 'Select Draft the offer' })
    expectAccessibleName(select)
    expectTargetSize(select, {
      token: '--sara-density-hit-target',
      source: {
        file: CARD_CSS,
        selector: '.selectMark::after',
        appliedClass: cardStyles.selectMark,
      },
    })

    await expectNoAxeViolations(container)
  })

  it('names every control in a lane header and its composer', async () => {
    const { container } = boardWithOneCard()

    const add = screen.getByRole('button', { name: 'Add a task to To do' })
    expectAccessibleName(add)
    expectKeyboardOperable(add)
    /* The 44px target is the canonical Button's own (design-system Button.a11y.test). */

    const composer = screen.getByRole('textbox', { name: 'New task in To do' })
    expectAccessibleName(composer)
    expectKeyboardOperable(composer)
    expectVisibleFocus(composer, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: {
        file: COLUMN_CSS,
        selector: '.composerField:focus-visible',
        appliedClass: columnStyles.composerField,
      },
    })

    await expectNoAxeViolations(container)
  })

  /* --- G4 4.8a: the alternative exists ------------------------------------------------------- */

  it('gives every card a move control, because drag has no key that starts it', () => {
    const first = taskItem({ status: 'todo', title: 'Draft the offer' })
    const second = taskItem({ status: 'review', title: 'Review the quote' })
    const { container } = renderBoard({
      columns: [column('todo', [first]), column('review', [second])],
    })

    /* Every card, in every lane — not one control on the board, and not one per lane. */
    for (const item of [first, second]) {
      const move = screen.getByRole('button', { name: `Move ${item.title}` })
      expect(move.closest(`[data-sara-tasks-card="${item.id}"]`)).not.toBeNull()
      expect(cardBodyOf(container, item.id)).toBeInTheDocument()
    }
  })

  /* --- G4 4.8b: it is discoverable ----------------------------------------------------------- */

  it('draws the move control at rest and reaches it with the Tab key alone', () => {
    const { item } = boardWithOneCard()
    const move = screen.getByRole('button', { name: 'Move Draft the offer' })

    /* Not hover-revealed and not opacity-zero: an alternative a reader has to find by pointing at
       the card is an alternative that does not exist for the reader who cannot point. */
    expect(move).toBeVisible()
    expect(move.tabIndex).toBeGreaterThanOrEqual(0)
    expect(move.closest(`[data-sara-tasks-card="${item.id}"]`)).not.toBeNull()
  })

  /* --- G4 4.8c: the vocabulary is the move control's description; the list is the toolbar dialog */

  it('ties the keyboard sentence to the move control and names its shortcut', () => {
    const { container } = boardWithOneCard()

    const hint = container.querySelector('[data-sara-tasks-region="board-keyboard-hint"]')
    expect(hint).toHaveTextContent(
      'Move a task without a mouse: focus a card, press M, choose a column with the arrow keys, then press Enter.'
    )

    const move = screen.getByRole('button', { name: 'Move Draft the offer' })
    expect(move).toHaveAttribute('aria-describedby', hint?.id)
    expect(move).toHaveAttribute('aria-keyshortcuts', 'm')
  })

  /* --- G4 4.8d: the completed move is announced, and the whole path is keyboard-only ---------- */

  it('completes a move with the keyboard alone and announces the result', async () => {
    const { container, item, props, update } = boardWithOneCard()

    /* 1. Focus a card. Tab reaches it; the test puts the focus there directly so the assertion is
          about the move path rather than about the tab order, which the case above covers. */
    const body = cardBodyOf(container, item.id)
    body.focus()
    expect(body).toHaveFocus()

    /* 2. Open the card's move menu with the printed key. No pointer event is fired anywhere in
          this test — `fireEvent.click` does not appear below it. */
    fireEvent.keyDown(body, { key: 'm' })

    const menu = await screen.findByRole('menu')
    expect(menu).toBeVisible()

    /* 3. Walk to a target lane with the arrow keys and commit with Enter. Radix moves focus onto
          the first item as the menu opens, which is what makes the arrow keys meaningful. */
    await waitFor(() =>
      expect(within(menu).getByRole('menuitem', { name: 'Backlog' })).toHaveFocus()
    )
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'ArrowDown' })
    await waitFor(() =>
      expect(within(menu).getByRole('menuitem', { name: 'In progress' })).toHaveFocus()
    )
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Enter' })

    /* 4. The same command a drop issues, and no invented position. */
    expect(props.onMoveTask).toHaveBeenCalledWith(item.id, 'in_progress', undefined)

    /* 5. The owner reports the move, and the board says so in a region that was already being
          observed — a region created at the moment it has something to say is a region assistive
          technology missed. */
    update({ moveAnnouncement: 'Draft the offer is now in In progress' })

    const announcement = screen.getByRole('status')
    expect(announcement).toHaveAttribute('aria-live', 'polite')
    expect(announcement).toHaveTextContent('Draft the offer is now in In progress')

    await expectNoAxeViolations(container)
  })

  it('keeps every target in the move menu at the full hit size', async () => {
    const { container, item } = boardWithOneCard()

    fireEvent.keyDown(cardBodyOf(container, item.id), { key: 'm' })
    const menu = await screen.findByRole('menu')

    for (const entry of within(menu).getAllByRole('menuitem')) {
      expectAccessibleName(entry)
      expectTargetSize(entry, {
        token: '--sara-density-hit-target',
        source: { file: CARD_CSS, selector: '.moveItem', appliedClass: cardStyles.moveItem },
      })
    }

    await expectNoAxeViolations(document.body)
  })

  it('returns the focus to the card’s control when the menu is dismissed', async () => {
    boardWithOneCard()

    const move = screen.getByRole('button', { name: 'Move Draft the offer' })
    move.focus()
    fireEvent.keyDown(move, { key: 'ArrowDown' })
    await screen.findByRole('menu')

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })

    await waitFor(() => expect(move).toHaveFocus())
  })

  it('degrades every drag and hover animation under reduced motion, and never the live region', () => {
    const reducedMotion = /@media \(prefers-reduced-motion: reduce\)[\s\S]*transition: none/

    /* Both files that animate declare the escape hatch. What survives the hatch is the *states* —
       a dragged card still fades and a moving card still dims — because removing those would
       remove information rather than motion. */
    expect(styleSheet(CARD_CSS)).toMatch(reducedMotion)
    expect(styleSheet(BOARD_CSS)).toMatch(reducedMotion)

    /* The announcement is not animation-driven in either direction, so a reduced-motion reader and
       everyone else get the same sentence at the same moment. */
    const announcement = ruleBody(styleSheet(BOARD_CSS), '.announcement')
    expect(announcement).not.toMatch(/transition|animation/)
  })

  it('passes axe with a selection, a move in flight and an exclusion disclosed', async () => {
    const item = taskItem({
      status: 'todo',
      title: 'Draft the offer',
      due_date: '2026-08-20',
      priority: 'urgent',
      label_keys: ['tasks.labels.overdue'],
    })
    const { container } = renderBoard({
      columns: [column('todo', [item], 1)],
      excludedCount: 2,
      movingTaskIds: [item.id],
      moveAnnouncement: 'Draft the offer is now in Done',
      selectedIds: [item.id],
    })

    await expectNoAxeViolations(container)
  })
})
