import { render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

import BoardDetailPage from './page'

vi.mock('@/components/auth/AuthGuard', () => ({
  AuthGuard: ({ children }: { children: ReactNode }) => (
    <div data-testid="auth-guard">{children}</div>
  ),
}))
vi.mock('@/components/boards/BoardRoute', () => ({
  BoardRoute: ({ boardId, children }: { boardId: string; children: ReactNode }) => (
    <div data-testid="board-route" data-board-id={boardId}>{children}</div>
  ),
}))
vi.mock('@/features/tasks/TasksScreen', () => ({
  TasksScreen: ({ boardId }: { boardId: string }) => (
    <div data-testid="tasks-screen" data-board-id={boardId} />
  ),
}))

describe('/boards/[boardId]', () => {
  it('passes the path Board ID into the guarded canonical tasks screen', async () => {
    const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    render(await BoardDetailPage({ params: Promise.resolve({ boardId }) }))

    expect(screen.getByTestId('auth-guard')).toContainElement(screen.getByTestId('tasks-screen'))
    expect(screen.getByTestId('board-route')).toHaveAttribute('data-board-id', boardId)
    expect(screen.getByTestId('board-route')).toContainElement(screen.getByTestId('tasks-screen'))
    expect(screen.getByTestId('tasks-screen')).toHaveAttribute('data-board-id', boardId)
  })
})
