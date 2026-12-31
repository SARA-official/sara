import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type { TaskBulkCommandResponse } from '@sara/contracts'

import { TaskSelectionBar } from '../TaskSelectionBar'
import type { TaskSelectionBarProps } from '../contract'
import { bulkOutcome, renderWithTaskMessages } from './render'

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

afterEach(() => {
  vi.restoreAllMocks()
})

const TASK_A = '00000000-0000-4000-8000-00000000000a'
const TASK_B = '00000000-0000-4000-8000-00000000000b'
const TASK_C = '00000000-0000-4000-8000-00000000000c'

function barProps(overrides: Partial<TaskSelectionBarProps> = {}): TaskSelectionBarProps {
  return {
    selectedCount: 12,
    scopeMessageKey: 'tasks.selection.scopeLoaded',
    scopeMessageParams: { count: 50 },
    maxSelectable: 200,
    onClear: vi.fn(),
    onSetStatus: vi.fn(),
    onSetPriority: vi.fn(),
    onAssign: vi.fn(),
    onMoveToBoard: vi.fn(),
    onDelete: vi.fn(),
    boardOptions: [{ id: 'board-1', label: 'Operations' }],
    assigneeOptions: [
      { kind: 'user', id: 'user-1', label: 'Ada Lovelace', avatarUrl: null },
      { kind: 'agent', id: 'agent-1', label: 'Research employee', avatarUrl: null },
    ],
    busy: false,
    outcome: null,
    onDismissOutcome: vi.fn(),
    ...overrides,
  }
}

function bar(): HTMLElement {
  return screen.getByRole('region', { name: 'Selection actions' })
}

/** A response shaped like the backend's, mapped by the real reader. */
function response(
  results: TaskBulkCommandResponse['results'],
  summary?: Partial<TaskBulkCommandResponse['summary']>
): TaskBulkCommandResponse {
  const succeeded = results.filter((result) => result.ok).length
  return {
    results,
    summary: {
      requested: results.length,
      succeeded,
      failed: results.length - succeeded,
      ...summary,
    },
  }
}

describe('TaskSelectionBar — the scope is said', () => {
  it('renders the scope sentence beside the count, always', () => {
    renderWithTaskMessages(<TaskSelectionBar {...barProps()} />)

    expect(bar()).toHaveTextContent('12 tasks selected')
    const scope = bar().querySelector('[data-sara-tasks-scope="selection"]')
    expect(scope?.textContent).toBe('Applies to the 50 loaded tasks')
  })

  it('keeps the scope sentence at every selection size', () => {
    for (const selectedCount of [1, 2, 40, 201]) {
      const { unmount } = renderWithTaskMessages(
        <TaskSelectionBar {...barProps({ selectedCount })} />
      )
      expect(bar().querySelector('[data-sara-tasks-scope="selection"]')?.textContent).toBe(
        'Applies to the 50 loaded tasks'
      )
      unmount()
    }
  })

  it('renders a scope sentence that takes no arguments just as readily', () => {
    // The count-bearing sentence is the better one, but a caller that does not know the page length
    // still has to be able to say the scope. Neither key is privileged by the pane.
    renderWithTaskMessages(
      <TaskSelectionBar
        {...barProps({ scopeMessageKey: 'tasks.selection.scope', scopeMessageParams: undefined })}
      />
    )

    expect(bar().querySelector('[data-sara-tasks-scope="selection"]')?.textContent).toBe(
      'Selection covers this page only'
    )
  })

  it('states the command ceiling before a command is refused', () => {
    renderWithTaskMessages(<TaskSelectionBar {...barProps({ selectedCount: 201 })} />)
    expect(bar()).toHaveTextContent('One command changes at most 200 tasks')
  })

  it('says nothing about the ceiling while the selection is under it', () => {
    renderWithTaskMessages(<TaskSelectionBar {...barProps()} />)
    expect(bar().textContent).not.toContain('at most')
  })

  it('is not on screen at all with nothing selected and nothing to report', () => {
    const { container } = renderWithTaskMessages(
      <TaskSelectionBar {...barProps({ selectedCount: 0 })} />
    )
    expect(container).toBeEmptyDOMElement()
  })
})

