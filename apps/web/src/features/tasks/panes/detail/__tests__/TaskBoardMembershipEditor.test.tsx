import { QueryClient } from '@tanstack/react-query'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { taskKeys } from '../../../model/query-keys'
import {
  TaskBoardMembershipApiError,
  type BoardMembershipEffect,
  type BoardMembershipOriginKind,
  type BoardMembershipSummary,
  type TaskBoardMembershipsResponse,
} from '@/lib/api/task-board-memberships'
import type { TaskBoard } from '@/lib/api/task-boards'
import { TaskBoardMembershipEditor } from '../TaskBoardMembershipEditor'
import { renderWithTaskMessages } from './render'

const membershipApi = vi.hoisted(() => ({
  get: vi.fn(),
  setExplicit: vi.fn(),
  clearExplicit: vi.fn(),
}))

const boardApi = vi.hoisted(() => ({
  getBoards: vi.fn(),
  getOwnerOptions: vi.fn(),
}))

vi.mock('@/lib/api/task-board-memberships', async (importOriginal) => {
  // The real class, not a stand-in: F6's fix is that `TaskBoardMembershipApiError` now carries a
  // status and payload through `TaskApiRequestError`, and only the actual class proves that.
  const actual = await importOriginal<typeof import('@/lib/api/task-board-memberships')>()
  return {
    TaskBoardMembershipApiError: actual.TaskBoardMembershipApiError,
    getTaskBoardMemberships: membershipApi.get,
    setExplicitTaskBoardMembership: membershipApi.setExplicit,
    clearExplicitTaskBoardMembership: membershipApi.clearExplicit,
    isTaskBoardMembershipApiError: (error: unknown) => error instanceof Error && 'code' in error,
  }
})

/* The transport `useTaskBoards` reads through, not the hook: mocking the hook would take the cache
   entry — the whole point of the change — out of the test. `getTaskBoardOwnerOptions` is declared
   because the hook module imports it, never because this section asks for it. */
vi.mock('@/lib/api/task-boards', () => ({
  getTaskBoards: boardApi.getBoards,
  getTaskBoardOwnerOptions: boardApi.getOwnerOptions,
}))

vi.mock('@/design-system', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/design-system')>()),
  Badge: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  Button: ({
    children,
    loading: _loading,
    leadingIcon: _leadingIcon,
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement> & {
    loading?: boolean
    leadingIcon?: string
  }) => <button {...props}>{children}</button>,
  Label: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  SaraIcon: () => <span aria-hidden="true" />,
}))

function origin(id: string, originKind: BoardMembershipOriginKind, effect: BoardMembershipEffect) {
  return {
    id,
    origin_kind: originKind,
    effect,
    origin_key: `${originKind}:${id}`,
    board_scope_id: originKind === 'scope' ? `scope:${id}` : null,
    created_by: 'user-1',
  }
}

function membership({
  id,
  boardId,
  name,
  origins,
  active = true,
  archived = false,
}: {
  id: string
  boardId: string
  name: string
  origins: BoardMembershipSummary['origins']
  active?: boolean
  archived?: boolean
}): BoardMembershipSummary {
  return {
    id,
    board_id: boardId,
    object_ref_id: 'object-ref-1',
    is_active: active,
    resolved_effect: active ? 'include' : 'exclude',
    winning_origin_kind: origins.at(-1)?.origin_kind ?? null,
    version: '1',
    board: {
      id: boardId,
      name,
      archived_at: archived ? '2026-07-13T10:00:00.000Z' : null,
    },
    origins,
  }
}

function snapshot(): TaskBoardMembershipsResponse {
  return {
    task_id: 'task-1',
    primary_board_id: 'board-primary',
    memberships: [
      membership({
        id: 'membership-primary',
        boardId: 'board-primary',
        name: 'Main Board',
        origins: [origin('primary', 'legacy_primary', 'include')],
      }),
      membership({
        id: 'membership-explicit',
        boardId: 'board-explicit',
        name: 'Explicit Board',
        origins: [origin('explicit', 'explicit', 'include')],
      }),
      membership({
        id: 'membership-scope',
        boardId: 'board-scope',
        name: 'Scope Board',
        origins: [origin('scope', 'scope', 'include')],
      }),
      membership({
        id: 'membership-excluded',
        boardId: 'board-excluded',
        name: 'Excluded Board',
        active: false,
        origins: [
          origin('excluded-scope', 'scope', 'include'),
          origin('excluded-explicit', 'explicit', 'exclude'),
        ],
      }),
      membership({
        id: 'membership-archived',
        boardId: 'board-archived',
        name: 'Archived Board',
        archived: true,
        origins: [origin('archived', 'explicit', 'include')],
      }),
    ],
  }
}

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
    created_at: '2026-07-13T10:00:00.000Z',
    updated_at: '2026-07-13T10:00:00.000Z',
  }
}

function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

