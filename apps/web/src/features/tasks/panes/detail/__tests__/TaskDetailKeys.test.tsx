/**
 * Escape belongs to the innermost layer that is open, not to the drawer.
 *
 * The drawer traps Tab and closes on Escape, and it does that with a `keydown` handler on its own
 * panel. Every layer it opens — its delete confirmation, the Steps remove
 * confirmation, the Board combobox — is portalled out of that panel but stays inside its React
 * tree, and React bubbles portalled events through the tree rather than the DOM. Radix's
 * dismissable layers call `preventDefault` on the Escape they consumed but do not stop it
 * propagating. So without a guard, one Escape closes the layer *and* the drawer behind it, and the
 * reader loses the surface they were working in for a keypress meant to undo a menu.
 *
 * These tests are the guard's reason to exist. They live apart from the drawer's other suites
 * because they need the Steps list doubled, and a suite that mocked it for everyone would change
 * what the other tests are about.
 */

import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api/tasks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/tasks')>()),
  getTaskComments: vi.fn(async () => []),
  createTaskComment: vi.fn(),
}))

vi.mock('@/lib/api/task-boards', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/task-boards')>()),
  getTaskBoards: vi.fn(),
}))

vi.mock('@/lib/api/task-board-memberships', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/task-board-memberships')>()),
  ...(await import('./drawer-reads')).taskBoardMembershipTransportDoubles(),
}))

const useTaskStepsMock = vi.hoisted(() => vi.fn())
vi.mock('../../../data/use-task-subtasks', () => ({ useTaskSteps: useTaskStepsMock }))

import { getTaskBoards, type TaskBoard } from '@/lib/api/task-boards'

import type { TaskStepView } from '../../../model/subtasks'
import { TaskDetail } from '../TaskDetail'
import type { TaskDetailProps } from '../contract'
import { detailView, renderWithTaskMessages } from './render'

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

const getTaskBoardsMock = vi.mocked(getTaskBoards)

const BOARD_DELIVERY = '11111111-1111-4111-8111-111111111111'

function board(id: string, name: string): TaskBoard {
  return {
    id,
    tenant_id: 'tenant-1',
    name,
    description: null,
    owner_type: 'none',
    initiative_id: null,
    initiative_name: null,
    goal_id: null,
    goal_title: null,
    hat_id: null,
    task_count: 0,
    archived_at: null,
    created_at: '2026-08-01T09:00:00.000Z',
    updated_at: '2026-08-01T09:00:00.000Z',
  }
}

const STEPS: readonly TaskStepView[] = [{ id: 'step-1', title: 'Call the supplier', done: false }]

function detailProps(overrides: Partial<TaskDetailProps> = {}): TaskDetailProps {
  return {
    task: detailView({ title: 'Renew the maintenance contract' }),
    position: null,
    onClose: vi.fn(),
    onNavigate: vi.fn(),
    onStatusChange: vi.fn(),
    onPriorityChange: vi.fn(),
    onAssigneeChange: vi.fn(),
    onDueDateChange: vi.fn(),
    onBoardChange: vi.fn(),
    onTitleChange: vi.fn(),
    onDescriptionChange: vi.fn(),
    onDuplicate: vi.fn(),
    onDelete: vi.fn(),
    assigneeOptions: [],
    failure: null,
    ...overrides,
  }
}

beforeEach(() => {
  getTaskBoardsMock.mockReset()
  getTaskBoardsMock.mockResolvedValue([board(BOARD_DELIVERY, 'Delivery')])
  useTaskStepsMock.mockReset()
  useTaskStepsMock.mockReturnValue({
    steps: STEPS,
    loading: false,
    loadFailure: null,
    failure: null,
    busy: false,
    addStep: vi.fn(),
    toggleStep: vi.fn(),
    removeStep: vi.fn(),
    retry: vi.fn(),
  })
})

describe('TaskDetail — Escape belongs to the innermost open layer', () => {
  /*
   * A confirmation answers Escape by cancelling, and marks the key as used with `preventDefault`. The
   * key still carries on bubbling, and the drawer used to read it as its own: one press closed the
   * confirmation and the surface behind it.
   */
  it('cancels the Steps remove confirmation on Escape without taking the drawer with it', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    renderWithTaskMessages(<TaskDetail {...detailProps({ onClose })} />)

    await user.click(screen.getByRole('button', { name: 'Remove Call the supplier' }))
    const confirmation = await screen.findByRole('alertdialog')
    expect(within(confirmation).getByText('Remove this step')).toBeInTheDocument()

    await user.keyboard('{Escape}')

    // The confirmation is gone, the step and the drawer behind it are still there.
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Remove Call the supplier' })).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('closes the Boards-row picker and leaves the drawer open', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    renderWithTaskMessages(<TaskDetail {...detailProps({ onClose })} />)

    const propertyList = await screen.findByTestId('task-property-list')
    const boardsRow = propertyList.querySelector<HTMLElement>('[data-property-id="native:boards"]')
    expect(boardsRow).not.toBeNull()
    const addBoardButton = within(boardsRow!).getByRole('button', { name: 'Add Board' })
    await waitFor(() => expect(addBoardButton).toBeEnabled())
    await user.click(addBoardButton)
    await screen.findByRole('combobox', { name: 'Search Boards' })

    await user.keyboard('{Escape}')

    await waitFor(() =>
      expect(screen.queryByRole('combobox', { name: 'Search Boards' })).not.toBeInTheDocument()
    )
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('still closes the drawer when Escape is pressed with no layer open', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    renderWithTaskMessages(<TaskDetail {...detailProps({ onClose })} />)

    screen.getByRole('dialog').focus()
    await user.keyboard('{Escape}')

    expect(onClose).toHaveBeenCalled()
  })
})