describe('TaskSelectionBar — one command per action', () => {
  it('sets a status by contract key', async () => {
    const user = userEvent.setup()
    const onSetStatus = vi.fn()
    renderWithTaskMessages(<TaskSelectionBar {...barProps({ onSetStatus })} />)

    const control = screen.getByRole('combobox', { name: 'Set status' })
    control.focus()
    await user.keyboard('{ArrowDown}')
    expect(await screen.findByRole('listbox')).toBeInTheDocument()
    await user.click(screen.getByRole('option', { name: 'Done' }))

    expect(onSetStatus).toHaveBeenCalledWith('done')
  })

  it('sets a priority by contract key', async () => {
    const user = userEvent.setup()
    const onSetPriority = vi.fn()
    renderWithTaskMessages(<TaskSelectionBar {...barProps({ onSetPriority })} />)

    const control = screen.getByRole('combobox', { name: 'Set priority' })
    control.focus()
    await user.keyboard('{ArrowDown}')
    expect(await screen.findByRole('listbox')).toBeInTheDocument()
    await user.click(screen.getByRole('option', { name: 'High' }))

    expect(onSetPriority).toHaveBeenCalledWith('high')
  })

  it('assigns to a user or an AI employee, and says which is which (UI-002)', async () => {
    const user = userEvent.setup()
    const onAssign = vi.fn()
    renderWithTaskMessages(<TaskSelectionBar {...barProps({ onAssign })} />)

    const control = screen.getByRole('combobox', { name: 'Assign' })
    control.focus()
    await user.keyboard('{Enter}')
    await screen.findByRole('combobox', { name: 'Assign' })

    expect(screen.getByRole('option', { name: /Ada Lovelace/ })).toHaveTextContent('User')
    expect(screen.getByRole('option', { name: /Research employee/ })).toHaveTextContent(
      'AI employee'
    )

    await user.click(screen.getByRole('option', { name: /Ada Lovelace/ }))
    await waitFor(() => expect(onAssign).toHaveBeenCalledWith({ kind: 'user', id: 'user-1' }))
  })

  it('unassigns explicitly', async () => {
    const user = userEvent.setup()
    const onAssign = vi.fn()
    renderWithTaskMessages(<TaskSelectionBar {...barProps({ onAssign })} />)

    const control = screen.getByRole('combobox', { name: 'Assign' })
    control.focus()
    await user.keyboard('{Enter}')
    await user.click(await screen.findByRole('option', { name: 'Unassigned' }))

    await waitFor(() => expect(onAssign).toHaveBeenCalledWith(null))
  })

  it('moves to a board, and off every board', async () => {
    const user = userEvent.setup()
    const onMoveToBoard = vi.fn()
    renderWithTaskMessages(<TaskSelectionBar {...barProps({ onMoveToBoard })} />)

    const control = screen.getByRole('combobox', { name: 'Move to board' })
    control.focus()
    await user.keyboard('{Enter}')
    await user.click(await screen.findByRole('option', { name: 'Operations' }))
    await waitFor(() => expect(onMoveToBoard).toHaveBeenCalledWith('board-1'))

    control.focus()
    await user.keyboard('{Enter}')
    await user.click(await screen.findByRole('option', { name: 'No board' }))
    await waitFor(() => expect(onMoveToBoard).toHaveBeenCalledWith(null))
  })

  it('offers no combobox it has nothing to put in', () => {
    renderWithTaskMessages(
      <TaskSelectionBar {...barProps({ assigneeOptions: [], boardOptions: [] })} />
    )

    expect(screen.queryByRole('combobox', { name: 'Assign' })).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Move to board' })).not.toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Set status' })).toBeInTheDocument()
  })

  it('disables every command while one is in flight', () => {
    renderWithTaskMessages(<TaskSelectionBar {...barProps({ busy: true })} />)

    for (const name of ['Set status', 'Set priority', 'Assign', 'Move to board']) {
      expect(screen.getByRole('combobox', { name })).toBeDisabled()
    }
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Clear selection' })).toBeDisabled()
  })

  it('clears the selection', async () => {
    const user = userEvent.setup()
    const onClear = vi.fn()
    renderWithTaskMessages(<TaskSelectionBar {...barProps({ onClear })} />)

    await user.click(screen.getByRole('button', { name: 'Clear selection' }))
    expect(onClear).toHaveBeenCalledTimes(1)
  })
})

