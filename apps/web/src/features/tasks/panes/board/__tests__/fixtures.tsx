/**
 * Test inputs for the board pane.
 *
 * The catalogue below is the exact set of keys the board needs, carried as an input rather than
 * read from `apps/web/messages/{en,de}/tasks.json`. W3 is the single writer of that file, so these
 * two objects *are* the request: the tests pass before the keys land and after, and a key that is
 * needed but not proposed cannot hide.
 *
 * Nothing else is faked. The component, the design-system primitives, `next-intl`, the read-model
 * mapping and the board model are all the real modules — a hand-built fake of any of them would be
 * a second copy of the rule under test.
 */

import { render, type RenderResult } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'
import { vi } from 'vitest'

import type { TaskReadModelItem } from '@sara/contracts'

import { toTaskCardView } from '../../../model/read-model'
import { TaskBoard } from '../TaskBoard'
import cardStyles from '../TaskCard.module.css'
import type { TaskBoardColumnView, TaskBoardProps } from '../contract'

/* --- The proposed catalogue ------------------------------------------------------------------ */

export const EN_BOARD_MESSAGES = {
  keyboardHelp: 'Keyboard help',
  keyboardHint:
    'Move a task without a mouse: focus a card, press M, choose a column with the arrow keys, then press Enter.',
  excluded:
    '{count, plural, one {# task without a column → List} other {# tasks without a column → List}}',
  lanesRegion: 'Task lanes',
  scrollLanes: 'Scroll task lanes',
  scrollLeft: 'Scroll lanes left',
  scrollRight: 'Scroll lanes right',
  columnRegion: '{status} column',
  expandColumn: 'Expand {status} column',
  collapseColumn: 'Collapse {status} column',
  count: '{count, plural, one {# task} other {# tasks}}',
  addTask: 'Add a task to {status}',
  complete: 'Mark {title} complete',
  reopen: 'Reopen {title}',
  columnMenu: '{status} options',
  composerLabel: 'New task in {status}',
  composerPlaceholder: 'Task title, then Enter',
  addLabel: 'Add task',
  empty: 'Nothing here yet',
  moveTo: 'Move to',
  moveTrigger: 'Move {title}',
  moving: 'Moving {title}',
  moved: '{title} is now in {status}',
  select: 'Select {title}',
  waitingForPerson: 'Waiting for a reply from {name}',
  waitingForUnknownPerson: 'Waiting for a reply (person not recorded)',
  waiting: 'Waiting',
  selectCard: 'Select',
  deselectCard: 'Deselect',
} as const

export const DE_BOARD_MESSAGES = {
  keyboardHelp: 'Tastaturhilfe',
  keyboardHint:
    'Verschiebe eine Aufgabe ohne Maus: Karte fokussieren, M drücken, mit den Pfeiltasten eine Spalte wählen, dann Enter drücken.',
  excluded:
    '{count, plural, one {# Aufgabe ohne Spalte → Liste} other {# Aufgaben ohne Spalte → Liste}}',
  lanesRegion: 'Aufgabenspalten',
  scrollLanes: 'Aufgabenspalten verschieben',
  scrollLeft: 'Spalten nach links verschieben',
  scrollRight: 'Spalten nach rechts verschieben',
  columnRegion: 'Spalte {status}',
  expandColumn: 'Spalte {status} ausklappen',
  collapseColumn: 'Spalte {status} einklappen',
  count: '{count, plural, one {# Aufgabe} other {# Aufgaben}}',
  addTask: 'Aufgabe zu {status} hinzufügen',
  complete: '{title} als erledigt markieren',
  reopen: '{title} wieder öffnen',
  columnMenu: 'Optionen für {status}',
  composerLabel: 'Neue Aufgabe in {status}',
  composerPlaceholder: 'Aufgabentitel, dann Enter',
  addLabel: 'Aufgabe',
  empty: 'Noch nichts hier',
  moveTo: 'Verschieben nach',
  moveTrigger: '{title} verschieben',
  moving: '{title} wird verschoben',
  moved: '{title} ist jetzt in {status}',
  select: '{title} auswählen',
  waitingForPerson: 'Wartet auf Rückmeldung von {name}',
  waitingForUnknownPerson: 'Wartet auf Rückmeldung (Person nicht erfasst)',
  waiting: 'Wartet',
  selectCard: 'Auswählen',
  deselectCard: 'Auswahl entfernen',
} as const

/** Every key the board resolves, in both namespaces, exactly as the screen supplies them. */
export const TEST_MESSAGES = {
  tasks: {
    board: EN_BOARD_MESSAGES,
    detail: { properties: { due: 'Due' } },
    labels: {
      overdue: 'Overdue',
      dueSoon: 'Due soon',
      urgent: 'Urgent',
      paused: 'Paused',
      stopped: 'Stopped',
      completed: 'Completed',
    },
    priority: { low: 'Low', medium: 'Medium', high: 'High', urgent: 'Urgent' },
    progress: { completed: '{completed} of {total} done' },
    relations: { noAssignee: 'Unassigned' },
  },
  status: {
    backlog: 'Backlog',
    todo: 'To do',
    inProgress: 'In progress',
    review: 'Review',
    done: 'Done',
    cancelled: 'Cancelled',
  },
} as const

