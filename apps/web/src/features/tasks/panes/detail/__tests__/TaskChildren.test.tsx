import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Task } from '@/lib/api/tasks'

import type { TaskChildrenState, TaskParentState } from '../../../data/use-task-children'
import { TaskChildren, TaskParentLink } from '../TaskChildren'
import type { TaskAssigneeOption } from '../contract'
import { renderWithTaskMessages } from './render'

const hooks = vi.hoisted(() => ({
  children: vi.fn(),
  parent: vi.fn(),
}))

vi.mock('../../../data/use-task-children', () => ({
  useTaskChildren: hooks.children,
  useTaskParent: hooks.parent,
}))

const TASK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const CHILD_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const PARENT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const UNKNOWN_ASSIGNEE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

const assigneeOptions: readonly TaskAssigneeOption[] = [
  { kind: 'user', id: 'user-1', label: 'Ada Lovelace', avatarUrl: null },
]

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: CHILD_ID,
    parent_task_id: TASK_ID,
    contact_id: null,
    board_id: null,
    goal_id: null,
    project_id: null,
    initiative_id: null,
    hat_id: null,
    origin_proposal_id: null,
    title: 'Prepare the renewal brief',
    description: null,
    status: 'in_progress',
    due_date: '2026-10-12T00:00:00.000Z',
    priority: 'medium',
    completed_at: null,
    tenant_id: 'tenant-1',
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-10-01T00:00:00.000Z',
    deleted_at: null,
    ...overrides,
  }
}

function childrenState(overrides: Partial<TaskChildrenState> = {}): TaskChildrenState {
  return {
    children: [],
    loading: false,
    loadFailure: null,
    failure: null,
    busy: false,
    addChild: vi.fn(async () => true),
    retry: vi.fn(),
    ...overrides,
  }
}

function parentState(overrides: Partial<TaskParentState> = {}): TaskParentState {
  return {
    parent: task({ id: PARENT_ID, parent_task_id: null, title: 'Renew the supplier contract' }),
    loading: false,
    loadFailure: null,
    retry: vi.fn(),
    ...overrides,
  }
}

function renderChildren({ parentTaskId = null }: { parentTaskId?: string | null } = {}) {
  const onNavigate = vi.fn()
  renderWithTaskMessages(
    <TaskChildren
      assigneeOptions={assigneeOptions}
      onNavigate={onNavigate}
      parentTaskId={parentTaskId}
      taskId={TASK_ID}
    />
  )
  return onNavigate
}

beforeEach(() => {
  hooks.children.mockReset()
  hooks.parent.mockReset()
  hooks.children.mockReturnValue(childrenState())
  hooks.parent.mockReturnValue(parentState())
})

