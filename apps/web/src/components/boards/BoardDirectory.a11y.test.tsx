import { render } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, it, vi } from 'vitest'

import { readBoards } from '@/lib/api/boards'
import enBoardsMessages from '../../../messages/en/boards.json'
import enTasksMessages from '../../../messages/en/tasks.json'
import { expectNoAxeViolations } from '../../../test/a11y/axe'

import { BoardDirectory } from './BoardDirectory'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/features/tasks/data/use-task-board-preferences', () => ({
  useTaskBoardPreferences: () => ({
    layout: { testBoardsOpen: false },
    updateLayout: vi.fn(),
    readError: false,
  }),
}))
vi.mock('@/lib/api/boards', () => ({
  BoardListApiRequestError: class BoardListApiRequestError extends Error {},
  readBoards: vi.fn(),
  readBoardTypeChoices: vi.fn().mockResolvedValue([]),
  createBoard: vi.fn(),
}))

vi.mock('next/link', () => ({
  useLinkStatus: () => ({ pending: false }),
  default: ({ href, children, ...props }: React.ComponentPropsWithoutRef<'a'>) => (
    <a {...props} href={href}>
      {children}
    </a>
  ),
}))

describe('BoardDirectory accessibility', () => {
  function renderDirectory() {
    return render(
      <NextIntlClientProvider
        locale="en"
        messages={{ boards: enBoardsMessages, tasks: enTasksMessages }}
      >
        <BoardDirectory />
      </NextIntlClientProvider>
    )
  }

  it('has no detectable WCAG 2.2 AA violations when Boards are available', async () => {
    vi.mocked(readBoards).mockResolvedValueOnce([
      { id: 'planning', name: 'Planning', itemCount: 2 },
      { id: 'research', name: 'Research' },
    ])

    const { container, findByRole } = renderDirectory()
    await findByRole('link', { name: 'Planning 2 items' })
    await expectNoAxeViolations(container)
  })

  it('has no detectable violations in the empty state', async () => {
    vi.mocked(readBoards).mockResolvedValueOnce([])

    const { container, findByText } = renderDirectory()
    await findByText('No active Boards yet.')
    await expectNoAxeViolations(container)
  })
})