/* --- Read-model fixtures --------------------------------------------------------------------- */

let sequence = 0

function nextId(): string {
  sequence += 1
  return `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`
}

/** Built from `TaskReadModelItem`, so a contract field that moves breaks the fixture. */
export function taskItem(overrides: Partial<TaskReadModelItem> = {}): TaskReadModelItem {
  const id = overrides.id ?? nextId()
  return {
    id,
    parent_task_id: null,
    title: `Task ${id}`,
    description: null,
    status: 'todo',
    priority: 'medium',
    control_state: 'active',
    due_date: null,
    completed_at: null,
    created_at: '2026-08-01T09:00:00.000Z',
    updated_at: '2026-08-02T09:00:00.000Z',
    assignee: null,
    user: null,
    agent: null,
    project: null,
    board: null,
    initiative: null,
    progress: {
      completed: 3,
      total: 7,
      percent: 42.9,
      label_key: 'tasks.progress.completed',
      label_params: { completed: 3, total: 7, percent: 42.9 },
    },
    label_keys: [],
    ...overrides,
  }
}

export function column(
  status: TaskBoardColumnView['status'],
  items: TaskReadModelItem[],
  count: number | null = items.length
): TaskBoardColumnView {
  return { status, items: items.map(toTaskCardView), count }
}

/* --- Rendering ------------------------------------------------------------------------------- */

export function boardProps(overrides: Partial<TaskBoardProps> = {}): TaskBoardProps {
  return {
    columns: [],
    density: 'comfortable',
    activeTaskId: null,
    onOpenTask: vi.fn(),
    selectedIds: [],
    onToggleSelected: vi.fn(),
    onMoveTask: vi.fn(),
    movingTaskIds: [],
    moveAnnouncement: null,
    onCreateTask: vi.fn(),
    composerFocusRequest: 0,
    excludedCount: 0,
    onShowList: vi.fn(),
    ...overrides,
  }
}

export function renderWithMessages(
  ui: ReactElement,
  locale: 'en' | 'de' = 'en',
  container?: HTMLElement
): RenderResult {
  const messages =
    locale === 'de'
      ? { ...TEST_MESSAGES, tasks: { ...TEST_MESSAGES.tasks, board: DE_BOARD_MESSAGES } }
      : TEST_MESSAGES

  return render(
    <NextIntlClientProvider locale={locale} messages={messages} timeZone="Europe/Berlin">
      {ui}
    </NextIntlClientProvider>,
    container ? { container } : undefined
  )
}

/**
 * Renders the board and hands back the props it was rendered with, plus `update` — the owner
 * reporting back. A move is two beats (the command leaves, the owner announces), and a test that
 * cannot play the second beat cannot prove the announcement happens at all.
 */
export function renderBoard(
  overrides: Partial<TaskBoardProps> = {},
  options: { container?: HTMLElement } = {}
) {
  const props = boardProps(overrides)
  const result = renderWithMessages(<TaskBoard {...props} />, 'en', options.container)

  function update(next: Partial<TaskBoardProps>): void {
    result.rerender(
      <NextIntlClientProvider locale="en" messages={TEST_MESSAGES} timeZone="Europe/Berlin">
        <TaskBoard {...props} {...next} />
      </NextIntlClientProvider>
    )
  }

  return { ...result, props, update }
}

/**
 * A `DataTransfer` stand-in.
 *
 * jsdom implements none of the drag-and-drop data store, so the real object cannot be constructed.
 * This is transport only — it stores strings and hands them back — and it deliberately does not
 * reimplement anything the board decides.
 */
export function dragTransfer(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial))
  return {
    dropEffect: 'none',
    effectAllowed: 'none',
    getData: vi.fn((format: string) => store.get(format) ?? ''),
    setData: vi.fn((format: string, data: string) => {
      store.set(format, data)
    }),
  }
}

/* --- Locating one card ----------------------------------------------------------------------- */

/**
 * The card element, by id.
 *
 * By id rather than by title: two tasks may legitimately share a title, and a test that finds a
 * card by reading its text is doing the thing this whole milestone forbids the product from doing.
 */
export function cardOf(container: HTMLElement, taskId: string): HTMLElement {
  const element = container.querySelector<HTMLElement>(`[data-sara-tasks-card="${taskId}"]`)
  if (!element) throw new Error(`No card rendered for ${taskId}`)
  return element
}

/**
 * The card's body button — the one that opens the drawer.
 *
 * Found by class rather than by accessible name, because the name is the card's whole content and
 * the Move trigger's name quotes the title as well; `getByRole('button', { name: /title/ })` finds
 * both, which is a property of a good design and a bad query.
 */
export function cardBodyOf(container: HTMLElement, taskId: string): HTMLElement {
  const body = cardOf(container, taskId).querySelector<HTMLElement>(`.${cardStyles.body}`)
  if (!body) throw new Error(`Card ${taskId} has no body button`)
  return body
}

/** Radix's popper needs two browser APIs jsdom does not implement. */
export function installMenuEnvironment(): void {
  vi.stubGlobal(
    'ResizeObserver',
    class ResizeObserverMock {
      disconnect() {}
      observe() {}
      unobserve() {}
    }
  )
  HTMLElement.prototype.scrollIntoView = vi.fn()
}