/**
 * The deliberate deviation from the house pattern: bulk delete confirms, because there is no undo
 * to offer. The assertions below are about the three things §18.4 requires — verb, target identity,
 * consequence — and about the count being the real one.
 */
describe('TaskSelectionBar — bulk delete asks first', () => {
  it('deletes nothing until the dialogue is confirmed', async () => {
    const user = userEvent.setup()
    const onDelete = vi.fn()
    renderWithTaskMessages(<TaskSelectionBar {...barProps({ onDelete })} />)

    await user.click(screen.getByRole('button', { name: 'Delete' }))
    expect(onDelete).not.toHaveBeenCalled()

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveTextContent('Delete these tasks')
    expect(dialog.querySelector('[data-slot="verb"]')?.textContent).toBe('Delete')
    // The target is the real count of the real selection, not a generic "these items".
    expect(dialog.querySelector('[data-slot="target"]')?.textContent).toBe('12 selected tasks')
    expect(dialog.querySelector('[data-slot="consequence"]')?.textContent).toBe(
      'They leave every board and list, and nothing in SARA brings them back'
    )

    await user.click(within(dialog).getByRole('button', { name: 'Delete them' }))
    expect(onDelete).toHaveBeenCalledTimes(1)
  })

  it('keeps the tasks when the dialogue is cancelled', async () => {
    const user = userEvent.setup()
    const onDelete = vi.fn()
    renderWithTaskMessages(<TaskSelectionBar {...barProps({ onDelete })} />)

    await user.click(screen.getByRole('button', { name: 'Delete' }))
    const dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: 'Keep them' }))

    expect(onDelete).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
  })

  it('counts one selected task as one', async () => {
    const user = userEvent.setup()
    renderWithTaskMessages(<TaskSelectionBar {...barProps({ selectedCount: 1 })} />)

    await user.click(screen.getByRole('button', { name: 'Delete' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.querySelector('[data-slot="target"]')?.textContent).toBe('1 selected task')
  })
})