describe('TaskChildren — normal child Tasks', () => {
  it('links each child and shows its status, named assignee and due date', async () => {
    const user = userEvent.setup()
    hooks.children.mockReturnValue(
      childrenState({
        children: [task({ assignee_user_profile_id: 'user-1' })],
      })
    )
    const onNavigate = renderChildren()

    const link = screen.getByRole('link', { name: 'Prepare the renewal brief' })
    expect(link).toHaveAttribute('href', `/tasks?task=${CHILD_ID}`)
    expect(screen.getByText('In progress')).toBeInTheDocument()
    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument()
    expect(screen.getByText(/^Due /)).toBeInTheDocument()

    await user.click(link)
    expect(onNavigate).toHaveBeenCalledWith(CHILD_ID)
  })

  it('never prints an unresolved assignee id', () => {
    hooks.children.mockReturnValue(
      childrenState({
        children: [task({ assignee_user_profile_id: UNKNOWN_ASSIGNEE_ID })],
      })
    )

    renderChildren()

    expect(screen.getByText('Assignee unavailable')).toBeInTheDocument()
    expect(screen.queryByText(UNKNOWN_ASSIGNEE_ID)).not.toBeInTheDocument()
  })

  it('states that the child collection is loading', () => {
    hooks.children.mockReturnValue(childrenState({ loading: true }))

    renderChildren()

    expect(screen.getByRole('status')).toHaveTextContent('Loading subtasks')
    expect(screen.queryByRole('list')).not.toBeInTheDocument()
  })

  it('states failed and empty reads under the Subtasks heading', async () => {
    const user = userEvent.setup()
    const retry = vi.fn()
    hooks.children.mockReturnValue(
      childrenState({
        loadFailure: { messageKey: 'errors.HTTP_500', params: {}, retryable: true },
        retry,
      })
    )

    const view = renderWithTaskMessages(
      <TaskChildren
        assigneeOptions={assigneeOptions}
        onNavigate={vi.fn()}
        parentTaskId={null}
        taskId={TASK_ID}
      />
    )

    expect(screen.getByRole('heading', { name: 'Subtasks' })).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Subtasks could not be loaded')
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(retry).toHaveBeenCalledOnce()

    hooks.children.mockReturnValue(childrenState())
    view.rerender(
      <TaskChildren
        assigneeOptions={assigneeOptions}
        onNavigate={vi.fn()}
        parentTaskId={null}
        taskId={TASK_ID}
      />
    )
    expect(screen.getByText('No subtasks yet')).toBeInTheDocument()
  })

  it('adds a normal child title and clears the composer after success', async () => {
    const user = userEvent.setup()
    const addChild = vi.fn(async () => true)
    hooks.children.mockReturnValue(childrenState({ addChild }))
    renderChildren()

    expect(screen.queryByRole('textbox', { name: 'Subtask title' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Add subtask' }))
    const field = screen.getByRole('textbox', { name: 'Subtask title' })
    await user.type(field, 'Prepare the appendix')
    await user.click(screen.getByRole('button', { name: 'Create subtask' }))

    expect(addChild).toHaveBeenCalledWith('Prepare the appendix')
    expect(screen.queryByRole('textbox', { name: 'Subtask title' })).not.toBeInTheDocument()
  })

  it('keeps the draft when creation is refused', async () => {
    const user = userEvent.setup()
    const addChild = vi.fn(async () => false)
    hooks.children.mockReturnValue(childrenState({ addChild }))
    renderChildren()

    await user.click(screen.getByRole('button', { name: 'Add subtask' }))
    const field = screen.getByRole('textbox', { name: 'Subtask title' })
    await user.type(field, 'Keep this draft')
    await user.click(screen.getByRole('button', { name: 'Create subtask' }))

    expect(field).toHaveValue('Keep this draft')
  })

  it('enforces one child level and offers no nested create control', () => {
    renderChildren({ parentTaskId: PARENT_ID })

    expect(screen.getByText('This subtask cannot have another subtask level.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add subtask' })).not.toBeInTheDocument()
    expect(hooks.children).toHaveBeenCalledWith(TASK_ID, { enabled: false })
  })
})

describe('TaskParentLink — the named parent', () => {
  it('opens the resolved parent without exposing its id', async () => {
    const user = userEvent.setup()
    const onNavigate = vi.fn()
    renderWithTaskMessages(<TaskParentLink onNavigate={onNavigate} parentTaskId={PARENT_ID} />)

    const link = screen.getByRole('link', { name: 'Renew the supplier contract' })
    expect(link).toHaveAttribute('href', `/tasks?task=${PARENT_ID}`)
    expect(document.body.textContent ?? '').not.toContain(PARENT_ID)

    await user.click(link)
    expect(onNavigate).toHaveBeenCalledWith(PARENT_ID)
  })

  it('states an unavailable parent and retries without printing a UUID', async () => {
    const user = userEvent.setup()
    const retry = vi.fn()
    hooks.parent.mockReturnValue(
      parentState({
        parent: null,
        loadFailure: { messageKey: 'errors.HTTP_404', params: {}, retryable: false },
        retry,
      })
    )
    renderWithTaskMessages(<TaskParentLink onNavigate={vi.fn()} parentTaskId={PARENT_ID} />)

    expect(screen.getByText('Parent task unavailable')).toBeInTheDocument()
    expect(document.body.textContent ?? '').not.toContain(PARENT_ID)
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(retry).toHaveBeenCalledOnce()
  })
})
