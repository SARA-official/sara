import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

/* Board schema properties have their own canonical-read component test. */
vi.mock('@/lib/boards/TaskBoardProperties', () => ({
  TaskBoardProperties: ({ children }: { children: import('react').ReactNode }) => (
    <dl>{children}</dl>
  ),
}))

/* Every read the drawer makes, doubled from one list. Doubling only the ones a suite happens to
   think about points the rest at the Core that is really listening on this host. */
vi.mock('@/lib/api/tasks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/tasks')>()),
  ...(await import('./drawer-reads')).taskTransportDoubles(),
}))

vi.mock('@/lib/api/task-boards', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/task-boards')>()),
  ...(await import('./drawer-reads')).taskBoardsTransportDoubles(),
}))

vi.mock('@/lib/api/task-board-memberships', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/task-board-memberships')>()),
  ...(await import('./drawer-reads')).taskBoardMembershipTransportDoubles(),
}))

import type { TaskDetailPosition } from '../../../model/read-model'
import { TaskDetail } from '../TaskDetail'
import styles from '../TaskDetail.module.css'
import type { TaskAssigneeOption, TaskDetailProps } from '../contract'
import { forbidDrawerNetwork } from './drawer-reads'
import { detailView, renderWithTaskMessages } from './render'

beforeAll(() => {
  // Radix and cmdk both scroll the active option into view; jsdom has neither.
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

/* Nothing in this suite is allowed to reach a server. An un-doubled read fails by name here rather
   than answering from whatever is listening on the developer's machine. */
beforeEach(() => {
  forbidDrawerNetwork()
})

const assigneeOptions: readonly TaskAssigneeOption[] = [
  { kind: 'user', id: 'user-1', label: 'Ada Lovelace', avatarUrl: null },
  { kind: 'agent', id: 'agent-1', label: 'Research employee', avatarUrl: null },
]

const position: TaskDetailPosition = {
  index: 3,
  total: 12,
  previousTaskId: 'task-before',
  nextTaskId: 'task-after',
}

function detailProps(overrides: Partial<TaskDetailProps> = {}): TaskDetailProps {
  return {
    task: detailView({ title: 'Renew the maintenance contract' }),
    position,
    onClose: vi.fn(),
    onNavigate: vi.fn(),
    onStatusChange: vi.fn(),
    onPriorityChange: vi.fn(),
    onAssigneeChange: vi.fn(),
    onDueDateChange: vi.fn(),
    onTitleChange: vi.fn(),
    onDescriptionChange: vi.fn(),
    onBoardChange: vi.fn(),
    onDuplicate: vi.fn(),
    onDelete: vi.fn(),
    assigneeOptions,
    failure: null,
    ...overrides,
  }
}

function drawer(): HTMLElement {
  return screen.getByRole('dialog')
}

describe('TaskDetail — the drawer opens on a loaded task', () => {
  it('renders nothing at all when there is no task', () => {
    const { container } = renderWithTaskMessages(<TaskDetail {...detailProps({ task: null })} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('is a modal dialog named by the task title', () => {
    renderWithTaskMessages(<TaskDetail {...detailProps()} />)

    expect(drawer()).toHaveAttribute('aria-modal', 'true')
    expect(
      screen.getByRole('heading', { level: 1, name: 'Renew the maintenance contract' })
    ).toBeInTheDocument()
  })

  it('keeps Checklist and Subtasks separate and hides zero progress metadata', () => {
    renderWithTaskMessages(
      <TaskDetail
        {...detailProps({
          task: detailView({
            progress: {
              completed: 0,
              total: 0,
              percent: 0,
              label_key: 'tasks.progress.completed',
              label_params: { completed: 0, total: 0, percent: 0 },
            },
          }),
        })}
      />
    )

    expect(screen.getByRole('heading', { name: 'Checklist' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Subtasks' })).toBeInTheDocument()
    expect(screen.queryByText('0 of 0 done')).not.toBeInTheDocument()
  })
})

describe('TaskDetail — position and navigation', () => {
  it('states the position in the loaded page and walks it', async () => {
    const user = userEvent.setup()
    const onNavigate = vi.fn()
    renderWithTaskMessages(<TaskDetail {...detailProps({ onNavigate })} />)

    expect(drawer()).toHaveTextContent('3 of 12')

    await user.click(screen.getByRole('button', { name: 'Previous task' }))
    expect(onNavigate).toHaveBeenCalledWith('task-before')

    await user.click(screen.getByRole('button', { name: 'Next task' }))
    expect(onNavigate).toHaveBeenCalledWith('task-after')
  })

  it('offers no step past either end of the page', () => {
    renderWithTaskMessages(
      <TaskDetail
        {...detailProps({
          position: { index: 1, total: 1, previousTaskId: null, nextTaskId: null },
        })}
      />
    )

    expect(screen.getByRole('button', { name: 'Previous task' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Next task' })).toBeDisabled()
    expect(drawer()).toHaveTextContent('1 of 1')
  })

  it('says nothing about a position it was not given', () => {
    renderWithTaskMessages(<TaskDetail {...detailProps({ position: null })} />)

    expect(drawer().querySelector('[data-sara-tasks-position]')).toBeNull()
    expect(screen.getByRole('button', { name: 'Previous task' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Next task' })).toBeDisabled()
  })

  it('closes from the close control', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    renderWithTaskMessages(<TaskDetail {...detailProps({ onClose })} />)

    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe('TaskDetail — the property list edits', () => {
  it('reports a status change with the contract key, not the label', async () => {
    const user = userEvent.setup()
    const onStatusChange = vi.fn()
    const view = renderWithTaskMessages(<TaskDetail {...detailProps({ onStatusChange })} />)

    expect(screen.getByRole('button', { name: 'Status' })).toHaveTextContent('To do')
    expect(screen.queryByRole('combobox', { name: 'Status' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Status' }))
    const editor = screen.getByRole('dialog', { name: 'Status' })
    const statusList = within(editor).getByRole('listbox', { name: 'Status' })
    const search = within(editor).getByRole('searchbox', { name: 'Search Status' })
    await user.type(search, 'progress')
    expect(within(statusList).getByRole('option', { name: 'In progress' })).toBeInTheDocument()
    expect(within(statusList).queryByRole('option', { name: 'To do' })).not.toBeInTheDocument()
    await user.clear(search)
    const current = within(statusList).getByRole('option', { name: 'To do' })
    expect(current).toHaveAttribute('aria-selected', 'true')
    current.focus()
    await user.keyboard('{ArrowDown}{Enter}')

    expect(onStatusChange).toHaveBeenCalledWith('in_progress')
    expect(screen.getByRole('dialog', { name: 'Status' })).toBeInTheDocument()

    view.rerender(
      <TaskDetail
        {...detailProps({ onStatusChange, task: detailView({ status: 'in_progress' }) })}
      />
    )
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Status' })).toBeNull())
  })

  it('reports a priority change with the contract key', async () => {
    const user = userEvent.setup()
    const onPriorityChange = vi.fn()
    renderWithTaskMessages(<TaskDetail {...detailProps({ onPriorityChange })} />)

    expect(screen.getByRole('button', { name: 'Priority' })).toHaveTextContent('Medium')
    await user.click(screen.getByRole('button', { name: 'Priority' }))
    const editor = screen.getByRole('dialog', { name: 'Priority' })
    expect(within(editor).getByRole('searchbox', { name: 'Search Priority' })).toBeInTheDocument()
    expect(within(editor).getByRole('listbox', { name: 'Priority' })).toBeInTheDocument()
    await user.click(within(editor).getByRole('option', { name: 'Urgent' }))

    expect(onPriorityChange).toHaveBeenCalledWith('urgent')
  })

  it('says which choices are users and which are AI employees, and keeps the kind (UI-002)', async () => {
    const user = userEvent.setup()
    const onAssigneeChange = vi.fn()
    renderWithTaskMessages(<TaskDetail {...detailProps({ onAssigneeChange })} />)

    await user.click(screen.getByRole('button', { name: 'Assignee' }))
    const editor = screen.getByRole('dialog', { name: 'Assignee' })
    expect(within(editor).getByRole('searchbox', { name: 'Search Assignee' })).toBeInTheDocument()
    const assigneeList = within(editor).getByRole('listbox', { name: 'Assignee' })

    const assigneeOption = within(assigneeList).getByRole('option', { name: /Ada Lovelace/ })
    const employee = within(assigneeList).getByRole('option', { name: /Research employee/ })
    expect(assigneeOption).toHaveTextContent('User')
    expect(employee).toHaveTextContent('AI employee')

    // Users are offered before AI employees, under the clearing entry.
    const optionValues = within(assigneeList)
      .getAllByRole('option')
      .map((option) => option.getAttribute('data-option-value'))
    expect(optionValues).toEqual(['unassigned', 'user:user-1', 'agent:agent-1'])

    await user.click(employee)
    await waitFor(() =>
      expect(onAssigneeChange).toHaveBeenCalledWith({ kind: 'agent', id: 'agent-1' })
    )
  })

  it('sends explicit unassignment rather than nothing', async () => {
    const user = userEvent.setup()
    const onAssigneeChange = vi.fn()
    renderWithTaskMessages(
      <TaskDetail
        {...detailProps({
          onAssigneeChange,
          task: detailView({
            assignee: { kind: 'user', id: 'user-1', label: 'Ada Lovelace', avatar_url: null },
          }),
        })}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Assignee' }))
    const editor = screen.getByRole('dialog', { name: 'Assignee' })
    const list = within(editor).getByRole('listbox', { name: 'Assignee' })
    expect(within(list).getByRole('option', { name: /Ada Lovelace/ })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    await user.click(within(list).getByRole('option', { name: 'Unassigned' }))

    await waitFor(() => expect(onAssigneeChange).toHaveBeenCalledWith(null))
  })

  it('selects and clears a due date through the existing task callback', async () => {
    const user = userEvent.setup()
    const onDueDateChange = vi.fn()
    renderWithTaskMessages(
      <TaskDetail
        {...detailProps({
          onDueDateChange,
          task: detailView({ due_date: '2026-08-20T00:00:00.000Z' }),
        })}
      />
    )

    expect(screen.queryByDisplayValue('2026-08-20')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Due' }))
    const due = within(screen.getByRole('dialog', { name: 'Due' }))
    const calendar = due.getByRole('group', { name: 'Choose a due date' })
    expect(due.getByRole('button', { name: 'Today' })).toBeEnabled()
    expect(due.queryByRole('textbox')).not.toBeInTheDocument()

    await user.click(within(calendar).getByRole('button', { name: 'Tuesday, September 1, 2026' }))
    expect(onDueDateChange).toHaveBeenLastCalledWith('2026-09-01T00:00:00.000Z')

    await user.click(due.getByRole('button', { name: 'No date' }))
    expect(onDueDateChange).toHaveBeenLastCalledWith(null)
  })

  it('offers no clearing control for a due date that is not there', () => {
    renderWithTaskMessages(<TaskDetail {...detailProps()} />)
    expect(screen.queryByRole('button', { name: 'Remove date' })).not.toBeInTheDocument()
  })

  it('disables every edit while one is in flight, and hides none of them', () => {
    renderWithTaskMessages(<TaskDetail {...detailProps({ busy: true })} />)

    expect(drawer()).toHaveAttribute('aria-busy', 'true')
    expect(screen.getByRole('button', { name: 'Status' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Priority' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Assignee' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Due' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Edit the description' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Renew the maintenance contract' })).toBeDisabled()
    // Closing and walking the page are not mutations and stay available.
    expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled()
  })
})

describe('TaskDetail — Part of', () => {
  it('names the relations the read model resolved', () => {
    renderWithTaskMessages(
      <TaskDetail
        {...detailProps({
          task: detailView({
            board: { id: 'board-1', label: 'Operations' },
            project: { id: 'project-1', label: 'Contract renewals' },
          }),
        })}
      />
    )

    expect(screen.getByText('Part of')).toBeInTheDocument()
    expect(drawer()).toHaveTextContent('Operations')
    expect(drawer()).toHaveTextContent('Contract renewals')
  })

  it('omits the row when the read model resolved none of them', () => {
    renderWithTaskMessages(<TaskDetail {...detailProps()} />)
    expect(screen.queryByText('Part of')).not.toBeInTheDocument()
  })

  it('resolves a named Parent link without ever rendering its raw id (UI-004)', async () => {
    const user = userEvent.setup()
    const onNavigate = vi.fn()
    const parentId = '00000000-0000-4000-8000-000000009999'
    renderWithTaskMessages(
      <TaskDetail
        {...detailProps({ onNavigate, task: detailView({ parent_task_id: parentId }) })}
      />
    )

    expect(screen.getByText('Parent')).toBeInTheDocument()
    const parentLink = await screen.findByRole('link', { name: 'Parent task' })
    expect(drawer().textContent ?? '').not.toContain(parentId)
    expect(screen.queryByText('Part of')).not.toBeInTheDocument()

    await user.click(parentLink)
    expect(onNavigate).toHaveBeenCalledWith(parentId)
  })
})

describe('TaskDetail — description', () => {
  it('renders stored prose verbatim and keeps the author line breaks', () => {
    const description = 'Two decisions are open.\n\nThe second needs the 2024 numbers.'
    renderWithTaskMessages(<TaskDetail {...detailProps({ task: detailView({ description }) })} />)

    expect(screen.getByText('Two decisions are open.')).toBeInTheDocument()
    expect(screen.getByText('The second needs the 2024 numbers.')).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Edit the description' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Edit the description' }))
    expect(screen.getByRole('textbox', { name: 'Edit the description' })).toHaveValue(description)
  })

  it('offers an explicit action to add an absent description', () => {
    renderWithTaskMessages(<TaskDetail {...detailProps()} />)

    expect(screen.getByRole('button', { name: 'Add description' })).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Edit the description' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Add description' }))
    const field = screen.getByRole('textbox', { name: 'Edit the description' })
    expect(field).toHaveValue('')
    expect(screen.queryByRole('button', { name: 'Add description' })).not.toBeInTheDocument()
  })

  /*
   * The drawer no longer stops at what the read model carries.
   *
   * Checklist, Subtasks, Result, What happened and Comments each read their own published endpoint per open
   * drawer, so they are sections rather than blockers. None is given a heading it cannot fill:
   * "What happened" is a disclosure button rather than a heading, and Result draws its card only
   * once the request has answered. Nothing here is faked, so those requests stay in flight for the
   * length of the test and the drawer shows exactly the headings it can name. How it was done is
   * still absent — the backend publishes nothing to put in it, and a scaffold is a promise, not a
   * section.
   */
  it('adds only the sections it can actually read', () => {
    renderWithTaskMessages(<TaskDetail {...detailProps()} />)

    const headings = screen.getAllByRole('heading').map((heading) => heading.textContent)
    expect(headings).toEqual([
      'Renew the maintenance contract',
      'Description',
      'Checklist',
      'Subtasks',
      'Result',
      'What happened',
    ])
  })
})

describe('TaskDetail — editing the title', () => {
  it('turns the heading into a field and saves what was typed when the field is left', async () => {
    const user = userEvent.setup()
    const onTitleChange = vi.fn()
    renderWithTaskMessages(<TaskDetail {...detailProps({ onTitleChange })} />)

    await user.click(screen.getByRole('button', { name: 'Renew the maintenance contract' }))

    const field = screen.getByRole('textbox', { name: 'Edit the task title' })
    expect(field).toHaveValue('Renew the maintenance contract')

    await user.clear(field)
    await user.type(field, 'Renew the maintenance contract for 2027')
    fireEvent.blur(field)

    expect(onTitleChange).toHaveBeenCalledWith('Renew the maintenance contract for 2027')
  })

  it('saves on Enter and keeps showing the saved title before the read model answers', async () => {
    const user = userEvent.setup()
    const onTitleChange = vi.fn()
    renderWithTaskMessages(<TaskDetail {...detailProps({ onTitleChange })} />)

    await user.click(screen.getByRole('button', { name: 'Renew the maintenance contract' }))
    await user.clear(screen.getByRole('textbox', { name: 'Edit the task title' }))
    await user.type(screen.getByRole('textbox', { name: 'Edit the task title' }), 'Renew it{Enter}')

    expect(onTitleChange).toHaveBeenCalledWith('Renew it')
    // The task prop still carries the old title: the heading must not snap back to it.
    expect(screen.getByRole('heading', { level: 1, name: 'Renew it' })).toBeInTheDocument()
  })

  it('refuses an empty title and sends nothing', async () => {
    const user = userEvent.setup()
    const onTitleChange = vi.fn()
    renderWithTaskMessages(<TaskDetail {...detailProps({ onTitleChange })} />)

    await user.click(screen.getByRole('button', { name: 'Renew the maintenance contract' }))
    const field = screen.getByRole('textbox', { name: 'Edit the task title' })
    await user.clear(field)
    await user.type(field, '   ')
    fireEvent.blur(field)

    expect(onTitleChange).not.toHaveBeenCalled()
    /* Named rather than found by role: the board-membership editor puts its own alert on the panel
       once its request settles, and this assertion is about the field's refusal. */
    expect(
      screen.getByText('A task needs a title, so this change was not saved')
    ).toBeInTheDocument()
    // The stored title is still the stored title.
    expect(screen.getByRole('textbox', { name: 'Edit the task title' })).toBeInTheDocument()
  })

  it('sends nothing when the field is left exactly as it was found', async () => {
    const user = userEvent.setup()
    const onTitleChange = vi.fn()
    renderWithTaskMessages(<TaskDetail {...detailProps({ onTitleChange })} />)

    await user.click(screen.getByRole('button', { name: 'Renew the maintenance contract' }))
    fireEvent.blur(screen.getByRole('textbox', { name: 'Edit the task title' }))

    expect(onTitleChange).not.toHaveBeenCalled()
  })

  it('hands focus back to the heading when the editor closes on a key', async () => {
    const user = userEvent.setup()
    renderWithTaskMessages(<TaskDetail {...detailProps()} />)

    const openEditor = () =>
      user.click(screen.getByRole('button', { name: /Renew the maintenance contract|Renew it/ }))

    await openEditor()
    await user.keyboard('{Escape}')

    /* The input the reader was in has just been unmounted. Without a hand-back the focus falls to
       `<body>`, the drawer's Tab trap has nothing to cycle from, and the next Tab restarts at the
       top of the document — outside the modal it is supposed to hold. */
    const heading = screen.getByRole('button', { name: 'Renew the maintenance contract' })
    expect(document.activeElement).toBe(heading)

    await openEditor()
    await user.clear(screen.getByRole('textbox', { name: 'Edit the task title' }))
    await user.type(screen.getByRole('textbox', { name: 'Edit the task title' }), 'Renew it{Enter}')

    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Renew it' }))
  })

  it('leaves focus where the reader put it when the editor closes on a blur', async () => {
    const user = userEvent.setup()
    renderWithTaskMessages(<TaskDetail {...detailProps()} />)

    await user.click(screen.getByRole('button', { name: 'Renew the maintenance contract' }))
    const elsewhere = screen.getByRole('button', { name: 'Close' })
    await user.click(elsewhere)

    // A blur close is the reader choosing where to be; dragging them back would overrule them.
    expect(document.activeElement).not.toBe(
      screen.getByRole('button', { name: 'Renew the maintenance contract' })
    )
  })

  it('drops the draft on Escape and leaves the drawer open', async () => {
    const user = userEvent.setup()
    const onTitleChange = vi.fn()
    const onClose = vi.fn()
    renderWithTaskMessages(<TaskDetail {...detailProps({ onClose, onTitleChange })} />)

    await user.click(screen.getByRole('button', { name: 'Renew the maintenance contract' }))
    const field = screen.getByRole('textbox', { name: 'Edit the task title' })
    await user.clear(field)
    await user.type(field, 'Something else{Escape}')

    expect(onTitleChange).not.toHaveBeenCalled()
    // Escape left the editor, not the drawer.
    expect(onClose).not.toHaveBeenCalled()
    expect(
      screen.getByRole('heading', { level: 1, name: 'Renew the maintenance contract' })
    ).toBeInTheDocument()
  })
})

describe('TaskDetail — editing the description', () => {
  it('saves the prose with the explicit Save action', async () => {
    const user = userEvent.setup()
    const onDescriptionChange = vi.fn()
    renderWithTaskMessages(<TaskDetail {...detailProps({ onDescriptionChange })} />)

    fireEvent.click(screen.getByRole('button', { name: 'Edit the description' }))
    const field = screen.getByRole('textbox', { name: 'Edit the description' })
    await user.type(field, 'The 2023 extension moved maintenance to us.')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(onDescriptionChange).toHaveBeenCalledWith('The 2023 extension moved maintenance to us.')
  })

  it('stores a whitespace-only description as the empty string the route accepts', async () => {
    const user = userEvent.setup()
    const onDescriptionChange = vi.fn()
    renderWithTaskMessages(
      <TaskDetail
        {...detailProps({ onDescriptionChange, task: detailView({ description: 'Was here' }) })}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Edit the description' }))
    const field = screen.getByRole('textbox', { name: 'Edit the description' })
    await user.clear(field)
    await user.type(field, '  ')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(onDescriptionChange).toHaveBeenCalledWith('')
  })

  it('sends nothing when an unchanged description is saved', () => {
    const onDescriptionChange = vi.fn()
    renderWithTaskMessages(
      <TaskDetail
        {...detailProps({ onDescriptionChange, task: detailView({ description: 'Was here' }) })}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Edit the description' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(onDescriptionChange).not.toHaveBeenCalled()
  })

  it('drops the draft on Escape without saving and without closing the drawer', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const onDescriptionChange = vi.fn()
    renderWithTaskMessages(
      <TaskDetail
        {...detailProps({
          onClose,
          onDescriptionChange,
          task: detailView({ description: 'Was here' }),
        })}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Edit the description' }))
    const field = screen.getByRole('textbox', { name: 'Edit the description' })
    await user.type(field, ' and then some{Escape}')

    expect(onDescriptionChange).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.queryByRole('textbox', { name: 'Edit the description' })).not.toBeInTheDocument()
    expect(screen.getByText('Was here')).toBeInTheDocument()
  })

  it('closes the untouched description editor before Escape closes the drawer', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    renderWithTaskMessages(<TaskDetail {...detailProps({ onClose })} />)

    fireEvent.click(screen.getByRole('button', { name: 'Edit the description' }))
    const field = screen.getByRole('textbox', { name: 'Edit the description' })
    field.focus()
    await user.keyboard('{Escape}')

    expect(onClose).not.toHaveBeenCalled()
    expect(screen.queryByRole('textbox', { name: 'Edit the description' })).not.toBeInTheDocument()
    drawer().focus()
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledWith()
  })
})

describe('TaskDetail — a failed edit', () => {
  it('states the failure where the edit was made and offers the retry wording', () => {
    renderWithTaskMessages(
      <TaskDetail
        {...detailProps({
          failure: { messageKey: 'errors.TASK_UPDATE_FAILED', params: {}, retryable: true },
        })}
      />
    )

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('That change did not reach the task')
    expect(alert).toHaveTextContent('This can be tried again')
  })

  it('says nothing about retrying when the backend called the failure permanent', () => {
    renderWithTaskMessages(
      <TaskDetail
        {...detailProps({
          failure: { messageKey: 'errors.TASK_UPDATE_FORBIDDEN', params: {}, retryable: false },
        })}
      />
    )

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('This task belongs to someone else in the workspace')
    expect(alert.textContent).not.toContain('tried again')
  })

  it('renders no alert at all when nothing failed', () => {
    renderWithTaskMessages(<TaskDetail {...detailProps()} />)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('TaskDetail — German', () => {
  it('renders the drawer in Du without a fallback key in sight', () => {
    renderWithTaskMessages(
      <TaskDetail
        {...detailProps({
          failure: { messageKey: 'errors.TASK_UPDATE_FAILED', params: {}, retryable: true },
        })}
      />,
      { locale: 'de' }
    )

    expect(drawer()).toHaveTextContent('3 von 12')
    expect(drawer()).toHaveTextContent('Zuständig')
    expect(drawer()).toHaveTextContent('Du kannst es noch einmal versuchen')
    expect(drawer().textContent).not.toContain('tasks.detail')
  })
})

/**
 * The header's two per-task commands.
 *
 * They were lost in the drawer's rebuild and the canon draws the control they belong behind: an
 * unlabelled ellipsis in the header band. Duplicate acts at once; Delete asks first, because
 * `POST /api/tasks/bulk/delete` sets `deleted_at` and publishes no restore path — there is no undo
 * to offer, so the confirmation is the only place the consequence can be said (WRK-004).
 */
describe('TaskDetail — the header commands', () => {
  /* The reference draws duplicate and delete as their own ghost icon Buttons in the header. */
  it('offers duplicate and delete as named header buttons', () => {
    renderWithTaskMessages(<TaskDetail {...detailProps()} />)

    expect(screen.getByRole('button', { name: 'Duplicate' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument()
  })

  it('duplicates at once, without a confirmation in the way', async () => {
    const onDuplicate = vi.fn()
    renderWithTaskMessages(<TaskDetail {...detailProps({ onDuplicate })} />)

    fireEvent.click(screen.getByRole('button', { name: 'Duplicate' }))

    expect(onDuplicate).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('asks before deleting, naming the task and the consequence, and deletes nothing until then', async () => {
    const onDelete = vi.fn()
    renderWithTaskMessages(<TaskDetail {...detailProps({ onDelete })} />)

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText('Delete this task')).toBeInTheDocument()
    /* The target is the task's own title, never its id (UI-004). */
    expect(within(dialog).getByText('Renew the maintenance contract')).toBeInTheDocument()
    expect(
      within(dialog).getByText('It leaves every board and list, and nothing in SARA brings it back')
    ).toBeInTheDocument()
    expect(onDelete).not.toHaveBeenCalled()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete it' }))
    expect(onDelete).toHaveBeenCalledTimes(1)
  })

  it('keeps the task when the confirmation is refused, and hands focus back to the delete button', async () => {
    const onDelete = vi.fn()
    renderWithTaskMessages(<TaskDetail {...detailProps({ onDelete })} />)

    const trigger = screen.getByRole('button', { name: 'Delete' })
    fireEvent.click(trigger)
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep it' }))

    expect(onDelete).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  it('offers neither command while a write is in flight', () => {
    renderWithTaskMessages(<TaskDetail {...detailProps({ busy: true })} />)

    expect(screen.getByRole('button', { name: 'Duplicate' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled()
  })

  /* The drawer's sections each speak for themselves while they load or fail, so `role="status"`
     is no longer unique on this surface. The one under test is the drawer's own: the hidden region
     that carries what a command just finished. */
  function announcementRegion(): HTMLElement {
    const regions = screen
      .getAllByRole('status')
      .filter((node) => node.classList.contains(styles.visuallyHidden))
    expect(regions).toHaveLength(1)
    return regions[0]!
  }

  it('says a finished action out loud without printing it twice', () => {
    const { rerender } = renderWithTaskMessages(
      <TaskDetail {...detailProps({ announcement: null })} />
    )

    /* The region exists before there is anything to say: one that appears with its text is a
       region a reader is never told about. */
    expect(announcementRegion()).toHaveTextContent('')

    rerender(<TaskDetail {...detailProps({ announcement: 'Copy created' })} />)
    expect(announcementRegion()).toHaveTextContent('Copy created')
  })

  it('is drawn in German too, in Du', () => {
    renderWithTaskMessages(<TaskDetail {...detailProps()} />, { locale: 'de' })

    expect(screen.getByRole('button', { name: 'Duplizieren' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Löschen' })).toBeInTheDocument()
  })
})