describe('TaskSelectionBar — what the command did', () => {
  it('renders and dismisses a whole-request failure without inventing per-item results', async () => {
    const user = userEvent.setup()
    const onDismissRequestFailure = vi.fn()
    renderWithTaskMessages(
      <TaskSelectionBar
        {...barProps({
          onDismissRequestFailure,
          outcome: null,
          requestFailure: {
            code: 'TASK_CONFLICT',
            messageKey: 'errors.TASK_CONFLICT',
            params: {},
            retryable: false,
          },
          selectedCount: 0,
        })}
      />
    )

    const failure = screen.getByRole('alert')
    expect(failure).toHaveAttribute('data-request-failure-code', 'TASK_CONFLICT')
    expect(failure).toHaveTextContent('This task changed while the command was running')
    expect(failure.querySelectorAll('li')).toHaveLength(0)

    await user.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(onDismissRequestFailure).toHaveBeenCalledOnce()
  })

  it('confirms a whole success quietly, with no failure list', () => {
    renderWithTaskMessages(
      <TaskSelectionBar
        {...barProps({
          outcome: bulkOutcome(
            response([
              { id: TASK_A, ok: true },
              { id: TASK_B, ok: true },
            ])
          ),
        })}
      />
    )

    const outcome = bar().querySelector<HTMLElement>('[data-outcome-kind]')
    expect(outcome?.dataset.outcomeKind).toBe('allSucceeded')
    expect(outcome).toHaveAttribute('role', 'status')
    expect(outcome).toHaveTextContent('2 tasks updated')
    expect(outcome?.querySelectorAll('li')).toHaveLength(0)
  })

  it.each([
    ['delete', '2 tasks deleted', '2 Aufgaben gelöscht'] as const,
    ['move', '2 tasks moved', '2 Aufgaben verschoben'] as const,
    ['status', '2 tasks updated', '2 Aufgaben aktualisiert'] as const,
    ['priority', '2 tasks updated', '2 Aufgaben aktualisiert'] as const,
    ['assignment', '2 tasks updated', '2 Aufgaben aktualisiert'] as const,
  ])('says what a %s command did, in both locales', (command, english, german) => {
    /* The sentence used to be `tasks.bulk.outcome.allSucceeded` whatever the command was, so a
       bulk delete announced "2 tasks updated" — out loud, into a live region, about two tasks that
       no longer existed. */
    const outcome = bulkOutcome(
      response([
        { id: TASK_A, ok: true },
        { id: TASK_B, ok: true },
      ]),
      command
    )

    const rendered = renderWithTaskMessages(<TaskSelectionBar {...barProps({ outcome })} />)
    expect(bar().querySelector('[data-outcome-kind]')).toHaveTextContent(english)
    rendered.unmount()

    renderWithTaskMessages(<TaskSelectionBar {...barProps({ outcome })} />, { locale: 'de' })
    expect(
      screen
        .getByRole('region', { name: 'Aktionen für die Auswahl' })
        .querySelector('[data-outcome-kind]')
    ).toHaveTextContent(german)
  })

  it('keeps the verb when only some of a delete succeeded, and when none did', () => {
    const partial = renderWithTaskMessages(
      <TaskSelectionBar
        {...barProps({
          outcome: bulkOutcome(
            response(
              [
                { id: TASK_A, ok: true },
                { id: TASK_B, ok: false, error: { code: 'TASK_NOT_FOUND', retryable: false } },
              ],
              { requested: 2, succeeded: 1, failed: 1 }
            ),
            'delete'
          ),
        })}
      />
    )
    expect(bar().querySelector('[data-outcome-kind]')).toHaveTextContent('1 of 2 deleted, 1 failed')
    partial.unmount()

    renderWithTaskMessages(
      <TaskSelectionBar
        {...barProps({
          outcome: bulkOutcome(
            response([
              { id: TASK_A, ok: false, error: { code: 'TASK_NOT_FOUND', retryable: false } },
            ]),
            'delete'
          ),
        })}
      />
    )
    expect(bar().querySelector('[data-outcome-kind]')).toHaveTextContent(
      '1 task could not be deleted'
    )
  })

  it('names every failed task with its own translated reason, never a count', () => {
    const onRetryFailures = vi.fn()
    renderWithTaskMessages(
      <TaskSelectionBar
        {...barProps({
          onRetryFailures,
          failureTitles: {
            [TASK_B]: 'Renew the maintenance contract',
            [TASK_C]: 'Prepare the 2024 numbers',
          },
          outcome: bulkOutcome(
            response(
              [
                { id: TASK_A, ok: true },
                {
                  id: TASK_B,
                  ok: false,
                  error: { code: 'TASK_DELETE_FORBIDDEN', retryable: false },
                },
                { id: TASK_C, ok: false, error: { code: 'TASK_CONFLICT', retryable: true } },
              ],
              { error: { code: 'TASK_BULK_PARTIAL_FAILURE', retryable: true } }
            )
          ),
        })}
      />
    )

    const outcome = bar().querySelector<HTMLElement>('[data-outcome-kind]')
    expect(outcome?.dataset.outcomeKind).toBe('partial')
    expect(outcome).toHaveTextContent('1 of 3 updated, 2 failed')

    const failures = Array.from(outcome?.querySelectorAll('li') ?? [], (item) => item.textContent)
    expect(failures).toEqual([
      'Renew the maintenance contractThis task belongs to someone else in the workspace',
      'Prepare the 2024 numbersThis task changed while the command was running',
    ])
    // No raw id reaches the reader (UI-004).
    expect(outcome?.textContent).not.toContain(TASK_B)
  })

  it('renders a failure it has no title for as its reason alone, never as an id', () => {
    renderWithTaskMessages(
      <TaskSelectionBar
        {...barProps({
          outcome: bulkOutcome(
            response([
              { id: TASK_A, ok: true },
              { id: TASK_B, ok: false, error: { code: 'TASK_NOT_FOUND', retryable: false } },
            ])
          ),
        })}
      />
    )

    const outcome = bar().querySelector<HTMLElement>('[data-outcome-kind]')
    expect(outcome?.querySelector('li')?.textContent).toBe('This task is no longer there')
    expect(outcome?.textContent).not.toContain(TASK_B)
  })

  it('offers the retry because the backend called a failure retryable', async () => {
    const user = userEvent.setup()
    const onRetryFailures = vi.fn()
    renderWithTaskMessages(
      <TaskSelectionBar
        {...barProps({
          onRetryFailures,
          outcome: bulkOutcome(
            response([
              { id: TASK_A, ok: true },
              { id: TASK_B, ok: false, error: { code: 'TASK_CONFLICT', retryable: true } },
            ])
          ),
        })}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Try the failed tasks again' }))
    expect(onRetryFailures).toHaveBeenCalledTimes(1)
  })

  it('offers no retry when the backend called every failure permanent', () => {
    renderWithTaskMessages(
      <TaskSelectionBar
        {...barProps({
          onRetryFailures: vi.fn(),
          outcome: bulkOutcome(
            response([
              { id: TASK_A, ok: true },
              { id: TASK_B, ok: false, error: { code: 'TASK_DELETE_FORBIDDEN', retryable: false } },
            ])
          ),
        })}
      />
    )

    expect(
      screen.queryByRole('button', { name: 'Try the failed tasks again' })
    ).not.toBeInTheDocument()
  })

  it('reports a command where everything failed as an outcome, not as a route error', () => {
    renderWithTaskMessages(
      <TaskSelectionBar
        {...barProps({
          outcome: bulkOutcome(
            response([
              { id: TASK_A, ok: false, error: { code: 'TASK_DELETE_FORBIDDEN', retryable: false } },
              { id: TASK_B, ok: false, error: { code: 'TASK_DELETE_FORBIDDEN', retryable: false } },
            ])
          ),
        })}
      />
    )

    const outcome = bar().querySelector<HTMLElement>('[data-outcome-kind]')
    expect(outcome?.dataset.outcomeKind).toBe('allFailed')
    expect(outcome).toHaveAttribute('role', 'alert')
    expect(outcome?.querySelectorAll('li')).toHaveLength(2)
    // The list of tasks is still on the screen behind it: the request succeeded.
    expect(screen.getByRole('combobox', { name: 'Set status' })).toBeInTheDocument()
  })

  it('reports an outcome with nothing selected, and dismisses it', async () => {
    const user = userEvent.setup()
    const onDismissOutcome = vi.fn()
    renderWithTaskMessages(
      <TaskSelectionBar
        {...barProps({ selectedCount: 0, onDismissOutcome, outcome: bulkOutcome(response([])) })}
      />
    )

    const outcome = bar().querySelector<HTMLElement>('[data-outcome-kind]')
    expect(outcome?.dataset.outcomeKind).toBe('empty')
    expect(outcome).toHaveTextContent('Nothing was selected, so nothing changed')
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(onDismissOutcome).toHaveBeenCalledTimes(1)
  })

  it('renders the results and reports the disagreement when the summary does not match them', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    renderWithTaskMessages(
      <TaskSelectionBar
        {...barProps({
          outcome: bulkOutcome(
            response(
              [
                { id: TASK_A, ok: true },
                { id: TASK_B, ok: false, error: { code: 'TASK_CONFLICT', retryable: true } },
              ],
              { succeeded: 2, failed: 0 }
            )
          ),
        })}
      />
    )

    const outcome = bar().querySelector<HTMLElement>('[data-outcome-kind]')
    expect(outcome).toHaveAttribute('data-counts-disagree', 'true')
    // What is rendered is `results` — the part with names attached.
    expect(outcome?.querySelectorAll('li')).toHaveLength(1)
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('TaskSelectionBar — German', () => {
  it('renders the bar and the delete dialogue in Du', async () => {
    const user = userEvent.setup()
    renderWithTaskMessages(<TaskSelectionBar {...barProps()} />, { locale: 'de' })

    const germanBar = screen.getByRole('region', { name: 'Aktionen für die Auswahl' })
    expect(germanBar).toHaveTextContent('12 Aufgaben ausgewählt')
    expect(germanBar).toHaveTextContent('Gilt für die 50 geladenen Aufgaben')

    await user.click(screen.getByRole('button', { name: 'Löschen' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.querySelector('[data-slot="target"]')?.textContent).toBe(
      '12 ausgewählte Aufgaben'
    )
    expect(dialog.textContent).not.toContain('tasks.selection')
  })
})
