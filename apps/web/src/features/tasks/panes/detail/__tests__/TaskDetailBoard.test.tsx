/**
 * The drawer's primary-Board row (A4).
 *
 * The row is the one property on this surface whose *absence* was the defect: a task with no Board
 * rendered nothing at all, so the task that most needed to be put on a Board was the one task from
 * which no Board could be chosen. These tests hold the row to the three answers the Boards list can
 * give — it answered, it has not answered yet, it failed — and to the rule that none of the three
 * removes the row.
 *
 * The Boards list is read through the route's own cache entry, so the transport is doubled here
 * rather than the hook: a test that mocked `useTaskBoards` would pass while the drawer read a cache
 * entry nobody fills.
 */

import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

/* These cases cover the native Primary Board selector; schema properties are tested separately. */
vi.mock('@/lib/boards/TaskBoardProperties', () => ({
  TaskBoardProperties: ({ children }: { children: import('react').ReactNode }) => (
    <dl>{children}</dl>
  ),
}))

vi.mock('@/lib/api/tasks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/tasks')>()),
  ...(await import('./drawer-reads')).taskTransportDoubles(),
}))

vi.mock('@/lib/api/task-boards', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/task-boards')>()),
  getTaskBoards: vi.fn(),
}))

vi.mock('@/lib/api/task-board-memberships', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/task-board-memberships')>()),
  ...(await import('./drawer-reads')).taskBoardMembershipTransportDoubles(),
}))

import { getTaskBoards, type TaskBoard } from '@/lib/api/task-boards'
import {
  getTaskBoardMemberships,
  setExplicitTaskBoardMembership,
} from '@/lib/api/task-board-memberships'

import { TaskDetail } from '../TaskDetail'
import type { TaskDetailProps } from '../contract'
import { forbidDrawerNetwork } from './drawer-reads'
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

const BOARD_DELIVERY = '11111111-1111-4111-8111-111111111111'
const BOARD_SALES = '22222222-2222-4222-8222-222222222222'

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

async function openBoardCombobox(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  const plus = await screen.findByRole('button', { name: 'Add Board' })
  await waitFor(() => expect(plus).toBeEnabled())
  await user.click(plus)
  await screen.findByRole('combobox', { name: 'Search Boards' })
}

beforeEach(() => {
  forbidDrawerNetwork()
  getTaskBoardsMock.mockReset()
  getTaskBoardsMock.mockResolvedValue([
    board(BOARD_DELIVERY, 'Delivery'),
    board(BOARD_SALES, 'Sales'),
  ])
})

