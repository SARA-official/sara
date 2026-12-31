import { render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

import BoardRecordDetailPage from './page'

vi.mock('@/components/auth/AuthGuard', () => ({
  AuthGuard: ({ children }: { children: ReactNode }) => (
    <div data-testid="auth-guard">{children}</div>
  ),
}))
vi.mock('@/components/boards/BoardRecordDetailScreen', () => ({
  BoardRecordDetailScreen: ({ boardId, recordId }: { boardId: string; recordId: string }) => (
    <div data-testid="record-screen" data-board-id={boardId} data-record-id={recordId} />
  ),
}))

describe('/boards/[boardId]/records/[recordId]', () => {
  it('passes both path identities through the auth guard to the canonical record screen', async () => {
    const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const recordId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    render(await BoardRecordDetailPage({ params: Promise.resolve({ boardId, recordId }) }))

    expect(screen.getByTestId('auth-guard')).toContainElement(screen.getByTestId('record-screen'))
    expect(screen.getByTestId('record-screen')).toHaveAttribute('data-board-id', boardId)
    expect(screen.getByTestId('record-screen')).toHaveAttribute('data-record-id', recordId)
  })
})