describe('TaskBoardMembershipEditor', () => {
  beforeEach(() => {
    // The board list is the canonical Command, which measures and scrolls its rows.
    HTMLElement.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal(
      'ResizeObserver',
      class ResizeObserverMock {
        disconnect() {}
        observe() {}
        unobserve() {}
      }
    )
    vi.clearAllMocks()
    membershipApi.get.mockResolvedValue(snapshot())
    membershipApi.setExplicit.mockResolvedValue({ changed: true, membership: null })
    membershipApi.clearExplicit.mockResolvedValue({ changed: true, membership: null })
    boardApi.getBoards.mockResolvedValue([
      board('board-primary', 'Main Board'),
      board('board-explicit', 'Explicit Board'),
      board('board-scope', 'Scope Board'),
      board('board-excluded', 'Excluded Board'),
      board('board-new', 'New Board'),
    ])
  })

  it('shows included Boards as navigable chips and offers excluded Boards in the plus picker', async () => {
    renderWithTaskMessages(
      <TaskBoardMembershipEditor taskId="task-1" primaryBoardId="board-primary" />
    )

    expect(await screen.findByRole('link', { name: 'Explicit Board' })).toHaveAttribute(
      'href',
      '/boards/board-explicit'
    )
    expect(screen.getByRole('link', { name: 'Main Board' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Excluded Board' })).not.toBeInTheDocument()
    fireEvent.contextMenu(screen.getByRole('link', { name: 'Archived Board' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add Board' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Add Board' }))
    expect(screen.queryByRole('option', { name: 'Main Board' })).not.toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Explicit Board' })).not.toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'New Board' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Excluded Board' })).toBeInTheDocument()
  })

  it('adds, excludes derived Boards, and removes explicit Boards after confirmation', async () => {
    const onMembershipsChange = vi.fn()
    renderWithTaskMessages(
      <TaskBoardMembershipEditor
        taskId="task-1"
        primaryBoardId="board-primary"
        onMembershipsChange={onMembershipsChange}
      />
    )

    await waitFor(() => expect(screen.getByRole('button', { name: 'Add Board' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Add Board' }))
    fireEvent.click(await screen.findByRole('option', { name: 'New Board' }))
    await waitFor(() =>
      expect(membershipApi.setExplicit).toHaveBeenCalledWith('task-1', 'board-new', 'include')
    )

    await waitFor(() => expect(screen.getByRole('button', { name: 'Add Board' })).toBeEnabled())
    fireEvent.contextMenu(screen.getByRole('link', { name: /Scope Board/ }))
    expect(membershipApi.setExplicit).not.toHaveBeenCalledWith('task-1', 'board-scope', 'exclude')
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    await waitFor(() =>
      expect(membershipApi.setExplicit).toHaveBeenCalledWith('task-1', 'board-scope', 'exclude')
    )

    await waitFor(() => expect(screen.getByRole('button', { name: 'Add Board' })).toBeEnabled())
    fireEvent.contextMenu(screen.getByRole('link', { name: 'Explicit Board' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    await waitFor(() =>
      expect(membershipApi.clearExplicit).toHaveBeenCalledWith('task-1', 'board-explicit')
    )
    expect(onMembershipsChange).toHaveBeenCalledTimes(3)
  })

  it('reads the Board list from the shared route cache, and follows its invalidations', async () => {
    /* The section used to call `getTaskBoards()` itself, which made it a fourth reader of a list
       the screen, the shell and the drawer's own Board row already share — so a Board created in
       the manager reached every one of them except this picker. */
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    queryClient.setQueryData(taskKeys.boards(), [board('board-shared', 'Shared Board')])

    renderWithTaskMessages(
      <TaskBoardMembershipEditor taskId="task-1" primaryBoardId="board-primary" />,
      { queryClient }
    )

    await waitFor(() => expect(screen.getByRole('button', { name: 'Add Board' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Add Board' }))
    await waitFor(() =>
      expect(screen.getByRole('option', { name: 'Shared Board' })).toBeInTheDocument()
    )
    // The cache entry answered it, so the section issued no read of its own.
    expect(boardApi.getBoards).not.toHaveBeenCalled()

    /* A Board created elsewhere invalidates the same key, and this picker is one of its readers. */
    boardApi.getBoards.mockResolvedValue([
      board('board-shared', 'Shared Board'),
      board('board-created-elsewhere', 'Created Elsewhere'),
    ])
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: taskKeys.boards() })
    })

    expect(await screen.findByRole('option', { name: 'Created Elsewhere' })).toBeInTheDocument()
  })

  it('states the capability read-only when Core reports mutations as disabled', async () => {
    membershipApi.get.mockResolvedValue({
      task_id: 'task-1',
      primary_board_id: 'board-primary',
      mode: 'legacy',
      mutations_enabled: false,
      memberships: [
        membership({
          id: 'legacy_primary:task-1:board-primary',
          boardId: 'board-primary',
          name: 'Main Board',
          origins: [origin('primary', 'legacy_primary', 'include')],
        }),
      ],
    })

    renderWithTaskMessages(
      <TaskBoardMembershipEditor taskId="task-1" primaryBoardId="board-primary" />
    )

    expect(await screen.findByRole('link', { name: 'Main Board' })).toBeInTheDocument()

    expect(
      screen.queryByRole('combobox', { name: 'Search Boards' })
    ).not.toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    // Nothing can be added, so the editor must not ask Core for the Board list either.
    expect(boardApi.getBoards).not.toHaveBeenCalled()
  })

  it('states the capability as not available when membership rollout is disabled', async () => {
    membershipApi.get.mockRejectedValue(
      codedError('FEATURE_DISABLED', 'Board membership rollout is disabled.')
    )

    renderWithTaskMessages(
      <TaskBoardMembershipEditor taskId="task-1" primaryBoardId="board-primary" />
    )

    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())
    expect(screen.getByRole('link', { name: 'Primary Board' })).toBeInTheDocument()

    // A disabled capability is not a failed read, so it does not borrow the failure sentence.
    expect(screen.queryByTestId('task-board-membership-unavailable')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('combobox', { name: 'Search Boards' })
    ).not.toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(boardApi.getBoards).not.toHaveBeenCalled()
  })

  it('says the memberships could not be loaded when the read fails, and never vanishes', async () => {
    membershipApi.get.mockRejectedValue(new Error('Not Found'))

    renderWithTaskMessages(
      <TaskBoardMembershipEditor taskId="task-1" primaryBoardId="board-primary" />
    )

    const section = await screen.findByTestId('task-board-membership-editor')
    expect(section).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Primary Board' })).toBeInTheDocument()

    const notice = await screen.findByRole('status')
    expect(notice).toHaveTextContent('Board membership could not be loaded.')

    /* The three answers a reader has to be able to tell apart. This is the middle one, so neither
       of the other two sentences may be standing, and nothing may be offered for adding. */
    expect(screen.queryByText('No additional Board memberships.')).not.toBeInTheDocument()
    expect(screen.queryByText('This Task is not on a Board yet.')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('combobox', { name: 'Search Boards' })
    ).not.toBeInTheDocument()
    // One control only, and it is the one that tries the read again.
    expect(screen.getByRole('button', { name: 'Add Board' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  it('recovers from a failed read when the retry succeeds', async () => {
    membershipApi.get.mockRejectedValueOnce(new Error('Not Found'))

    renderWithTaskMessages(
      <TaskBoardMembershipEditor taskId="task-1" primaryBoardId="board-primary" />
    )

    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))

    await waitFor(() => expect(screen.getByText('Explicit Board')).toBeInTheDocument())
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())
  })

  it('turns a primary-Board race into an actionable recovery message', async () => {
    const onMembershipsChange = vi.fn()
    membershipApi.setExplicit.mockRejectedValue(
      codedError('PRIMARY_BOARD_PRECEDENCE', 'The current Primary Board cannot be overridden.')
    )

    renderWithTaskMessages(
      <TaskBoardMembershipEditor
        taskId="task-1"
        primaryBoardId="board-primary"
        onMembershipsChange={onMembershipsChange}
      />
    )

    await waitFor(() => expect(screen.getByRole('button', { name: 'Add Board' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Add Board' }))
    fireEvent.click(await screen.findByRole('option', { name: 'New Board' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Open its chip menu to remove it before changing its membership.'
    )
    expect(onMembershipsChange).toHaveBeenCalledOnce()
  })

  it('renders the translated forbidden sentence when the Board list read is denied, never the raw backend text', async () => {
    membershipApi.get.mockResolvedValue(snapshot())
    boardApi.getBoards.mockRejectedValue(
      new TaskBoardMembershipApiError('You may not list Boards in this workspace.', 403, null)
    )

    renderWithTaskMessages(
      <TaskBoardMembershipEditor taskId="task-1" primaryBoardId="board-primary" />
    )

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This is not available to you — the workspace decides who can open it'
    )
    expect(screen.queryByText('You may not list Boards in this workspace.')).not.toBeInTheDocument()
  })

  it('renders the translated generic sentence when the Board list read fails with a server error, never the raw backend text', async () => {
    membershipApi.get.mockResolvedValue(snapshot())
    boardApi.getBoards.mockRejectedValue(
      new TaskBoardMembershipApiError('Internal Server Error', 500, null)
    )

    renderWithTaskMessages(
      <TaskBoardMembershipEditor taskId="task-1" primaryBoardId="board-primary" />
    )

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The request failed on the server — trying again is safe'
    )
    expect(screen.queryByText('Internal Server Error')).not.toBeInTheDocument()
  })

  it('renders the translated generic sentence when a membership mutation fails with a transport error, never the raw backend text', async () => {
    membershipApi.setExplicit.mockRejectedValue(
      new TaskBoardMembershipApiError('Internal Server Error', 500, null)
    )

    renderWithTaskMessages(
      <TaskBoardMembershipEditor taskId="task-1" primaryBoardId="board-primary" />
    )

    await waitFor(() => expect(screen.getByRole('button', { name: 'Add Board' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Add Board' }))
    fireEvent.click(await screen.findByRole('option', { name: 'New Board' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The request failed on the server — trying again is safe'
    )
    expect(screen.queryByText('Internal Server Error')).not.toBeInTheDocument()
  })
})