describe('TaskDetail — the primary Board is chosen from the drawer', () => {
  it('draws the row for a task that is on no Board at all', async () => {
    renderWithTaskMessages(<TaskDetail {...detailProps()} />)

    const boardsRow = screen
      .getByText('Boards')
      .closest<HTMLElement>('[data-property-id="native:boards"]')
    expect(boardsRow).toBeInTheDocument()
    if (!boardsRow) throw new Error('Expected the labelled Boards property row')

    expect(await within(boardsRow).findByRole('button', { name: 'Add Board' })).toBeInTheDocument()
    expect(await within(boardsRow).findByText('Empty')).toBeInTheDocument()
  })

  it('names the Board the read model resolved, and never its id', async () => {
    renderWithTaskMessages(
      <TaskDetail
        {...detailProps({
          task: detailView({ board: { id: BOARD_DELIVERY, label: 'Delivery' } }),
        })}
      />
    )

    expect(await screen.findByRole('link', { name: 'Delivery' })).toBeInTheDocument()
    expect(screen.getByRole('dialog')).not.toHaveTextContent(BOARD_DELIVERY)
  })

  it('offers the active Boards by name from the plus picker', async () => {
    const user = userEvent.setup()
    renderWithTaskMessages(<TaskDetail {...detailProps()} />)

    await openBoardCombobox(user)

    const values = screen
      .getAllByRole('option')
      .map((option) => option.getAttribute('data-value'))
    expect(values).toEqual([BOARD_DELIVERY, BOARD_SALES])
  })

  it('sends the chosen Board', async () => {
    const user = userEvent.setup()
    const onBoardChange = vi.fn()
    renderWithTaskMessages(<TaskDetail {...detailProps({ onBoardChange })} />)

    await openBoardCombobox(user)
    await user.click(screen.getByRole('option', { name: /Sales/ }))

    await waitFor(() => expect(onBoardChange).toHaveBeenCalledWith(BOARD_SALES))
  })

  it('keeps native first-Board assignment available when multi-Board mutations are disabled', async () => {
    vi.mocked(getTaskBoardMemberships).mockResolvedValueOnce({
      task_id: 'task-1',
      primary_board_id: null,
      mutations_enabled: false,
      memberships: [],
    })
    const onBoardChange = vi.fn()
    renderWithTaskMessages(<TaskDetail {...detailProps({ onBoardChange })} />)
    const user = userEvent.setup()
    await openBoardCombobox(user)
    await user.click(screen.getByRole('option', { name: /Sales/ }))
    expect(onBoardChange).toHaveBeenCalledWith(BOARD_SALES)
    expect(setExplicitTaskBoardMembership).not.toHaveBeenCalled()
  })

  it('sends an explicit null rather than nothing when the task is taken off its Board', async () => {
    const user = userEvent.setup()
    const onBoardChange = vi.fn()
    renderWithTaskMessages(
      <TaskDetail
        {...detailProps({
          onBoardChange,
          task: detailView({ board: { id: BOARD_DELIVERY, label: 'Delivery' } }),
        })}
      />
    )

    const chip = await screen.findByRole('link', { name: 'Delivery' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add Board' })).toBeEnabled())
    const { fireEvent } = await import('@testing-library/react')
    fireEvent.contextMenu(chip)
    expect(onBoardChange).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Remove' }))

    await waitFor(() => expect(onBoardChange).toHaveBeenCalledWith(null))
  })

  it('keeps a Board the list no longer carries as the row own value', async () => {
    getTaskBoardsMock.mockResolvedValue([board(BOARD_SALES, 'Sales')])
    renderWithTaskMessages(
      <TaskDetail
        {...detailProps({
          task: detailView({ board: { id: BOARD_DELIVERY, label: 'Archived delivery' } }),
        })}
      />
    )

    expect(await screen.findByRole('link', { name: 'Archived delivery' })).toBeInTheDocument()
  })

  it('is disabled while an edit is in flight, like every other control in the row', async () => {
    renderWithTaskMessages(<TaskDetail {...detailProps({ busy: true })} />)

    expect(await screen.findByRole('button', { name: 'Add Board' })).toBeDisabled()
  })

  it('announces what happened to the card when the Board change took it off the filtered view', async () => {
    const sentence = 'Renew the maintenance contract is now on Sales and has left this Board view.'
    renderWithTaskMessages(<TaskDetail {...detailProps({ boardAnnouncement: sentence })} />)

    /* A live region, not a paragraph: the card it describes is behind the drawer, so the sentence
       has to reach a reader who is not looking at the list. */
    expect(await screen.findByText(sentence)).toHaveAttribute('role', 'status')
  })
})

describe('TaskDetail — the Board row when the Boards cannot be read', () => {
  beforeEach(() => {
    getTaskBoardsMock.mockRejectedValue(new Error('boards unreachable'))
  })

  it('states the reason and keeps the Board it already knows, rather than vanishing', async () => {
    renderWithTaskMessages(
      <TaskDetail
        {...detailProps({
          task: detailView({ board: { id: BOARD_DELIVERY, label: 'Delivery' } }),
        })}
      />
    )

    const reason = await screen.findByText('The request did not complete — trying again is safe')
    expect(reason.closest('[role=alert]')).toBeInTheDocument()

    const row = reason.closest('dd')
    expect(row).not.toBeNull()
    expect(row).toHaveTextContent('Delivery')
    expect(screen.getByRole('dialog')).toHaveTextContent('Board')
    expect(screen.queryByRole('combobox', { name: 'Board' })).not.toBeInTheDocument()
  })

  it('still labels the row and states the absent Board for a task on none', async () => {
    renderWithTaskMessages(<TaskDetail {...detailProps()} />)

    const reason = await screen.findByText('The request did not complete — trying again is safe')
    expect(reason.closest('dd')).toHaveTextContent('Empty')
  })
})

describe('TaskDetail — the Board row in German', () => {
  it('addresses the reader with Du when the Boards cannot be read', async () => {
    getTaskBoardsMock.mockRejectedValue(new Error('boards unreachable'))
    renderWithTaskMessages(<TaskDetail {...detailProps()} />, { locale: 'de' })

    expect(await screen.findByRole('alert')).toHaveTextContent('Die Anfrage')
  })
})
